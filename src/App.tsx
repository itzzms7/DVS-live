import { useState, useEffect, useCallback } from 'react';
import {
  AuthUser,
  CohortRecord,
  ConstituencyRecord,
  OfficialRecord,
  OfficialSubmissionResult,
  PublicElectionDetail,
  SubAdminElectionRecord,
  VerifiedReceipt,
  VoterRecord,
  WizardCandidate,
  WizardDetails,
} from './types/dvs';
import { HomeView } from './views/HomeView';
import { ElectionsView } from './views/ElectionsView';
import { ElectionDetailView } from './views/ElectionDetailView';
import { VoteView } from './views/VoteView';
import { AdminLoginView } from './views/AdminLoginView';
import { AdminScreenView } from './views/AdminScreenView';
import { ViewCountView } from './views/ViewCountView';
import { DvsLandingIntro } from './components/DvsLandingIntro';

function isLandingRoutePath(rawPath: string): boolean {
  const [pathOnly] = rawPath.split('?');
  return pathOnly === '/' || pathOnly === '' || pathOnly === '/index.html';
}

const SESSION_STORAGE_KEY = 'dvs_session_token';

function getStoredSessionToken(): string {
  try {
    return window.sessionStorage.getItem(SESSION_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

function storeSessionToken(token: string | null): void {
  try {
    if (token) {
      window.sessionStorage.setItem(SESSION_STORAGE_KEY, token);
    } else {
      window.sessionStorage.removeItem(SESSION_STORAGE_KEY);
    }
  } catch {
    // Ignore storage access errors in restricted frames
  }
}

async function apiFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  const token = getStoredSessionToken();
  if (token && !headers.has('X-DVS-Session')) {
    headers.set('X-DVS-Session', token);
  }
  const res = await fetch(input, {
    ...init,
    headers,
    credentials: 'same-origin',
  });
  const nextToken = res.headers.get('X-DVS-Session');
  if (nextToken) {
    storeSessionToken(nextToken);
  }
  const serverVersion = res.headers.get('X-DVS-Version');
  if (serverVersion) {
    const meta = document.querySelector('meta[name="dvs-version"]');
    if (meta && meta.getAttribute('content') !== serverVersion) {
      meta.setAttribute('content', serverVersion);
      window.dispatchEvent(new CustomEvent('dvs:version', { detail: serverVersion }));
    }
  }
  return res;
}

function normalizeLocalDatetimeToIso(raw: string): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return trimmed;
  if (/[zZ]$|[+-]\d{2}:\d{2}$/.test(trimmed)) {
    return trimmed;
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    return trimmed;
  }
  return parsed.toISOString();
}

export default function App() {
  const [currentPath, setCurrentPath] = useState<string>(
    () => window.location.pathname + window.location.search
  );
  const [showLandingIntro, setShowLandingIntro] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    if (!isLandingRoutePath(window.location.pathname)) return false;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return false;
    return true;
  });
  const [introMaskCovered, setIntroMaskCovered] = useState<boolean>(false);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [loginError, setLoginError] = useState<string>('');
  const [pendingTotp, setPendingTotp] = useState<{
    pendingToken: string;
    username: string;
  } | null>(null);
  const [isAuthSubmitting, setIsAuthSubmitting] = useState<boolean>(false);
  const [elections, setElections] = useState<PublicElectionDetail[]>([]);
  const [registeredVoters, setRegisteredVoters] = useState<VoterRecord[]>([]);
  const [registeredOfficials, setRegisteredOfficials] = useState<OfficialRecord[]>([]);
  const [constituencies, setConstituencies] = useState<ConstituencyRecord[]>([]);
  const [cohorts, setCohorts] = useState<CohortRecord[]>([]);
  const [subAdminElections, setSubAdminElections] = useState<SubAdminElectionRecord[]>([]);
  const [detailMessages, setDetailMessages] = useState<Record<number, string[]>>({});
  const [sessionVoter, setSessionVoter] = useState<VoterRecord | null>(null);
  const [sessionElectionId, setSessionElectionId] = useState<number | null>(null);
  const [receiptsByElectionVoter, setReceiptsByElectionVoter] = useState<
    Record<string, VerifiedReceipt>
  >({});

  const refreshElections = useCallback(async (includeAll = false) => {
    try {
      const res = await apiFetch(
        `/api/public/elections/${includeAll ? '?include_all=true' : ''}`
      );
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.elections)) {
          setElections(data.elections);
        }
      }
    } catch {
      // Keep current state if offline
    }
  }, []);

  const refreshPortalState = useCallback(async () => {
    try {
      const res = await apiFetch('/api/control/portal-state/');
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.registered_voters)) {
          setRegisteredVoters(data.registered_voters);
        }
        if (Array.isArray(data.registered_officials)) {
          setRegisteredOfficials(data.registered_officials);
        }
        if (Array.isArray(data.constituencies)) {
          setConstituencies(data.constituencies);
        }
        if (Array.isArray(data.cohorts)) {
          setCohorts(data.cohorts);
        }
        if (Array.isArray(data.subadmin_elections)) {
          setSubAdminElections(data.subadmin_elections);
        }
      }
    } catch {
      // Ignore if not authenticated
    }
  }, []);

  useEffect(() => {
    const bootstrap = async () => {
      try {
        const sessionRes = await apiFetch('/api/auth/session/');
        let isSuper = false;
        let hasStaff = false;
        if (sessionRes.ok) {
          const sessionData = await sessionRes.json();
          if (sessionData.user) {
            setUser(sessionData.user);
            hasStaff = true;
            isSuper = Boolean(sessionData.user.is_superuser);
          }
          if (sessionData.voter) {
            setSessionVoter(sessionData.voter);
          }
          if (sessionData.authenticated_election_id) {
            setSessionElectionId(sessionData.authenticated_election_id);
          }
        }
        await refreshElections(isSuper);
        if (hasStaff) {
          await refreshPortalState();
        }
      } catch {
        await refreshElections(false);
      }
    };
    bootstrap();
  }, [refreshElections, refreshPortalState]);

  useEffect(() => {
    const [pathOnly] = currentPath.split('?');
    if (
      pathOnly === '/events/' ||
      pathOnly === '/events' ||
      pathOnly === '/elections/' ||
      pathOnly === '/elections' ||
      pathOnly === '/public/elections/' ||
      pathOnly === '/vote/' ||
      pathOnly === '/vote' ||
      pathOnly === '/Vote.html' ||
      /^\/(?:events|elections)\/\d+\/?$/.test(pathOnly)
    ) {
      void refreshElections(Boolean(user?.is_superuser));
    }
  }, [currentPath, user, refreshElections]);

  useEffect(() => {
    if (showLandingIntro && !isLandingRoutePath(currentPath)) {
      setShowLandingIntro(false);
    }
  }, [currentPath, showLandingIntro]);

  useEffect(() => {
    const handlePopState = () => {
      setCurrentPath(window.location.pathname + window.location.search);
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  const navigate = useCallback((path: string) => {
    window.history.pushState({}, '', path);
    setCurrentPath(path);
    window.dispatchEvent(new CustomEvent('dvs:navigate'));
    window.scrollTo(0, 0);
  }, []);

  const handleLogout = useCallback(async () => {
    try {
      await apiFetch('/AdminLogout', {
        method: 'POST',
        headers: { Accept: 'application/json' },
      });
    } catch {
      // Ignore
    }
    storeSessionToken(null);
    setUser(null);
    setPendingTotp(null);
    setLoginError('');
    await refreshElections(false);
    navigate('/');
  }, [navigate, refreshElections]);

  const handleAdminLogin = async (username: string, password: string) => {
    setIsAuthSubmitting(true);
    try {
      const res = await apiFetch('/AdminLogin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ username, password }),
      });
      const data = await res.json().catch(() => ({}));
      if (data.requires_totp && data.pending_token) {
        setPendingTotp({
          pendingToken: data.pending_token,
          username: data.username || username,
        });
        setLoginError('');
        return;
      }
      if (!res.ok || !data.success) {
        setLoginError(data.error || 'Invalid Admin credentials!');
        return;
      }
      setPendingTotp(null);
      setUser(data.user);
      setLoginError('');
      await refreshElections(Boolean(data.user?.is_superuser));
      await refreshPortalState();
      navigate(data.redirect || '/control/?section=create-elections');
    } catch {
      setLoginError('Invalid Admin credentials!');
    } finally {
      setIsAuthSubmitting(false);
    }
  };

  const handleVerifyTotp = async (pendingToken: string, code: string) => {
    setIsAuthSubmitting(true);
    try {
      const res = await apiFetch('/api/auth/staff/verify-totp/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ pending_token: pendingToken, code }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        setLoginError(data.error || 'Invalid verification code.');
        if (res.status === 401 && String(data.error || '').toLowerCase().includes('expired')) {
          setPendingTotp(null);
        }
        return;
      }
      setPendingTotp(null);
      setUser(data.user);
      setLoginError('');
      await refreshElections(Boolean(data.user?.is_superuser));
      await refreshPortalState();
      navigate(data.redirect || '/control/?section=create-elections');
    } catch {
      setLoginError('Network error while verifying code. Please try again.');
    } finally {
      setIsAuthSubmitting(false);
    }
  };

  const handleCancelTotp = () => {
    setPendingTotp(null);
    setLoginError('');
  };

  const handleRegisterOfficialsBatch = async (
    rawInput: string
  ): Promise<OfficialSubmissionResult> => {
    try {
      const res = await apiFetch('/api/control/officials/batch/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ officials_input: rawInput }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        return {
          registered_count: 0,
          rejected_count: 1,
          rejected_records: [
            {
              line_number: 1,
              official_id: '',
              reason:
                data.error ||
                (res.status === 401 || res.status === 403
                  ? 'Superuser session expired. Please sign in again.'
                  : `Could not register officials (HTTP ${res.status}).`),
            },
          ],
        };
      }
      if (Array.isArray(data.registered_officials)) {
        setRegisteredOfficials(data.registered_officials);
      }
      if (Array.isArray(data.constituencies)) {
        setConstituencies(data.constituencies);
      }
      return {
        registered_count: data.registered_count || 0,
        rejected_count: data.rejected_count || 0,
        rejected_records: data.rejected_records || [],
      };
    } catch {
      return {
        registered_count: 0,
        rejected_count: 1,
        rejected_records: [
          {
            line_number: 1,
            official_id: '',
            reason: 'Network error while submitting officials. Please try again.',
          },
        ],
      };
    }
  };

  const handleDeleteOfficial = async (officialId: number): Promise<void> => {
    const res = await apiFetch(`/control/officials/${officialId}/delete/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data.registered_officials)) {
        setRegisteredOfficials(data.registered_officials);
      }
      if (Array.isArray(data.constituencies)) {
        setConstituencies(data.constituencies);
      }
    }
  };

  const handleResetOfficial2fa = async (officialId: number): Promise<{ error?: string }> => {
    try {
      const res = await apiFetch(`/api/control/officials/${officialId}/reset-2fa/`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        return { error: data.error || 'Could not reset 2FA for official.' };
      }
      if (Array.isArray(data.registered_officials)) {
        setRegisteredOfficials(data.registered_officials);
      }
      return {};
    } catch {
      return { error: 'Network error while resetting 2FA.' };
    }
  };

  const handleSetupTotp = async (): Promise<{
    setup_id?: string;
    qr_data_url?: string;
    manual_key?: string;
    error?: string;
  }> => {
    try {
      const res = await apiFetch('/api/auth/staff/totp/setup/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        return { error: data.error || 'Could not start authenticator setup.' };
      }
      return {
        setup_id: data.setup_id,
        qr_data_url: data.qr_data_url,
        manual_key: data.manual_key,
      };
    } catch {
      return { error: 'Network error while starting authenticator setup.' };
    }
  };

  const handleEnableTotp = async (payload: {
    setup_id: string;
    code: string;
    current_password: string;
  }): Promise<{ recovery_codes?: string[]; error?: string }> => {
    try {
      const res = await apiFetch('/api/auth/staff/totp/enable/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        return { error: data.error || 'Could not enable 2FA.' };
      }
      if (data.user) setUser(data.user);
      return { recovery_codes: data.recovery_codes || [] };
    } catch {
      return { error: 'Network error while enabling 2FA.' };
    }
  };

  const handleDisableTotp = async (payload: {
    current_password: string;
    code: string;
  }): Promise<{ error?: string }> => {
    try {
      const res = await apiFetch('/api/auth/staff/totp/disable/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        return { error: data.error || 'Could not disable 2FA.' };
      }
      if (data.user) setUser(data.user);
      return {};
    } catch {
      return { error: 'Network error while disabling 2FA.' };
    }
  };

  const handleChangeStaffPassword = async (payload: {
    current_password: string;
    new_password: string;
    confirm_password: string;
  }): Promise<{ error?: string }> => {
    try {
      const res = await apiFetch('/api/auth/staff/change-password/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        return { error: data.error || 'Could not update password.' };
      }
      if (data.user) setUser(data.user);
      return {};
    } catch {
      return { error: 'Network error while updating password.' };
    }
  };

  const handleCreateElectionFromWizard = async ({
    details,
    candidates,
    includedVoterIds,
    includedConstituencyIds,
    includedCohortIds,
  }: {
    details: WizardDetails;
    candidates: WizardCandidate[];
    includedVoterIds: string[];
    includedConstituencyIds?: string[];
    includedCohortIds?: string[];
  }): Promise<{ electionId?: number; error?: string }> => {
    try {
      const normalizedDetails: WizardDetails = {
        ...details,
        start_datetime_input: normalizeLocalDatetimeToIso(details.start_datetime_input),
        end_datetime_input: normalizeLocalDatetimeToIso(details.end_datetime_input),
      };
      const res = await apiFetch('/api/control/elections/wizard-create/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          details: normalizedDetails,
          candidates,
          includedVoterIds,
          includedConstituencyIds,
          includedCohortIds,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        return { error: data.error || 'Could not create election.' };
      }
      await refreshElections(Boolean(user?.is_superuser));
      setDetailMessages((prev) => ({
        ...prev,
        [data.electionId]: [
          `Election '${details.title}' has been created successfully.`,
        ],
      }));
      return { electionId: data.electionId };
    } catch {
      return { error: 'Could not create election.' };
    }
  };

  const handleSubAdminAddCandidate = async ({
    electionId,
    name,
    party,
    symbolImageUrl,
  }: {
    electionId: number;
    name: string;
    party: string;
    symbolImageUrl: string;
  }): Promise<{ error?: string }> => {
    try {
      const res = await apiFetch('/api/control/subadmin/candidates/add/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          election_id: electionId,
          name,
          party,
          symbol_image_url: symbolImageUrl,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        return { error: data.error || 'Could not add candidate.' };
      }
      await refreshPortalState();
      await refreshElections(false);
      return {};
    } catch {
      return { error: 'Network error while adding candidate.' };
    }
  };

  const handleSubAdminDeleteCandidate = async (
    candidateDbId: number
  ): Promise<{ error?: string }> => {
    try {
      const res = await apiFetch(`/api/control/subadmin/candidates/${candidateDbId}/delete/`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        return { error: data.error || 'Could not remove candidate.' };
      }
      await refreshPortalState();
      await refreshElections(false);
      return {};
    } catch {
      return { error: 'Network error while removing candidate.' };
    }
  };

  const handleAuthenticateVoter = async (voterId: string, electionId: number) => {
    const res = await apiFetch('/api/voter/authenticate/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ voter_id: voterId, election_id: electionId }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      return {
        success: false,
        error: data.error || 'Authentication failed.',
      };
    }

    setSessionVoter({
      id: 0,
      aadhar_number: voterId,
      voter_id: voterId,
      name: data.voter_name || 'Voter',
      phone: data.phone || '',
      constituency_id: data.constituency_id || '',
      constituency_name: data.constituency_name || '',
      cohort_id: data.cohort_id || '',
      cohort_name: data.cohort_name || '',
      has_voted: Boolean(data.has_voted),
    });
    setSessionElectionId(electionId);

    return {
      success: true,
      has_voted: Boolean(data.has_voted),
      voter_name: data.voter_name,
      voter_id_masked: data.voter_id_masked,
      constituency_id: data.constituency_id || '',
      constituency_name: data.constituency_name || '',
      cohort_id: data.cohort_id || '',
      cohort_name: data.cohort_name || '',
      election_title: data.election_title,
    };
  };

  const handleSubmitVote = async (electionId: number, candidateId: number) => {
    const res = await apiFetch('/api/voter/cast/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ election_id: electionId, candidate_id: candidateId }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      return {
        success: false,
        error: data.error || 'Vote submission failed.',
      };
    }

    if (sessionVoter) {
      const receiptKey = `${electionId}:${sessionVoter.aadhar_number}`;
      setReceiptsByElectionVoter((prev) => ({
        ...prev,
        [receiptKey]: {
          tx_hash: data.tx_hash,
          block_number: data.block_number,
          contract_address: '',
          election_id: electionId,
          election_title: data.election_title,
          confirmed_at: data.confirmed_at,
          receipt_reference: data.receipt_reference,
        },
      }));
    }

    await refreshElections(Boolean(user?.is_superuser));

    return {
      success: true,
      receipt_reference: data.receipt_reference,
      tx_hash: data.tx_hash,
      block_number: data.block_number,
      confirmed_at: data.confirmed_at,
      election_title: data.election_title,
    };
  };

  const [pathname, rawSearch = ''] = currentPath.split('?');
  const searchParams = new URLSearchParams(rawSearch);

  if (
    pathname === '/events/' ||
    pathname === '/events' ||
    pathname === '/elections/' ||
    pathname === '/elections' ||
    pathname === '/public/elections/'
  ) {
    const statusFilter =
      (searchParams.get('status') || 'ACTIVE').toUpperCase() === 'COMPLETED'
        ? 'COMPLETED'
        : 'ACTIVE';
    const activeElections = elections.filter((e) => e.status === 'ACTIVE');
    const completedElections = elections.filter(
      (e) => e.status === 'CLOSED' || e.status === 'FINALIZED'
    );
    return (
      <ElectionsView
        user={user}
        activeElections={activeElections}
        completedElections={completedElections}
        initialCategory={statusFilter}
        onNavigate={navigate}
        onLogout={handleLogout}
      />
    );
  }

  const electionDetailMatch = pathname.match(/^\/(?:events|elections)\/(\d+)\/?$/);
  if (electionDetailMatch) {
    const requestedId = Number(electionDetailMatch[1]);
    const found = elections.find((e) => e.election_id === requestedId) || null;
    const visible =
      found &&
      (found.status === 'ACTIVE' ||
        found.status === 'CLOSED' ||
        found.status === 'FINALIZED' ||
        Boolean(user?.is_superuser));
    return (
      <ElectionDetailView
        user={user}
        election={visible ? found : null}
        messages={detailMessages[requestedId] || []}
        onNavigate={navigate}
        onLogout={handleLogout}
      />
    );
  }

  if (pathname === '/vote/' || pathname === '/vote' || pathname === '/Vote.html') {
    const requestedElectionId = Number(searchParams.get('election_id') || 2026);
    const publicElections = elections.filter((e) => e.status !== 'DRAFT');
    const selectedElection =
      publicElections.find((e) => e.election_id === requestedElectionId) ||
      publicElections[0] ||
      null;
    const isSessionAuthForElection = Boolean(
      sessionVoter &&
        selectedElection &&
        sessionElectionId === selectedElection.election_id
    );
    const receiptKey =
      isSessionAuthForElection && sessionVoter && selectedElection
        ? `${selectedElection.election_id}:${sessionVoter.aadhar_number}`
        : '';
    const verifiedReceipt = receiptKey ? receiptsByElectionVoter[receiptKey] || null : null;

    return (
      <VoteView
        user={user}
        election={selectedElection}
        publicElections={publicElections}
        sessionVoter={isSessionAuthForElection ? sessionVoter : null}
        voterIsEligible={isSessionAuthForElection ? true : null}
        voterHasVoted={Boolean(verifiedReceipt || sessionVoter?.has_voted)}
        verifiedReceipt={verifiedReceipt}
        onSwitchElection={(newId) => navigate(`/vote/?election_id=${newId}`)}
        onAuthenticateVoter={handleAuthenticateVoter}
        onSubmitVote={handleSubmitVote}
        onNavigate={navigate}
        onLogout={handleLogout}
      />
    );
  }

  if (
    pathname === '/admin/' ||
    pathname === '/admin' ||
    pathname === '/Admin.html' ||
    pathname === '/AdminLogin'
  ) {
    return (
      <AdminLoginView
        user={user}
        errorData={loginError}
        pendingTotp={pendingTotp}
        isSubmitting={isAuthSubmitting}
        onLogin={handleAdminLogin}
        onVerifyTotp={handleVerifyTotp}
        onCancelTotp={handleCancelTotp}
        onNavigate={navigate}
        onLogout={handleLogout}
      />
    );
  }

  if (pathname === '/control/' || pathname === '/control') {
    if (!user) {
      return (
        <AdminLoginView
          user={null}
          errorData={loginError}
          pendingTotp={pendingTotp}
          isSubmitting={isAuthSubmitting}
          onLogin={handleAdminLogin}
          onVerifyTotp={handleVerifyTotp}
          onCancelTotp={handleCancelTotp}
          onNavigate={navigate}
          onLogout={handleLogout}
        />
      );
    }
    const rawSection = (searchParams.get('section') || '').toLowerCase();
    let activeSection: 'create-elections' | 'officials' | 'candidates' | 'security' =
      user.is_superuser ? 'create-elections' : 'candidates';
    if (rawSection === 'security') {
      activeSection = 'security';
    } else if (user.is_superuser && rawSection === 'officials') {
      activeSection = 'officials';
    }

    return (
      <AdminScreenView
        user={user}
        activeAdminSection={activeSection}
        selectedElectionId={elections[0]?.election_id}
        registeredVoters={registeredVoters}
        registeredOfficials={registeredOfficials}
        constituencies={constituencies}
        cohorts={cohorts}
        subAdminElections={subAdminElections}
        onRegisterOfficialsBatch={handleRegisterOfficialsBatch}
        onDeleteOfficial={handleDeleteOfficial}
        onResetOfficial2fa={handleResetOfficial2fa}
        onSetupTotp={handleSetupTotp}
        onEnableTotp={handleEnableTotp}
        onDisableTotp={handleDisableTotp}
        onChangePassword={handleChangeStaffPassword}
        onCreateElectionFromWizard={handleCreateElectionFromWizard}
        onSubAdminAddCandidate={handleSubAdminAddCandidate}
        onSubAdminDeleteCandidate={handleSubAdminDeleteCandidate}
        onNavigate={navigate}
        onLogout={handleLogout}
      />
    );
  }

  if (pathname === '/ViewCount' || pathname === '/ViewCountAction') {
    return (
      <ViewCountView
        user={user}
        onInspectCandidate={() => {}}
        onNavigate={navigate}
        onLogout={handleLogout}
      />
    );
  }

  return (
    <>
      {showLandingIntro && (
        <DvsLandingIntro
          onMaskCovered={() => setIntroMaskCovered(true)}
          onComplete={() => setShowLandingIntro(false)}
        />
      )}
      <HomeView
        user={user}
        introAwaitingReveal={showLandingIntro && !introMaskCovered}
        onNavigate={navigate}
        onLogout={handleLogout}
      />
    </>
  );
}
