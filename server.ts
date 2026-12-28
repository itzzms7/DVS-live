import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  store,
  type StaffUserModel,
  maskAadhar,
  CONSTITUENCY_ID_REGEX,
  COHORT_ID_REGEX,
  deriveVoterNullifier,
  generateAnonymousBallotId,
  isElectionPubliclyVisible,
  isElectionVotingOpen,
  syncElectionStateInPlace,
  resolveCandidateSymbolPath,
  parseCandidateDataUriSymbol,
  resolvePublicCandidateSymbolUrl,
} from './src/server/store.ts';
import {
  STAFF_MAX_FAILED_ATTEMPTS,
  STAFF_LOCKOUT_MS,
  constantTimeTextEqual,
  isHashedStaffPassword,
  hashStaffPassword,
  verifyStaffPassword,
  validateStaffPasswordStrength,
  generateTotpSecret,
  encryptTotpSecret,
  buildTotpOtpAuthUri,
  generateTotpQrDataUrl,
  verifyTotpCode,
  generateRecoveryCodes,
  hashRecoveryCodesList,
  consumeRecoveryCode,
  createPendingTotpSetup,
  getPendingTotpSetup,
  clearPendingTotpSetup,
  createPending2faChallenge,
  verifyPending2faChallenge,
  consumePending2faChallenge,
  checkIpLoginRateLimit,
  recordIpLoginFailure,
  clearIpLoginFailures,
} from './src/server/staffAuth.ts';
import {
  DEFAULT_RPC_URL,
  DEFAULT_CHAIN_ID,
  ensureLocalBlockchainReady,
  ensureElectionContractBootstrapped,
  deployAndBootstrapElectionOnChain,
  castVoteOnChain,
  inspectAndReconcileOnChain,
  closeElectionOnChain,
  signVotePermit,
  contractSupportsDirectPermit,
  forwardFilteredVoterRpc,
  verifyDirectBallotTransaction,
  DIRECT_CAST_FUNCTION_SIGNATURE,
  DIRECT_CAST_MINIMAL_ABI,
  contractSupportsZkpVoting,
  syncElectionMerkleRootOnChain,
  submitZkpVoteOnChain,
  ZKP_CAST_FUNCTION_SIGNATURE,
  ZKP_CAST_MINIMAL_ABI,
} from './src/server/blockchain.ts';
import {
  ZKP_MERKLE_DEPTH,
  ZKP_MAX_LEAVES,
  parseFieldElement,
  computeMerkleTreeAndProof,
  isValidHistoricalMerkleRoot,
  normalizeProofForSolidity,
  type SnarkJsProofInput,
} from './src/server/zkpMerkle.ts';

import {
  VOTER_SESSION_TTL_SECONDS,
  VOTER_SESSION_TTL_MS,
  type VoterSessionPayload,
  type VoterSessionDirectBinding,
  normalizePhoneToE164,
  verifyFirebasePhoneToken,
  isFirebaseAuthTimeFresh,
  hasConsumedFirebaseOtp,
  markFirebaseOtpConsumed,
  createVoterSessionPayload,
  encodeVoterSessionToken,
  decodeVoterSessionToken,
  isVoterSessionValid,
  selectOldestUnvotedActiveElection,
} from './src/server/voterAuth.ts';

import {
  leaseVoterWallet,
  releaseVoterWallet,
  getVoterPoolAccountByIndex,
} from './src/server/walletPool.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface SessionData {
  staffUserId?: number;
  voterSession?: VoterSessionPayload;
}

const SESSION_COOKIE_NAME = 'dvs_sid';
const SESSION_SECRET =
  process.env.SESSION_SECRET ||
  process.env.DVS_SESSION_SECRET ||
  crypto.randomBytes(32).toString('hex');

const requestSessions = new WeakMap<Request, SessionData>();

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;
  cookieHeader.split(';').forEach((pair) => {
    const idx = pair.indexOf('=');
    if (idx > 0) {
      const k = pair.slice(0, idx).trim();
      const v = pair.slice(idx + 1).trim();
      try {
        result[k] = decodeURIComponent(v);
      } catch {
        result[k] = v;
      }
    }
  });
  return result;
}

function signSessionPayload(payloadB64: string): string {
  return crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(payloadB64)
    .digest('base64url');
}

function encodeSessionToken(session: SessionData): string {
  const payloadB64 = Buffer.from(JSON.stringify(session), 'utf8').toString('base64url');
  const sig = signSessionPayload(payloadB64);
  return `${payloadB64}.${sig}`;
}

function decodeSessionToken(token: string | undefined): SessionData | null {
  if (!token) return null;
  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0) return null;
  const payloadB64 = token.slice(0, dotIdx);
  const sig = token.slice(dotIdx + 1);
  if (!payloadB64 || !sig) return null;
  const expectedSig = signSessionPayload(payloadB64);
  const sigBuf = Buffer.from(sig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expectedBuf.length) return null;
  if (!crypto.timingSafeEqual(sigBuf, expectedBuf)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (parsed && typeof parsed === 'object') {
      return parsed as SessionData;
    }
    return null;
  } catch {
    return null;
  }
}

function isHttpsRequest(req: Request): boolean {
  const xfProto = String(req.headers['x-forwarded-proto'] || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  return req.secure || xfProto === 'https';
}

function saveSession(req: Request, res: Response, session: SessionData): void {
  requestSessions.set(req, session);
  const token = encodeSessionToken(session);
  const sameSiteAttrs = isHttpsRequest(req)
    ? 'SameSite=None; Secure; Partitioned'
    : 'SameSite=Lax';
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; Max-Age=604800; ${sameSiteAttrs}`
  );
  res.setHeader('X-DVS-Session', token);
}

function getOrCreateSession(req: Request, _res: Response): SessionData {
  const existing = requestSessions.get(req);
  if (existing) return existing;
  const cookies = parseCookies(req.headers.cookie);
  const headerToken =
    typeof req.headers['x-dvs-session'] === 'string'
      ? req.headers['x-dvs-session']
      : undefined;
  const decoded =
    decodeSessionToken(cookies[SESSION_COOKIE_NAME]) ||
    decodeSessionToken(headerToken) ||
    {};
  requestSessions.set(req, decoded);
  return decoded;
}

function getAuthenticatedStaffUser(req: Request, res: Response) {
  const session = getOrCreateSession(req, res);
  if (!session.staffUserId) return null;
  return store.staffUsers.find((u) => u.id === session.staffUserId) || null;
}

function buildSafeAuthUser(staff: StaffUserModel) {
  const staffConstituency = staff.constituency_id
    ? store.getConstituencyByCode(staff.constituency_id)
    : undefined;
  return {
    id: staff.id,
    username: staff.username,
    name: staff.name,
    is_superuser: staff.is_superuser,
    portal_role: staff.portal_role,
    constituency_id: staffConstituency
      ? staffConstituency.constituency_id
      : staff.constituency_id || '',
    constituency_name: staffConstituency ? staffConstituency.name : '',
    totp_enabled: Boolean(staff.totp_enabled),
    password_managed_by_env: Boolean(
      staff.is_superuser && process.env.DVS_SUPERUSER_PASSWORD
    ),
  };
}

function buildVoterGroupMetadata(voter: { constituency_id: string; cohort_id: string }) {
  const voterConstituency = store.getConstituencyByCode(voter.constituency_id);
  const voterCohort = store.getCohortByCode(voter.cohort_id);
  return {
    constituency_id: voterConstituency
      ? voterConstituency.constituency_id
      : voter.constituency_id || null,
    constituency_name: voterConstituency ? voterConstituency.name : null,
    cohort_id: voterCohort ? voterCohort.cohort_id : voter.cohort_id || null,
    cohort_name: voterCohort ? voterCohort.name : null,
  };
}

function verifyStaffLoginPassword(staff: StaffUserModel, candidatePassword: string): boolean {
  if (staff.is_superuser && process.env.DVS_SUPERUSER_PASSWORD) {
    return constantTimeTextEqual(candidatePassword, process.env.DVS_SUPERUSER_PASSWORD);
  }
  return verifyStaffPassword(candidatePassword, staff.password);
}

function extractExplicitVoterToken(req: Request): string | undefined {
  const authHeader =
    typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '';
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    const bearer = authHeader.slice(7).trim();
    if (bearer) return bearer;
  }
  const voterHeader =
    typeof req.headers['x-dvs-voter-session'] === 'string'
      ? req.headers['x-dvs-voter-session'].trim()
      : '';
  if (voterHeader) return voterHeader;

  const bodyToken =
    req.body && typeof req.body.session_token === 'string'
      ? req.body.session_token.trim()
      : '';
  if (bodyToken) return bodyToken;

  return undefined;
}

function resolveAuthenticatedVoterSession(
  req: Request,
  res: Response
): { voterSession: VoterSessionPayload | null; expired: boolean } {
  const explicitToken = extractExplicitVoterToken(req);
  if (explicitToken) {
    const decoded = decodeVoterSessionToken(explicitToken, SESSION_SECRET);
    return { voterSession: decoded.payload, expired: decoded.expired };
  }

  const session = getOrCreateSession(req, res);
  if (session.voterSession) {
    if (isVoterSessionValid(session.voterSession)) {
      return { voterSession: session.voterSession, expired: false };
    }
    return { voterSession: null, expired: true };
  }

  return { voterSession: null, expired: false };
}

function getAuthenticatedVoter(req: Request, res: Response) {
  const { voterSession } = resolveAuthenticatedVoterSession(req, res);
  if (!voterSession) return null;
  return (
    store.voters.find(
      (v) => v.id === voterSession.voterId && v.status === 'ACTIVE'
    ) || null
  );
}

const DVS_VERSION = '9.7.0';

async function startServer() {
  const app = express();
  const PORT = Number(process.env.PORT || 3000);

  app.set('trust proxy', 1);
  app.use((req: Request, res: Response, next) => {
    const origin = req.headers.origin;
    if (origin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Credentials', 'true');
    }
    res.setHeader(
      'Access-Control-Allow-Methods',
      'GET, POST, PUT, PATCH, DELETE, OPTIONS'
    );
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Accept, Authorization, X-CSRFToken, X-DVS-Session, X-DVS-Voter-Session, X-Requested-With'
    );
    res.setHeader(
      'Access-Control-Expose-Headers',
      'X-DVS-Session, X-DVS-Voter-Session, X-DVS-Version'
    );
    res.setHeader('X-DVS-Version', DVS_VERSION);
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true, limit: '10mb' }));

  app.use(async (req: Request, res: Response, next) => {
    if (
      req.path === '/healthz' ||
      req.path === '/healthz/' ||
      req.path === '/api/health' ||
      req.path === '/api/health/'
    ) {
      next();
      return;
    }
    if (
      req.path.startsWith('/api/') ||
      req.path === '/AdminLogin' ||
      req.path === '/AdminLogout' ||
      req.path.startsWith('/control/')
    ) {
      res.setHeader('Cache-Control', 'no-store');
      await store.syncFromDatabase(false);
    }
    next();
  });

  // =========================================================================
  // 1. Health & Operational Readiness Routes
  // =========================================================================
  const healthHandler = (_req: Request, res: Response) => {
    res.status(200).json({
      status: 'ok',
      service: 'DVS',
      version: DVS_VERSION,
      database: store.dbConnected ? 'ok' : 'fallback',
      chain_id: DEFAULT_CHAIN_ID,
      timestamp: new Date().toISOString(),
    });
  };
  app.get('/healthz/', healthHandler);
  app.get('/healthz', healthHandler);
  app.get('/api/health/', healthHandler);
  app.get('/api/health', healthHandler);

  // =========================================================================
  // 1b. Candidate Symbol Media Endpoint (Decodes stored Data URIs as HTTP images)
  // =========================================================================
  app.get(
    '/media/candidate-symbols/:election_id/:candidate_file',
    async (req: Request, res: Response) => {
      await store.syncFromDatabase(false);
      const electionId = Number(req.params.election_id);
      const rawFile = String(req.params.candidate_file || '');
      const candidateIdNum = Number(rawFile.split('.')[0]);

      if (!Number.isFinite(electionId) || !Number.isFinite(candidateIdNum)) {
        res.status(404).end();
        return;
      }

      const candidate = store.candidates.find(
        (c) => c.election_id === electionId && c.candidate_id_num === candidateIdNum
      );
      if (!candidate) {
        res.status(404).end();
        return;
      }

      const fullSymbolUrl = await store.getCandidateSymbolImageUrl(
        electionId,
        candidateIdNum
      );
      const parsed = parseCandidateDataUriSymbol(fullSymbolUrl);
      if (parsed) {
        res.setHeader('Content-Type', parsed.mimeType);
        res.setHeader('Content-Length', String(parsed.buffer.length));
        res.setHeader('Cache-Control', 'public, max-age=86400');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.status(200).end(parsed.buffer);
        return;
      }

      const [fallbackSymSrc] = resolveCandidateSymbolPath(candidate.symbol);
      const targetUrl = fullSymbolUrl || fallbackSymSrc;
      res.redirect(302, targetUrl);
    }
  );

  // =========================================================================
  // 1c. Public ZKP Circuit Artifacts (WASM, zkey, verification key)
  // =========================================================================
  const zkpPublicDir = path.resolve(__dirname, 'public/zkp');
  app.use(
    '/zkp',
    express.static(zkpPublicDir, {
      maxAge: '1d',
      setHeaders: (res, filePath) => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        if (filePath.endsWith('.wasm')) {
          res.setHeader('Content-Type', 'application/wasm');
        } else if (filePath.endsWith('.zkey')) {
          res.setHeader('Content-Type', 'application/octet-stream');
        }
      },
    })
  );

  // =========================================================================
  // 2. Session & Staff Authentication Routes
  // =========================================================================
  app.get('/api/auth/session/', (req: Request, res: Response) => {
    const staff = getAuthenticatedStaffUser(req, res);
    const { voterSession } = resolveAuthenticatedVoterSession(req, res);
    const voter = getAuthenticatedVoter(req, res);
    const electionElig =
      voter && voterSession
        ? store.voterEligibilities.find(
            (ve) =>
              ve.voter_id === voter.id &&
              ve.election_id === voterSession.electionId &&
              ve.is_eligible
          )
        : null;
    res.json({
      user: staff ? buildSafeAuthUser(staff) : null,
      voter: voter && voterSession
        ? {
            id: voter.id,
            aadhar_number: voter.aadhar_number,
            voter_id: voter.aadhar_number,
            name: voter.name,
            phone: normalizePhoneToE164(voter.phone) || voter.phone,
            ...buildVoterGroupMetadata(voter),
            has_voted: Boolean(electionElig?.has_voted),
          }
        : null,
      authenticated_election_id: voterSession ? voterSession.electionId : null,
      voter_session_expires_at: voterSession
        ? new Date(voterSession.expiresAtMs).toISOString()
        : null,
    });
  });

  app.post('/AdminLogin', async (req: Request, res: Response) => {
    await store.syncFromDatabase(true);
    const username = String(req.body.username || '').trim();
    const password = String(req.body.password || '');
    const clientIp = req.ip || '127.0.0.1';
    const nowMs = Date.now();

    if (!username || !password) {
      res.status(400).json({ error: 'Invalid Admin credentials!' });
      return;
    }

    const ipRateCheck = checkIpLoginRateLimit(clientIp, username, nowMs);
    if (ipRateCheck.locked) {
      res.status(429).json({
        error: `Too many failed sign-in attempts. Try again in ${ipRateCheck.retryAfterMinutes} minute(s).`,
      });
      return;
    }

    const matched = store.staffUsers.find(
      (u) => u.username.toLowerCase() === username.toLowerCase()
    );

    if (!matched) {
      const failState = recordIpLoginFailure(clientIp, username, nowMs);
      await store.logAudit(
        username,
        'ADMIN_LOGIN_FAILED',
        'User',
        'unknown',
        { reason: 'unknown_username' },
        clientIp
      );
      if (failState.locked) {
        res.status(429).json({
          error: `Too many failed sign-in attempts. Try again in ${failState.retryAfterMinutes} minute(s).`,
        });
        return;
      }
      res.status(401).json({ error: 'Invalid Admin credentials!' });
      return;
    }

    if (matched.locked_until) {
      const lockedUntilMs = new Date(matched.locked_until).getTime();
      if (!Number.isNaN(lockedUntilMs) && lockedUntilMs > nowMs) {
        const retryMinutes = Math.max(1, Math.ceil((lockedUntilMs - nowMs) / 60_000));
        res.status(429).json({
          error: `Account temporarily locked after repeated failures. Try again in ${retryMinutes} minute(s).`,
        });
        return;
      }
    }

    if (!verifyStaffLoginPassword(matched, password)) {
      const ipFail = recordIpLoginFailure(clientIp, username, nowMs);
      matched.failed_login_attempts = Number(matched.failed_login_attempts || 0) + 1;
      if (matched.failed_login_attempts >= STAFF_MAX_FAILED_ATTEMPTS) {
        matched.locked_until = new Date(nowMs + STAFF_LOCKOUT_MS).toISOString();
      }
      await store.persistStaffUserSecurityUpdate(matched);
      await store.logAudit(
        matched.username,
        matched.locked_until ? 'ADMIN_LOGIN_LOCKED' : 'ADMIN_LOGIN_FAILED',
        'User',
        String(matched.id),
        { failed_attempts: matched.failed_login_attempts },
        clientIp
      );
      if (ipFail.locked || matched.failed_login_attempts >= STAFF_MAX_FAILED_ATTEMPTS) {
        res.status(429).json({
          error: 'Too many failed sign-in attempts. Account locked for 15 minutes.',
        });
        return;
      }
      res.status(401).json({ error: 'Invalid Admin credentials!' });
      return;
    }

    if (!isHashedStaffPassword(matched.password) && !(matched.is_superuser && process.env.DVS_SUPERUSER_PASSWORD)) {
      matched.password = hashStaffPassword(password);
      matched.password_updated_at = new Date(nowMs).toISOString();
    }

    if (matched.totp_enabled && matched.totp_secret) {
      matched.failed_login_attempts = 0;
      matched.locked_until = '';
      await store.persistStaffUserSecurityUpdate(matched);
      const pendingToken = createPending2faChallenge(matched.id, matched.username, SESSION_SECRET);
      res.json({
        success: false,
        requires_totp: true,
        pending_token: pendingToken,
        username: matched.username,
      });
      return;
    }

    clearIpLoginFailures(clientIp, username);
    matched.failed_login_attempts = 0;
    matched.locked_until = '';
    await store.persistStaffUserSecurityUpdate(matched);

    const session = getOrCreateSession(req, res);
    session.staffUserId = matched.id;
    saveSession(req, res, session);

    await store.logAudit(
      matched.username,
      'ADMIN_LOGIN_SUCCESS',
      'User',
      String(matched.id),
      `Role: ${matched.portal_role}; Constituency: ${matched.constituency_id || 'ALL'}; 2FA: Off`,
      clientIp
    );

    res.json({
      success: true,
      user: buildSafeAuthUser(matched),
      redirect: matched.is_superuser
        ? '/control/?section=create-elections'
        : '/control/?section=candidates',
    });
  });

  app.post('/api/auth/staff/verify-totp/', async (req: Request, res: Response) => {
    await store.syncFromDatabase(true);
    const pendingToken = String(req.body?.pending_token || '').trim();
    const codeInput = String(req.body?.code || '').trim();
    const clientIp = req.ip || '127.0.0.1';
    const nowMs = Date.now();

    if (!pendingToken || !codeInput) {
      res.status(400).json({ error: 'Enter your 6-digit authenticator code or a recovery code.' });
      return;
    }

    const challenge = verifyPending2faChallenge(pendingToken, SESSION_SECRET, false);
    if (!challenge.valid || !challenge.staffId) {
      res.status(401).json({
        error: 'Verification session expired. Please sign in with your username and password again.',
      });
      return;
    }

    const staff = store.staffUsers.find((u) => u.id === challenge.staffId);
    if (!staff || !staff.totp_enabled || !staff.totp_secret) {
      res.status(401).json({ error: 'Authenticator verification is no longer active for this account.' });
      return;
    }

    const ipRateCheck = checkIpLoginRateLimit(clientIp, staff.username, nowMs);
    if (ipRateCheck.locked) {
      res.status(429).json({
        error: `Too many failed attempts. Try again in ${ipRateCheck.retryAfterMinutes} minute(s).`,
      });
      return;
    }
    if (staff.locked_until) {
      const lockedUntilMs = new Date(staff.locked_until).getTime();
      if (!Number.isNaN(lockedUntilMs) && lockedUntilMs > nowMs) {
        const retryMinutes = Math.max(1, Math.ceil((lockedUntilMs - nowMs) / 60_000));
        res.status(429).json({
          error: `Account temporarily locked. Try again in ${retryMinutes} minute(s).`,
        });
        return;
      }
    }

    const totpCheck = verifyTotpCode(staff.totp_secret, codeInput, staff.totp_last_step, nowMs);
    let authMethod: 'TOTP' | 'RECOVERY_CODE' | null = null;
    if (totpCheck.valid && typeof totpCheck.matchedStep === 'number') {
      staff.totp_last_step = totpCheck.matchedStep;
      authMethod = 'TOTP';
    } else {
      const recoveryCheck = consumeRecoveryCode(codeInput, staff.totp_recovery_hashes_json);
      if (recoveryCheck.valid) {
        staff.totp_recovery_hashes_json = recoveryCheck.nextHashesJson;
        authMethod = 'RECOVERY_CODE';
      }
    }

    if (!authMethod) {
      const ipFail = recordIpLoginFailure(clientIp, staff.username, nowMs);
      staff.failed_login_attempts = Number(staff.failed_login_attempts || 0) + 1;
      if (staff.failed_login_attempts >= STAFF_MAX_FAILED_ATTEMPTS) {
        staff.locked_until = new Date(nowMs + STAFF_LOCKOUT_MS).toISOString();
      }
      await store.persistStaffUserSecurityUpdate(staff);
      await store.logAudit(
        staff.username,
        staff.locked_until ? 'ADMIN_2FA_LOCKED' : 'ADMIN_2FA_FAILED',
        'User',
        String(staff.id),
        { failed_attempts: staff.failed_login_attempts },
        clientIp
      );
      if (ipFail.locked || staff.failed_login_attempts >= STAFF_MAX_FAILED_ATTEMPTS) {
        consumePending2faChallenge(pendingToken, SESSION_SECRET);
        res.status(429).json({
          error: 'Too many invalid verification codes. Account locked for 15 minutes.',
        });
        return;
      }
      res.status(401).json({ error: 'Invalid or already-used verification code.' });
      return;
    }

    consumePending2faChallenge(pendingToken, SESSION_SECRET);
    clearIpLoginFailures(clientIp, staff.username);
    staff.failed_login_attempts = 0;
    staff.locked_until = '';
    await store.persistStaffUserSecurityUpdate(staff);

    const session = getOrCreateSession(req, res);
    session.staffUserId = staff.id;
    saveSession(req, res, session);

    await store.logAudit(
      staff.username,
      'ADMIN_LOGIN_SUCCESS',
      'User',
      String(staff.id),
      `Role: ${staff.portal_role}; Constituency: ${staff.constituency_id || 'ALL'}; 2FA: ${authMethod}`,
      clientIp
    );

    res.json({
      success: true,
      user: buildSafeAuthUser(staff),
      redirect: staff.is_superuser
        ? '/control/?section=create-elections'
        : '/control/?section=candidates',
    });
  });

  app.post('/api/auth/staff/totp/setup/', async (req: Request, res: Response) => {
    await store.syncFromDatabase(true);
    const staff = getAuthenticatedStaffUser(req, res);
    if (!staff) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    if (staff.totp_enabled) {
      res.status(400).json({ error: 'Authenticator app 2FA is already enabled on this account.' });
      return;
    }

    const secret = generateTotpSecret();
    const otpauthUri = buildTotpOtpAuthUri(staff.username, secret);
    const qrDataUrl = await generateTotpQrDataUrl(otpauthUri);
    const setupId = createPendingTotpSetup(staff.id, secret);

    res.json({
      success: true,
      setup_id: setupId,
      qr_data_url: qrDataUrl,
      manual_key: secret,
      account_label: staff.username,
    });
  });

  app.post('/api/auth/staff/totp/enable/', async (req: Request, res: Response) => {
    await store.syncFromDatabase(true);
    const staff = getAuthenticatedStaffUser(req, res);
    if (!staff) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    if (staff.totp_enabled) {
      res.status(400).json({ error: 'Authenticator app 2FA is already enabled.' });
      return;
    }

    const setupId = String(req.body?.setup_id || '').trim();
    const code = String(req.body?.code || '').trim();
    const currentPassword = String(req.body?.current_password || '');

    if (!currentPassword || !verifyStaffLoginPassword(staff, currentPassword)) {
      res.status(403).json({ error: 'Current password is incorrect.' });
      return;
    }

    const pendingSecret = getPendingTotpSetup(setupId, staff.id);
    if (!pendingSecret) {
      res.status(400).json({ error: 'Authenticator setup expired. Start setup again.' });
      return;
    }

    const totpCheck = verifyTotpCode(pendingSecret, code, 0);
    if (!totpCheck.valid || typeof totpCheck.matchedStep !== 'number') {
      res.status(400).json({ error: 'Invalid 6-digit code from your authenticator app.' });
      return;
    }

    const recoveryCodes = generateRecoveryCodes(6);
    staff.totp_secret = encryptTotpSecret(pendingSecret);
    staff.totp_enabled = true;
    staff.totp_last_step = totpCheck.matchedStep;
    staff.totp_recovery_hashes_json = hashRecoveryCodesList(recoveryCodes);
    clearPendingTotpSetup(setupId);

    await store.persistStaffUserSecurityUpdate(staff);
    await store.logAudit(
      staff.username,
      'STAFF_2FA_ENABLED',
      'User',
      String(staff.id),
      { method: 'TOTP' },
      req.ip || '127.0.0.1'
    );

    res.json({
      success: true,
      recovery_codes: recoveryCodes,
      user: buildSafeAuthUser(staff),
    });
  });

  app.post('/api/auth/staff/totp/disable/', async (req: Request, res: Response) => {
    await store.syncFromDatabase(true);
    const staff = getAuthenticatedStaffUser(req, res);
    if (!staff) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    if (!staff.totp_enabled || !staff.totp_secret) {
      res.status(400).json({ error: 'Authenticator app 2FA is not enabled on this account.' });
      return;
    }

    const currentPassword = String(req.body?.current_password || '');
    const code = String(req.body?.code || '').trim();
    if (!currentPassword || !verifyStaffLoginPassword(staff, currentPassword)) {
      res.status(403).json({ error: 'Current password is incorrect.' });
      return;
    }

    const totpCheck = verifyTotpCode(staff.totp_secret, code, staff.totp_last_step);
    const recoveryCheck = !totpCheck.valid
      ? consumeRecoveryCode(code, staff.totp_recovery_hashes_json)
      : { valid: false, nextHashesJson: staff.totp_recovery_hashes_json };

    if (!totpCheck.valid && !recoveryCheck.valid) {
      res.status(400).json({ error: 'Enter a valid 6-digit authenticator code or recovery code.' });
      return;
    }

    staff.totp_enabled = false;
    staff.totp_secret = '';
    staff.totp_last_step = 0;
    staff.totp_recovery_hashes_json = '[]';
    await store.persistStaffUserSecurityUpdate(staff);
    await store.logAudit(
      staff.username,
      'STAFF_2FA_DISABLED',
      'User',
      String(staff.id),
      { method: 'TOTP' },
      req.ip || '127.0.0.1'
    );

    res.json({
      success: true,
      user: buildSafeAuthUser(staff),
    });
  });

  app.post('/api/auth/staff/change-password/', async (req: Request, res: Response) => {
    await store.syncFromDatabase(true);
    const staff = getAuthenticatedStaffUser(req, res);
    if (!staff) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    if (staff.is_superuser && process.env.DVS_SUPERUSER_PASSWORD) {
      res.status(400).json({
        error: 'Superuser password is managed by environment secret configuration.',
      });
      return;
    }

    const currentPassword = String(req.body?.current_password || '');
    const newPassword = String(req.body?.new_password || '');
    const confirmPassword = String(req.body?.confirm_password || '');

    if (!currentPassword || !verifyStaffLoginPassword(staff, currentPassword)) {
      res.status(403).json({ error: 'Current password is incorrect.' });
      return;
    }
    if (newPassword !== confirmPassword) {
      res.status(400).json({ error: 'New password and confirmation do not match.' });
      return;
    }
    if (constantTimeTextEqual(currentPassword, newPassword)) {
      res.status(400).json({ error: 'New password must differ from your current password.' });
      return;
    }
    const strengthError = validateStaffPasswordStrength(newPassword);
    if (strengthError) {
      res.status(400).json({ error: strengthError });
      return;
    }

    staff.password = hashStaffPassword(newPassword);
    staff.password_updated_at = new Date().toISOString();
    await store.persistStaffUserSecurityUpdate(staff);
    await store.logAudit(
      staff.username,
      'STAFF_PASSWORD_CHANGED',
      'User',
      String(staff.id),
      { updated_at: staff.password_updated_at },
      req.ip || '127.0.0.1'
    );

    res.json({
      success: true,
      user: buildSafeAuthUser(staff),
    });
  });

  const logoutHandler = (req: Request, res: Response) => {
    const session = getOrCreateSession(req, res);
    delete session.staffUserId;
    saveSession(req, res, session);
    if (req.headers.accept && req.headers.accept.includes('application/json')) {
      res.json({ success: true });
      return;
    }
    res.redirect('/');
  };
  app.post('/AdminLogout', logoutHandler);
  app.get('/AdminLogout', logoutHandler);

  // =========================================================================
  // 3. Public Elections Catalog & Detail APIs
  // =========================================================================
  const publicElectionsHandler = async (req: Request, res: Response) => {
    await store.syncFromDatabase(true);
    const now = new Date();
    const staff = getAuthenticatedStaffUser(req, res);
    const includeAllForSuperuser =
      Boolean(staff?.is_superuser) && req.query.include_all === 'true';

    const visibleElections = store.elections
      .filter((el) => {
        syncElectionStateInPlace(el, now);
        if (includeAllForSuperuser) return true;
        return isElectionPubliclyVisible(el, now);
      })
      .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());

    const summaries = visibleElections.map((el) => store.buildPublicElectionContext(el));
    res.json({ elections: summaries });
  };
  app.get('/api/public/elections/', publicElectionsHandler);
  app.get('/api/public/elections', publicElectionsHandler);

  const publicElectionDetailHandler = (req: Request, res: Response) => {
    const electionId = Number(req.params.election_id);
    const now = new Date();
    const election = store.getElectionByAnyId(electionId);
    if (!election) {
      res.status(404).json({ error: 'Election not found.' });
      return;
    }
    const staff = getAuthenticatedStaffUser(req, res);
    if (!isElectionPubliclyVisible(election, now) && !staff?.is_superuser) {
      res.status(404).json({ error: 'Election is not currently available.' });
      return;
    }
    res.json(store.buildPublicElectionContext(election));
  };
  app.get('/api/public/elections/:election_id/', publicElectionDetailHandler);
  app.get('/api/public/elections/:election_id', publicElectionDetailHandler);

  // =========================================================================
  // 4. Voter Lookup, Firebase OTP Authentication & Ballot Casting APIs
  // =========================================================================
  const voterLookupHandler = async (req: Request, res: Response) => {
    try {
      await store.syncFromDatabase(true);
      const rawId = String(req.body?.voter_id || '')
        .trim()
        .replace(/\D/g, '');
      if (rawId.length !== 12) {
        res.status(400).json({
          error: 'Enter a valid 12-digit Voter ID.',
          code: 'INVALID_VOTER_ID',
        });
        return;
      }

      const voter = store.voters.find((v) => v.aadhar_number === rawId);
      if (!voter) {
        res.status(404).json({
          error: 'Voter ID was not found in the voter registry.',
          code: 'VOTER_NOT_FOUND',
        });
        return;
      }
      if (voter.status !== 'ACTIVE') {
        res.status(403).json({
          error: 'This voter account is suspended.',
          code: 'VOTER_SUSPENDED',
          status: voter.status,
        });
        return;
      }
      if (voter.security_flagged) {
        res.status(403).json({
          error:
            voter.security_flag_reason ||
            'This voter record requires administrator review.',
          code: 'VOTER_FLAGGED',
        });
        return;
      }

      const now = new Date();
      const assignment = selectOldestUnvotedActiveElection(voter.id, now);
      const normalizedPhone = normalizePhoneToE164(voter.phone);

      if (!assignment.hasAnyActiveElection) {
        res.status(400).json({
          error: 'There are no open elections right now.',
          message: 'There are no open elections right now.',
          code: 'NO_ACTIVE_ELECTION',
          has_available_election: false,
          eligible_active_elections_remaining: 0,
        });
        return;
      }

      if (assignment.eligibleActiveCount === 0) {
        res.status(403).json({
          error: 'No open elections are available for your Voter ID.',
          message: 'No open elections are available for your Voter ID.',
          code: 'VOTER_NOT_ELIGIBLE',
          has_available_election: false,
          eligible_active_elections_remaining: 0,
        });
        return;
      }

      if (assignment.allActiveVoted || !assignment.assignedElection) {
        res.json({
          success: true,
          code: 'ALL_ELECTIONS_VOTED',
          has_available_election: false,
          voter_id: voter.aadhar_number,
          voter_id_masked: maskAadhar(voter.aadhar_number),
          voter_name: voter.name,
          phone: normalizedPhone || voter.phone,
          ...buildVoterGroupMetadata(voter),
          status: voter.status,
          has_voted: true,
          otp_required: false,
          eligible_active_elections_remaining: 0,
          message: 'You have already voted in all currently open elections.',
        });
        return;
      }

      if (!normalizedPhone) {
        res.status(400).json({
          error:
            'No registered phone number is on file for this Voter ID. Please contact an administrator.',
          code: 'PHONE_NOT_REGISTERED',
          has_available_election: false,
        });
        return;
      }

      res.json({
        success: true,
        code: 'ELECTION_AVAILABLE',
        has_available_election: true,
        voter_id: voter.aadhar_number,
        voter_id_masked: maskAadhar(voter.aadhar_number),
        voter_name: voter.name,
        phone: normalizedPhone,
        ...buildVoterGroupMetadata(voter),
        status: voter.status,
        has_voted: false,
        otp_required: true,
        eligible_active_elections_remaining: assignment.remainingUnvotedCount,
        election_preview: {
          election_id: assignment.assignedElection.election_id,
          title: assignment.assignedElection.title,
          election_type: assignment.assignedElection.election_type,
        },
      });
    } catch {
      res.status(400).json({
        error: 'Unable to check your Voter ID right now. Please try again.',
        code: 'INVALID_REQUEST',
      });
    }
  };
  app.post('/api/voter/lookup/', voterLookupHandler);
  app.post('/api/voter/lookup', voterLookupHandler);

  const voterAuthenticateHandler = async (req: Request, res: Response) => {
    try {
      await store.syncFromDatabase(true);
      const rawId = String(req.body?.voter_id || '')
        .trim()
        .replace(/\D/g, '');
      if (rawId.length !== 12) {
        res.status(400).json({
          error: 'Enter a valid 12-digit Voter ID.',
          code: 'INVALID_VOTER_ID',
        });
        return;
      }

      const firebaseIdToken = String(
        req.body?.firebase_id_token || req.body?.id_token || ''
      ).trim();
      if (!firebaseIdToken) {
        res.status(401).json({
          error: 'Please verify your phone number with an OTP first.',
          code: 'OTP_TOKEN_REQUIRED',
        });
        return;
      }

      let verifiedFirebase;
      try {
        verifiedFirebase = await verifyFirebasePhoneToken(firebaseIdToken);
      } catch (err: unknown) {
        const code = err instanceof Error ? err.message : 'INVALID_FIREBASE_TOKEN';
        if (code === 'PHONE_CLAIM_MISSING') {
          res.status(401).json({
            error: 'Could not confirm your phone number. Please try signing in again.',
            code: 'PHONE_CLAIM_MISSING',
          });
          return;
        }
        res.status(401).json({
          error: 'Your verification code expired or could not be verified. Please request a new OTP.',
          code: 'INVALID_FIREBASE_TOKEN',
        });
        return;
      }

      const voter = store.voters.find((v) => v.aadhar_number === rawId);
      if (!voter) {
        res.status(404).json({
          error: 'Voter ID was not found in the voter registry.',
          code: 'VOTER_NOT_FOUND',
        });
        return;
      }
      if (voter.status !== 'ACTIVE') {
        res.status(403).json({
          error: 'This voter account is currently suspended.',
          code: 'VOTER_SUSPENDED',
        });
        return;
      }
      if (voter.security_flagged) {
        res.status(403).json({
          error:
            voter.security_flag_reason ||
            'Your voter record requires administrator review.',
          code: 'VOTER_FLAGGED',
        });
        return;
      }

      const registeredPhoneE164 = normalizePhoneToE164(voter.phone);
      if (!registeredPhoneE164) {
        res.status(403).json({
          error:
            'No registered phone number is on file for this Voter ID. Please contact an administrator.',
          code: 'PHONE_NOT_REGISTERED',
        });
        return;
      }

      if (registeredPhoneE164 !== verifiedFirebase.phoneNumberE164) {
        res.status(403).json({
          error: 'This phone number does not match the registered voter record.',
          code: 'PHONE_MISMATCH',
        });
        return;
      }

      const now = new Date();
      if (!isFirebaseAuthTimeFresh(verifiedFirebase.authTimeSeconds, now.getTime())) {
        res.status(401).json({
          error: 'Your verification code has expired. Please request a new OTP.',
          code: 'OTP_REAUTH_REQUIRED',
        });
        return;
      }

      if (
        hasConsumedFirebaseOtp(
          verifiedFirebase.uid,
          verifiedFirebase.authTimeSeconds,
          now.getTime()
        )
      ) {
        res.status(401).json({
          error: 'This verification code was already used. Please request a new OTP.',
          code: 'OTP_REAUTH_REQUIRED',
        });
        return;
      }

      const assignment = selectOldestUnvotedActiveElection(voter.id, now);
      if (!assignment.hasAnyActiveElection) {
        res.status(400).json({
          error: 'There are no open elections right now.',
          message: 'There are no open elections right now.',
          code: 'NO_ACTIVE_ELECTION',
          has_available_election: false,
          eligible_active_elections_remaining: 0,
        });
        return;
      }
      if (assignment.eligibleActiveCount === 0) {
        res.status(403).json({
          error: 'No open elections are available for your Voter ID.',
          message: 'No open elections are available for your Voter ID.',
          code: 'VOTER_NOT_ELIGIBLE',
          has_available_election: false,
          eligible_active_elections_remaining: 0,
        });
        return;
      }
      if (assignment.allActiveVoted || !assignment.assignedElection) {
        res.json({
          success: true,
          code: 'ALL_ELECTIONS_VOTED',
          has_available_election: false,
          has_voted: true,
          voter_id: voter.aadhar_number,
          voter_name: voter.name,
          voter_id_masked: maskAadhar(voter.aadhar_number),
          phone: registeredPhoneE164,
          ...buildVoterGroupMetadata(voter),
          session_token: null,
          session_ttl_seconds: 0,
          session_expires_at: null,
          election_id: null,
          election_title: null,
          eligible_active_elections_remaining: 0,
          election: null,
          message: 'You have already voted in all currently open elections.',
        });
        return;
      }

      const assignedElection = assignment.assignedElection;
      const electionCandidates = store.candidates.filter(
        (c) => c.election_id === assignedElection.election_id && c.is_active
      );

      // Ensure election contract is deployed & ready before issuing direct-voting permit
      const previousContractAddress = assignedElection.contract_address;
      const ensuredContractAddress = await ensureElectionContractBootstrapped(
        assignedElection,
        electionCandidates
      );
      if (
        ensuredContractAddress &&
        ensuredContractAddress !== previousContractAddress
      ) {
        assignedElection.contract_address = ensuredContractAddress;
        assignedElection.deployment_status = 'DEPLOYED';
        assignedElection.updated_at = now.toISOString();
        await store.persistElectionUpdate(assignedElection);
      }

      const sessionJti = crypto.randomBytes(12).toString('hex');
      const expiresAtMs = now.getTime() + VOTER_SESSION_TTL_MS;
      const supportsDirectPermit = await contractSupportsDirectPermit(
        assignedElection.contract_address
      );

      let directBinding: VoterSessionDirectBinding | undefined;
      let directVotingPayload: Record<string, unknown> = {
        enabled: false,
      };

      if (supportsDirectPermit) {
        let leasedWallet;
        try {
          leasedWallet = leaseVoterWallet(sessionJti, expiresAtMs, now.getTime());
        } catch {
          res.status(503).json({
            error: 'All voting lanes are currently busy. Please try again in a moment.',
            code: 'VOTING_BUSY',
          });
          return;
        }

        const rawVoterHash = deriveVoterNullifier(
          assignedElection.election_id,
          voter.name,
          voter.aadhar_number
        );
        const voterHashHex = rawVoterHash.startsWith('0x')
          ? rawVoterHash
          : `0x${rawVoterHash}`;
        const rawBallotId = generateAnonymousBallotId();
        const ballotIdHex = rawBallotId.startsWith('0x')
          ? rawBallotId
          : `0x${rawBallotId}`;
        const permitDeadline = Math.floor(expiresAtMs / 1000) + 30;
        const permit = await signVotePermit({
          contractAddress: assignedElection.contract_address,
          chainId: DEFAULT_CHAIN_ID,
          voterWalletAddress: leasedWallet.address,
          voterHashHex,
          ballotIdHex,
          deadlineSeconds: permitDeadline,
        });

        directBinding = {
          walletIndex: leasedWallet.index,
          contractAddress: assignedElection.contract_address,
          voterHash: voterHashHex,
          ballotId: ballotIdHex,
          permitDeadline,
        };

        directVotingPayload = {
          enabled: true,
          chain_id: DEFAULT_CHAIN_ID,
          rpc_url: '/api/blockchain/rpc',
          confirm_url: '/api/voter/confirm-direct-cast/',
          contract_address: assignedElection.contract_address,
          signer_address: leasedWallet.address,
          signer_private_key: leasedWallet.privateKey,
          signer_account_index: leasedWallet.index,
          voter_hash: voterHashHex,
          ballot_id: ballotIdHex,
          permit_deadline: permitDeadline,
          permit_signature: permit.signature,
          function_signature: DIRECT_CAST_FUNCTION_SIGNATURE,
          abi: DIRECT_CAST_MINIMAL_ABI,
        };
      }

      const otpAuthKey = markFirebaseOtpConsumed(
        verifiedFirebase.uid,
        verifiedFirebase.authTimeSeconds,
        now.getTime()
      );

      const voterSession = createVoterSessionPayload(
        voter.id,
        assignedElection.election_id,
        now.getTime(),
        directBinding,
        sessionJti
      );
      const sessionToken = encodeVoterSessionToken(voterSession, SESSION_SECRET);
      const sessionExpiresAt = new Date(voterSession.expiresAtMs).toISOString();

      const session = getOrCreateSession(req, res);
      session.voterSession = voterSession;
      saveSession(req, res, session);
      res.setHeader('X-DVS-Voter-Session', sessionToken);

      await store.logAudit(
        voter.aadhar_number,
        'VOTER_OTP_AUTHENTICATED',
        'Election',
        String(assignedElection.election_id),
        {
          voter_id: voter.id,
          election_id: assignedElection.election_id,
          firebase_uid: verifiedFirebase.uid,
          firebase_auth_time: verifiedFirebase.authTimeSeconds,
          otp_auth_key: otpAuthKey,
          session_jti: voterSession.jti,
          session_expires_at: sessionExpiresAt,
          direct_voting_enabled: Boolean(directBinding),
          wallet_index: directBinding?.walletIndex ?? null,
        }
      );

      const electionContext = store.buildPublicElectionContext(
        assignedElection,
        voter.constituency_id
      );
      const supportsZkp = await contractSupportsZkpVoting(
        assignedElection.contract_address
      );
      const zkpVotingPayload = supportsZkp
        ? {
            enabled: true,
            protocol: 'groth16',
            curve: 'bn128',
            hash: 'poseidon',
            merkle_depth: ZKP_MERKLE_DEPTH,
            max_voters: ZKP_MAX_LEAVES,
            election_id: assignedElection.election_id,
            chain_id: DEFAULT_CHAIN_ID,
            contract_address: assignedElection.contract_address,
            register_commitment_url: '/api/voter/register-commitment/',
            submit_vote_url: '/api/zkp/submit-vote/',
            merkle_tree_url: `/api/zkp/elections/${assignedElection.election_id}/tree/`,
            wasm_url: '/zkp/vote.wasm',
            zkey_url: '/zkp/vote_final.zkey',
            verification_key_url: '/zkp/verification_key.json',
            public_signals_order: [
              'merkleRoot',
              'nullifierHash',
              'electionId',
              'candidateId',
            ],
            function_signature: ZKP_CAST_FUNCTION_SIGNATURE,
            abi: ZKP_CAST_MINIMAL_ABI,
          }
        : { enabled: false };

      res.json({
        success: true,
        code: 'ELECTION_AVAILABLE',
        has_available_election: true,
        has_voted: false,
        voter_id: voter.aadhar_number,
        voter_name: voter.name,
        voter_id_masked: maskAadhar(voter.aadhar_number),
        phone: registeredPhoneE164,
        ...buildVoterGroupMetadata(voter),
        session_token: sessionToken,
        session_ttl_seconds: VOTER_SESSION_TTL_SECONDS,
        session_expires_at: sessionExpiresAt,
        election_id: assignedElection.election_id,
        election_title: assignedElection.title,
        eligible_active_elections_remaining: assignment.remainingUnvotedCount,
        election: electionContext,
        direct_voting: directVotingPayload,
        zkp_voting: zkpVotingPayload,
      });
    } catch (err: unknown) {
      console.error('[DVS] Voter authenticate error:', err);
      res.status(400).json({
        error: 'Unable to complete sign-in right now. Please try again.',
        code: 'INVALID_REQUEST',
      });
    }
  };
  app.post('/api/voter/authenticate/', voterAuthenticateHandler);
  app.post('/api/voter/authenticate', voterAuthenticateHandler);

  const voterLogoutHandler = (req: Request, res: Response) => {
    const { voterSession } = resolveAuthenticatedVoterSession(req, res);
    if (voterSession?.jti) {
      releaseVoterWallet(voterSession.jti);
    }
    const session = getOrCreateSession(req, res);
    if (session.voterSession?.jti) {
      releaseVoterWallet(session.voterSession.jti);
    }
    delete session.voterSession;
    saveSession(req, res, session);
    res.json({ success: true });
  };
  app.post('/api/voter/logout/', voterLogoutHandler);
  app.post('/api/voter/logout', voterLogoutHandler);

  const voterCastHandler = async (req: Request, res: Response) => {
    try {
      await store.syncFromDatabase(true);
      const { voterSession, expired } = resolveAuthenticatedVoterSession(req, res);
      if (expired) {
        res.status(401).json({
          error: 'Your voting time expired. Please sign in again.',
          code: 'SESSION_EXPIRED',
        });
        return;
      }
      if (!voterSession) {
        res.status(401).json({
          error: 'Please sign in with your Voter ID and OTP before voting.',
          code: 'VOTER_AUTH_REQUIRED',
        });
        return;
      }

      const requestedElectionRaw = req.body?.election_id;
      if (
        requestedElectionRaw !== undefined &&
        requestedElectionRaw !== null &&
        String(requestedElectionRaw).trim() !== ''
      ) {
        const requestedElectionId = Number(requestedElectionRaw);
        if (requestedElectionId !== voterSession.electionId) {
          res.status(403).json({
            error: 'Please sign in again to vote in another election.',
            code: 'ELECTION_MISMATCH',
          });
          return;
        }
      }

      const electionId = voterSession.electionId;
      const candidateId = Number(req.body?.candidate_id);

      const now = new Date();
      const election = store.getElectionByAnyId(electionId);
      if (!election || !isElectionVotingOpen(election, now)) {
        res.status(400).json({
          error: 'Voting is not currently open for this election.',
          code: 'ELECTION_NOT_OPEN',
        });
        return;
      }

      const voter = store.voters.find(
        (v) => v.id === voterSession.voterId && v.status === 'ACTIVE'
      );
      if (!voter) {
        res.status(401).json({
          error: 'Voter record is no longer active.',
          code: 'VOTER_INACTIVE',
        });
        return;
      }

      const electionCandidates = store.candidates.filter(
        (c) => c.election_id === election.election_id && c.is_active
      );
      const voterEligibleCandidates = store.getCandidatesForVoter(
        election,
        voter.constituency_id
      );
      const candidate = voterEligibleCandidates.find(
        (c) => c.candidate_id_num === candidateId
      );
      if (!candidate) {
        res.status(400).json({
          error: 'Select a valid candidate from your constituency for this election.',
          code: 'INVALID_CANDIDATE',
        });
        return;
      }

      if (voter.security_flagged) {
        res.status(403).json({
          error:
            voter.security_flag_reason ||
            'This voter record requires administrator review.',
          code: 'VOTER_FLAGGED',
        });
        return;
      }

      const eligibility = store.voterEligibilities.find(
        (ve) =>
          ve.voter_id === voter.id &&
          ve.election_id === election.election_id &&
          ve.is_eligible
      );
      if (!eligibility) {
        res.status(403).json({
          error: 'Voter eligibility could not be confirmed.',
          code: 'VOTER_NOT_ELIGIBLE',
        });
        return;
      }
      if (eligibility.has_voted) {
        res.status(409).json({
          error: 'A ballot has already been recorded for this voter.',
          code: 'ALREADY_VOTED',
        });
        return;
      }

      const confirmedAt = now.toISOString();
      const votedDateOnly = confirmedAt.slice(0, 10);
      const voterHash = deriveVoterNullifier(
        election.election_id,
        voter.name,
        voter.aadhar_number
      );
      const ballotId = generateAnonymousBallotId();

      const previousContractAddress = election.contract_address;

      // Submit sequential participation + anonymous ballot transactions to EVoting smart contract
      const onchainResult = await castVoteOnChain(
        election,
        electionCandidates,
        candidate.candidate_id_num,
        voterHash,
        ballotId,
        !eligibility.has_voted
      );

      if (
        onchainResult.contractAddress &&
        onchainResult.contractAddress !== previousContractAddress
      ) {
        election.contract_address = onchainResult.contractAddress;
        election.deployment_status = 'DEPLOYED';
        election.updated_at = confirmedAt;
        await store.persistElectionUpdate(election);
      }

      const participationTxHash = onchainResult.participationTxHash;
      const participationBlockNumber = onchainResult.participationBlockNumber;
      const participationReceiptReference = `DVS-${election.election_id}-${participationBlockNumber}-${participationTxHash
        .slice(2, 10)
        .toUpperCase()}`;

      const ballotTxHash = onchainResult.ballotTxHash;
      const ballotBlockNumber = onchainResult.ballotBlockNumber;
      const ballotReceiptReference = `DVS-${election.election_id}-${ballotBlockNumber}-${ballotTxHash
        .slice(2, 10)
        .toUpperCase()}`;

      const newReceipt = {
        id: store.ballotReceipts.reduce((m, r) => Math.max(m, r.id), 0) + 1,
        voter_id: 0,
        election_id: election.election_id,
        candidate_id: candidate.candidate_id_num,
        voter_hash: ballotId,
        contract_address: onchainResult.contractAddress || election.contract_address,
        tx_hash: ballotTxHash,
        block_number: ballotBlockNumber,
        receipt_reference: ballotReceiptReference,
        confirmed_at: confirmedAt,
      };
      store.ballotReceipts.push(newReceipt);

      eligibility.has_voted = true;
      eligibility.voted_at = votedDateOnly;
      voter.has_voted = true;
      voter.voted_at = votedDateOnly;

      await store.persistBallotCast(newReceipt, eligibility, voter);
      releaseVoterWallet(voterSession.jti);

      res.json({
        success: true,
        election_id: election.election_id,
        receipt_reference: participationReceiptReference,
        tx_hash: participationTxHash,
        block_number: participationBlockNumber,
        confirmed_at: confirmedAt,
        election_title: election.title,
        session_expires_at: new Date(voterSession.expiresAtMs).toISOString(),
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : '';
      if (msg === 'ONCHAIN_ALREADY_VOTED') {
        res.status(409).json({
          error: 'A ballot has already been recorded for this voter.',
          code: 'ALREADY_VOTED',
        });
        return;
      }
      console.error('[DVS] Ballot cast error:', err);
      res.status(500).json({
        error: 'Ballot submission failed. Please try again.',
        code: 'CAST_FAILED',
      });
    }
  };
  app.post('/api/voter/cast/', voterCastHandler);
  app.post('/api/voter/cast', voterCastHandler);

  const voterBlockchainRpcHandler = async (req: Request, res: Response) => {
    const { voterSession, expired } = resolveAuthenticatedVoterSession(req, res);
    if (expired) {
      res.status(401).json({
        jsonrpc: '2.0',
        id: req.body?.id ?? null,
        error: {
          code: -32001,
          message: 'Your voting time expired. Please sign in again.',
        },
      });
      return;
    }
    if (!voterSession) {
      res.status(401).json({
        jsonrpc: '2.0',
        id: req.body?.id ?? null,
        error: {
          code: -32001,
          message: 'Please sign in with your Voter ID and OTP before voting.',
        },
      });
      return;
    }

    const leasedWallet = getVoterPoolAccountByIndex(voterSession.walletIndex);
    if (
      !leasedWallet ||
      !voterSession.contractAddress ||
      !voterSession.voterHash ||
      !voterSession.ballotId
    ) {
      res.status(403).json({
        jsonrpc: '2.0',
        id: req.body?.id ?? null,
        error: {
          code: -32000,
          message: 'Direct voting is not available for this session.',
        },
      });
      return;
    }

    const ctx = {
      expectedSignerAddress: leasedWallet.address,
      expectedContractAddress: voterSession.contractAddress,
      expectedVoterHashHex: voterSession.voterHash,
      expectedBallotIdHex: voterSession.ballotId,
    };

    if (Array.isArray(req.body)) {
      if (req.body.length === 0 || req.body.length > 10) {
        res.status(400).json({
          jsonrpc: '2.0',
          id: null,
          error: {
            code: -32600,
            message: 'Invalid batch request size.',
          },
        });
        return;
      }
      const results = [];
      for (const item of req.body) {
        const forwarded = await forwardFilteredVoterRpc(item, ctx);
        results.push(forwarded.body);
      }
      res.status(200).json(results);
      return;
    }

    const forwarded = await forwardFilteredVoterRpc(req.body || {}, ctx);
    res.status(forwarded.status).json(forwarded.body);
  };
  app.post('/api/blockchain/rpc/', voterBlockchainRpcHandler);
  app.post('/api/blockchain/rpc', voterBlockchainRpcHandler);

  const voterConfirmDirectCastHandler = async (req: Request, res: Response) => {
    try {
      await store.syncFromDatabase(true);
      const { voterSession, expired } = resolveAuthenticatedVoterSession(req, res);
      if (expired) {
        res.status(401).json({
          error: 'Your voting time expired. Please sign in again.',
          code: 'SESSION_EXPIRED',
        });
        return;
      }
      if (!voterSession) {
        res.status(401).json({
          error: 'Please sign in with your Voter ID and OTP before voting.',
          code: 'VOTER_AUTH_REQUIRED',
        });
        return;
      }

      const leasedWallet = getVoterPoolAccountByIndex(voterSession.walletIndex);
      if (
        !leasedWallet ||
        !voterSession.contractAddress ||
        !voterSession.voterHash ||
        !voterSession.ballotId
      ) {
        res.status(400).json({
          error: 'Direct voting is not available for this session.',
          code: 'DIRECT_VOTING_UNAVAILABLE',
        });
        return;
      }

      const txHash = String(req.body?.tx_hash || req.body?.transaction_hash || '').trim();
      if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
        res.status(400).json({
          error: 'A valid transaction reference is required to confirm your vote.',
          code: 'INVALID_TX_HASH',
        });
        return;
      }

      const election = store.getElectionByAnyId(voterSession.electionId);
      const now = new Date();
      if (!election || !isElectionVotingOpen(election, now)) {
        res.status(400).json({
          error: 'Voting is not currently open for this election.',
          code: 'ELECTION_NOT_OPEN',
        });
        return;
      }

      const voter = store.voters.find(
        (v) => v.id === voterSession.voterId && v.status === 'ACTIVE'
      );
      if (!voter) {
        res.status(401).json({
          error: 'Your voter account is no longer active.',
          code: 'VOTER_INACTIVE',
        });
        return;
      }
      if (voter.security_flagged) {
        res.status(403).json({
          error:
            voter.security_flag_reason ||
            'Your voter record requires administrator review.',
          code: 'VOTER_FLAGGED',
        });
        return;
      }

      const eligibility = store.voterEligibilities.find(
        (ve) =>
          ve.voter_id === voter.id &&
          ve.election_id === election.election_id &&
          ve.is_eligible
      );
      if (!eligibility) {
        res.status(403).json({
          error: 'Voter eligibility could not be confirmed.',
          code: 'VOTER_NOT_ELIGIBLE',
        });
        return;
      }
      if (eligibility.has_voted) {
        res.status(409).json({
          error: 'Your vote has already been recorded for this election.',
          code: 'ALREADY_VOTED',
        });
        return;
      }

      let verifiedTx;
      try {
        verifiedTx = await verifyDirectBallotTransaction({
          txHash,
          expectedContractAddress: voterSession.contractAddress,
          expectedSignerAddress: leasedWallet.address,
          expectedVoterHashHex: voterSession.voterHash,
          expectedBallotIdHex: voterSession.ballotId,
        });
      } catch (err: unknown) {
        const reason = err instanceof Error ? err.message : 'TX_VERIFY_FAILED';
        if (reason === 'TX_NOT_FOUND') {
          res.status(409).json({
            error: 'Your vote is still being confirmed. Please wait a moment and try again.',
            code: 'TX_PENDING',
          });
          return;
        }
        if (reason === 'TX_REVERTED') {
          res.status(400).json({
            error: 'Your vote could not be completed. Please try again.',
            code: 'TX_REVERTED',
          });
          return;
        }
        res.status(400).json({
          error: 'We could not verify your vote confirmation. Please try again.',
          code: 'TX_VERIFICATION_FAILED',
        });
        return;
      }

      const voterEligibleCandidates = store.getCandidatesForVoter(
        election,
        voter.constituency_id
      );
      const candidate = voterEligibleCandidates.find(
        (c) => c.candidate_id_num === verifiedTx.candidateId
      );
      if (!candidate) {
        res.status(400).json({
          error: 'Selected candidate is not valid for your constituency in this election.',
          code: 'INVALID_CANDIDATE',
        });
        return;
      }

      const confirmedAt = now.toISOString();
      const votedDateOnly = confirmedAt.slice(0, 10);
      const receiptReference = `DVS-${election.election_id}-${verifiedTx.blockNumber}-${verifiedTx.txHash
        .slice(2, 10)
        .toUpperCase()}`;

      const newReceipt = {
        id: store.ballotReceipts.reduce((m, r) => Math.max(m, r.id), 0) + 1,
        voter_id: 0,
        election_id: election.election_id,
        candidate_id: candidate.candidate_id_num,
        voter_hash: verifiedTx.ballotId,
        contract_address: verifiedTx.contractAddress,
        tx_hash: verifiedTx.txHash,
        block_number: verifiedTx.blockNumber,
        receipt_reference: receiptReference,
        confirmed_at: confirmedAt,
      };
      store.ballotReceipts.push(newReceipt);

      eligibility.has_voted = true;
      eligibility.voted_at = votedDateOnly;
      voter.has_voted = true;
      voter.voted_at = votedDateOnly;

      await store.persistBallotCast(newReceipt, eligibility, voter);
      releaseVoterWallet(voterSession.jti);

      const session = getOrCreateSession(req, res);
      delete session.voterSession;
      saveSession(req, res, session);

      await store.logAudit(
        voter.aadhar_number,
        'VOTER_DIRECT_BALLOT_CONFIRMED',
        'Election',
        String(election.election_id),
        {
          election_id: election.election_id,
          tx_hash: verifiedTx.txHash,
          block_number: verifiedTx.blockNumber,
          signer_address: verifiedTx.signerAddress,
          receipt_reference: receiptReference,
        }
      );

      res.json({
        success: true,
        direct_cast: true,
        election_id: election.election_id,
        election_title: election.title,
        receipt_reference: receiptReference,
        tx_hash: verifiedTx.txHash,
        block_number: verifiedTx.blockNumber,
        signer_address: verifiedTx.signerAddress,
        confirmed_at: confirmedAt,
      });
    } catch (err: unknown) {
      console.error('[DVS] Direct ballot confirm error:', err);
      res.status(500).json({
        error: 'Could not finalize your vote confirmation. Please try again.',
        code: 'DIRECT_CONFIRM_FAILED',
      });
    }
  };
  app.post('/api/voter/confirm-direct-cast/', voterConfirmDirectCastHandler);
  app.post('/api/voter/confirm-direct-cast', voterConfirmDirectCastHandler);

  // =========================================================================
  // 4b. Phase 3: Groth16 Zero-Knowledge Proof Registration & Anonymous Voting
  // =========================================================================
  const voterRegisterCommitmentHandler = async (req: Request, res: Response) => {
    try {
      await store.syncFromDatabase(true);
      const { voterSession, expired } = resolveAuthenticatedVoterSession(req, res);
      if (expired) {
        res.status(401).json({
          error: 'Your voting time expired. Please sign in again.',
          code: 'SESSION_EXPIRED',
        });
        return;
      }
      if (!voterSession) {
        res.status(401).json({
          error: 'Please sign in with your Voter ID and OTP first.',
          code: 'VOTER_AUTH_REQUIRED',
        });
        return;
      }

      const requestedElectionRaw = req.body?.election_id;
      if (
        requestedElectionRaw !== undefined &&
        requestedElectionRaw !== null &&
        String(requestedElectionRaw).trim() !== ''
      ) {
        if (Number(requestedElectionRaw) !== voterSession.electionId) {
          res.status(403).json({
            error: 'Please sign in again to vote in another election.',
            code: 'ELECTION_MISMATCH',
          });
          return;
        }
      }

      const now = new Date();
      const election = store.getElectionByAnyId(voterSession.electionId);
      if (!election || !isElectionVotingOpen(election, now)) {
        res.status(400).json({
          error: 'Voting is not currently open for this election.',
          code: 'ELECTION_NOT_OPEN',
        });
        return;
      }

      const voter = store.voters.find(
        (v) => v.id === voterSession.voterId && v.status === 'ACTIVE'
      );
      if (!voter) {
        res.status(401).json({
          error: 'Your voter account is no longer active.',
          code: 'VOTER_INACTIVE',
        });
        return;
      }
      if (voter.security_flagged) {
        res.status(403).json({
          error:
            voter.security_flag_reason ||
            'Your voter record requires administrator review.',
          code: 'VOTER_FLAGGED',
        });
        return;
      }

      const eligibility = store.voterEligibilities.find(
        (ve) =>
          ve.voter_id === voter.id &&
          ve.election_id === election.election_id &&
          ve.is_eligible
      );
      if (!eligibility) {
        res.status(403).json({
          error: 'Voter eligibility could not be confirmed.',
          code: 'VOTER_NOT_ELIGIBLE',
        });
        return;
      }
      if (eligibility.has_voted) {
        res.status(409).json({
          error: 'Your vote has already been recorded for this election.',
          code: 'ALREADY_VOTED',
        });
        return;
      }

      const rawCommitment =
        req.body?.identity_commitment ?? req.body?.commitment ?? '';
      const parsedCommitment = parseFieldElement(rawCommitment);
      if (parsedCommitment === null) {
        res.status(400).json({
          error: 'Could not prepare your private ballot. Please try again.',
          code: 'INVALID_COMMITMENT',
        });
        return;
      }
      const commitmentStr = parsedCommitment.toString();

      const existingCommitments = store.electionCommitments
        .filter((c) => c.election_id === election.election_id)
        .sort((a, b) => a.leaf_index - b.leaf_index);

      if (existingCommitments.length >= ZKP_MAX_LEAVES) {
        res.status(409).json({
          error: 'This election has reached its maximum voter capacity.',
          code: 'ELECTION_CAPACITY_REACHED',
        });
        return;
      }
      if (existingCommitments.some((c) => c.commitment === commitmentStr)) {
        res.status(409).json({
          error: 'This ballot pass was already issued. Please try again.',
          code: 'DUPLICATE_COMMITMENT',
        });
        return;
      }

      const leafIndex = existingCommitments.length;
      const orderedCommitments = [
        ...existingCommitments.map((c) => c.commitment),
        commitmentStr,
      ];
      const treeResult = await computeMerkleTreeAndProof(
        orderedCommitments,
        leafIndex
      );

      const electionCandidates = store.candidates.filter(
        (c) => c.election_id === election.election_id && c.is_active
      );
      const previousContractAddress = election.contract_address;
      const syncResult = await syncElectionMerkleRootOnChain(
        election,
        electionCandidates,
        treeResult.root,
        treeResult.leafCount
      );

      const nowIso = now.toISOString();
      const votedDateOnly = nowIso.slice(0, 10);

      if (
        syncResult.contractAddress &&
        syncResult.contractAddress !== previousContractAddress
      ) {
        election.contract_address = syncResult.contractAddress;
        election.deployment_status = 'DEPLOYED';
        election.updated_at = nowIso;
        await store.persistElectionUpdate(election);
      }

      const commitmentRecord = {
        id:
          store.electionCommitments.reduce((m, c) => Math.max(m, c.id), 0) + 1,
        election_id: election.election_id,
        leaf_index: leafIndex,
        commitment: commitmentStr,
        created_at: nowIso,
      };
      store.electionCommitments.push(commitmentRecord);

      // Mark voter eligibility consumed so each verified voter can claim at most 1 anonymous credential
      eligibility.has_voted = true;
      eligibility.voted_at = votedDateOnly;
      voter.has_voted = true;
      voter.voted_at = votedDateOnly;

      await store.persistCommitmentRegistration(
        commitmentRecord,
        eligibility,
        voter
      );

      // End authenticated voter session immediately: the next step (ballot submission) is fully anonymous
      releaseVoterWallet(voterSession.jti);
      const session = getOrCreateSession(req, res);
      delete session.voterSession;
      saveSession(req, res, session);

      await store.logAudit(
        voter.aadhar_number,
        'VOTER_ZKP_COMMITMENT_REGISTERED',
        'Election',
        String(election.election_id),
        {
          election_id: election.election_id,
          leaf_index: leafIndex,
          leaf_count: treeResult.leafCount,
          merkle_root: treeResult.root,
          root_tx_hash: syncResult.txHash,
        }
      );

      res.json({
        success: true,
        election_id: election.election_id,
        contract_address: syncResult.contractAddress,
        leaf_index: leafIndex,
        leaf_count: treeResult.leafCount,
        merkle_depth: ZKP_MERKLE_DEPTH,
        merkle_root: treeResult.root,
        path_elements: treeResult.proof?.pathElements || [],
        path_indices: treeResult.proof?.pathIndices || [],
        root_tx_hash: syncResult.txHash,
        submit_vote_url: '/api/zkp/submit-vote/',
      });
    } catch (err: unknown) {
      console.error('[DVS] Commitment registration error:', err);
      res.status(500).json({
        error: 'Could not prepare your private ballot right now. Please try again.',
        code: 'COMMITMENT_REGISTER_FAILED',
      });
    }
  };
  app.post('/api/voter/register-commitment/', voterRegisterCommitmentHandler);
  app.post('/api/voter/register-commitment', voterRegisterCommitmentHandler);

  const zkpElectionTreeHandler = async (req: Request, res: Response) => {
    try {
      await store.syncFromDatabase(true);
      const electionId = Number(req.params.election_id);
      const election = store.getElectionByAnyId(electionId);
      if (!election) {
        res.status(404).json({
          error: 'Election not found.',
          code: 'ELECTION_NOT_FOUND',
        });
        return;
      }

      const orderedCommitments = store.electionCommitments
        .filter((c) => c.election_id === election.election_id)
        .sort((a, b) => a.leaf_index - b.leaf_index)
        .map((c) => c.commitment);

      const leafIndexParam =
        req.query.leaf_index !== undefined &&
        String(req.query.leaf_index).trim() !== ''
          ? Number(req.query.leaf_index)
          : undefined;

      const treeResult = await computeMerkleTreeAndProof(
        orderedCommitments,
        Number.isInteger(leafIndexParam) ? leafIndexParam : undefined
      );

      res.json({
        election_id: election.election_id,
        contract_address: election.contract_address,
        merkle_depth: ZKP_MERKLE_DEPTH,
        max_voters: ZKP_MAX_LEAVES,
        leaf_count: treeResult.leafCount,
        merkle_root: treeResult.root,
        commitments: orderedCommitments,
        proof: treeResult.proof,
      });
    } catch (err: unknown) {
      console.error('[DVS] Election tree fetch error:', err);
      res.status(500).json({
        error: 'Could not load election details right now. Please try again.',
        code: 'TREE_LOAD_FAILED',
      });
    }
  };
  app.get('/api/zkp/elections/:election_id/tree/', zkpElectionTreeHandler);
  app.get('/api/zkp/elections/:election_id/tree', zkpElectionTreeHandler);

  // Completely unauthenticated & anonymous ZKP ballot submission endpoint
  const zkpSubmitVoteHandler = async (req: Request, res: Response) => {
    try {
      await store.syncFromDatabase(true);
      const electionId = Number(req.body?.election_id);
      const candidateId = Number(req.body?.candidate_id);

      const now = new Date();
      const election = store.getElectionByAnyId(electionId);
      if (!election || !isElectionVotingOpen(election, now)) {
        res.status(400).json({
          error: 'Voting is not currently open for this election.',
          code: 'ELECTION_NOT_OPEN',
        });
        return;
      }

      const electionCandidates = store.candidates.filter(
        (c) => c.election_id === election.election_id && c.is_active
      );
      const candidate = electionCandidates.find(
        (c) => c.candidate_id_num === candidateId
      );
      if (!candidate) {
        res.status(400).json({
          error: 'Please select a valid candidate for this election.',
          code: 'INVALID_CANDIDATE',
        });
        return;
      }

      const merkleRootField = parseFieldElement(req.body?.merkle_root);
      const nullifierField = parseFieldElement(req.body?.nullifier_hash);
      if (merkleRootField === null || nullifierField === null) {
        res.status(400).json({
          error: 'Your ballot details could not be verified. Please try again.',
          code: 'INVALID_BALLOT_DATA',
        });
        return;
      }

      const merkleRootStr = merkleRootField.toString();
      const nullifierStr = nullifierField.toString();
      const nullifierHex = `0x${nullifierField.toString(16).padStart(64, '0')}`;

      if (
        store.ballotReceipts.some(
          (r) =>
            r.election_id === election.election_id &&
            r.voter_hash.toLowerCase() === nullifierHex.toLowerCase()
        )
      ) {
        res.status(409).json({
          error: 'Your vote has already been recorded for this election.',
          code: 'ALREADY_VOTED',
        });
        return;
      }

      let normalizedProof;
      try {
        normalizedProof = normalizeProofForSolidity(
          (req.body?.proof || {}) as SnarkJsProofInput
        );
      } catch {
        res.status(400).json({
          error: 'Your ballot verification could not be read. Please try again.',
          code: 'INVALID_PROOF_FORMAT',
        });
        return;
      }

      const orderedCommitments = store.electionCommitments
        .filter((c) => c.election_id === election.election_id)
        .sort((a, b) => a.leaf_index - b.leaf_index)
        .map((c) => c.commitment);

      const currentTree = await computeMerkleTreeAndProof(orderedCommitments);
      const rootMatchesDb =
        currentTree.root === merkleRootStr ||
        (await isValidHistoricalMerkleRoot(orderedCommitments, merkleRootStr));

      if (!rootMatchesDb) {
        res.status(400).json({
          error: 'Your ballot verification is out of date. Please try again.',
          code: 'UNKNOWN_MERKLE_ROOT',
        });
        return;
      }

      const previousContractAddress = election.contract_address;
      const onchain = await submitZkpVoteOnChain(election, electionCandidates, {
        proof: normalizedProof,
        merkleRoot: merkleRootStr,
        nullifierHash: nullifierStr,
        candidateId: candidate.candidate_id_num,
        commitmentCount: orderedCommitments.length,
        merkleRootVerifiedInDb: rootMatchesDb,
        currentMerkleRoot: currentTree.root,
      });

      const confirmedAt = now.toISOString();
      if (
        onchain.contractAddress &&
        onchain.contractAddress !== previousContractAddress
      ) {
        election.contract_address = onchain.contractAddress;
        election.deployment_status = 'DEPLOYED';
        election.updated_at = confirmedAt;
        await store.persistElectionUpdate(election);
      }

      const receiptReference = `DVS-${election.election_id}-${onchain.blockNumber}-${onchain.txHash
        .slice(2, 10)
        .toUpperCase()}`;

      const newReceipt = {
        id: store.ballotReceipts.reduce((m, r) => Math.max(m, r.id), 0) + 1,
        voter_id: 0,
        election_id: election.election_id,
        candidate_id: candidate.candidate_id_num,
        voter_hash: nullifierHex,
        contract_address: onchain.contractAddress,
        tx_hash: onchain.txHash,
        block_number: onchain.blockNumber,
        receipt_reference: receiptReference,
        confirmed_at: confirmedAt,
      };
      store.ballotReceipts.push(newReceipt);
      await store.persistAnonymousBallotReceipt(newReceipt);

      await store.logAudit(
        'anonymous',
        'ZKP_BALLOT_TALLIED',
        'Election',
        String(election.election_id),
        {
          election_id: election.election_id,
          tx_hash: onchain.txHash,
          block_number: onchain.blockNumber,
          receipt_reference: receiptReference,
          relayer_address: onchain.relayerAddress,
        }
      );

      res.json({
        success: true,
        zkp_verified: true,
        election_id: election.election_id,
        election_title: election.title,
        receipt_reference: receiptReference,
        tx_hash: onchain.txHash,
        block_number: onchain.blockNumber,
        nullifier_hash: nullifierStr,
        confirmed_at: confirmedAt,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : '';
      if (msg === 'ZKP_NULLIFIER_USED') {
        res.status(409).json({
          error: 'Your vote has already been recorded for this election.',
          code: 'ALREADY_VOTED',
        });
        return;
      }
      if (msg === 'INVALID_ZKP_PROOF') {
        res.status(403).json({
          error: 'Your ballot could not be verified. Please try again.',
          code: 'INVALID_PROOF',
        });
        return;
      }
      if (msg === 'UNKNOWN_MERKLE_ROOT') {
        res.status(400).json({
          error: 'Your ballot verification is out of date. Please try again.',
          code: 'UNKNOWN_MERKLE_ROOT',
        });
        return;
      }
      console.error('[DVS] ZKP ballot submission error:', err);
      res.status(500).json({
        error: 'Could not submit your vote right now. Please try again.',
        code: 'ZKP_SUBMIT_FAILED',
      });
    }
  };
  app.post('/api/zkp/submit-vote/', zkpSubmitVoteHandler);
  app.post('/api/zkp/submit-vote', zkpSubmitVoteHandler);

  // =========================================================================
  // 5. Control Portal State & Batch Admin Endpoints (AdminScreen.html)
  // =========================================================================
  app.get('/api/control/portal-state/', async (req: Request, res: Response) => {
    await store.syncFromDatabase(true);
    const staff = getAuthenticatedStaffUser(req, res);
    if (!staff) {
      res.status(403).json({ error: 'Authentication required.' });
      return;
    }

    const votersList = store.voters.map((v) => {
      const c = store.getConstituencyByCode(v.constituency_id);
      const cohort = store.getCohortByCode(v.cohort_id);
      return {
        id: v.id,
        aadhar_number: v.aadhar_number,
        voter_id: v.aadhar_number,
        name: v.name,
        phone: v.phone,
        constituency_id: c ? c.constituency_id : v.constituency_id || '',
        constituency_name: c ? c.name : '',
        cohort_id: cohort ? cohort.cohort_id : v.cohort_id || '',
        cohort_name: cohort ? cohort.name : '',
        has_voted: v.has_voted,
        security_flagged: v.security_flagged,
      };
    });

    const officialsList = store.staffUsers
      .filter((u) => !u.is_superuser)
      .map((u) => {
        const c = store.getConstituencyByCode(u.constituency_id);
        return {
          id: u.id,
          official_id: u.username,
          name: u.name,
          constituency_id: c ? c.constituency_id : u.constituency_id || '',
          constituency_name: c ? c.name : '',
          totp_enabled: Boolean(u.totp_enabled),
        };
      });

    const constituenciesList = store.constituencies.map((c) => ({
      id: c.id,
      constituency_id: c.constituency_id,
      name: c.name,
      admin: c.admin,
    }));

    const cohortsList = store.cohorts.map((c) => ({
      id: c.id,
      cohort_id: c.cohort_id,
      name: c.name,
    }));

    const buildSubAdminElections = (rawConstituencyId: string) => {
      const code = String(rawConstituencyId || '')
        .trim()
        .toUpperCase();
      if (!code) return [];
      const constituencyVoterIds = new Set(
        store.voters
          .filter((v) => (v.constituency_id || '').toUpperCase() === code)
          .map((v) => v.id)
      );
      return store.elections
        .filter((el) => {
          syncElectionStateInPlace(el);
          if (el.election_type !== 'ELECTION') return false;
          return store.voterEligibilities.some(
            (ve) =>
              ve.election_id === el.election_id &&
              ve.is_eligible &&
              constituencyVoterIds.has(ve.voter_id)
          );
        })
        .sort((a, b) => b.election_id - a.election_id)
        .map((el) => {
          const pub = store.buildPublicElectionContext(el);
          const constituencyCandidates = pub.candidate_roster.filter(
            (c) => (c.constituency_id || '').toUpperCase() === code
          );
          const hasVotesCast =
            store.ballotReceipts.some((r) => r.election_id === el.election_id) ||
            store.electionCommitments.some((c) => c.election_id === el.election_id);
          return {
            election_id: el.election_id,
            title: el.title,
            description: el.description,
            election_type: el.election_type,
            status: el.status,
            status_label: pub.status_label,
            status_badge_class: pub.status_badge_class,
            start_datetime: el.start_datetime,
            end_datetime: el.end_datetime,
            can_modify_candidates:
              el.status !== 'CLOSED' && el.status !== 'FINALIZED' && !hasVotesCast,
            constituency_id: code,
            constituency_candidates: constituencyCandidates,
          };
        });
    };

    const subAdminElections = !staff.is_superuser
      ? buildSubAdminElections(staff.constituency_id)
      : [];

    res.json({
      registered_voters: votersList,
      registered_officials: officialsList,
      constituencies: constituenciesList,
      cohorts: cohortsList,
      subadmin_elections: subAdminElections,
    });
  });

  app.post('/api/control/subadmin/candidates/add/', async (req: Request, res: Response) => {
    await store.syncFromDatabase(true);
    const staff = getAuthenticatedStaffUser(req, res);
    if (!staff || staff.is_superuser) {
      res.status(403).json({
        error: 'Only assigned Constituency Sub-Admins can add constituency candidates.',
      });
      return;
    }

    const constituencyCode = String(staff.constituency_id || '')
      .trim()
      .toUpperCase();
    if (!constituencyCode) {
      res.status(403).json({
        error: 'Your account does not have an assigned Constituency ID.',
      });
      return;
    }

    const electionId = Number(req.body?.election_id);
    const candidateName = String(req.body?.name || req.body?.candidate_name || '').trim();
    const candidateParty = String(req.body?.party || req.body?.candidate_party || '').trim();
    const symbolImageUrl = String(req.body?.symbol_image_url || '').trim();

    if (!electionId) {
      res.status(400).json({ error: 'Select an election first.' });
      return;
    }
    if (!candidateName) {
      res.status(400).json({ error: 'Candidate name is required.' });
      return;
    }
    if (candidateName.length > 150) {
      res.status(400).json({ error: 'Candidate name cannot exceed 150 characters.' });
      return;
    }
    if (!candidateParty) {
      res.status(400).json({ error: 'Party name is required.' });
      return;
    }
    if (candidateParty.length > 100) {
      res.status(400).json({ error: 'Party name cannot exceed 100 characters.' });
      return;
    }

    const election = store.getElectionByAnyId(electionId);
    if (!election) {
      res.status(404).json({ error: 'Election not found.' });
      return;
    }
    if (election.election_type !== 'ELECTION') {
      res.status(403).json({
        error: 'Sub-Admins can only add candidates for Election-type ballots.',
      });
      return;
    }
    if (election.status === 'CLOSED' || election.status === 'FINALIZED') {
      res.status(400).json({
        error: 'Cannot add candidates to a completed election.',
      });
      return;
    }

    const constituencyVoterIds = new Set(
      store.voters
        .filter((v) => (v.constituency_id || '').toUpperCase() === constituencyCode)
        .map((v) => v.id)
    );
    const includesConstituency = store.voterEligibilities.some(
      (ve) =>
        ve.election_id === election.election_id &&
        ve.is_eligible &&
        constituencyVoterIds.has(ve.voter_id)
    );
    if (!includesConstituency) {
      res.status(403).json({
        error: `Election #${election.election_id} does not include constituency '${constituencyCode}'.`,
      });
      return;
    }

    const existingForElection = store.candidates.filter(
      (c) => c.election_id === election.election_id && c.is_active
    );
    const duplicateInConstituency = existingForElection.some(
      (c) =>
        (c.constituency_id || '').toUpperCase() === constituencyCode &&
        c.name.toLowerCase() === candidateName.toLowerCase()
    );
    if (duplicateInConstituency) {
      res.status(409).json({
        error: `Candidate '${candidateName}' is already added for constituency '${constituencyCode}'.`,
      });
      return;
    }

    const nextCandNum =
      existingForElection.reduce((m, c) => Math.max(m, c.candidate_id_num), 0) + 1;
    const [defaultSym] = resolveCandidateSymbolPath(candidateParty);
    const newCand = {
      id: store.candidates.reduce((m, c) => Math.max(m, c.id), 0) + 1,
      election_id: election.election_id,
      candidate_id_num: nextCandNum,
      name: candidateName,
      symbol: candidateParty,
      description: candidateParty,
      constituency_id: constituencyCode,
      display_order: nextCandNum,
      symbol_image_url: symbolImageUrl || defaultSym,
      is_active: true,
      is_synced_on_chain: true,
    };

    store.candidates.push(newCand);
    await store.persistCandidateInsert(newCand);

    try {
      const allActiveCands = store.candidates.filter(
        (c) => c.election_id === election.election_id && c.is_active
      );
      const updatedAddr = await ensureElectionContractBootstrapped(
        election,
        allActiveCands
      );
      if (updatedAddr && updatedAddr !== election.contract_address) {
        election.contract_address = updatedAddr;
        election.deployment_status = 'DEPLOYED';
        election.updated_at = new Date().toISOString();
        await store.persistElectionUpdate(election);
      }
    } catch (err) {
      console.error('On-chain candidate sync warning:', err);
    }

    await store.logAudit(
      staff.username,
      'SUBADMIN_CANDIDATE_ADDED',
      'Candidate',
      String(newCand.id),
      {
        election_id: election.election_id,
        constituency_id: constituencyCode,
        candidate_id_num: newCand.candidate_id_num,
        name: newCand.name,
        party: newCand.symbol,
      }
    );

    const pub = store.buildPublicElectionContext(election);
    res.json({
      success: true,
      election_id: election.election_id,
      constituency_id: constituencyCode,
      constituency_candidates: pub.candidate_roster.filter(
        (c) => (c.constituency_id || '').toUpperCase() === constituencyCode
      ),
    });
  });

  app.post(
    '/api/control/subadmin/candidates/:candidate_db_id/delete/',
    async (req: Request, res: Response) => {
      await store.syncFromDatabase(true);
      const staff = getAuthenticatedStaffUser(req, res);
      if (!staff || staff.is_superuser) {
        res.status(403).json({
          error: 'Only assigned Constituency Sub-Admins can remove constituency candidates.',
        });
        return;
      }

      const constituencyCode = String(staff.constituency_id || '')
        .trim()
        .toUpperCase();
      const candDbId = Number(req.params.candidate_db_id);
      const targetCand = store.candidates.find((c) => c.id === candDbId);
      if (!targetCand) {
        res.status(404).json({ error: 'Candidate not found.' });
        return;
      }
      if ((targetCand.constituency_id || '').toUpperCase() !== constituencyCode) {
        res.status(403).json({
          error: 'You can only remove candidates from your assigned constituency.',
        });
        return;
      }

      const election = store.getElectionByAnyId(targetCand.election_id);
      if (!election || election.election_type !== 'ELECTION') {
        res.status(403).json({ error: 'Cannot modify candidates for this election.' });
        return;
      }
      const hasVotesCast =
        store.ballotReceipts.some((r) => r.election_id === election.election_id) ||
        store.electionCommitments.some((c) => c.election_id === election.election_id);
      if (hasVotesCast || election.status === 'CLOSED' || election.status === 'FINALIZED') {
        res.status(400).json({
          error: 'Candidates cannot be removed after voting has started or completed.',
        });
        return;
      }

      store.candidates = store.candidates.filter((c) => c.id !== candDbId);
      await store.persistCandidateDelete(candDbId);

      await store.logAudit(
        staff.username,
        'SUBADMIN_CANDIDATE_DELETED',
        'Candidate',
        String(candDbId),
        {
          election_id: election.election_id,
          constituency_id: constituencyCode,
          name: targetCand.name,
        }
      );

      const pub = store.buildPublicElectionContext(election);
      res.json({
        success: true,
        election_id: election.election_id,
        constituency_id: constituencyCode,
        constituency_candidates: pub.candidate_roster.filter(
          (c) => (c.constituency_id || '').toUpperCase() === constituencyCode
        ),
      });
    }
  );

  app.post('/api/control/voters/batch/', async (_req: Request, res: Response) => {
    res.status(403).json({
      error:
        'Voter registration from the UI is disabled. All voters are stored directly in the database.',
    });
  });

  app.post('/api/control/officials/batch/', async (req: Request, res: Response) => {
    await store.syncFromDatabase(true);
    const staff = getAuthenticatedStaffUser(req, res);
    if (!staff || !staff.is_superuser) {
      res.status(403).json({ error: 'Superuser permission required.' });
      return;
    }

    const rawInput = String(req.body.officials_input || '');
    const lines = rawInput.split(/\r?\n/);
    let registeredCount = 0;
    const rejectedRecords: Array<{
      line_number: number;
      official_id: string;
      reason: string;
    }> = [];

    for (let idx = 0; idx < lines.length; idx++) {
      const rawLine = lines[idx];
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      const lineNum = idx + 1;
      const parts = trimmed.split(',').map((s) => s.trim());
      if (parts.length < 4) {
        rejectedRecords.push({
          line_number: lineNum,
          official_id: parts[0] || '',
          reason:
            'Expected format: OfficialID, Name, Password, ConstituencyID (e.g. 12BLY)',
        });
        continue;
      }
      const [officialId, name, password, rawConstituencyId = ''] = parts;
      const constituencyCode = rawConstituencyId.trim().toUpperCase();
      if (!officialId || !name || !password || !constituencyCode) {
        rejectedRecords.push({
          line_number: lineNum,
          official_id: officialId,
          reason: 'Official ID, Name, Password, and Constituency ID are required.',
        });
        continue;
      }
      const strengthErr = validateStaffPasswordStrength(password);
      if (strengthErr) {
        rejectedRecords.push({
          line_number: lineNum,
          official_id: officialId,
          reason: strengthErr,
        });
        continue;
      }
      if (
        store.staffUsers.some(
          (u) => u.username.toLowerCase() === officialId.toLowerCase()
        )
      ) {
        rejectedRecords.push({
          line_number: lineNum,
          official_id: officialId,
          reason: 'Official ID is already registered.',
        });
        continue;
      }
      if (!CONSTITUENCY_ID_REGEX.test(constituencyCode)) {
        rejectedRecords.push({
          line_number: lineNum,
          official_id: officialId,
          reason:
            'Constituency ID must be 2 digits followed by 3 letters (e.g. 12BLY).',
        });
        continue;
      }
      const matchedConstituency = store.getConstituencyByCode(constituencyCode);
      if (!matchedConstituency) {
        const validCodes = store.constituencies.map((c) => c.constituency_id).join(', ');
        rejectedRecords.push({
          line_number: lineNum,
          official_id: officialId,
          reason: `Constituency ID '${constituencyCode}' was not found. Available: ${validCodes}.`,
        });
        continue;
      }
      const existingAssignee = store.staffUsers.find(
        (u) =>
          !u.is_superuser &&
          (u.constituency_id || '').toUpperCase() === constituencyCode
      );
      if (existingAssignee || (matchedConstituency.admin && matchedConstituency.admin.trim() !== '')) {
        const assignedTo = existingAssignee?.username || matchedConstituency.admin;
        rejectedRecords.push({
          line_number: lineNum,
          official_id: officialId,
          reason: `Constituency '${constituencyCode}' is already assigned to official '${assignedTo}'.`,
        });
        continue;
      }

      const nowIso = new Date().toISOString();
      const newStaff: StaffUserModel = {
        id: store.staffUsers.reduce((m, u) => Math.max(m, u.id), 1) + 1,
        username: officialId,
        name,
        password: hashStaffPassword(password),
        constituency_id: constituencyCode,
        is_superuser: false,
        is_staff: true,
        portal_role: 'ELECTION_ADMIN' as const,
        groups: ['Election Administrator'],
        totp_enabled: false,
        totp_secret: '',
        totp_last_step: 0,
        totp_recovery_hashes_json: '[]',
        failed_login_attempts: 0,
        locked_until: '',
        password_updated_at: nowIso,
        created_at: nowIso,
      };
      matchedConstituency.admin = officialId;
      store.staffUsers.unshift(newStaff);
      await store.persistStaffUserInsert(newStaff);
      registeredCount += 1;
    }

    store.logAudit(staff.username, 'OFFICIALS_BATCH_REGISTERED', 'User', 'batch', {
      registered_count: registeredCount,
      rejected_count: rejectedRecords.length,
    });

    res.json({
      registered_count: registeredCount,
      rejected_count: rejectedRecords.length,
      rejected_records: rejectedRecords,
      registered_officials: store.staffUsers
        .filter((u) => !u.is_superuser)
        .map((u) => {
          const c = store.getConstituencyByCode(u.constituency_id);
          return {
            id: u.id,
            official_id: u.username,
            name: u.name,
            constituency_id: c ? c.constituency_id : u.constituency_id || '',
            constituency_name: c ? c.name : '',
            totp_enabled: Boolean(u.totp_enabled),
          };
        }),
      constituencies: store.constituencies.map((c) => ({
        id: c.id,
        constituency_id: c.constituency_id,
        name: c.name,
        admin: c.admin,
      })),
    });
  });

  const officialDeleteHandler = async (req: Request, res: Response) => {
    await store.syncFromDatabase(true);
    const staff = getAuthenticatedStaffUser(req, res);
    if (!staff || !staff.is_superuser) {
      res.status(403).json({ error: 'Superuser permission required.' });
      return;
    }

    const userId = Number(req.params.user_id);
    const target = store.staffUsers.find((u) => u.id === userId);
    if (!target) {
      res.status(404).json({ error: 'Official account not found.' });
      return;
    }
    if (target.is_superuser || target.id === staff.id) {
      res
        .status(403)
        .json({ error: 'Superuser accounts cannot be deleted through this interface.' });
      return;
    }

    const clearedConstituencyId = target.constituency_id || '';
    for (const c of store.constituencies) {
      if (
        (clearedConstituencyId && c.constituency_id.toUpperCase() === clearedConstituencyId.toUpperCase()) ||
        (c.admin && c.admin.toLowerCase() === target.username.toLowerCase())
      ) {
        c.admin = '';
      }
    }

    store.staffUsers = store.staffUsers.filter((u) => u.id !== userId);
    await store.persistStaffUserDelete(userId, clearedConstituencyId);
    store.logAudit(staff.username, 'OFFICIAL_ACCOUNT_DELETED', 'User', String(userId), {
      official_id: target.username,
      name: target.name,
      constituency_id: clearedConstituencyId,
    });

    res.json({
      success: true,
      registered_officials: store.staffUsers
        .filter((u) => !u.is_superuser)
        .map((u) => {
          const c = store.getConstituencyByCode(u.constituency_id);
          return {
            id: u.id,
            official_id: u.username,
            name: u.name,
            constituency_id: c ? c.constituency_id : u.constituency_id || '',
            constituency_name: c ? c.name : '',
            totp_enabled: Boolean(u.totp_enabled),
          };
        }),
      constituencies: store.constituencies.map((c) => ({
        id: c.id,
        constituency_id: c.constituency_id,
        name: c.name,
        admin: c.admin,
      })),
    });
  };
  app.post('/control/officials/:user_id/delete/', officialDeleteHandler);
  app.post('/control/officials/:user_id/delete', officialDeleteHandler);

  app.post('/api/control/officials/:user_id/reset-2fa/', async (req: Request, res: Response) => {
    await store.syncFromDatabase(true);
    const staff = getAuthenticatedStaffUser(req, res);
    if (!staff || !staff.is_superuser) {
      res.status(403).json({ error: 'Superuser permission required.' });
      return;
    }

    const userId = Number(req.params.user_id);
    const target = store.staffUsers.find((u) => u.id === userId);
    if (!target || target.is_superuser) {
      res.status(404).json({ error: 'Official account not found.' });
      return;
    }

    target.totp_enabled = false;
    target.totp_secret = '';
    target.totp_last_step = 0;
    target.totp_recovery_hashes_json = '[]';
    target.failed_login_attempts = 0;
    target.locked_until = '';
    await store.persistStaffUserSecurityUpdate(target);
    await store.logAudit(
      staff.username,
      'OFFICIAL_2FA_RESET',
      'User',
      String(userId),
      { official_id: target.username },
      req.ip || '127.0.0.1'
    );

    res.json({
      success: true,
      registered_officials: store.staffUsers
        .filter((u) => !u.is_superuser)
        .map((u) => {
          const c = store.getConstituencyByCode(u.constituency_id);
          return {
            id: u.id,
            official_id: u.username,
            name: u.name,
            constituency_id: c ? c.constituency_id : u.constituency_id || '',
            constituency_name: c ? c.name : '',
            totp_enabled: Boolean(u.totp_enabled),
          };
        }),
    });
  });

  let wizardCreateQueue: Promise<void> = Promise.resolve();

  app.post('/api/control/elections/wizard-create/', async (req: Request, res: Response) => {
    const runTask = async () => {
      await store.syncFromDatabase(true);
      const staff = getAuthenticatedStaffUser(req, res);
      if (!staff || !staff.is_superuser) {
        res.status(403).json({ error: 'Superuser permission required.' });
        return;
      }

      const {
        details,
        candidates = [],
        includedVoterIds = [],
        includedConstituencyIds = [],
        includedCohortIds = [],
      } = req.body;
      if (!details || !details.title || !details.start_datetime_input || !details.end_datetime_input) {
        res.status(400).json({ error: 'Election details and voting schedule are required.' });
        return;
      }

      const nextElectionId =
        store.elections.reduce((m, e) => Math.max(m, e.election_id), 2026) + 1;
      const now = new Date();
      const startDt = new Date(details.start_datetime_input);
      const endDt = new Date(details.end_datetime_input);

      if (Number.isNaN(startDt.getTime()) || Number.isNaN(endDt.getTime()) || endDt <= startDt) {
        res.status(400).json({
          error: 'Voting end date and time must be after the start date and time.',
        });
        return;
      }

      const initialStatus = now >= startDt && now < endDt ? 'ACTIVE' : now >= endDt ? 'CLOSED' : 'SCHEDULED';

      const newElection = {
        id: store.elections.reduce((m, e) => Math.max(m, e.id), 0) + 1,
        election_id: nextElectionId,
        title: String(details.title).trim(),
        description: String(details.description || '').trim(),
        election_type: details.election_type || 'ELECTION',
        commencement_mode: 'SCHEDULED' as const,
        immediate_duration_hours: null,
        status: initialStatus as 'ACTIVE' | 'CLOSED' | 'SCHEDULED',
        deployment_status: 'DEPLOYED' as const,
        result_publication_policy: 'HIDDEN_UNTIL_CLOSE' as const,
        start_datetime: startDt.toISOString(),
        end_datetime: endDt.toISOString(),
        finalized_at: null,
        reconciled_at: null,
        created_at: now.toISOString(),
        updated_at: now.toISOString(),
        contract_address: '',
        chain_id: DEFAULT_CHAIN_ID,
        candidates_locked_on_chain: true,
        voting_window_locked_on_chain: true,
        results_verified: false,
        results_published: initialStatus === 'CLOSED',
      };

      const isStandardElectionType =
        (details.election_type || 'ELECTION') === 'ELECTION';
      const effectiveWizardCandidates = isStandardElectionType ? [] : candidates;

      if (!isStandardElectionType && effectiveWizardCandidates.length === 0) {
        res.status(400).json({
          error: 'Add at least one candidate or option before creating a Poll, Referendum, or Corporate vote.',
        });
        return;
      }

      const createdCandidates = [];
      for (let idx = 0; idx < effectiveWizardCandidates.length; idx++) {
        const cand: { name: string; party: string; symbol_image_url?: string } =
          effectiveWizardCandidates[idx];
        const [defaultSym] = resolveCandidateSymbolPath(cand.party);
        const newCand = {
          id: store.candidates.reduce((m, c) => Math.max(m, c.id), 0) + idx + 1,
          election_id: nextElectionId,
          candidate_id_num: idx + 1,
          name: cand.name,
          symbol: cand.party,
          description: cand.party,
          constituency_id: '',
          display_order: idx + 1,
          symbol_image_url: cand.symbol_image_url || defaultSym,
          is_active: true,
          is_synced_on_chain: true,
        };
        createdCandidates.push(newCand);
      }

      const resolvedGroups = new Set<string>();
      const resolvedAadhars = new Set<string>();

      if (isStandardElectionType) {
        for (const rawConst of includedConstituencyIds) {
          const code = String(rawConst || '')
            .trim()
            .toUpperCase();
          if (CONSTITUENCY_ID_REGEX.test(code)) {
            resolvedGroups.add(code);
          }
        }
        for (const rawItem of includedVoterIds) {
          const token = String(rawItem || '')
            .trim()
            .toUpperCase();
          if (!token) continue;
          if (CONSTITUENCY_ID_REGEX.test(token)) {
            resolvedGroups.add(token);
          } else if (resolvedGroups.size === 0 && /^\d{12}$/.test(token)) {
            const voterObj = store.voters.find((v) => v.aadhar_number === token);
            if (voterObj?.constituency_id) {
              resolvedAadhars.add(token);
            }
          }
        }
        for (const code of resolvedGroups) {
          store.voters
            .filter((v) => (v.constituency_id || '').toUpperCase() === code)
            .forEach((v) => resolvedAadhars.add(v.aadhar_number));
        }
      } else {
        const cohortInputs =
          Array.isArray(includedCohortIds) && includedCohortIds.length > 0
            ? includedCohortIds
            : includedConstituencyIds;
        for (const rawCohort of cohortInputs) {
          const code = String(rawCohort || '')
            .trim()
            .toUpperCase();
          if (COHORT_ID_REGEX.test(code)) {
            resolvedGroups.add(code);
          }
        }
        for (const rawItem of includedVoterIds) {
          const token = String(rawItem || '')
            .trim()
            .toUpperCase();
          if (!token) continue;
          if (/^\d{12}$/.test(token)) {
            const voterObj = store.voters.find((v) => v.aadhar_number === token);
            if (voterObj?.cohort_id || voterObj?.constituency_id) {
              resolvedAadhars.add(token);
            }
          } else if (COHORT_ID_REGEX.test(token)) {
            resolvedGroups.add(token);
          }
        }
        for (const code of resolvedGroups) {
          store.voters
            .filter((v) => (v.cohort_id || '').toUpperCase() === code)
            .forEach((v) => resolvedAadhars.add(v.aadhar_number));
        }
      }

      if (resolvedAadhars.size === 0) {
        res.status(400).json({
          error: isStandardElectionType
            ? 'No eligible voters found for the included constituencies.'
            : 'No eligible voters found for the included cohorts.',
        });
        return;
      }

      try {
        const deployed = await deployAndBootstrapElectionOnChain(
          newElection,
          createdCandidates
        );
        newElection.contract_address = deployed.contractAddress;
        newElection.chain_id = deployed.chainId;
      } catch (err) {
        console.error('On-chain deployment warning during wizard-create:', err);
      }

      const inserted = await store.persistElectionInsert(newElection);
      if (!inserted) {
        res.status(409).json({
          error: `Election #${nextElectionId} could not be saved due to a concurrent creation conflict. Please refresh and try again.`,
        });
        return;
      }
      store.elections.unshift(newElection);

      for (const newCand of createdCandidates) {
        if (
          !store.candidates.some(
            (c) =>
              c.election_id === newCand.election_id &&
              c.candidate_id_num === newCand.candidate_id_num
          )
        ) {
          store.candidates.push(newCand);
          await store.persistCandidateInsert(newCand);
        }
      }

      for (const aadhar of resolvedAadhars) {
        const v = store.voters.find((item) => item.aadhar_number === aadhar);
        if (
          v &&
          !store.voterEligibilities.some(
            (ve) => ve.election_id === nextElectionId && ve.voter_id === v.id
          )
        ) {
          const newElig = {
            id: store.voterEligibilities.reduce((m, ve) => Math.max(m, ve.id), 0) + 1,
            election_id: nextElectionId,
            voter_id: v.id,
            is_eligible: true,
            has_voted: false,
            voted_at: null,
          };
          store.voterEligibilities.push(newElig);
          await store.persistVoterEligibilityInsert(newElig);
        }
      }

      store.logAudit(
        staff.username,
        'ELECTION_CREATED_FROM_WIZARD',
        'Election',
        String(newElection.id),
        {
          election_id: nextElectionId,
          title: newElection.title,
          contract_address: newElection.contract_address,
        }
      );

      res.status(201).json({
        success: true,
        electionId: nextElectionId,
        election: store.buildPublicElectionContext(newElection),
      });
    };

    const nextInQueue = wizardCreateQueue.then(runTask, runTask);
    wizardCreateQueue = nextInQueue.catch(() => {});
    await nextInQueue;
  });

  // =========================================================================
  // 6. Module 3, 4, 5, 6, 7 Control APIs (from EVotingApp/urls.py, no scheduler)
  // =========================================================================
  app.post('/api/control/elections/create/', async (req: Request, res: Response) => {
    const staff = getAuthenticatedStaffUser(req, res);
    if (!staff || !staff.is_superuser) {
      res.status(403).json({ error: 'Super Admin role required.' });
      return;
    }
    const title = String(req.body.title || '').trim();
    if (!title) {
      res.status(400).json({ error: 'Election title is required.' });
      return;
    }
    const maxId = store.elections.reduce((m, e) => Math.max(m, e.election_id), 2025);
    const electionIdNum = req.body.election_id ? Number(req.body.election_id) : maxId + 1;
    if (store.elections.some((e) => e.election_id === electionIdNum)) {
      res.status(400).json({ error: `Election #${electionIdNum} already exists.` });
      return;
    }
    const now = new Date().toISOString();
    const created = {
      id: store.elections.reduce((m, e) => Math.max(m, e.id), 0) + 1,
      election_id: electionIdNum,
      title: title.slice(0, 200),
      description: String(req.body.description || '').trim(),
      election_type: (req.body.election_type || 'ELECTION') as 'ELECTION',
      commencement_mode: (req.body.commencement_mode || 'SCHEDULED') as 'SCHEDULED',
      immediate_duration_hours: req.body.immediate_duration_hours
        ? Number(req.body.immediate_duration_hours)
        : null,
      status: 'DRAFT' as const,
      deployment_status: 'NOT_DEPLOYED' as const,
      result_publication_policy: (req.body.result_publication_policy ||
        'HIDDEN_UNTIL_CLOSE') as 'HIDDEN_UNTIL_CLOSE',
      start_datetime: req.body.start_datetime || null,
      end_datetime: req.body.end_datetime || null,
      finalized_at: null,
      reconciled_at: null,
      created_at: now,
      updated_at: now,
      contract_address: '',
      chain_id: DEFAULT_CHAIN_ID,
      candidates_locked_on_chain: false,
      voting_window_locked_on_chain: false,
      results_verified: false,
      results_published: false,
    };
    const inserted = await store.persistElectionInsert(created);
    if (!inserted) {
      res.status(409).json({ error: `Election #${electionIdNum} could not be saved.` });
      return;
    }
    store.elections.unshift(created);
    res.status(201).json({ success: true, election: created });
  });

  app.post(
    '/api/control/elections/:election_id/update/',
    async (req: Request, res: Response) => {
      const election = store.getElectionByAnyId(Number(req.params.election_id));
      if (!election) {
        res.status(404).json({ error: 'Election not found.' });
        return;
      }
      if (election.status === 'FINALIZED') {
        res.status(400).json({ error: 'Cannot modify metadata of a finalized election.' });
        return;
      }
      if (req.body.title !== undefined) {
        const cleanTitle = String(req.body.title).trim();
        if (!cleanTitle) {
          res.status(400).json({ error: 'Election title cannot be empty.' });
          return;
        }
        election.title = cleanTitle.slice(0, 200);
      }
      if (req.body.description !== undefined) {
        election.description = String(req.body.description).trim();
      }
      election.updated_at = new Date().toISOString();
      await store.persistElectionUpdate(election);
      res.json({ success: true, election });
    }
  );

  app.get('/api/control/staff/', (req: Request, res: Response) => {
    const staff = getAuthenticatedStaffUser(req, res);
    if (!staff) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    res.json({
      staff: store.staffUsers.map((u) => ({
        id: u.id,
        username: u.username,
        is_superuser: u.is_superuser,
        portal_role: u.portal_role,
        groups: u.groups,
        totp_enabled: Boolean(u.totp_enabled),
      })),
      assignments: store.assignments,
    });
  });

  app.get(
    '/api/control/elections/:election_id/audit/',
    async (req: Request, res: Response) => {
      const election = store.getElectionByAnyId(Number(req.params.election_id));
      if (!election) {
        res.status(404).json({ error: 'Election not found.' });
        return;
      }
      const summary = store.buildPublicElectionContext(election);
      const inspection = await inspectAndReconcileOnChain(
        election,
        store.candidates,
        store.ballotReceipts
      );
      res.json({
        election: summary,
        onchain_inspection: {
          connected: inspection.connected,
          chain_id: inspection.chainId,
          contract_address: inspection.contractAddress,
          total_votes: inspection.onchainTotalVotes,
        },
        audit_logs: store.auditLogs.slice(0, 25),
      });
    }
  );

  app.post(
    '/api/control/elections/:election_id/deploy/',
    async (req: Request, res: Response) => {
      const election = store.getElectionByAnyId(Number(req.params.election_id));
      if (!election) {
        res.status(404).json({ error: 'Election not found.' });
        return;
      }
      const electionCands = store.candidates.filter(
        (c) => c.election_id === election.election_id && c.is_active
      );

      let address = String(req.body.contract_address || '').trim();
      if (!address) {
        const deployed = await deployAndBootstrapElectionOnChain(
          election,
          electionCands
        );
        address = deployed.contractAddress;
      }

      election.contract_address = address;
      election.deployment_status = 'DEPLOYED';
      election.updated_at = new Date().toISOString();
      await store.persistElectionUpdate(election);
      res.json({
        success: true,
        contract_address: address,
        chain_id: election.chain_id,
        deployment_status: election.deployment_status,
        candidates_synced: electionCands.length,
      });
    }
  );

  app.post(
    '/api/control/elections/:election_id/window/',
    async (req: Request, res: Response) => {
      const election = store.getElectionByAnyId(Number(req.params.election_id));
      if (!election) {
        res.status(404).json({ error: 'Election not found.' });
        return;
      }
      const mode = req.body.commencement_mode || election.commencement_mode;
      if (mode === 'IMMEDIATE') {
        const hours = Number(req.body.immediate_duration_hours || 1);
        const startDt = new Date();
        const endDt = new Date(startDt.getTime() + hours * 3600 * 1000);
        election.commencement_mode = 'IMMEDIATE';
        election.immediate_duration_hours = hours;
        election.start_datetime = startDt.toISOString();
        election.end_datetime = endDt.toISOString();
      } else {
        election.commencement_mode = 'SCHEDULED';
        if (req.body.start_datetime) election.start_datetime = req.body.start_datetime;
        if (req.body.end_datetime) election.end_datetime = req.body.end_datetime;
      }
      election.voting_window_locked_on_chain = true;
      election.updated_at = new Date().toISOString();
      await store.persistElectionUpdate(election);
      res.json({
        success: true,
        commencement_mode: election.commencement_mode,
        immediate_duration_hours: election.immediate_duration_hours,
        start_datetime: election.start_datetime,
        end_datetime: election.end_datetime,
        status: election.status,
      });
    }
  );

  app.post(
    '/api/control/elections/:election_id/activate/',
    async (req: Request, res: Response) => {
      const election = store.getElectionByAnyId(Number(req.params.election_id));
      if (!election) {
        res.status(404).json({ error: 'Election not found.' });
        return;
      }
      election.status = 'ACTIVE';
      election.updated_at = new Date().toISOString();
      await store.persistElectionUpdate(election);
      res.json({
        success: true,
        status: election.status,
        start_datetime: election.start_datetime,
        end_datetime: election.end_datetime,
        message: 'Election opened.',
      });
    }
  );

  app.post(
    '/api/control/elections/:election_id/close/',
    async (req: Request, res: Response) => {
      const election = store.getElectionByAnyId(Number(req.params.election_id));
      if (!election) {
        res.status(404).json({ error: 'Election not found.' });
        return;
      }
      await closeElectionOnChain(election);
      election.status = 'CLOSED';
      election.results_published = true;
      election.updated_at = new Date().toISOString();
      await store.persistElectionUpdate(election);
      res.json({
        success: true,
        status: election.status,
      });
    }
  );

  app.post(
    '/api/control/elections/:election_id/reconcile/',
    async (req: Request, res: Response) => {
      const election = store.getElectionByAnyId(Number(req.params.election_id));
      if (!election) {
        res.status(404).json({ error: 'Election not found.' });
        return;
      }
      const inspection = await inspectAndReconcileOnChain(
        election,
        store.candidates,
        store.ballotReceipts
      );
      const receiptsCount = store.ballotReceipts.filter(
        (r) => r.election_id === election.election_id
      ).length;

      election.results_verified = inspection.discrepancies.length === 0;
      election.reconciled_at = new Date().toISOString();
      await store.persistElectionUpdate(election);
      res.json({
        success: true,
        reconciliation: {
          verified: election.results_verified,
          onchain_total_votes: inspection.onchainTotalVotes,
          db_confirmed_permits: receiptsCount,
          candidate_checks: inspection.candidateChecks,
          discrepancies: inspection.discrepancies,
          reconciled_at: election.reconciled_at,
        },
      });
    }
  );

  app.post(
    '/api/control/elections/:election_id/publish/',
    async (req: Request, res: Response) => {
      const election = store.getElectionByAnyId(Number(req.params.election_id));
      if (!election) {
        res.status(404).json({ error: 'Election not found.' });
        return;
      }
      const publish = req.body.publish !== undefined ? Boolean(req.body.publish) : true;
      if (publish && election.status !== 'CLOSED' && election.status !== 'FINALIZED') {
        res
          .status(400)
          .json({ error: 'Results can only be published after the election closes.' });
        return;
      }
      election.results_published = publish;
      await store.persistElectionUpdate(election);
      res.json({
        success: true,
        results_published: election.results_published,
        result_publication_policy: election.result_publication_policy,
      });
    }
  );

  app.post(
    '/api/control/elections/:election_id/finalize/',
    async (req: Request, res: Response) => {
      const election = store.getElectionByAnyId(Number(req.params.election_id));
      if (!election) {
        res.status(404).json({ error: 'Election not found.' });
        return;
      }
      if (election.status !== 'CLOSED') {
        res
          .status(400)
          .json({ error: 'Close the election before finalizing results.' });
        return;
      }
      election.status = 'FINALIZED';
      election.finalized_at = new Date().toISOString();
      election.results_published = true;
      await store.persistElectionUpdate(election);
      res.json({
        success: true,
        status: election.status,
        finalized_at: election.finalized_at,
      });
    }
  );

  app.all('/api/control/blockchain/sync/', (_req: Request, res: Response) => {
    const election = store.elections[0];
    res.json({
      success: true,
      connected: true,
      web3_rpc_url: DEFAULT_RPC_URL,
      metamask_rpc_url: 'http://127.0.0.1:8545',
      chain_id: DEFAULT_CHAIN_ID,
      accounts_available: 10,
      contract_address: election ? election.contract_address : '',
      deployment_status: election ? election.deployment_status : 'NOT_DEPLOYED',
    });
  });

  app.all(
    '/api/control/elections/:election_id/candidates/',
    async (req: Request, res: Response) => {
      const election = store.getElectionByAnyId(Number(req.params.election_id));
      if (!election) {
        res.status(404).json({ error: 'Election not found.' });
        return;
      }
      if (req.method === 'GET') {
        const list = store.candidates
          .filter((c) => c.election_id === election.election_id)
          .map((c) => ({
            id: c.id,
            candidate_id: c.candidate_id_num,
            name: c.name,
            symbol: c.symbol,
            description: c.description,
            display_order: c.display_order,
            is_active: c.is_active,
            is_synced_on_chain: c.is_synced_on_chain,
            symbol_image_url: resolvePublicCandidateSymbolUrl(c),
          }));
        res.json({
          candidates: list,
          active_count: list.filter((i) => i.is_active).length,
          candidates_locked_on_chain: election.candidates_locked_on_chain,
        });
        return;
      }

      const candidateId = Number(req.body.candidate_id);
      const name = String(req.body.name || '').trim();
      const symbol = String(req.body.symbol || '').trim();
      const description = String(req.body.description || '').trim();
      if (!candidateId || !name || !symbol) {
        res
          .status(400)
          .json({ error: 'Ballot number, candidate name, and symbol are required.' });
        return;
      }
      const [symUrl] = resolveCandidateSymbolPath(symbol);
      const created = {
        id: store.candidates.reduce((m, c) => Math.max(m, c.id), 0) + 1,
        election_id: election.election_id,
        candidate_id_num: candidateId,
        name,
        symbol,
        description,
        display_order: candidateId,
        symbol_image_url: symUrl,
        is_active: true,
        is_synced_on_chain: false,
      };
      store.candidates.push(created);
      await store.persistCandidateInsert(created);
      res.status(201).json({
        success: true,
        candidate: {
          id: created.id,
          candidate_id: created.candidate_id_num,
          name: created.name,
          symbol: created.symbol,
          description: created.description,
          display_order: created.display_order,
          is_active: created.is_active,
          is_synced_on_chain: created.is_synced_on_chain,
          symbol_image_url: resolvePublicCandidateSymbolUrl(created),
        },
      });
    }
  );

  app.post(
    '/api/control/elections/:election_id/candidates/lock/',
    async (req: Request, res: Response) => {
      const election = store.getElectionByAnyId(Number(req.params.election_id));
      if (!election) {
        res.status(404).json({ error: 'Election not found.' });
        return;
      }
      election.candidates_locked_on_chain = true;
      store.candidates
        .filter((c) => c.election_id === election.election_id && c.is_active)
        .forEach((c) => {
          c.is_synced_on_chain = true;
        });
      await store.persistElectionUpdate(election);
      await store.persistCandidatesLockForElection(election.election_id);
      res.json({
        success: true,
        candidates_locked_on_chain: true,
        voting_window_locked_on_chain: election.voting_window_locked_on_chain,
      });
    }
  );

  app.get(
    '/api/control/elections/:election_id/voters/',
    (req: Request, res: Response) => {
      const election = store.getElectionByAnyId(Number(req.params.election_id));
      if (!election) {
        res.status(404).json({ error: 'Election not found.' });
        return;
      }
      const eligRows = store.voterEligibilities.filter(
        (ve) => ve.election_id === election.election_id
      );
      const records = eligRows.map((ve) => {
        const voter = store.voters.find((v) => v.id === ve.voter_id);
        return {
          voter_id: ve.voter_id,
          name: voter?.name || '',
          aadhar_masked: maskAadhar(voter?.aadhar_number || ''),
          is_eligible: ve.is_eligible,
          has_voted: ve.has_voted,
          voted_at: ve.voted_at,
        };
      });
      res.json({
        election_id: election.election_id,
        total_records: records.length,
        eligible_count: records.filter((r) => r.is_eligible).length,
        voted_count: records.filter((r) => r.has_voted).length,
        voters: records,
      });
    }
  );

  app.get('/api/identity/providers/', (_req: Request, res: Response) => {
    res.json({
      providers: [
        {
          provider_id: 'local_database',
          name: 'DVS Electoral Roll Registry',
          type: 'AUTHORITATIVE_LOCAL',
          is_simulated: false,
        },
      ],
    });
  });

  // =========================================================================
  // 7. Vite Dev Middleware / Production Static Asset Mounting
  // =========================================================================
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`[DVS Express] Server listening on http://0.0.0.0:${PORT}`);
    void (async () => {
      try {
        await store.ensureLoaded();
        await ensureLocalBlockchainReady(store.elections, store.candidates);
        for (const el of store.elections) {
          await store.persistElectionUpdate(el);
          const orderedCommitments = store.electionCommitments
            .filter((c) => c.election_id === el.election_id)
            .sort((a, b) => a.leaf_index - b.leaf_index)
            .map((c) => c.commitment);
          if (
            orderedCommitments.length > 0 &&
            (el.status === 'ACTIVE' || el.deployment_status === 'DEPLOYED')
          ) {
            const cands = store.candidates.filter(
              (c) => c.election_id === el.election_id && c.is_active
            );
            const tree = await computeMerkleTreeAndProof(orderedCommitments);
            await syncElectionMerkleRootOnChain(
              el,
              cands,
              tree.root,
              tree.leafCount
            );
          }
        }
      } catch (err) {
        console.error('[DVS Express] Background initialization error:', err);
      }
    })();
  });
}

startServer();
