import crypto from 'crypto';
import { eq, desc, asc, and, sql } from 'drizzle-orm';
import { db, createPool, withDbRetry } from '../db/index.ts';
import {
  elections as electionsTable,
  candidates as candidatesTable,
  constituencies as constituenciesTable,
  cohorts as cohortsTable,
  voters as votersTable,
  voterEligibilities as voterEligibilitiesTable,
  ballotReceipts as ballotReceiptsTable,
  staffUsers as staffUsersTable,
  adminAuditLogs as adminAuditLogsTable,
  electionCommitments as electionCommitmentsTable,
} from '../db/schema.ts';
import { hashStaffPassword, isHashedStaffPassword } from './staffAuth.ts';

export type ElectionStatus = 'DRAFT' | 'SCHEDULED' | 'ACTIVE' | 'CLOSED' | 'FINALIZED';

export interface CandidateModel {
  id: number;
  election_id: number;
  candidate_id_num: number;
  name: string;
  symbol: string;
  description: string;
  constituency_id?: string;
  display_order: number;
  symbol_image_url: string;
  is_active: boolean;
  is_synced_on_chain: boolean;
}

export interface ElectionModel {
  id: number;
  election_id: number;
  title: string;
  description: string;
  election_type: 'ELECTION' | 'POLL' | 'REFERENDUM' | 'CORPORATE';
  commencement_mode: 'IMMEDIATE' | 'SCHEDULED';
  immediate_duration_hours: number | null;
  status: ElectionStatus;
  deployment_status:
    | 'NOT_DEPLOYED'
    | 'DEPLOYED'
    | 'DEPLOYMENT_FAILED'
    | 'CHAIN_RESET_REDEPLOY_REQUIRED';
  result_publication_policy: 'HIDDEN_UNTIL_CLOSE' | 'PUBLIC_AFTER_CLOSE' | 'ALWAYS_VISIBLE';
  start_datetime: string | null;
  end_datetime: string | null;
  finalized_at: string | null;
  reconciled_at: string | null;
  created_at: string;
  updated_at: string;
  contract_address: string;
  chain_id: number;
  candidates_locked_on_chain: boolean;
  voting_window_locked_on_chain: boolean;
  results_verified: boolean;
  results_published: boolean;
}

export interface ConstituencyModel {
  id: number;
  constituency_id: string;
  name: string;
  admin: string;
}

export interface CohortModel {
  id: number;
  cohort_id: string;
  name: string;
}

export const CONSTITUENCY_ID_REGEX = /^\d{2}[A-Z]{3}$/;
export const COHORT_ID_REGEX = /^[A-Z0-9]{2,12}$/;

export const DEFAULT_CONSTITUENCIES: ConstituencyModel[] = [
  { id: 1, constituency_id: '12BLY', name: 'Bellary Central', admin: '' },
  { id: 2, constituency_id: '12BLR', name: 'Bengaluru North', admin: '' },
  { id: 3, constituency_id: '12MYS', name: 'Mysuru Palace', admin: '' },
  { id: 4, constituency_id: '27MUM', name: 'Mumbai South', admin: '' },
  { id: 5, constituency_id: '07DEL', name: 'New Delhi Central', admin: '' },
];

export interface VoterModel {
  id: number;
  name: string;
  aadhar_number: string;
  phone: string;
  constituency_id: string;
  cohort_id: string;
  bound_wallet: string | null;
  status: 'ACTIVE' | 'SUSPENDED';
  has_voted: boolean;
  voted_at: string | null;
  is_synthetic: boolean;
  security_flagged: boolean;
  security_flag_reason: string;
  created_at: string;
}

export interface VoterEligibilityModel {
  id: number;
  election_id: number;
  voter_id: number;
  is_eligible: boolean;
  has_voted: boolean;
  voted_at: string | null;
}

export interface BallotReceiptModel {
  id: number;
  voter_id: number;
  election_id: number;
  candidate_id: number;
  voter_hash: string;
  contract_address: string;
  tx_hash: string;
  block_number: number;
  receipt_reference: string;
  confirmed_at: string;
}

export interface StaffUserModel {
  id: number;
  username: string;
  name: string;
  password: string;
  constituency_id: string;
  is_superuser: boolean;
  is_staff: boolean;
  portal_role: 'SUPER_ADMIN' | 'ELECTION_ADMIN' | 'ELECTION_WORKER' | 'AUDITOR';
  groups: string[];
  totp_enabled: boolean;
  totp_secret: string;
  totp_last_step: number;
  totp_recovery_hashes_json: string;
  failed_login_attempts: number;
  locked_until: string;
  password_updated_at: string;
  created_at: string;
}

export interface ElectionAdminAssignmentModel {
  id: number;
  election_id: number;
  user_id: number;
  username: string;
  role: 'ELECTION_ADMIN' | 'ELECTION_WORKER' | 'AUDITOR';
  assigned_at: string;
}

export interface AdminAuditLogModel {
  id: number;
  actor_username: string;
  action: string;
  target_model: string;
  target_id: string;
  details: string;
  ip_address: string;
  timestamp: string;
}

export interface ElectionCommitmentModel {
  id: number;
  election_id: number;
  leaf_index: number;
  commitment: string;
  created_at: string;
}

export interface ExternalProviderVerificationRecordModel {
  id: number;
  provider_id: string;
  provider_name: string;
  provider_type: string;
  is_simulated: boolean;
  masked_identifier: string;
  verification_status: string;
  failure_code: string;
  sanitized_attributes_json: string;
  response_latency_ms: number;
  verified_at: string;
}

export interface PendingVoterOnboardingModel {
  id: number;
  target_election_id: number | null;
  provider_id: string;
  provider_type: string;
  masked_identifier: string;
  raw_aadhar: string;
  proposed_name: string;
  claimed_wallet: string | null;
  status: 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED';
  is_synthetic: boolean;
  created_at: string;
  resulting_voter_id: number | null;
}

export const STATUS_BADGE_MAP: Record<string, [string, string]> = {
  ACTIVE: ['badge-active', 'Active'],
  SCHEDULED: ['badge-scheduled', 'Scheduled'],
  CLOSED: ['badge-closed', 'Completed'],
  FINALIZED: ['badge-finalized', 'Completed'],
  DRAFT: ['badge-draft', 'Draft'],
};

export const STATUS_SENTENCE_MAP: Record<string, string> = {
  ACTIVE: 'Voting is currently open for eligible participants.',
  SCHEDULED: 'Voting is scheduled to begin on the starting date.',
  CLOSED: 'Voting has ended for this election.',
  FINALIZED: 'Voting has concluded and official results are finalized.',
  DRAFT: 'This election is currently in preparation.',
};

export function maskAadhar(aadhar: string): string {
  const digits = String(aadhar || '').replace(/\D/g, '');
  if (digits.length < 4) return '••••';
  return `••••••••${digits.slice(-4)}`;
}

export function resolveCandidateSymbolPath(symbolText: string): [string, string] {
  const symLower = String(symbolText || '').trim().toLowerCase();
  if (symLower.includes('congress')) {
    return ['/static/symbols/congress.png', 'Congress Symbol'];
  }
  if (symLower.includes('bjp') || symLower.includes('bharatiya')) {
    return ['/static/symbols/bjp.png', 'BJP Symbol'];
  }
  if (symLower.includes('samajwadi') || symLower.includes('samajvadi')) {
    return ['/static/symbols/samajvadi.png', 'Samajwadi Symbol'];
  }
  return ['/static/symbols/congress.png', `${symbolText} Symbol`];
}

export function parseCandidateDataUriSymbol(rawUrl: string): {
  mimeType: string;
  extension: string;
  buffer: Buffer;
} | null {
  const trimmed = String(rawUrl || '').trim();
  const match = trimmed.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/);
  if (!match) return null;
  const mimeType = match[1].toLowerCase();
  const base64Body = match[2].replace(/\s+/g, '');
  let extension = 'png';
  if (mimeType.includes('jpeg') || mimeType.includes('jpg')) {
    extension = 'jpg';
  } else if (mimeType.includes('webp')) {
    extension = 'webp';
  } else if (mimeType.includes('gif')) {
    extension = 'gif';
  } else if (mimeType.includes('svg')) {
    extension = 'svg';
  }
  try {
    const buffer = Buffer.from(base64Body, 'base64');
    if (buffer.length === 0) return null;
    return { mimeType, extension, buffer };
  } catch {
    return null;
  }
}

export function resolvePublicCandidateSymbolUrl(cand: CandidateModel): string {
  const [fallbackSymSrc] = resolveCandidateSymbolPath(cand.symbol);
  const raw = String(cand.symbol_image_url || '').trim();
  if (!raw) return fallbackSymSrc;
  const parsedDataUri = parseCandidateDataUriSymbol(raw);
  if (parsedDataUri) {
    return `/media/candidate-symbols/${cand.election_id}/${cand.candidate_id_num}.${parsedDataUri.extension}`;
  }
  return raw;
}

const NULLIFIER_SECRET =
  process.env.SESSION_SECRET ||
  process.env.DVS_SESSION_SECRET ||
  crypto.randomBytes(32).toString('hex');

export function deriveVoterNullifier(electionId: number, voterUsername: string, aadhar: string): string {
  const payload = `${electionId}:${voterUsername.trim().toLowerCase()}:${aadhar.trim()}`;
  return '0x' + crypto.createHmac('sha256', NULLIFIER_SECRET).update(payload).digest('hex');
}

export function generateAnonymousBallotId(): string {
  return '0x' + crypto.randomBytes(32).toString('hex');
}

// On-the-fly status computation based on start_datetime / end_datetime (no scheduler process)
export function computeElectionLifecycleStatus(
  election: ElectionModel,
  now: Date = new Date()
): ElectionStatus {
  if (election.status === 'FINALIZED' || election.status === 'DRAFT') {
    return election.status;
  }
  const startDt = election.start_datetime ? new Date(election.start_datetime) : null;
  const endDt = election.end_datetime ? new Date(election.end_datetime) : null;

  if (endDt && !Number.isNaN(endDt.getTime()) && now >= endDt) {
    return 'CLOSED';
  }
  if (startDt && !Number.isNaN(startDt.getTime())) {
    if (now < startDt) {
      return 'SCHEDULED';
    }
    return 'ACTIVE';
  }
  return election.status;
}

export function syncElectionStateInPlace(election: ElectionModel, now: Date = new Date()): void {
  const computed = computeElectionLifecycleStatus(election, now);
  if (computed !== election.status) {
    election.status = computed;
    if (computed === 'CLOSED') {
      election.results_published = true;
    }
    election.updated_at = now.toISOString();
    void store.persistElectionUpdate(election);
  }
}

export function isElectionPubliclyVisible(
  election: ElectionModel,
  now: Date = new Date()
): boolean {
  syncElectionStateInPlace(election, now);
  if (election.status === 'DRAFT' || election.status === 'SCHEDULED') {
    return false;
  }
  return true;
}

export function isElectionVotingOpen(
  election: ElectionModel,
  now: Date = new Date()
): boolean {
  syncElectionStateInPlace(election, now);
  if (election.status !== 'ACTIVE') return false;
  if (election.start_datetime && now < new Date(election.start_datetime)) return false;
  if (election.end_datetime && now >= new Date(election.end_datetime)) return false;
  return true;
}

export const DEFAULT_VOTERS: Array<{
  id: number;
  name: string;
  aadhar_number: string;
  phone: string;
  constituency_id: string;
}> = [
  { id: 1, name: 'Aarav Reddy', aadhar_number: '920000000001', phone: '+910000000001', constituency_id: '12BLY' },
  { id: 2, name: 'Bhavana Gowda', aadhar_number: '920000000002', phone: '+910000000002', constituency_id: '12BLY' },
  { id: 3, name: 'Charan Hegde', aadhar_number: '920000000003', phone: '+910000000003', constituency_id: '12BLY' },
  { id: 4, name: 'Deepika Patil', aadhar_number: '920000000004', phone: '+910000000004', constituency_id: '12BLY' },
  { id: 5, name: 'Eshan Rao', aadhar_number: '920000000005', phone: '+910000000005', constituency_id: '12BLR' },
  { id: 6, name: 'Farhan Ahmed', aadhar_number: '920000000006', phone: '+910000000006', constituency_id: '12BLR' },
  { id: 7, name: 'Gayathri Nair', aadhar_number: '920000000007', phone: '+910000000007', constituency_id: '12BLR' },
  { id: 8, name: 'Harish Shenoy', aadhar_number: '920000000008', phone: '+910000000008', constituency_id: '12BLR' },
  { id: 9, name: 'Ishaan Kulkarni', aadhar_number: '920000000009', phone: '+910000000009', constituency_id: '12MYS' },
  { id: 10, name: 'Jyothi Kamath', aadhar_number: '920000000010', phone: '+910000000010', constituency_id: '12MYS' },
  { id: 11, name: 'Kiran Pai', aadhar_number: '920000000011', phone: '+910000000011', constituency_id: '12MYS' },
  { id: 12, name: 'Lakshmi Bhat', aadhar_number: '920000000012', phone: '+910000000012', constituency_id: '12MYS' },
  { id: 13, name: 'Manish Deshmukh', aadhar_number: '920000000013', phone: '+910000000013', constituency_id: '27MUM' },
  { id: 14, name: 'Nandini Joshi', aadhar_number: '920000000014', phone: '+910000000014', constituency_id: '27MUM' },
  { id: 15, name: 'Omkar Shinde', aadhar_number: '920000000015', phone: '+910000000015', constituency_id: '27MUM' },
  { id: 16, name: 'Pooja Sawant', aadhar_number: '920000000016', phone: '+910000000016', constituency_id: '27MUM' },
  { id: 17, name: 'Qasim Zaidi', aadhar_number: '920000000017', phone: '+910000000017', constituency_id: '07DEL' },
  { id: 18, name: 'Ritika Malhotra', aadhar_number: '920000000018', phone: '+910000000018', constituency_id: '07DEL' },
  { id: 19, name: 'Saurabh Verma', aadhar_number: '920000000019', phone: '+910000000019', constituency_id: '07DEL' },
  { id: 20, name: 'Tanvi Kapoor', aadhar_number: '920000000020', phone: '+910000000020', constituency_id: '07DEL' },
];

class DVSStore {
  public dbConnected = false;

  public elections: ElectionModel[] = [];

  public candidates: CandidateModel[] = [];

  public electionCommitments: ElectionCommitmentModel[] = [];

  public constituencies: ConstituencyModel[] = DEFAULT_CONSTITUENCIES.map((c) => ({ ...c }));

  public cohorts: CohortModel[] = [];

  public voters: VoterModel[] = process.env.SQL_HOST
    ? []
    : DEFAULT_VOTERS.map((v) => ({
        ...v,
        cohort_id: '',
        bound_wallet: null,
        status: 'ACTIVE' as const,
        has_voted: false,
        voted_at: null,
        is_synthetic: false,
        security_flagged: false,
        security_flag_reason: '',
        created_at: '2026-11-01T10:00:00Z',
      }));

  public voterEligibilities: VoterEligibilityModel[] = [];

  public ballotReceipts: BallotReceiptModel[] = [];

  public staffUsers: StaffUserModel[] = [
    {
      id: 1,
      username: process.env.DVS_SUPERUSER_USERNAME || 'Suhail',
      name: process.env.DVS_SUPERUSER_USERNAME || 'Suhail',
      password: hashStaffPassword(process.env.DVS_SUPERUSER_PASSWORD || crypto.randomBytes(24).toString('hex')),
      constituency_id: '',
      is_superuser: true,
      is_staff: true,
      portal_role: 'SUPER_ADMIN',
      groups: ['Super Admin'],
      totp_enabled: false,
      totp_secret: '',
      totp_last_step: 0,
      totp_recovery_hashes_json: '[]',
      failed_login_attempts: 0,
      locked_until: '',
      password_updated_at: '',
      created_at: '2026-11-01T00:00:00Z',
    },
  ];

  public assignments: ElectionAdminAssignmentModel[] = [];
  public auditLogs: AdminAuditLogModel[] = [];
  public verificationRecords: ExternalProviderVerificationRecordModel[] = [];
  public pendingOnboardings: PendingVoterOnboardingModel[] = [];

  private schemaEnsured = false;
  private activeLoadPromise: Promise<void> | null = null;
  private lastLoadedAt = 0;
  private candidateSymbolCache = new Map<string, string>();

  private async ensureSchemaTables(): Promise<void> {
    if (this.schemaEnsured || !process.env.SQL_HOST) return;
    const pool = createPool();
    try {
      await withDbRetry(() =>
        pool.query(`
          CREATE TABLE IF NOT EXISTS elections (
            id SERIAL PRIMARY KEY,
            election_id INTEGER NOT NULL UNIQUE,
            title TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            election_type TEXT NOT NULL DEFAULT 'ELECTION',
            commencement_mode TEXT NOT NULL DEFAULT 'SCHEDULED',
            immediate_duration_hours INTEGER,
            status TEXT NOT NULL DEFAULT 'DRAFT',
            deployment_status TEXT NOT NULL DEFAULT 'NOT_DEPLOYED',
            result_publication_policy TEXT NOT NULL DEFAULT 'HIDDEN_UNTIL_CLOSE',
            start_datetime TEXT,
            end_datetime TEXT,
            finalized_at TEXT,
            reconciled_at TEXT,
            contract_address TEXT NOT NULL DEFAULT '',
            chain_id INTEGER NOT NULL DEFAULT 31337,
            candidates_locked_on_chain BOOLEAN NOT NULL DEFAULT FALSE,
            voting_window_locked_on_chain BOOLEAN NOT NULL DEFAULT FALSE,
            results_verified BOOLEAN NOT NULL DEFAULT FALSE,
            results_published BOOLEAN NOT NULL DEFAULT FALSE,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS candidates (
            id SERIAL PRIMARY KEY,
            election_id INTEGER NOT NULL,
            candidate_id_num INTEGER NOT NULL,
            name TEXT NOT NULL,
            symbol TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            constituency_id TEXT NOT NULL DEFAULT '',
            display_order INTEGER NOT NULL DEFAULT 1,
            symbol_image_url TEXT NOT NULL DEFAULT '',
            is_active BOOLEAN NOT NULL DEFAULT TRUE,
            is_synced_on_chain BOOLEAN NOT NULL DEFAULT FALSE
          );
          ALTER TABLE candidates ADD COLUMN IF NOT EXISTS constituency_id TEXT NOT NULL DEFAULT '';
          CREATE TABLE IF NOT EXISTS constituencies (
            id SERIAL PRIMARY KEY,
            constituency_id TEXT NOT NULL UNIQUE,
            name TEXT NOT NULL,
            admin TEXT NOT NULL DEFAULT ''
          );
          CREATE TABLE IF NOT EXISTS cohorts (
            id SERIAL PRIMARY KEY,
            cohort_id TEXT NOT NULL UNIQUE,
            name TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS voters (
            id SERIAL PRIMARY KEY,
            name TEXT NOT NULL,
            aadhar_number TEXT NOT NULL UNIQUE,
            phone TEXT NOT NULL DEFAULT '',
            constituency_id TEXT NOT NULL DEFAULT '',
            cohort_id TEXT NOT NULL DEFAULT '',
            bound_wallet TEXT,
            status TEXT NOT NULL DEFAULT 'ACTIVE',
            has_voted BOOLEAN NOT NULL DEFAULT FALSE,
            voted_at TEXT,
            is_synthetic BOOLEAN NOT NULL DEFAULT FALSE,
            security_flagged BOOLEAN NOT NULL DEFAULT FALSE,
            security_flag_reason TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL
          );
          ALTER TABLE voters ADD COLUMN IF NOT EXISTS constituency_id TEXT NOT NULL DEFAULT '';
          ALTER TABLE voters ADD COLUMN IF NOT EXISTS cohort_id TEXT NOT NULL DEFAULT '';
          CREATE TABLE IF NOT EXISTS voter_eligibilities (
            id SERIAL PRIMARY KEY,
            election_id INTEGER NOT NULL,
            voter_id INTEGER NOT NULL,
            is_eligible BOOLEAN NOT NULL DEFAULT TRUE,
            has_voted BOOLEAN NOT NULL DEFAULT FALSE,
            voted_at TEXT
          );
          CREATE TABLE IF NOT EXISTS ballot_receipts (
            id SERIAL PRIMARY KEY,
            voter_id INTEGER NOT NULL,
            election_id INTEGER NOT NULL,
            candidate_id INTEGER NOT NULL,
            voter_hash TEXT NOT NULL,
            contract_address TEXT NOT NULL DEFAULT '',
            tx_hash TEXT NOT NULL,
            block_number INTEGER NOT NULL DEFAULT 0,
            receipt_reference TEXT NOT NULL,
            confirmed_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS staff_users (
            id SERIAL PRIMARY KEY,
            username TEXT NOT NULL UNIQUE,
            name TEXT NOT NULL,
            password TEXT NOT NULL,
            constituency_id TEXT NOT NULL DEFAULT '',
            is_superuser BOOLEAN NOT NULL DEFAULT FALSE,
            is_staff BOOLEAN NOT NULL DEFAULT TRUE,
            portal_role TEXT NOT NULL DEFAULT 'ELECTION_ADMIN',
            groups_json TEXT NOT NULL DEFAULT '[]',
            totp_enabled BOOLEAN NOT NULL DEFAULT FALSE,
            totp_secret TEXT NOT NULL DEFAULT '',
            totp_last_step INTEGER NOT NULL DEFAULT 0,
            totp_recovery_hashes_json TEXT NOT NULL DEFAULT '[]',
            failed_login_attempts INTEGER NOT NULL DEFAULT 0,
            locked_until TEXT NOT NULL DEFAULT '',
            password_updated_at TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL
          );
          ALTER TABLE staff_users ADD COLUMN IF NOT EXISTS constituency_id TEXT NOT NULL DEFAULT '';
          ALTER TABLE staff_users ADD COLUMN IF NOT EXISTS totp_enabled BOOLEAN NOT NULL DEFAULT FALSE;
          ALTER TABLE staff_users ADD COLUMN IF NOT EXISTS totp_secret TEXT NOT NULL DEFAULT '';
          ALTER TABLE staff_users ADD COLUMN IF NOT EXISTS totp_last_step INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE staff_users ADD COLUMN IF NOT EXISTS totp_recovery_hashes_json TEXT NOT NULL DEFAULT '[]';
          ALTER TABLE staff_users ADD COLUMN IF NOT EXISTS failed_login_attempts INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE staff_users ADD COLUMN IF NOT EXISTS locked_until TEXT NOT NULL DEFAULT '';
          ALTER TABLE staff_users ADD COLUMN IF NOT EXISTS password_updated_at TEXT NOT NULL DEFAULT '';
          CREATE TABLE IF NOT EXISTS admin_audit_logs (
            id SERIAL PRIMARY KEY,
            actor_username TEXT NOT NULL,
            action TEXT NOT NULL,
            target_model TEXT NOT NULL,
            target_id TEXT NOT NULL,
            details TEXT NOT NULL DEFAULT '',
            ip_address TEXT NOT NULL DEFAULT '127.0.0.1',
            timestamp TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS election_commitments (
            id SERIAL PRIMARY KEY,
            election_id INTEGER NOT NULL,
            leaf_index INTEGER NOT NULL,
            commitment TEXT NOT NULL,
            created_at TEXT NOT NULL
          );
        `)
      );

      await withDbRetry(() =>
        pool.query(`
          UPDATE constituencies SET constituency_id = '12BLR' WHERE constituency_id = '29BLR';
          UPDATE constituencies SET constituency_id = '12MYS' WHERE constituency_id = '29MYS';
          UPDATE voters SET constituency_id = '12BLR' WHERE constituency_id = '29BLR';
          UPDATE voters SET constituency_id = '12MYS' WHERE constituency_id = '29MYS';
        `)
      );

      for (const preset of DEFAULT_CONSTITUENCIES) {
        await withDbRetry(() =>
          pool.query(
            `INSERT INTO constituencies (constituency_id, name, admin)
             VALUES ($1, $2, $3)
             ON CONFLICT (constituency_id) DO NOTHING`,
            [preset.constituency_id, preset.name, preset.admin]
          )
        );
      }
    } catch (err: unknown) {
      const code =
        typeof err === 'object' && err !== null && 'code' in err
          ? String((err as { code?: unknown }).code || '')
          : '';
      if (code !== '42501') {
        throw err;
      }
    }
    this.schemaEnsured = true;
  }

  public async ensureLoaded(): Promise<void> {
    if (!process.env.SQL_HOST) return;
    if (this.dbConnected) return;
    await this.loadFromDatabase();
  }

  public async syncFromDatabase(force = false): Promise<void> {
    if (!process.env.SQL_HOST) return;
    const now = Date.now();
    if (!force && this.dbConnected && now - this.lastLoadedAt < 1500) {
      return;
    }
    await this.loadFromDatabase();
  }

  public async loadFromDatabase(): Promise<void> {
    if (!process.env.SQL_HOST) return;
    if (this.activeLoadPromise) {
      await this.activeLoadPromise;
      return;
    }

    this.activeLoadPromise = (async () => {
      try {
        await this.ensureSchemaTables();
        const [
          dbElections,
          dbCandidates,
          dbConstituencies,
          dbCohorts,
          dbVoters,
          dbEligibilities,
          dbReceipts,
          dbStaff,
          dbAuditLogs,
          dbCommitments,
        ] = await withDbRetry(() =>
          Promise.all([
            db.select().from(electionsTable),
            db
              .select({
                id: candidatesTable.id,
                electionId: candidatesTable.electionId,
                candidateIdNum: candidatesTable.candidateIdNum,
                name: candidatesTable.name,
                symbol: candidatesTable.symbol,
                description: candidatesTable.description,
                constituencyId: candidatesTable.constituencyId,
                displayOrder: candidatesTable.displayOrder,
                symbolImageUrl: sql<string>`CASE WHEN ${candidatesTable.symbolImageUrl} LIKE 'data:%' THEN LEFT(${candidatesTable.symbolImageUrl}, 64) ELSE ${candidatesTable.symbolImageUrl} END`,
                isActive: candidatesTable.isActive,
                isSyncedOnChain: candidatesTable.isSyncedOnChain,
              })
              .from(candidatesTable),
            db.select().from(constituenciesTable).orderBy(asc(constituenciesTable.id)),
            db.select().from(cohortsTable).orderBy(asc(cohortsTable.id)),
            db.select().from(votersTable),
            db.select().from(voterEligibilitiesTable),
            db.select().from(ballotReceiptsTable),
            db.select().from(staffUsersTable),
            db.select().from(adminAuditLogsTable).orderBy(desc(adminAuditLogsTable.id)),
            db
              .select()
              .from(electionCommitmentsTable)
              .orderBy(asc(electionCommitmentsTable.leafIndex), asc(electionCommitmentsTable.id)),
          ])
        );

        this.elections = dbElections.map((e) => ({
          id: e.id,
          election_id: e.electionId,
          title: e.title,
          description: e.description,
          election_type: e.electionType as ElectionModel['election_type'],
          commencement_mode: e.commencementMode as ElectionModel['commencement_mode'],
          immediate_duration_hours: e.immediateDurationHours,
          status: e.status as ElectionStatus,
          deployment_status: e.deploymentStatus as ElectionModel['deployment_status'],
          result_publication_policy:
            e.resultPublicationPolicy as ElectionModel['result_publication_policy'],
          start_datetime: e.startDatetime,
          end_datetime: e.endDatetime,
          finalized_at: e.finalizedAt,
          reconciled_at: e.reconciledAt,
          contract_address: e.contractAddress,
          chain_id: e.chainId,
          candidates_locked_on_chain: e.candidatesLockedOnChain,
          voting_window_locked_on_chain: e.votingWindowLockedOnChain,
          results_verified: e.resultsVerified,
          results_published: e.resultsPublished,
          created_at: e.createdAt,
          updated_at: e.updatedAt,
        }));

        this.candidates = dbCandidates.map((c) => ({
          id: c.id,
          election_id: c.electionId,
          candidate_id_num: c.candidateIdNum,
          name: c.name,
          symbol: c.symbol,
          description: c.description,
          constituency_id: c.constituencyId || '',
          display_order: c.displayOrder,
          symbol_image_url: c.symbolImageUrl,
          is_active: c.isActive,
          is_synced_on_chain: c.isSyncedOnChain,
        }));

        if (dbConstituencies.length > 0) {
          this.constituencies = dbConstituencies.map((c) => ({
            id: c.id,
            constituency_id: c.constituencyId,
            name: c.name,
            admin: c.admin,
          }));
        }

        this.cohorts = dbCohorts.map((c) => ({
          id: c.id,
          cohort_id: c.cohortId,
          name: c.name,
        }));

        this.voters = dbVoters.map((v) => ({
          id: v.id,
          name: v.name,
          aadhar_number: v.aadharNumber,
          phone: v.phone,
          constituency_id: v.constituencyId || '',
          cohort_id: v.cohortId || '',
          bound_wallet: v.boundWallet,
          status: v.status as VoterModel['status'],
          has_voted: v.hasVoted,
          voted_at: v.votedAt,
          is_synthetic: v.isSynthetic,
          security_flagged: v.securityFlagged,
          security_flag_reason: v.securityFlagReason,
          created_at: v.createdAt,
        }));

        this.voterEligibilities = dbEligibilities.map((ve) => ({
          id: ve.id,
          election_id: ve.electionId,
          voter_id: ve.voterId,
          is_eligible: ve.isEligible,
          has_voted: ve.hasVoted,
          voted_at: ve.votedAt,
        }));

        this.ballotReceipts = dbReceipts.map((r) => ({
          id: r.id,
          voter_id: r.voterId,
          election_id: r.electionId,
          candidate_id: r.candidateId,
          voter_hash: r.voterHash,
          contract_address: r.contractAddress,
          tx_hash: r.txHash,
          block_number: r.blockNumber,
          receipt_reference: r.receiptReference,
          confirmed_at: r.confirmedAt,
        }));

        if (dbStaff.length > 0) {
          const usersNeedingHashUpgrade: StaffUserModel[] = [];
          this.staffUsers = dbStaff.map((u) => {
            let parsedGroups: string[] = [];
            try {
              parsedGroups = JSON.parse(u.groupsJson || '[]');
            } catch {
              parsedGroups = [];
            }
            const assignedConstituency =
              u.constituencyId ||
              this.constituencies.find(
                (c) => c.admin && c.admin.toLowerCase() === u.username.toLowerCase()
              )?.constituency_id ||
              '';
            const rawStoredPassword = u.password || '';
            const needsHashUpgrade =
              Boolean(rawStoredPassword) && !isHashedStaffPassword(rawStoredPassword);
            const resolvedPassword = needsHashUpgrade
              ? hashStaffPassword(rawStoredPassword)
              : rawStoredPassword;
            const mapped: StaffUserModel = {
              id: u.id,
              username: u.username,
              name: u.name,
              password: resolvedPassword,
              constituency_id: assignedConstituency,
              is_superuser: u.isSuperuser,
              is_staff: u.isStaff,
              portal_role: u.portalRole as StaffUserModel['portal_role'],
              groups: parsedGroups,
              totp_enabled: Boolean(u.totpEnabled),
              totp_secret: u.totpSecret || '',
              totp_last_step: Number(u.totpLastStep || 0),
              totp_recovery_hashes_json: u.totpRecoveryHashesJson || '[]',
              failed_login_attempts: Number(u.failedLoginAttempts || 0),
              locked_until: u.lockedUntil || '',
              password_updated_at: u.passwordUpdatedAt || '',
              created_at: u.createdAt,
            };
            if (needsHashUpgrade) {
              usersNeedingHashUpgrade.push(mapped);
            }
            return mapped;
          });
          for (const upgraded of usersNeedingHashUpgrade) {
            void this.persistStaffUserSecurityUpdate(upgraded);
          }
        }

        if (dbAuditLogs.length > 0) {
          this.auditLogs = dbAuditLogs.map((l) => ({
            id: l.id,
            actor_username: l.actorUsername,
            action: l.action,
            target_model: l.targetModel,
            target_id: l.targetId,
            details: l.details,
            ip_address: l.ipAddress,
            timestamp: l.timestamp,
          }));
        }

        this.electionCommitments = dbCommitments.map((c) => ({
          id: c.id,
          election_id: c.electionId,
          leaf_index: c.leafIndex,
          commitment: c.commitment,
          created_at: c.createdAt,
        }));

        this.dbConnected = true;
        this.lastLoadedAt = Date.now();
      } catch (error) {
        console.error('Database Error in loadFromDatabase:', error);
      } finally {
        this.activeLoadPromise = null;
      }
    })();

    await this.activeLoadPromise;
  }

  public async getCandidateSymbolImageUrl(
    electionId: number,
    candidateIdNum: number
  ): Promise<string> {
    const cacheKey = `${electionId}:${candidateIdNum}`;
    const cached = this.candidateSymbolCache.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }

    const inMem = this.candidates.find(
      (c) => c.election_id === electionId && c.candidate_id_num === candidateIdNum
    );
    const inMemUrl = String(inMem?.symbol_image_url || '').trim();
    const looksTruncatedDataUri =
      inMemUrl.startsWith('data:') && inMemUrl.length <= 64;

    if (inMemUrl && (!looksTruncatedDataUri || !process.env.SQL_HOST)) {
      this.candidateSymbolCache.set(cacheKey, inMemUrl);
      return inMemUrl;
    }

    if (process.env.SQL_HOST) {
      try {
        await this.ensureSchemaTables();
        const [row] = await withDbRetry(() =>
          db
            .select({ symbolImageUrl: candidatesTable.symbolImageUrl })
            .from(candidatesTable)
            .where(
              and(
                eq(candidatesTable.electionId, electionId),
                eq(candidatesTable.candidateIdNum, candidateIdNum)
              )
            )
            .limit(1)
        );
        const fullUrl = String(row?.symbolImageUrl || '').trim();
        if (fullUrl) {
          this.candidateSymbolCache.set(cacheKey, fullUrl);
          return fullUrl;
        }
      } catch (error) {
        console.error('Database Error in getCandidateSymbolImageUrl:', error);
      }
    }

    return inMemUrl;
  }

  public async persistElectionInsert(election: ElectionModel): Promise<boolean> {
    if (!process.env.SQL_HOST) return true;
    try {
      await this.ensureSchemaTables();
      const [inserted] = await withDbRetry(() =>
        db
          .insert(electionsTable)
          .values({
            electionId: election.election_id,
            title: election.title,
            description: election.description,
            electionType: election.election_type,
            commencementMode: election.commencement_mode,
            immediateDurationHours: election.immediate_duration_hours,
            status: election.status,
            deploymentStatus: election.deployment_status,
            resultPublicationPolicy: election.result_publication_policy,
            startDatetime: election.start_datetime,
            endDatetime: election.end_datetime,
            finalizedAt: election.finalized_at,
            reconciledAt: election.reconciled_at,
            contractAddress: election.contract_address,
            chainId: election.chain_id,
            candidatesLockedOnChain: election.candidates_locked_on_chain,
            votingWindowLockedOnChain: election.voting_window_locked_on_chain,
            resultsVerified: election.results_verified,
            resultsPublished: election.results_published,
            createdAt: election.created_at,
            updatedAt: election.updated_at,
          })
          .returning()
      );
      if (inserted) {
        election.id = inserted.id;
      }
      return true;
    } catch (error) {
      console.error('Database Error in persistElectionInsert:', error);
      return false;
    }
  }

  public async persistElectionUpdate(election: ElectionModel): Promise<void> {
    if (!process.env.SQL_HOST) return;
    try {
      await this.ensureSchemaTables();
      await withDbRetry(() =>
        db
          .update(electionsTable)
          .set({
            title: election.title,
            description: election.description,
            commencementMode: election.commencement_mode,
            immediateDurationHours: election.immediate_duration_hours,
            status: election.status,
            deploymentStatus: election.deployment_status,
            resultPublicationPolicy: election.result_publication_policy,
            startDatetime: election.start_datetime,
            endDatetime: election.end_datetime,
            finalizedAt: election.finalized_at,
            reconciledAt: election.reconciled_at,
            contractAddress: election.contract_address,
            chainId: election.chain_id,
            candidatesLockedOnChain: election.candidates_locked_on_chain,
            votingWindowLockedOnChain: election.voting_window_locked_on_chain,
            resultsVerified: election.results_verified,
            resultsPublished: election.results_published,
            updatedAt: election.updated_at,
          })
          .where(eq(electionsTable.electionId, election.election_id))
      );
    } catch (error) {
      console.error('Database Error in persistElectionUpdate:', error);
    }
  }

  public async persistCandidateInsert(cand: CandidateModel): Promise<void> {
    if (cand.symbol_image_url) {
      this.candidateSymbolCache.set(
        `${cand.election_id}:${cand.candidate_id_num}`,
        cand.symbol_image_url
      );
    }
    if (!process.env.SQL_HOST) return;
    try {
      await this.ensureSchemaTables();
      const [existing] = await withDbRetry(() =>
        db
          .select({ id: candidatesTable.id })
          .from(candidatesTable)
          .where(
            and(
              eq(candidatesTable.electionId, cand.election_id),
              eq(candidatesTable.candidateIdNum, cand.candidate_id_num)
            )
          )
          .limit(1)
      );
      if (existing) {
        cand.id = existing.id;
        return;
      }
      const [inserted] = await withDbRetry(() =>
        db
          .insert(candidatesTable)
          .values({
            electionId: cand.election_id,
            candidateIdNum: cand.candidate_id_num,
            name: cand.name,
            symbol: cand.symbol,
            description: cand.description,
            constituencyId: cand.constituency_id || '',
            displayOrder: cand.display_order,
            symbolImageUrl: cand.symbol_image_url,
            isActive: cand.is_active,
            isSyncedOnChain: cand.is_synced_on_chain,
          })
          .returning()
      );
      if (inserted) {
        cand.id = inserted.id;
      }
    } catch (error) {
      console.error('Database Error in persistCandidateInsert:', error);
    }
  }

  public async persistCandidateDelete(candidateDbId: number): Promise<void> {
    if (!process.env.SQL_HOST) return;
    try {
      await this.ensureSchemaTables();
      await withDbRetry(() =>
        db.delete(candidatesTable).where(eq(candidatesTable.id, candidateDbId))
      );
    } catch (error) {
      console.error('Database Error in persistCandidateDelete:', error);
    }
  }

  public async persistCandidatesLockForElection(electionId: number): Promise<void> {
    if (!process.env.SQL_HOST) return;
    try {
      await this.ensureSchemaTables();
      await withDbRetry(() =>
        db
          .update(candidatesTable)
          .set({ isSyncedOnChain: true })
          .where(eq(candidatesTable.electionId, electionId))
      );
    } catch (error) {
      console.error('Database Error in persistCandidatesLockForElection:', error);
    }
  }

  public getConstituencyByCode(code: string | null | undefined): ConstituencyModel | null {
    const clean = String(code || '')
      .trim()
      .toUpperCase();
    if (!clean) return null;
    return (
      this.constituencies.find((c) => c.constituency_id.toUpperCase() === clean) ||
      null
    );
  }

  public getCohortByCode(code: string | null | undefined): CohortModel | null {
    const clean = String(code || '')
      .trim()
      .toUpperCase();
    if (!clean) return null;
    return (
      this.cohorts.find((c) => c.cohort_id.toUpperCase() === clean) ||
      null
    );
  }

  public async persistVoterInsert(voter: VoterModel): Promise<void> {
    if (!process.env.SQL_HOST) return;
    try {
      await this.ensureSchemaTables();
      const [inserted] = await withDbRetry(() =>
        db
          .insert(votersTable)
          .values({
            name: voter.name,
            aadharNumber: voter.aadhar_number,
            phone: voter.phone,
            constituencyId: voter.constituency_id || '',
            cohortId: voter.cohort_id || '',
            boundWallet: voter.bound_wallet,
            status: voter.status,
            hasVoted: voter.has_voted,
            votedAt: voter.voted_at,
            isSynthetic: voter.is_synthetic,
            securityFlagged: voter.security_flagged,
            securityFlagReason: voter.security_flag_reason,
            createdAt: voter.created_at,
          })
          .returning()
      );
      if (inserted) {
        voter.id = inserted.id;
      }
    } catch (error) {
      console.error('Database Error in persistVoterInsert:', error);
    }
  }

  public async persistVoterEligibilityInsert(elig: VoterEligibilityModel): Promise<void> {
    if (!process.env.SQL_HOST) return;
    try {
      await this.ensureSchemaTables();
      const [existing] = await withDbRetry(() =>
        db
          .select({ id: voterEligibilitiesTable.id })
          .from(voterEligibilitiesTable)
          .where(
            and(
              eq(voterEligibilitiesTable.electionId, elig.election_id),
              eq(voterEligibilitiesTable.voterId, elig.voter_id)
            )
          )
          .limit(1)
      );
      if (existing) {
        elig.id = existing.id;
        return;
      }
      const [inserted] = await withDbRetry(() =>
        db
          .insert(voterEligibilitiesTable)
          .values({
            electionId: elig.election_id,
            voterId: elig.voter_id,
            isEligible: elig.is_eligible,
            hasVoted: elig.has_voted,
            votedAt: elig.voted_at,
          })
          .returning()
      );
      if (inserted) {
        elig.id = inserted.id;
      }
    } catch (error) {
      console.error('Database Error in persistVoterEligibilityInsert:', error);
    }
  }

  public async persistBallotCast(
    receipt: BallotReceiptModel,
    eligibility: VoterEligibilityModel,
    voter: VoterModel
  ): Promise<void> {
    if (!process.env.SQL_HOST) return;
    try {
      await this.ensureSchemaTables();
      const [inserted] = await withDbRetry(() =>
        db
          .insert(ballotReceiptsTable)
          .values({
            voterId: receipt.voter_id,
            electionId: receipt.election_id,
            candidateId: receipt.candidate_id,
            voterHash: receipt.voter_hash,
            contractAddress: receipt.contract_address,
            txHash: receipt.tx_hash,
            blockNumber: receipt.block_number,
            receiptReference: receipt.receipt_reference,
            confirmedAt: receipt.confirmed_at,
          })
          .returning()
      );
      if (inserted) {
        receipt.id = inserted.id;
      }

      await withDbRetry(() =>
        db
          .update(voterEligibilitiesTable)
          .set({ hasVoted: true, votedAt: eligibility.voted_at })
          .where(eq(voterEligibilitiesTable.id, eligibility.id))
      );

      await withDbRetry(() =>
        db
          .update(votersTable)
          .set({ hasVoted: true, votedAt: voter.voted_at })
          .where(eq(votersTable.id, voter.id))
      );
    } catch (error) {
      console.error('Database Error in persistBallotCast:', error);
    }
  }

  public async persistCommitmentRegistration(
    commitmentRecord: ElectionCommitmentModel,
    eligibility: VoterEligibilityModel,
    voter: VoterModel
  ): Promise<void> {
    if (!process.env.SQL_HOST) return;
    try {
      await this.ensureSchemaTables();
      const [inserted] = await withDbRetry(() =>
        db
          .insert(electionCommitmentsTable)
          .values({
            electionId: commitmentRecord.election_id,
            leafIndex: commitmentRecord.leaf_index,
            commitment: commitmentRecord.commitment,
            createdAt: commitmentRecord.created_at,
          })
          .returning()
      );
      if (inserted) {
        commitmentRecord.id = inserted.id;
      }

      await withDbRetry(() =>
        db
          .update(voterEligibilitiesTable)
          .set({ hasVoted: true, votedAt: eligibility.voted_at })
          .where(eq(voterEligibilitiesTable.id, eligibility.id))
      );

      await withDbRetry(() =>
        db
          .update(votersTable)
          .set({ hasVoted: true, votedAt: voter.voted_at })
          .where(eq(votersTable.id, voter.id))
      );
    } catch (error) {
      console.error('Database Error in persistCommitmentRegistration:', error);
    }
  }

  public async persistAnonymousBallotReceipt(receipt: BallotReceiptModel): Promise<void> {
    if (!process.env.SQL_HOST) return;
    try {
      await this.ensureSchemaTables();
      const [inserted] = await withDbRetry(() =>
        db
          .insert(ballotReceiptsTable)
          .values({
            voterId: 0,
            electionId: receipt.election_id,
            candidateId: receipt.candidate_id,
            voterHash: receipt.voter_hash,
            contractAddress: receipt.contract_address,
            txHash: receipt.tx_hash,
            blockNumber: receipt.block_number,
            receiptReference: receipt.receipt_reference,
            confirmedAt: receipt.confirmed_at,
          })
          .returning()
      );
      if (inserted) {
        receipt.id = inserted.id;
      }
    } catch (error) {
      console.error('Database Error in persistAnonymousBallotReceipt:', error);
    }
  }

  public async persistStaffUserInsert(staff: StaffUserModel): Promise<void> {
    if (!process.env.SQL_HOST) return;
    try {
      await this.ensureSchemaTables();
      const hashedPassword = isHashedStaffPassword(staff.password)
        ? staff.password
        : hashStaffPassword(staff.password);
      staff.password = hashedPassword;
      const [inserted] = await withDbRetry(() =>
        db
          .insert(staffUsersTable)
          .values({
            username: staff.username,
            name: staff.name,
            password: hashedPassword,
            constituencyId: staff.constituency_id || '',
            isSuperuser: staff.is_superuser,
            isStaff: staff.is_staff,
            portalRole: staff.portal_role,
            groupsJson: JSON.stringify(staff.groups),
            totpEnabled: Boolean(staff.totp_enabled),
            totpSecret: staff.totp_secret || '',
            totpLastStep: Number(staff.totp_last_step || 0),
            totpRecoveryHashesJson: staff.totp_recovery_hashes_json || '[]',
            failedLoginAttempts: Number(staff.failed_login_attempts || 0),
            lockedUntil: staff.locked_until || '',
            passwordUpdatedAt: staff.password_updated_at || '',
            createdAt: staff.created_at,
          })
          .returning()
      );
      if (inserted) {
        staff.id = inserted.id;
      }
      if (staff.constituency_id) {
        await withDbRetry(() =>
          db
            .update(constituenciesTable)
            .set({ admin: staff.username })
            .where(eq(constituenciesTable.constituencyId, staff.constituency_id))
        );
      }
    } catch (error) {
      console.error('Database Error in persistStaffUserInsert:', error);
    }
  }

  public async persistStaffUserSecurityUpdate(staff: StaffUserModel): Promise<void> {
    if (!process.env.SQL_HOST) return;
    try {
      await this.ensureSchemaTables();
      const hashedPassword = isHashedStaffPassword(staff.password)
        ? staff.password
        : hashStaffPassword(staff.password);
      staff.password = hashedPassword;
      await withDbRetry(() =>
        db
          .update(staffUsersTable)
          .set({
            password: hashedPassword,
            totpEnabled: Boolean(staff.totp_enabled),
            totpSecret: staff.totp_secret || '',
            totpLastStep: Number(staff.totp_last_step || 0),
            totpRecoveryHashesJson: staff.totp_recovery_hashes_json || '[]',
            failedLoginAttempts: Number(staff.failed_login_attempts || 0),
            lockedUntil: staff.locked_until || '',
            passwordUpdatedAt: staff.password_updated_at || '',
          })
          .where(eq(staffUsersTable.id, staff.id))
      );
    } catch (error) {
      console.error('Database Error in persistStaffUserSecurityUpdate:', error);
    }
  }

  public async persistStaffUserDelete(userId: number, constituencyId = ''): Promise<void> {
    if (!process.env.SQL_HOST) return;
    try {
      await this.ensureSchemaTables();
      await withDbRetry(() =>
        db.delete(staffUsersTable).where(eq(staffUsersTable.id, userId))
      );
      if (constituencyId) {
        await withDbRetry(() =>
          db
            .update(constituenciesTable)
            .set({ admin: '' })
            .where(eq(constituenciesTable.constituencyId, constituencyId))
        );
      }
    } catch (error) {
      console.error('Database Error in persistStaffUserDelete:', error);
    }
  }

  public async logAudit(
    actorUsername: string,
    action: string,
    targetModel: string,
    targetId: string,
    detailsObj: unknown,
    ipAddress = '127.0.0.1'
  ): Promise<void> {
    const entry: AdminAuditLogModel = {
      id: this.auditLogs.reduce((m, l) => Math.max(m, l.id), 0) + 1,
      actor_username: actorUsername,
      action,
      target_model: targetModel,
      target_id: targetId,
      details: typeof detailsObj === 'string' ? detailsObj : JSON.stringify(detailsObj),
      ip_address: ipAddress,
      timestamp: new Date().toISOString(),
    };
    this.auditLogs.unshift(entry);

    if (process.env.SQL_HOST) {
      try {
        await this.ensureSchemaTables();
        await withDbRetry(() =>
          db.insert(adminAuditLogsTable).values({
            actorUsername: entry.actor_username,
            action: entry.action,
            targetModel: entry.target_model,
            targetId: entry.target_id,
            details: entry.details,
            ipAddress: entry.ip_address,
            timestamp: entry.timestamp,
          })
        );
      } catch (err) {
        console.error('Database Error in logAudit:', err);
      }
    }
  }

  public getElectionByAnyId(idOrElectionId: number): ElectionModel | undefined {
    const found =
      this.elections.find((e) => e.election_id === idOrElectionId) ||
      this.elections.find((e) => e.id === idOrElectionId);
    if (found) {
      syncElectionStateInPlace(found);
    }
    return found;
  }

  public getCandidatesForVoter(
    election: ElectionModel,
    voterConstituencyId?: string | null
  ): CandidateModel[] {
    const cleanVoterConst = String(voterConstituencyId || '')
      .trim()
      .toUpperCase();
    return this.candidates
      .filter((c) => {
        if (c.election_id !== election.election_id || !c.is_active) return false;
        const candConst = String(c.constituency_id || '')
          .trim()
          .toUpperCase();
        if (!cleanVoterConst || !candConst) return true;
        return candConst === cleanVoterConst;
      })
      .sort((a, b) => a.display_order - b.display_order || a.candidate_id_num - b.candidate_id_num);
  }

  public buildAlphabeticalPartyColorMap(
    candidatesList: CandidateModel[]
  ): Map<string, 'party-1' | 'party-2' | 'party-3' | 'party-4' | 'party-5' | 'party-6' | 'party-7' | 'party-8' | 'party-9' | 'party-10'> {
    const palette = [
      'party-1',
      'party-2',
      'party-3',
      'party-4',
      'party-5',
      'party-6',
      'party-7',
      'party-8',
      'party-9',
      'party-10',
    ] as const;
    const uniqueParties = Array.from(
      new Set(
        candidatesList
          .map((c) => String(c.symbol || '').trim())
          .filter((p) => p.length > 0)
      )
    ).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));

    const colorMap = new Map<string, (typeof palette)[number]>();
    uniqueParties.forEach((partyName, idx) => {
      colorMap.set(partyName.toLowerCase(), palette[idx % palette.length]);
    });
    return colorMap;
  }

  public resolveStateNameByCode(stateCode: string): string {
    const clean = String(stateCode || '').trim();
    const map: Record<string, string> = {
      '01': 'Jammu & Kashmir',
      '02': 'Himachal Pradesh',
      '03': 'Punjab',
      '04': 'Chandigarh',
      '05': 'Uttarakhand',
      '06': 'Haryana',
      '07': 'NCT of Delhi',
      '08': 'Rajasthan',
      '09': 'Uttar Pradesh',
      '10': 'Bihar',
      '11': 'Sikkim',
      '12': 'Karnataka',
      '13': 'Arunachal Pradesh',
      '14': 'Nagaland',
      '15': 'Manipur',
      '16': 'Mizoram',
      '17': 'Tripura',
      '18': 'Assam',
      '19': 'West Bengal',
      '20': 'Jharkhand',
      '21': 'Odisha',
      '22': 'Chhattisgarh',
      '23': 'Madhya Pradesh',
      '24': 'Gujarat',
      '25': 'Daman & Diu',
      '26': 'Dadra & Nagar Haveli',
      '27': 'Maharashtra',
      '28': 'Andhra Pradesh',
      '29': 'Meghalaya',
      '30': 'Goa',
      '31': 'Lakshadweep',
      '32': 'Kerala',
      '33': 'Tamil Nadu',
      '34': 'Puducherry',
      '35': 'Andaman & Nicobar Islands',
      '36': 'Telangana',
    };
    return map[clean] || `State ${clean}`;
  }

  public buildPublicElectionContext(
    election: ElectionModel,
    voterConstituencyId?: string | null
  ) {
    syncElectionStateInPlace(election);
    const statusCode = election.status;
    const [badgeClass, statusLabel] = STATUS_BADGE_MAP[statusCode] || [
      'badge-draft',
      statusCode,
    ];
    const statusSentence =
      STATUS_SENTENCE_MAP[statusCode] || 'Election status is available below.';

    const allElectionCandidates = this.getCandidatesForVoter(election, null);
    const partyColorMap = this.buildAlphabeticalPartyColorMap(allElectionCandidates);
    const seenCandIds = new Set<number>();
    const activeCandidates = this.getCandidatesForVoter(election, voterConstituencyId).filter(
      (cand) => {
        if (seenCandIds.has(cand.candidate_id_num)) return false;
        seenCandIds.add(cand.candidate_id_num);
        return true;
      }
    );

    const candidateRoster = activeCandidates.map((cand) => {
      const [, symAlt] = resolveCandidateSymbolPath(cand.symbol);
      const resolvedSymbolUrl = resolvePublicCandidateSymbolUrl(cand);
      const cObj = this.getConstituencyByCode(cand.constituency_id);
      const partyKey =
        partyColorMap.get(String(cand.symbol || '').trim().toLowerCase()) || 'party-1';
      return {
        id: cand.id,
        candidate_id: cand.candidate_id_num,
        name: cand.name,
        symbol: cand.symbol,
        description: cand.description,
        constituency_id: cObj ? cObj.constituency_id : cand.constituency_id || '',
        constituency_name: cObj ? cObj.name : '',
        party_color_key: partyKey,
        symbol_src: resolvedSymbolUrl,
        symbol_image_url: resolvedSymbolUrl,
        symbol_alt: symAlt,
      };
    });

    const seenVoterIds = new Set<number>();
    const eligibleRows = this.voterEligibilities.filter((ve) => {
      if (ve.election_id !== election.election_id || !ve.is_eligible) return false;
      if (seenVoterIds.has(ve.voter_id)) return false;
      seenVoterIds.add(ve.voter_id);
      return true;
    });
    const eligibleCount = eligibleRows.length;
    const votedCount = eligibleRows.filter((ve) => ve.has_voted).length;
    const participationRate =
      eligibleCount > 0 ? Math.round((votedCount / eligibleCount) * 1000) / 10 : 0.0;

    const resultsVisible =
      election.status === 'CLOSED' ||
      election.status === 'FINALIZED' ||
      election.results_published ||
      election.result_publication_policy === 'ALWAYS_VISIBLE';

    const receiptsForElection = this.ballotReceipts.filter(
      (r) => r.election_id === election.election_id
    );
    const totalTally = receiptsForElection.length;

    const resultRows = activeCandidates.map((cand) => {
      const [, symAlt] = resolveCandidateSymbolPath(cand.symbol);
      const resolvedSymbolUrl = resolvePublicCandidateSymbolUrl(cand);
      const cObj = this.getConstituencyByCode(cand.constituency_id);
      const votesVal = receiptsForElection.filter(
        (r) => r.candidate_id === cand.candidate_id_num
      ).length;
      const sharePct =
        totalTally > 0 ? Math.round((votesVal / totalTally) * 1000) / 10 : 0.0;
      const partyKey =
        partyColorMap.get(String(cand.symbol || '').trim().toLowerCase()) || 'party-1';
      return {
        id: cand.id,
        candidate_id: cand.candidate_id_num,
        name: cand.name,
        symbol: cand.symbol,
        description: cand.description,
        constituency_id: cObj ? cObj.constituency_id : cand.constituency_id || '',
        constituency_name: cObj ? cObj.name : '',
        party_color_key: partyKey,
        symbol_src: resolvedSymbolUrl,
        symbol_image_url: resolvedSymbolUrl,
        symbol_alt: symAlt,
        votes: votesVal,
        vote_share_percent: sharePct,
      };
    });

    let officialWinner = null;
    if (resultsVisible && totalTally > 0 && resultRows.length > 0) {
      const maxVotes = Math.max(...resultRows.map((r) => r.votes));
      const topRows = resultRows.filter((r) => r.votes === maxVotes);
      if (maxVotes > 0 && topRows.length === 1) {
        officialWinner = topRows[0];
      }
    }

    let constituencyBreakdown: Array<{
      constituency_id: string;
      constituency_name: string;
      state_code: string;
      state_name: string;
      turnout: {
        eligible_voters: number;
        votes_cast: number;
        participation_rate_percent: number;
      };
      candidates: typeof candidateRoster;
      result_rows: typeof resultRows;
      total_tally: number;
      winner: (typeof resultRows)[number] | null;
    }> = [];

    if (election.election_type === 'ELECTION') {
      const includedConstituencyCodes = new Set<string>();
      for (const ve of eligibleRows) {
        const voter = this.voters.find((v) => v.id === ve.voter_id);
        const cCode = String(voter?.constituency_id || '')
          .trim()
          .toUpperCase();
        if (cCode) includedConstituencyCodes.add(cCode);
      }
      for (const cand of activeCandidates) {
        const cCode = String(cand.constituency_id || '')
          .trim()
          .toUpperCase();
        if (cCode) includedConstituencyCodes.add(cCode);
      }
      if (includedConstituencyCodes.size === 0) {
        for (const c of this.constituencies) {
          includedConstituencyCodes.add(c.constituency_id.toUpperCase());
        }
      }

      const orderedCodes = Array.from(includedConstituencyCodes).sort((a, b) => {
        const idxA = this.constituencies.findIndex(
          (c) => c.constituency_id.toUpperCase() === a
        );
        const idxB = this.constituencies.findIndex(
          (c) => c.constituency_id.toUpperCase() === b
        );
        if (idxA !== -1 && idxB !== -1) return idxA - idxB;
        return a.localeCompare(b);
      });

      constituencyBreakdown = orderedCodes.map((code) => {
        const cObj = this.getConstituencyByCode(code);
        const stateCode = code.slice(0, 2);
        const stateName = this.resolveStateNameByCode(stateCode);

        const constituencyVoterIds = new Set(
          this.voters
            .filter((v) => String(v.constituency_id || '').trim().toUpperCase() === code)
            .map((v) => v.id)
        );
        const cEligibleRows = eligibleRows.filter((ve) =>
          constituencyVoterIds.has(ve.voter_id)
        );
        const cEligibleCount = cEligibleRows.length;
        const cVotedCount = cEligibleRows.filter((ve) => ve.has_voted).length;
        const cParticipation =
          cEligibleCount > 0
            ? Math.round((cVotedCount / cEligibleCount) * 1000) / 10
            : 0.0;

        const hasScopedCandidates = candidateRoster.some(
          (cand) => String(cand.constituency_id || '').trim().toUpperCase() === code
        );
        const cCandidates = hasScopedCandidates
          ? candidateRoster.filter(
              (cand) => String(cand.constituency_id || '').trim().toUpperCase() === code
            )
          : candidateRoster.filter((cand) => !cand.constituency_id);

        const cCandIdSet = new Set(cCandidates.map((c) => c.candidate_id));
        const cReceipts = receiptsForElection.filter((r) => cCandIdSet.has(r.candidate_id));
        const cTotalTally = cReceipts.length;

        const cResultRows = cCandidates.map((cand) => {
          const votesVal = cReceipts.filter(
            (r) => r.candidate_id === cand.candidate_id
          ).length;
          const sharePct =
            cTotalTally > 0 ? Math.round((votesVal / cTotalTally) * 1000) / 10 : 0.0;
          return {
            id: cand.id,
            candidate_id: cand.candidate_id,
            name: cand.name,
            symbol: cand.symbol,
            description: cand.description,
            constituency_id: code,
            constituency_name: cObj ? cObj.name : code,
            party_color_key: cand.party_color_key,
            symbol_src: cand.symbol_src,
            symbol_image_url: cand.symbol_image_url,
            symbol_alt: cand.symbol_alt,
            votes: votesVal,
            vote_share_percent: sharePct,
          };
        });

        let cWinner: (typeof cResultRows)[number] | null = null;
        if (resultsVisible && cTotalTally > 0 && cResultRows.length > 0) {
          const maxV = Math.max(...cResultRows.map((r) => r.votes));
          const topR = cResultRows.filter((r) => r.votes === maxV);
          if (maxV > 0 && topR.length === 1) {
            cWinner = topR[0];
          }
        }

        return {
          constituency_id: code,
          constituency_name: cObj ? cObj.name : code,
          state_code: stateCode,
          state_name: stateName,
          turnout: {
            eligible_voters: cEligibleCount,
            votes_cast: cVotedCount,
            participation_rate_percent: cParticipation,
          },
          candidates: cCandidates,
          result_rows: cResultRows,
          total_tally: cTotalTally,
          winner: cWinner,
        };
      });
    }

    return {
      election_id: election.election_id,
      title: election.title,
      description: election.description,
      election_type: election.election_type,
      commencement_mode: election.commencement_mode,
      immediate_duration_hours: election.immediate_duration_hours || 1,
      status: statusCode,
      status_badge_class: badgeClass,
      status_label: statusLabel,
      status_sentence: statusSentence,
      start_datetime: election.start_datetime,
      end_datetime: election.end_datetime,
      finalized_at: election.finalized_at,
      created_at: election.created_at,
      updated_at: election.updated_at,
      turnout: {
        eligible_voters: eligibleCount,
        votes_cast: votedCount,
        participation_rate_percent: participationRate,
      },
      results: {
        visible: resultsVisible,
        classification: election.status === 'FINALIZED' ? 'OFFICIAL' : 'VERIFIED',
        candidates: resultRows,
      },
      result_rows: resultRows,
      total_tally: totalTally,
      official_winner: officialWinner,
      candidate_count: candidateRoster.length,
      candidate_roster: candidateRoster,
      candidates: candidateRoster,
      constituency_breakdown: constituencyBreakdown,
      blockchain_audit: {
        contract_address: election.contract_address,
        chain_id: election.chain_id,
        deployment_status: election.deployment_status,
        candidates_locked_on_chain: election.candidates_locked_on_chain,
      },
    };
  }
}

export const store = new DVSStore();
