import crypto from 'crypto';
import { ethers } from 'ethers';

export const HARDHAT_MNEMONIC =
  process.env.HARDHAT_DEMO_MNEMONIC ||
  'test test test test test test test test test test test junk';
export const HARDHAT_ACCOUNT_COUNT = 100;

export interface HardhatAccountInfo {
  index: number;
  address: string;
  privateKey: string;
}

interface WalletLease {
  accountIndex: number;
  sessionJti: string;
  expiresAtMs: number;
}

let cachedAccounts: ReadonlyArray<HardhatAccountInfo> | null = null;
const activeLeasesByJti = new Map<string, WalletLease>();
const leasedIndexToJti = new Map<number, string>();
let nextCursorIndex = 1;

export function getAllHardhatAccounts(): ReadonlyArray<HardhatAccountInfo> {
  if (cachedAccounts) return cachedAccounts;
  const mnemonic = ethers.Mnemonic.fromPhrase(HARDHAT_MNEMONIC);
  const accounts: HardhatAccountInfo[] = [];
  for (let index = 0; index < HARDHAT_ACCOUNT_COUNT; index++) {
    const wallet = ethers.HDNodeWallet.fromMnemonic(
      mnemonic,
      `m/44'/60'/0'/0/${index}`
    );
    accounts.push({
      index,
      address: ethers.getAddress(wallet.address),
      privateKey: wallet.privateKey,
    });
  }
  cachedAccounts = accounts;
  return cachedAccounts;
}

export function getVoterPoolAccountByIndex(
  index: number | undefined
): HardhatAccountInfo | null {
  if (
    typeof index !== 'number' ||
    !Number.isInteger(index) ||
    index < 1 ||
    index >= HARDHAT_ACCOUNT_COUNT
  ) {
    return null;
  }
  const all = getAllHardhatAccounts();
  return all[index] || null;
}

export function pruneExpiredWalletLeases(nowMs = Date.now()): void {
  for (const [jti, lease] of activeLeasesByJti.entries()) {
    if (lease.expiresAtMs <= nowMs) {
      activeLeasesByJti.delete(jti);
      if (leasedIndexToJti.get(lease.accountIndex) === jti) {
        leasedIndexToJti.delete(lease.accountIndex);
      }
    }
  }
}

export function leaseVoterWallet(
  sessionJti: string,
  expiresAtMs: number,
  nowMs = Date.now()
): HardhatAccountInfo {
  pruneExpiredWalletLeases(nowMs);

  const existing = activeLeasesByJti.get(sessionJti);
  if (existing && existing.expiresAtMs > nowMs) {
    const existingAcct = getVoterPoolAccountByIndex(existing.accountIndex);
    if (existingAcct) return existingAcct;
  }

  const voterPoolSize = HARDHAT_ACCOUNT_COUNT - 1; // Indices 1..99
  for (let offset = 0; offset < voterPoolSize; offset++) {
    const candidateIndex = ((nextCursorIndex - 1 + offset) % voterPoolSize) + 1;
    if (!leasedIndexToJti.has(candidateIndex)) {
      const account = getVoterPoolAccountByIndex(candidateIndex);
      if (!account) continue;
      activeLeasesByJti.set(sessionJti, {
        accountIndex: candidateIndex,
        sessionJti,
        expiresAtMs,
      });
      leasedIndexToJti.set(candidateIndex, sessionJti);
      nextCursorIndex = (candidateIndex % voterPoolSize) + 1;
      return account;
    }
  }

  throw new Error('WALLET_POOL_EXHAUSTED');
}

export function releaseVoterWallet(sessionJti: string | undefined): void {
  if (!sessionJti) return;
  const lease = activeLeasesByJti.get(sessionJti);
  if (!lease) return;
  activeLeasesByJti.delete(sessionJti);
  if (leasedIndexToJti.get(lease.accountIndex) === sessionJti) {
    leasedIndexToJti.delete(lease.accountIndex);
  }
}

export function getActiveWalletLeaseCount(nowMs = Date.now()): number {
  pruneExpiredWalletLeases(nowMs);
  return activeLeasesByJti.size;
}

export function pickAnonymousRelayerAccount(nowMs = Date.now()): HardhatAccountInfo {
  pruneExpiredWalletLeases(nowMs);
  const all = getAllHardhatAccounts();
  const unleased: HardhatAccountInfo[] = [];
  for (let i = 1; i < all.length; i++) {
    if (!leasedIndexToJti.has(i)) {
      unleased.push(all[i]);
    }
  }
  const pool = unleased.length > 0 ? unleased : all.slice(1);
  const idx = crypto.randomInt(0, pool.length);
  return pool[idx];
}
