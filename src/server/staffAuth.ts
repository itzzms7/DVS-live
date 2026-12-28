import crypto from 'crypto';
import QRCode from 'qrcode';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const SCRYPT_KEYLEN = 64;
const SCRYPT_OPTIONS: crypto.ScryptOptions = { N: 16384, r: 8, p: 1 };

export const STAFF_MAX_FAILED_ATTEMPTS = 5;
export const STAFF_LOCKOUT_MS = 15 * 60 * 1000;
const TOTP_STEP_SECONDS = 30;
const TOTP_WINDOW_STEPS = [-1, 0, 1];
const PENDING_2FA_TTL_MS = 5 * 60 * 1000;
const PENDING_SETUP_TTL_MS = 10 * 60 * 1000;

const COMMON_WEAK_PASSWORDS = new Set([
  'password',
  'password1',
  'password123',
  '12345678',
  '123456789',
  '1234567890',
  'qwerty123',
  'admin123',
  'letmein1',
  'welcome1',
]);

const EPHEMERAL_TOTP_KEY = crypto.randomBytes(32).toString('hex');

function getTotpEncryptionKey(): Buffer {
  const material =
    process.env.DVS_TOTP_SECRET_KEY ||
    process.env.SESSION_SECRET ||
    process.env.DVS_SESSION_SECRET ||
    EPHEMERAL_TOTP_KEY;
  return crypto.createHash('sha256').update(material).digest();
}

export function constantTimeTextEqual(a: string, b: string): boolean {
  const digestA = crypto.createHash('sha256').update(String(a)).digest();
  const digestB = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

export function isHashedStaffPassword(stored: string): boolean {
  return String(stored || '').startsWith('scrypt$');
}

export function hashStaffPassword(password: string): string {
  const saltHex = crypto.randomBytes(16).toString('hex');
  const derivedHex = crypto
    .scryptSync(password, saltHex, SCRYPT_KEYLEN, SCRYPT_OPTIONS)
    .toString('hex');
  return `scrypt$${saltHex}$${derivedHex}`;
}

export function verifyStaffPassword(password: string, stored: string): boolean {
  if (!password || !stored) return false;
  if (isHashedStaffPassword(stored)) {
    const parts = stored.split('$');
    if (parts.length !== 3) return false;
    const [, saltHex, hashHex] = parts;
    if (!saltHex || !hashHex) return false;
    try {
      const expectedBuf = Buffer.from(hashHex, 'hex');
      const actualBuf = crypto.scryptSync(password, saltHex, expectedBuf.length, SCRYPT_OPTIONS);
      if (actualBuf.length !== expectedBuf.length) return false;
      return crypto.timingSafeEqual(actualBuf, expectedBuf);
    } catch {
      return false;
    }
  }
  return constantTimeTextEqual(password, stored);
}

export function validateStaffPasswordStrength(password: string): string | null {
  if (typeof password !== 'string' || password.length < 8) {
    return 'Password must be at least 8 characters long.';
  }
  if (password.length > 128) {
    return 'Password cannot exceed 128 characters.';
  }
  if (!/[A-Za-z]/.test(password) || !/\d/.test(password)) {
    return 'Password must include at least one letter and one number.';
  }
  if (COMMON_WEAK_PASSWORDS.has(password.trim().toLowerCase())) {
    return 'Password is too common. Choose a stronger password.';
  }
  return null;
}

function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (let i = 0; i < buf.length; i++) {
    value = (value << 8) | buf[i];
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

function base32Decode(encoded: string): Buffer {
  const clean = String(encoded || '')
    .toUpperCase()
    .replace(/[\s=-]/g, '');
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (let i = 0; i < clean.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(clean[i]);
    if (idx === -1) {
      throw new Error('Invalid Base32 TOTP secret');
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function generateTotpSecret(): string {
  return base32Encode(crypto.randomBytes(20));
}

export function encryptTotpSecret(plainBase32: string): string {
  const key = getTotpEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plainBase32, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc$${iv.toString('base64url')}$${tag.toString('base64url')}$${encrypted.toString('base64url')}`;
}

export function decryptTotpSecret(stored: string): string {
  const raw = String(stored || '').trim();
  if (!raw) return '';
  if (!raw.startsWith('enc$')) {
    return raw;
  }
  const parts = raw.split('$');
  if (parts.length !== 4) {
    throw new Error('Malformed encrypted TOTP secret');
  }
  const [, ivB64, tagB64, cipherB64] = parts;
  const key = getTotpEncryptionKey();
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    key,
    Buffer.from(ivB64, 'base64url')
  );
  decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(cipherB64, 'base64url')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

export function buildTotpOtpAuthUri(accountName: string, secretBase32: string): string {
  const issuer = 'DVS Civic Portal';
  const label = encodeURIComponent(`${issuer}:${accountName}`);
  const params = new URLSearchParams({
    secret: secretBase32,
    issuer,
    algorithm: 'SHA1',
    digits: '6',
    period: String(TOTP_STEP_SECONDS),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

export async function generateTotpQrDataUrl(otpauthUri: string): Promise<string> {
  return QRCode.toDataURL(otpauthUri, {
    width: 220,
    margin: 2,
    color: {
      dark: '#181516',
      light: '#FFFFFF',
    },
  });
}

function computeTotpCodeAtStep(secretBuf: Buffer, step: number): string {
  const counterBuf = Buffer.alloc(8);
  const high = Math.floor(step / 0x100000000);
  const low = step >>> 0;
  counterBuf.writeUInt32BE(high, 0);
  counterBuf.writeUInt32BE(low, 4);

  const hmac = crypto.createHmac('sha1', secretBuf).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(binary % 1_000_000).padStart(6, '0');
}

export function verifyTotpCode(
  storedSecret: string,
  codeInput: string,
  lastUsedStep = 0,
  nowMs = Date.now()
): { valid: boolean; matchedStep?: number } {
  const cleanCode = String(codeInput || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(cleanCode)) {
    return { valid: false };
  }
  let secretBuf: Buffer;
  try {
    const plainBase32 = decryptTotpSecret(storedSecret);
    if (!plainBase32) return { valid: false };
    secretBuf = base32Decode(plainBase32);
  } catch {
    return { valid: false };
  }

  const currentStep = Math.floor(nowMs / 1000 / TOTP_STEP_SECONDS);
  const codeBuf = Buffer.from(cleanCode, 'utf8');

  for (const offset of TOTP_WINDOW_STEPS) {
    const step = currentStep + offset;
    if (step <= lastUsedStep) continue;
    const expected = computeTotpCodeAtStep(secretBuf, step);
    const expectedBuf = Buffer.from(expected, 'utf8');
    if (codeBuf.length === expectedBuf.length && crypto.timingSafeEqual(codeBuf, expectedBuf)) {
      return { valid: true, matchedStep: step };
    }
  }
  return { valid: false };
}

export function generateRecoveryCodes(count = 6): string[] {
  const codes: string[] = [];
  for (let i = 0; i < count; i++) {
    let part1 = '';
    let part2 = '';
    for (let j = 0; j < 4; j++) {
      part1 += RECOVERY_ALPHABET[crypto.randomInt(0, RECOVERY_ALPHABET.length)];
      part2 += RECOVERY_ALPHABET[crypto.randomInt(0, RECOVERY_ALPHABET.length)];
    }
    codes.push(`${part1}-${part2}`);
  }
  return codes;
}

export function hashRecoveryCode(code: string): string {
  const normalized = String(code || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  return crypto.createHash('sha256').update(`dvs-rc:${normalized}`).digest('hex');
}

export function hashRecoveryCodesList(codes: string[]): string {
  return JSON.stringify(codes.map((c) => hashRecoveryCode(c)));
}

export function consumeRecoveryCode(
  input: string,
  hashesJson: string
): { valid: boolean; nextHashesJson: string } {
  const normalized = String(input || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  if (normalized.length !== 8) {
    return { valid: false, nextHashesJson: hashesJson };
  }
  let storedHashes: string[] = [];
  try {
    const parsed = JSON.parse(hashesJson || '[]');
    if (Array.isArray(parsed)) {
      storedHashes = parsed.filter((x): x is string => typeof x === 'string');
    }
  } catch {
    storedHashes = [];
  }
  if (storedHashes.length === 0) {
    return { valid: false, nextHashesJson: hashesJson };
  }

  const candidateHash = hashRecoveryCode(normalized);
  const candidateBuf = Buffer.from(candidateHash, 'utf8');
  let matchedIdx = -1;
  for (let i = 0; i < storedHashes.length; i++) {
    const targetBuf = Buffer.from(storedHashes[i], 'utf8');
    if (
      candidateBuf.length === targetBuf.length &&
      crypto.timingSafeEqual(candidateBuf, targetBuf)
    ) {
      matchedIdx = i;
      break;
    }
  }
  if (matchedIdx === -1) {
    return { valid: false, nextHashesJson: hashesJson };
  }
  const remaining = storedHashes.filter((_, idx) => idx !== matchedIdx);
  return { valid: true, nextHashesJson: JSON.stringify(remaining) };
}

interface PendingSetupEntry {
  staffId: number;
  secret: string;
  expiresAtMs: number;
}

interface PendingChallengeEntry {
  staffId: number;
  username: string;
  expiresAtMs: number;
}

const pendingTotpSetups = new Map<string, PendingSetupEntry>();
const pending2faChallenges = new Map<string, PendingChallengeEntry>();

function pruneExpiredMaps(nowMs = Date.now()): void {
  for (const [key, entry] of pendingTotpSetups.entries()) {
    if (entry.expiresAtMs <= nowMs) pendingTotpSetups.delete(key);
  }
  for (const [key, entry] of pending2faChallenges.entries()) {
    if (entry.expiresAtMs <= nowMs) pending2faChallenges.delete(key);
  }
}

export function createPendingTotpSetup(staffId: number, secret: string): string {
  pruneExpiredMaps();
  for (const [key, entry] of pendingTotpSetups.entries()) {
    if (entry.staffId === staffId) pendingTotpSetups.delete(key);
  }
  const setupId = crypto.randomBytes(16).toString('hex');
  pendingTotpSetups.set(setupId, {
    staffId,
    secret,
    expiresAtMs: Date.now() + PENDING_SETUP_TTL_MS,
  });
  return setupId;
}

export function getPendingTotpSetup(setupId: string, staffId: number): string | null {
  pruneExpiredMaps();
  const entry = pendingTotpSetups.get(setupId);
  if (!entry || entry.staffId !== staffId || entry.expiresAtMs <= Date.now()) {
    return null;
  }
  return entry.secret;
}

export function clearPendingTotpSetup(setupId: string): void {
  pendingTotpSetups.delete(setupId);
}

export function createPending2faChallenge(
  staffId: number,
  username: string,
  signingSecret: string
): string {
  pruneExpiredMaps();
  const jti = crypto.randomBytes(16).toString('hex');
  const expiresAtMs = Date.now() + PENDING_2FA_TTL_MS;
  pending2faChallenges.set(jti, { staffId, username, expiresAtMs });
  const payloadB64 = Buffer.from(
    JSON.stringify({ jti, staffId, username, exp: expiresAtMs }),
    'utf8'
  ).toString('base64url');
  const sig = crypto
    .createHmac('sha256', signingSecret)
    .update(`2fa:${payloadB64}`)
    .digest('base64url');
  return `${payloadB64}.${sig}`;
}

export function verifyPending2faChallenge(
  token: string,
  signingSecret: string,
  consumeOnMatch = false
): { valid: boolean; staffId?: number; username?: string } {
  pruneExpiredMaps();
  const dotIdx = String(token || '').indexOf('.');
  if (dotIdx <= 0) return { valid: false };
  const payloadB64 = token.slice(0, dotIdx);
  const sig = token.slice(dotIdx + 1);
  if (!payloadB64 || !sig) return { valid: false };

  const expectedSig = crypto
    .createHmac('sha256', signingSecret)
    .update(`2fa:${payloadB64}`)
    .digest('base64url');
  const sigBuf = Buffer.from(sig, 'utf8');
  const expBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return { valid: false };
  }

  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
      jti?: string;
      staffId?: number;
      username?: string;
      exp?: number;
    };
    if (!parsed.jti || !parsed.staffId || !parsed.exp || parsed.exp <= Date.now()) {
      return { valid: false };
    }
    const active = pending2faChallenges.get(parsed.jti);
    if (!active || active.staffId !== parsed.staffId || active.expiresAtMs <= Date.now()) {
      return { valid: false };
    }
    if (consumeOnMatch) {
      pending2faChallenges.delete(parsed.jti);
    }
    return { valid: true, staffId: active.staffId, username: active.username };
  } catch {
    return { valid: false };
  }
}

export function consumePending2faChallenge(token: string, signingSecret: string): void {
  verifyPending2faChallenge(token, signingSecret, true);
}

const ipAttemptTracker = new Map<
  string,
  { count: number; windowStartMs: number; lockedUntilMs: number }
>();

export function checkIpLoginRateLimit(
  ipAddress: string,
  username: string,
  nowMs = Date.now()
): { locked: boolean; retryAfterMinutes: number } {
  const key = `${ipAddress || 'unknown'}:${String(username || '').trim().toLowerCase()}`;
  const entry = ipAttemptTracker.get(key);
  if (!entry) return { locked: false, retryAfterMinutes: 0 };
  if (entry.lockedUntilMs > nowMs) {
    return {
      locked: true,
      retryAfterMinutes: Math.max(1, Math.ceil((entry.lockedUntilMs - nowMs) / 60_000)),
    };
  }
  if (nowMs - entry.windowStartMs > STAFF_LOCKOUT_MS) {
    ipAttemptTracker.delete(key);
  }
  return { locked: false, retryAfterMinutes: 0 };
}

export function recordIpLoginFailure(
  ipAddress: string,
  username: string,
  nowMs = Date.now()
): { locked: boolean; retryAfterMinutes: number } {
  const key = `${ipAddress || 'unknown'}:${String(username || '').trim().toLowerCase()}`;
  const existing = ipAttemptTracker.get(key);
  if (!existing || nowMs - existing.windowStartMs > STAFF_LOCKOUT_MS) {
    ipAttemptTracker.set(key, { count: 1, windowStartMs: nowMs, lockedUntilMs: 0 });
    return { locked: false, retryAfterMinutes: 0 };
  }
  existing.count += 1;
  if (existing.count >= STAFF_MAX_FAILED_ATTEMPTS) {
    existing.lockedUntilMs = nowMs + STAFF_LOCKOUT_MS;
    return {
      locked: true,
      retryAfterMinutes: Math.ceil(STAFF_LOCKOUT_MS / 60_000),
    };
  }
  return { locked: false, retryAfterMinutes: 0 };
}

export function clearIpLoginFailures(ipAddress: string, username: string): void {
  const key = `${ipAddress || 'unknown'}:${String(username || '').trim().toLowerCase()}`;
  ipAttemptTracker.delete(key);
}
