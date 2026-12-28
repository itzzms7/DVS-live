import crypto from 'crypto';
import { initializeApp, getApps } from 'firebase-admin/app';
import { getAuth, type DecodedIdToken } from 'firebase-admin/auth';
import { store, isElectionVotingOpen, type ElectionModel } from './store.ts';

export const VOTER_SESSION_TTL_SECONDS = 120;
export const VOTER_SESSION_TTL_MS = VOTER_SESSION_TTL_SECONDS * 1000;
export const OTP_AUTH_MAX_AGE_SECONDS = 180;
export const OTP_REPLAY_RETENTION_MS = 2 * 60 * 60 * 1000;
export const OTP_FIREBASE_PROJECT_ID =
  process.env.FIREBASE_OTP_PROJECT_ID || process.env.FIREBASE_PROJECT_ID || '';

const OTP_FIREBASE_APP_NAME = 'dvs-otp-auth-app';
const otpFirebaseApp =
  getApps().find((app) => app.name === OTP_FIREBASE_APP_NAME) ||
  initializeApp(
    OTP_FIREBASE_PROJECT_ID ? { projectId: OTP_FIREBASE_PROJECT_ID } : undefined,
    OTP_FIREBASE_APP_NAME
  );

const adminAuth = getAuth(otpFirebaseApp);

// Bounded in-memory cache of consumed Firebase (uid:auth_time) keys; backed by persisted audit logs across restarts.
const consumedOtpAuthKeys = new Map<string, number>();

export interface VoterSessionDirectBinding {
  walletIndex: number;
  contractAddress: string;
  voterHash: string;
  ballotId: string;
  permitDeadline: number;
}

export interface VoterSessionPayload {
  voterId: number;
  electionId: number;
  issuedAtMs: number;
  expiresAtMs: number;
  jti: string;
  walletIndex?: number;
  contractAddress?: string;
  voterHash?: string;
  ballotId?: string;
  permitDeadline?: number;
}

export interface VerifiedFirebasePhoneResult {
  uid: string;
  phoneNumberE164: string;
  authTimeSeconds: number;
  otpAuthKey: string;
  decoded: DecodedIdToken;
}

export interface ElectionAssignmentResult {
  hasAnyActiveElection: boolean;
  eligibleActiveCount: number;
  remainingUnvotedCount: number;
  allActiveVoted: boolean;
  assignedElection: ElectionModel | null;
}

export function normalizePhoneToE164(
  rawPhone: string | null | undefined,
  defaultCountryCode = '+91'
): string | null {
  const trimmed = String(rawPhone || '').trim();
  if (!trimmed) return null;

  const cleaned = trimmed.replace(/[\s\-().]/g, '');
  if (/^\+[1-9]\d{7,14}$/.test(cleaned)) {
    return cleaned;
  }

  if (/^00[1-9]\d{7,14}$/.test(cleaned)) {
    return `+${cleaned.slice(2)}`;
  }

  const digitsOnly = cleaned.replace(/\D/g, '');
  if (digitsOnly.length === 10) {
    return `${defaultCountryCode}${digitsOnly}`;
  }
  if (digitsOnly.length === 11 && digitsOnly.startsWith('0')) {
    return `${defaultCountryCode}${digitsOnly.slice(1)}`;
  }
  if (digitsOnly.length === 12 && digitsOnly.startsWith('91')) {
    return `+${digitsOnly}`;
  }

  return null;
}

export function buildOtpAuthKey(uid: string, authTimeSeconds: number): string {
  return `${uid}:${authTimeSeconds}`;
}

export function isFirebaseAuthTimeFresh(
  authTimeSeconds: number,
  nowMs = Date.now(),
  maxAgeSeconds = OTP_AUTH_MAX_AGE_SECONDS
): boolean {
  if (!Number.isFinite(authTimeSeconds) || authTimeSeconds <= 0) {
    return false;
  }
  const nowSeconds = Math.floor(nowMs / 1000);
  const ageSeconds = nowSeconds - authTimeSeconds;
  // Allow up to 60s of minor clock skew ahead, reject tokens older than maxAgeSeconds.
  return ageSeconds >= -60 && ageSeconds <= maxAgeSeconds;
}

function pruneConsumedOtpKeys(nowMs = Date.now()): void {
  const cutoff = nowMs - OTP_REPLAY_RETENTION_MS;
  for (const [key, recordedAtMs] of consumedOtpAuthKeys.entries()) {
    if (recordedAtMs < cutoff) {
      consumedOtpAuthKeys.delete(key);
    }
  }
}

export function hasConsumedFirebaseOtp(
  uid: string,
  authTimeSeconds: number,
  nowMs = Date.now()
): boolean {
  pruneConsumedOtpKeys(nowMs);
  const key = buildOtpAuthKey(uid, authTimeSeconds);
  if (consumedOtpAuthKeys.has(key)) {
    return true;
  }

  // Also inspect persisted VOTER_OTP_AUTHENTICATED audit logs so replay protection survives cold starts.
  for (const log of store.auditLogs) {
    if (log.action !== 'VOTER_OTP_AUTHENTICATED' || !log.details) continue;
    try {
      const parsed = JSON.parse(log.details) as {
        otp_auth_key?: string;
        firebase_uid?: string;
        firebase_auth_time?: number;
      };
      if (
        parsed.otp_auth_key === key ||
        (parsed.firebase_uid === uid &&
          Number(parsed.firebase_auth_time) === authTimeSeconds)
      ) {
        consumedOtpAuthKeys.set(key, nowMs);
        return true;
      }
    } catch {
      // Ignore non-JSON audit detail rows
    }
  }

  return false;
}

export function markFirebaseOtpConsumed(
  uid: string,
  authTimeSeconds: number,
  nowMs = Date.now()
): string {
  pruneConsumedOtpKeys(nowMs);
  const key = buildOtpAuthKey(uid, authTimeSeconds);
  consumedOtpAuthKeys.set(key, nowMs);
  return key;
}

export async function verifyFirebasePhoneToken(
  idToken: string
): Promise<VerifiedFirebasePhoneResult> {
  const trimmed = String(idToken || '').trim();
  if (!trimmed) {
    throw new Error('OTP_TOKEN_REQUIRED');
  }

  let decoded: DecodedIdToken;
  try {
    decoded = await adminAuth.verifyIdToken(trimmed);
  } catch {
    throw new Error('INVALID_FIREBASE_TOKEN');
  }

  const provider = decoded.firebase?.sign_in_provider;
  if (provider && provider !== 'phone') {
    throw new Error('INVALID_FIREBASE_TOKEN');
  }

  const normalizedPhone = normalizePhoneToE164(decoded.phone_number);
  if (!normalizedPhone) {
    throw new Error('PHONE_CLAIM_MISSING');
  }

  const authTimeSeconds = Number(decoded.auth_time || 0);
  if (!Number.isFinite(authTimeSeconds) || authTimeSeconds <= 0) {
    throw new Error('INVALID_FIREBASE_TOKEN');
  }

  return {
    uid: decoded.uid,
    phoneNumberE164: normalizedPhone,
    authTimeSeconds,
    otpAuthKey: buildOtpAuthKey(decoded.uid, authTimeSeconds),
    decoded,
  };
}

function signVoterPayload(payloadB64: string, secret: string): string {
  return crypto
    .createHmac('sha256', `${secret}:voter-session-v1`)
    .update(payloadB64)
    .digest('base64url');
}

export function createVoterSessionPayload(
  voterId: number,
  electionId: number,
  nowMs = Date.now(),
  directBinding?: VoterSessionDirectBinding,
  jti = crypto.randomBytes(12).toString('hex')
): VoterSessionPayload {
  return {
    voterId,
    electionId,
    issuedAtMs: nowMs,
    expiresAtMs: nowMs + VOTER_SESSION_TTL_MS,
    jti,
    ...(directBinding
      ? {
          walletIndex: directBinding.walletIndex,
          contractAddress: directBinding.contractAddress,
          voterHash: directBinding.voterHash,
          ballotId: directBinding.ballotId,
          permitDeadline: directBinding.permitDeadline,
        }
      : {}),
  };
}

export function encodeVoterSessionToken(
  payload: VoterSessionPayload,
  secret: string
): string {
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = signVoterPayload(payloadB64, secret);
  return `${payloadB64}.${sig}`;
}

export function decodeVoterSessionToken(
  token: string | undefined,
  secret: string
): { payload: VoterSessionPayload | null; expired: boolean } {
  if (!token) return { payload: null, expired: false };
  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0) return { payload: null, expired: false };

  const payloadB64 = token.slice(0, dotIdx);
  const sig = token.slice(dotIdx + 1);
  if (!payloadB64 || !sig) return { payload: null, expired: false };

  const expectedSig = signVoterPayload(payloadB64, secret);
  const sigBuf = Buffer.from(sig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expectedBuf.length) {
    return { payload: null, expired: false };
  }
  if (!crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return { payload: null, expired: false };
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(payloadB64, 'base64url').toString('utf8')
    ) as Partial<VoterSessionPayload>;
    if (
      typeof parsed.voterId !== 'number' ||
      typeof parsed.electionId !== 'number' ||
      typeof parsed.issuedAtMs !== 'number' ||
      typeof parsed.expiresAtMs !== 'number' ||
      typeof parsed.jti !== 'string'
    ) {
      return { payload: null, expired: false };
    }
    if (Date.now() > parsed.expiresAtMs) {
      return { payload: null, expired: true };
    }
    return { payload: parsed as VoterSessionPayload, expired: false };
  } catch {
    return { payload: null, expired: false };
  }
}

export function isVoterSessionValid(
  voterSession: VoterSessionPayload | undefined,
  nowMs = Date.now()
): voterSession is VoterSessionPayload {
  return Boolean(
    voterSession &&
      typeof voterSession.voterId === 'number' &&
      typeof voterSession.electionId === 'number' &&
      typeof voterSession.expiresAtMs === 'number' &&
      nowMs <= voterSession.expiresAtMs
  );
}

function getElectionOrderTimestamp(election: ElectionModel): number {
  const startMs = election.start_datetime
    ? new Date(election.start_datetime).getTime()
    : Number.NaN;
  if (!Number.isNaN(startMs)) return startMs;
  const createdMs = new Date(election.created_at).getTime();
  return Number.isNaN(createdMs) ? 0 : createdMs;
}

export function selectOldestUnvotedActiveElection(
  voterId: number,
  now: Date = new Date()
): ElectionAssignmentResult {
  const voter = store.voters.find((v) => v.id === voterId);
  const voterConstituencyId = voter?.constituency_id || '';
  const activeElections = store.elections.filter((el) => isElectionVotingOpen(el, now));
  const hasAnyActiveElection = activeElections.length > 0;

  const eligibleActive: Array<{
    election: ElectionModel;
    hasVoted: boolean;
  }> = [];

  for (const el of activeElections) {
    const elig = store.voterEligibilities.find(
      (ve) =>
        ve.voter_id === voterId &&
        ve.election_id === el.election_id &&
        ve.is_eligible
    );
    if (!elig) continue;

    // For constituency-based elections, ensure candidates have been registered for this voter's constituency
    const candidatesForVoter = store.getCandidatesForVoter(el, voterConstituencyId);
    if (candidatesForVoter.length === 0) continue;

    eligibleActive.push({ election: el, hasVoted: Boolean(elig.has_voted) });
  }

  const unvotedActive = eligibleActive
    .filter((entry) => !entry.hasVoted)
    .map((entry) => entry.election)
    .sort((a, b) => {
      const diff = getElectionOrderTimestamp(a) - getElectionOrderTimestamp(b);
      if (diff !== 0) return diff;
      const createdDiff =
        new Date(a.created_at).getTime() - new Date(b.created_at).getTime();
      if (createdDiff !== 0) return createdDiff;
      return a.election_id - b.election_id;
    });

  return {
    hasAnyActiveElection,
    eligibleActiveCount: eligibleActive.length,
    remainingUnvotedCount: unvotedActive.length,
    allActiveVoted: eligibleActive.length > 0 && unvotedActive.length === 0,
    assignedElection: unvotedActive[0] || null,
  };
}
