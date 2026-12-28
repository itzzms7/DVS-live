export type ElectionStatus = 'DRAFT' | 'SCHEDULED' | 'ACTIVE' | 'CLOSED' | 'FINALIZED';

export const DVS_PARTY_COLOR_KEYS = [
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

export type PartyColorKey = (typeof DVS_PARTY_COLOR_KEYS)[number] | 'neutral';

export interface CandidateRosterItem {
  id?: number;
  candidate_id: number;
  name: string;
  symbol: string;
  description?: string;
  symbol_src: string;
  symbol_alt: string;
  constituency_id?: string;
  constituency_name?: string;
  party_color_key?: PartyColorKey;
  is_selected?: boolean;
}

export interface ElectionResultRow {
  id?: number;
  candidate_id: number;
  name: string;
  symbol: string;
  description?: string;
  symbol_src: string;
  symbol_alt: string;
  constituency_id?: string;
  constituency_name?: string;
  party_color_key?: PartyColorKey;
  votes: number;
  vote_share_percent: number;
}

export interface ElectionConstituencyBreakdown {
  constituency_id: string;
  constituency_name: string;
  state_code: string;
  state_name: string;
  turnout: {
    eligible_voters: number;
    votes_cast: number;
    participation_rate_percent: number;
  };
  candidates: CandidateRosterItem[];
  result_rows: ElectionResultRow[];
  total_tally: number;
  winner: ElectionResultRow | null;
}

export interface SubAdminElectionRecord extends PublicElectionDetail {
  constituency_id: string;
  constituency_name: string;
  constituency_candidates: CandidateRosterItem[];
  can_modify_candidates: boolean;
}

export interface PublicElectionDetail {
  election_id: number;
  title: string;
  description: string;
  election_type: 'ELECTION' | 'POLL' | 'REFERENDUM' | 'CORPORATE';
  commencement_mode: 'IMMEDIATE' | 'SCHEDULED';
  immediate_duration_hours: number;
  status: ElectionStatus;
  status_badge_class: string;
  status_label: string;
  status_sentence: string;
  start_datetime: string | null;
  end_datetime: string | null;
  finalized_at?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  turnout: {
    eligible_voters: number;
    votes_cast?: number;
    participation_rate_percent: number;
  };
  results: {
    visible: boolean;
    classification?: string;
  };
  result_rows: ElectionResultRow[];
  total_tally: number | null;
  official_winner: ElectionResultRow | null;
  candidate_count: number;
  candidate_roster: CandidateRosterItem[];
  constituency_breakdown?: ElectionConstituencyBreakdown[];
  eligible_voter_ids?: string[];
}

export interface ConstituencyRecord {
  id: number;
  constituency_id: string;
  name: string;
  admin: string;
}

export interface CohortRecord {
  id: number;
  cohort_id: string;
  name: string;
}

export interface VoterRecord {
  id: number;
  aadhar_number: string;
  voter_id: string;
  name: string;
  phone: string;
  constituency_id?: string;
  constituency_name?: string;
  cohort_id?: string;
  cohort_name?: string;
  has_voted?: boolean;
  security_flagged?: boolean;
}

export interface OfficialRecord {
  id: number;
  official_id: string;
  name: string;
  constituency_id?: string;
  constituency_name?: string;
  totp_enabled?: boolean;
  password?: string;
}

export interface WizardDetails {
  title: string;
  description: string;
  election_type: 'ELECTION' | 'POLL' | 'REFERENDUM' | 'CORPORATE';
  election_type_label: string;
  start_datetime_input: string;
  end_datetime_input: string;
}

export interface WizardCandidate {
  name: string;
  party: string;
  symbol_image_url: string;
}

export interface VoterSubmissionResult {
  registered_count?: number;
  included_count?: number;
  rejected_count: number;
  rejected_records: Array<{
    line_number: number;
    raw_line?: string;
    voter_id?: string;
    reason: string;
  }>;
}

export interface OfficialSubmissionResult {
  registered_count: number;
  rejected_count: number;
  rejected_records: Array<{
    line_number: number;
    official_id?: string;
    reason: string;
  }>;
}

export interface VerifiedReceipt {
  tx_hash: string;
  block_number: number;
  contract_address: string;
  election_id: number;
  election_title: string;
  confirmed_at: string;
  receipt_reference: string;
}

export interface AuthUser {
  id: number;
  username: string;
  name: string;
  is_superuser: boolean;
  portal_role: 'SUPER_ADMIN' | 'ELECTION_ADMIN';
  constituency_id?: string;
  constituency_name?: string;
  totp_enabled?: boolean;
  password_managed_by_env?: boolean;
}

export const WIZARD_ELECTION_TYPE_CHOICES: Array<[WizardDetails['election_type'], string]> = [
  ['ELECTION', 'Election'],
  ['POLL', 'Poll'],
  ['REFERENDUM', 'Referendum'],
  ['CORPORATE', 'Corporate / Organisational Voting'],
];
