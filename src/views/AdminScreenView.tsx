import React, { useRef, useState, useLayoutEffect, useEffect } from 'react';
import { BaseLayout } from '../components/BaseLayout';
import {
  WaterRect,
  measureOffsetRect,
  animateWaterCapsuleFlow,
} from '../utils/waterFlow';
import {
  AuthUser,
  CohortRecord,
  ConstituencyRecord,
  OfficialRecord,
  OfficialSubmissionResult,
  SubAdminElectionRecord,
  VoterRecord,
  VoterSubmissionResult,
  WIZARD_ELECTION_TYPE_CHOICES,
  WizardCandidate,
  WizardDetails,
} from '../types/dvs';

interface AdminScreenViewProps {
  user: AuthUser;
  activeAdminSection: 'create-elections' | 'officials' | 'candidates' | 'security';
  selectedElectionId?: number;
  registeredVoters: VoterRecord[];
  registeredOfficials: OfficialRecord[];
  constituencies?: ConstituencyRecord[];
  cohorts?: CohortRecord[];
  subAdminElections?: SubAdminElectionRecord[];
  onRegisterOfficialsBatch: (rawInput: string) => Promise<OfficialSubmissionResult>;
  onDeleteOfficial: (officialId: number) => Promise<void>;
  onResetOfficial2fa?: (officialId: number) => Promise<{ error?: string }>;
  onSetupTotp?: () => Promise<{
    setup_id?: string;
    qr_data_url?: string;
    manual_key?: string;
    error?: string;
  }>;
  onEnableTotp?: (payload: {
    setup_id: string;
    code: string;
    current_password: string;
  }) => Promise<{ recovery_codes?: string[]; error?: string }>;
  onDisableTotp?: (payload: {
    current_password: string;
    code: string;
  }) => Promise<{ error?: string }>;
  onChangePassword?: (payload: {
    current_password: string;
    new_password: string;
    confirm_password: string;
  }) => Promise<{ error?: string }>;
  onCreateElectionFromWizard: (payload: {
    details: WizardDetails;
    candidates: WizardCandidate[];
    includedVoterIds: string[];
    includedConstituencyIds?: string[];
    includedCohortIds?: string[];
  }) => Promise<{ electionId?: number; error?: string }>;
  onSubAdminAddCandidate?: (payload: {
    electionId: number;
    name: string;
    party: string;
    symbolImageUrl: string;
  }) => Promise<{ error?: string }>;
  onSubAdminDeleteCandidate?: (candidateDbId: number) => Promise<{ error?: string }>;
  onNavigate: (path: string) => void;
  onLogout: () => void;
}

function resolveDefaultSymbolForParty(party: string): string {
  const lower = party.toLowerCase();
  if (lower.includes('bjp') || lower.includes('bharatiya')) return '/static/symbols/bjp.png';
  if (lower.includes('samajwadi') || lower.includes('samajvadi')) {
    return '/static/symbols/samajvadi.png';
  }
  return '/static/symbols/congress.png';
}

const FALLBACK_CONSTITUENCIES: ConstituencyRecord[] = [
  { id: 1, constituency_id: '12BLY', name: 'Bellary Central', admin: '' },
  { id: 2, constituency_id: '12BLR', name: 'Bengaluru North', admin: '' },
  { id: 3, constituency_id: '12MYS', name: 'Mysuru Palace', admin: '' },
  { id: 4, constituency_id: '27MUM', name: 'Mumbai South', admin: '' },
  { id: 5, constituency_id: '07DEL', name: 'New Delhi Central', admin: '' },
];

export const AdminScreenView: React.FC<AdminScreenViewProps> = ({
  user,
  activeAdminSection,
  selectedElectionId,
  registeredVoters,
  registeredOfficials,
  constituencies,
  cohorts,
  subAdminElections = [],
  onRegisterOfficialsBatch,
  onDeleteOfficial,
  onResetOfficial2fa,
  onSetupTotp,
  onEnableTotp,
  onDisableTotp,
  onChangePassword,
  onCreateElectionFromWizard,
  onSubAdminAddCandidate,
  onSubAdminDeleteCandidate,
  onNavigate,
  onLogout,
}) => {
  const activeConstituencies =
    constituencies && constituencies.length > 0 ? constituencies : FALLBACK_CONSTITUENCIES;
  const activeCohorts = cohorts || [];

  const formatConstituencyLabel = (rawCode?: string, fallbackName?: string): string => {
    const code = (rawCode || '').trim().toUpperCase();
    if (!code) return '—';
    const matched = activeConstituencies.find((c) => c.constituency_id.toUpperCase() === code);
    const name = fallbackName || matched?.name || '';
    return name ? `${code} (${name})` : code;
  };

  const formatOfficialConstituency = (official: OfficialRecord): string =>
    formatConstituencyLabel(official.constituency_id, official.constituency_name);

  // Create Elections Wizard State
  const [wizardStep, setWizardStep] = useState<1 | 2 | 3 | 4>(1);
  const [wizardError, setWizardError] = useState('');
  const [wizardSuccess, setWizardSuccess] = useState('');
  const [isCreatingElection, setIsCreatingElection] = useState(false);
  const isCreatingElectionRef = useRef(false);
  const [wizardDetails, setWizardDetails] = useState<WizardDetails>({
    title: '',
    description: '',
    election_type: 'ELECTION',
    election_type_label: 'Election',
    start_datetime_input: '',
    end_datetime_input: '',
  });
  const [wizardCandidates, setWizardCandidates] = useState<WizardCandidate[]>([]);
  const [candidateNameInput, setCandidateNameInput] = useState('');
  const [candidatePartyInput, setCandidatePartyInput] = useState('');
  const [candidateSymbolUrlInput, setCandidateSymbolUrlInput] = useState('');
  const [includedVoterIds, setIncludedVoterIds] = useState<string[]>([]);
  const [includedConstituencyIds, setIncludedConstituencyIds] = useState<string[]>([]);
  const [includedCohortIds, setIncludedCohortIds] = useState<string[]>([]);
  const [includedVotersTextarea, setIncludedVotersTextarea] = useState('');
  const [wizardVoterSubmissionResult, setWizardVoterSubmissionResult] =
    useState<VoterSubmissionResult | null>(null);

  const isDelegatedElectionType = wizardDetails.election_type === 'ELECTION';
  const groupTerm = isDelegatedElectionType ? 'Constituency' : 'Cohort';
  const groupTermLower = isDelegatedElectionType ? 'constituency' : 'cohort';
  const groupTermPlural = isDelegatedElectionType ? 'Constituencies' : 'Cohorts';

  // Officials Section State
  const [officialsInputValue, setOfficialsInputValue] = useState('');
  const [officialSubmissionResult, setOfficialSubmissionResult] =
    useState<OfficialSubmissionResult | null>(null);
  const [confirmingDeleteOfficialId, setConfirmingDeleteOfficialId] = useState<number | null>(null);
  const [official2faNotice, setOfficial2faNotice] = useState('');

  // Security Section State (TOTP 2FA & Password Change)
  const [totpSetupData, setTotpSetupData] = useState<{
    setup_id: string;
    qr_data_url: string;
    manual_key: string;
  } | null>(null);
  const [totpSetupPassword, setTotpSetupPassword] = useState('');
  const [totpSetupCode, setTotpSetupCode] = useState('');
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [disableTotpPassword, setDisableTotpPassword] = useState('');
  const [disableTotpCode, setDisableTotpCode] = useState('');
  const [totpFeedback, setTotpFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const [isTotpSubmitting, setIsTotpSubmitting] = useState(false);

  const [currentPwdInput, setCurrentPwdInput] = useState('');
  const [newPwdInput, setNewPwdInput] = useState('');
  const [confirmPwdInput, setConfirmPwdInput] = useState('');
  const [pwdFeedback, setPwdFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const [isPwdSubmitting, setIsPwdSubmitting] = useState(false);

  // Sub-Admin Candidates Section State
  const [selectedSubAdminElectionId, setSelectedSubAdminElectionId] = useState<number>(
    () => subAdminElections[0]?.election_id || 0
  );
  const [subCandidateNameInput, setSubCandidateNameInput] = useState('');
  const [subCandidatePartyInput, setSubCandidatePartyInput] = useState('');
  const [subCandidateSymbolUrlInput, setSubCandidateSymbolUrlInput] = useState('');
  const [subCandidateError, setSubCandidateError] = useState('');
  const [subCandidateSuccess, setSubCandidateSuccess] = useState('');
  const [isSubmittingSubCandidate, setIsSubmittingSubCandidate] = useState(false);
  const [confirmingDeleteSubCandidateId, setConfirmingDeleteSubCandidateId] = useState<
    number | null
  >(null);

  useEffect(() => {
    if (subAdminElections.length === 0) {
      setSelectedSubAdminElectionId(0);
      return;
    }
    const exists = subAdminElections.some((e) => e.election_id === selectedSubAdminElectionId);
    if (!exists) {
      setSelectedSubAdminElectionId(subAdminElections[0].election_id);
    }
  }, [subAdminElections, selectedSubAdminElectionId]);

  const activeSubAdminElection =
    subAdminElections.find((e) => e.election_id === selectedSubAdminElectionId) ||
    subAdminElections[0] ||
    null;

  const wizardIncludedVoters = registeredVoters.filter((v) =>
    includedVoterIds.includes(v.aadhar_number)
  );

  const includedGroupSummaries = isDelegatedElectionType
    ? includedConstituencyIds.map((rawCode) => {
        const code = rawCode.trim().toUpperCase();
        const matched = activeConstituencies.find((c) => c.constituency_id.toUpperCase() === code);
        const voterCount = wizardIncludedVoters.filter(
          (v) => (v.constituency_id || '').trim().toUpperCase() === code
        ).length;
        return {
          group_id: code,
          name: matched?.name || '—',
          voter_count: voterCount,
        };
      })
    : includedCohortIds.map((rawCode) => {
        const code = rawCode.trim().toUpperCase();
        const matched = activeCohorts.find((c) => c.cohort_id.toUpperCase() === code);
        const voterCount = wizardIncludedVoters.filter(
          (v) => (v.cohort_id || '').trim().toUpperCase() === code
        ).length;
        return {
          group_id: code,
          name: matched?.name || '—',
          voter_count: voterCount,
        };
      });

  const wizardStepperRef = useRef<HTMLOListElement | null>(null);
  const lastWizardStepRectRef = useRef<WaterRect | null>(null);
  const prevWizardStepRef = useRef<number>(wizardStep);

  useLayoutEffect(() => {
    if (activeAdminSection !== 'create-elections' || !user.is_superuser) {
      lastWizardStepRectRef.current = null;
      prevWizardStepRef.current = wizardStep;
      return;
    }
    const stepperEl = wizardStepperRef.current;
    if (!stepperEl) return;
    const activeStepEl = stepperEl.querySelector<HTMLElement>('.wizard-step-item.is-active');
    const nextRect = measureOffsetRect(activeStepEl);
    if (!activeStepEl || !nextRect) return;
    const stepChanged = prevWizardStepRef.current !== wizardStep;
    prevWizardStepRef.current = wizardStep;
    const prevRect = lastWizardStepRectRef.current;
    lastWizardStepRectRef.current = nextRect;
    if (!stepChanged && prevRect) {
      return;
    }
    animateWaterCapsuleFlow(activeStepEl, prevRect, nextRect, {
      duration: 620,
      bloomDuration: 450,
      skipInitialBloom: true,
    });
  }, [wizardStep, isDelegatedElectionType, activeAdminSection, user.is_superuser]);

  useEffect(() => {
    if (activeAdminSection !== 'create-elections' || !user.is_superuser) return;
    const stepperEl = wizardStepperRef.current;
    if (!stepperEl) return;
    let cancelled = false;
    const syncActiveStepRect = () => {
      if (cancelled) return;
      const activeStepEl = stepperEl.querySelector<HTMLElement>('.wizard-step-item.is-active');
      const rect = measureOffsetRect(activeStepEl);
      if (rect) {
        lastWizardStepRectRef.current = rect;
      }
    };
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(syncActiveStepRect);
      observer.observe(stepperEl);
    }
    window.addEventListener('resize', syncActiveStepRect, { passive: true });
    document.fonts?.ready.then(syncActiveStepRect).catch(() => {});
    return () => {
      cancelled = true;
      observer?.disconnect();
      window.removeEventListener('resize', syncActiveStepRect);
    };
  }, [activeAdminSection, user.is_superuser]);

  // Step 1 handler
  const handleStep1Submit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setWizardError('');
    setWizardSuccess('');

    const title = wizardDetails.title.trim();
    const desc = wizardDetails.description.trim();
    const startRaw = wizardDetails.start_datetime_input.trim();
    const endRaw = wizardDetails.end_datetime_input.trim();

    if (!title) {
      setWizardError('Election name is required.');
      return;
    }
    if (!desc) {
      setWizardError('Election description is required.');
      return;
    }
    if (!startRaw || !endRaw) {
      setWizardError('Both voting start and end date/time are required.');
      return;
    }
    const startDate = new Date(startRaw);
    const endDate = new Date(endRaw);
    if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
      setWizardError('Enter valid voting start and end dates.');
      return;
    }
    if (endDate <= startDate) {
      setWizardError('Voting end date and time must be after the start date and time.');
      return;
    }

    const labelEntry = WIZARD_ELECTION_TYPE_CHOICES.find(
      ([code]) => code === wizardDetails.election_type
    );
    setWizardDetails((prev) => ({
      ...prev,
      title,
      description: desc,
      election_type_label: labelEntry ? labelEntry[1] : 'Election',
    }));
    if (wizardDetails.election_type === 'ELECTION') {
      setWizardCandidates([]);
      setWizardStep(3);
    } else {
      setWizardStep(2);
    }
  };

  const handleCandidateFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) {
      setCandidateSymbolUrlInput('');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setCandidateSymbolUrlInput(reader.result);
      }
    };
    reader.readAsDataURL(file);
  };

  const addWizardCandidateRecord = (): boolean => {
    const name = candidateNameInput.trim();
    const party = candidatePartyInput.trim();
    if (!name) {
      setWizardError('Candidate name is required.');
      return false;
    }
    if (name.length > 150) {
      setWizardError('Candidate name cannot exceed 150 characters.');
      return false;
    }
    if (!party) {
      setWizardError('Party name is required.');
      return false;
    }
    if (party.length > 100) {
      setWizardError('Party name cannot exceed 100 characters.');
      return false;
    }
    const symbolUrl = candidateSymbolUrlInput || resolveDefaultSymbolForParty(party);
    setWizardCandidates((prev) => [
      ...prev,
      { name, party, symbol_image_url: symbolUrl },
    ]);
    setCandidateNameInput('');
    setCandidatePartyInput('');
    setCandidateSymbolUrlInput('');
    const fileInp = document.getElementById('wizard-candidate-symbol') as HTMLInputElement | null;
    if (fileInp) fileInp.value = '';
    setWizardSuccess(`Candidate '${name}' (${party}) added.`);
    return true;
  };

  const validateAndIncludeWizardVoters = (rawText: string): VoterSubmissionResult => {
    const lines = rawText.split(/\r?\n/);
    const updatedSet = new Set(includedVoterIds);
    const updatedGroupSet = new Set(
      isDelegatedElectionType ? includedConstituencyIds : includedCohortIds
    );
    let includedCount = 0;
    const rejectedRecords: VoterSubmissionResult['rejected_records'] = [];

    lines.forEach((rawLine, idx) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      const lineNumber = idx + 1;
      const upper = trimmed.toUpperCase();

      const validFormat = isDelegatedElectionType
        ? /^\d{2}[A-Z]{3}$/.test(upper)
        : /^[A-Z0-9]{2,12}$/.test(upper);
      if (!validFormat) {
        rejectedRecords.push({
          line_number: lineNumber,
          voter_id: trimmed,
          reason: isDelegatedElectionType
            ? 'Enter a valid 5-character Constituency ID (e.g. 12BLY). Inclusion by individual Voter ID is disabled.'
            : 'Enter a valid Cohort ID (2–12 letters or digits, e.g. CSE26). Inclusion by individual Voter ID is disabled.',
        });
        return;
      }

      const knownGroup = isDelegatedElectionType
        ? activeConstituencies.find((c) => c.constituency_id.toUpperCase() === upper)
        : activeCohorts.find((c) => c.cohort_id.toUpperCase() === upper);
      const matchingVoters = registeredVoters.filter((v) => {
        const val = isDelegatedElectionType ? v.constituency_id : v.cohort_id;
        return (val || '').trim().toUpperCase() === upper;
      });
      if (!knownGroup && matchingVoters.length === 0) {
        rejectedRecords.push({
          line_number: lineNumber,
          voter_id: upper,
          reason: `${groupTerm} ID '${upper}' does not exist.`,
        });
        return;
      }
      if (matchingVoters.length === 0) {
        rejectedRecords.push({
          line_number: lineNumber,
          voter_id: upper,
          reason: `No registered voters found in ${groupTermLower} '${upper}'.`,
        });
        return;
      }
      updatedGroupSet.add(upper);
      matchingVoters.forEach((v) => {
        if (!updatedSet.has(v.aadhar_number)) {
          updatedSet.add(v.aadhar_number);
          includedCount += 1;
        }
      });
    });

    setIncludedVoterIds(Array.from(updatedSet));
    if (isDelegatedElectionType) {
      setIncludedConstituencyIds(Array.from(updatedGroupSet));
    } else {
      setIncludedCohortIds(Array.from(updatedGroupSet));
    }
    const result: VoterSubmissionResult = {
      included_count: includedCount,
      rejected_count: rejectedRecords.length,
      rejected_records: rejectedRecords,
    };
    setWizardVoterSubmissionResult(result);
    if (rejectedRecords.length === 0) {
      setIncludedVotersTextarea('');
    }
    return result;
  };

  const handleRemoveIncludedGroup = (code: string) => {
    const upper = code.trim().toUpperCase();
    if (isDelegatedElectionType) {
      setIncludedConstituencyIds((prev) => prev.filter((id) => id.toUpperCase() !== upper));
    } else {
      setIncludedCohortIds((prev) => prev.filter((id) => id.toUpperCase() !== upper));
    }
    setIncludedVoterIds((prev) =>
      prev.filter((voterId) => {
        const voter = registeredVoters.find((v) => v.aadhar_number === voterId);
        const val = isDelegatedElectionType ? voter?.constituency_id : voter?.cohort_id;
        return (val || '').trim().toUpperCase() !== upper;
      })
    );
    setWizardError('');
    setWizardSuccess(`Removed ${groupTermLower} '${upper}'.`);
  };

  const isSubmittingOfficialsRef = useRef(false);

  const handleOfficialsSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (isSubmittingOfficialsRef.current) return;
    if (!officialsInputValue.trim()) {
      setOfficialSubmissionResult({
        registered_count: 0,
        rejected_count: 1,
        rejected_records: [
          {
            line_number: 1,
            official_id: '',
            reason:
              'Enter at least one official record in the format: OfficialID, Name, Password, ConstituencyID.',
          },
        ],
      });
      return;
    }
    isSubmittingOfficialsRef.current = true;
    try {
      const res = await onRegisterOfficialsBatch(officialsInputValue);
      setOfficialSubmissionResult(res);
      if (res.rejected_count === 0) {
        setOfficialsInputValue('');
      }
    } finally {
      isSubmittingOfficialsRef.current = false;
    }
  };

  const handleSubCandidateFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) {
      setSubCandidateSymbolUrlInput('');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setSubCandidateSymbolUrlInput(reader.result);
      }
    };
    reader.readAsDataURL(file);
  };

  const handleSubAdminCandidateSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (isSubmittingSubCandidate || !onSubAdminAddCandidate || !activeSubAdminElection) return;
    setSubCandidateError('');
    setSubCandidateSuccess('');

    const name = subCandidateNameInput.trim();
    const party = subCandidatePartyInput.trim();
    if (!name) {
      setSubCandidateError('Candidate name is required.');
      return;
    }
    if (name.length > 150) {
      setSubCandidateError('Candidate name cannot exceed 150 characters.');
      return;
    }
    if (!party) {
      setSubCandidateError('Party name is required.');
      return;
    }
    if (party.length > 100) {
      setSubCandidateError('Party name cannot exceed 100 characters.');
      return;
    }

    const symbolUrl = subCandidateSymbolUrlInput || resolveDefaultSymbolForParty(party);
    setIsSubmittingSubCandidate(true);
    try {
      const out = await onSubAdminAddCandidate({
        electionId: activeSubAdminElection.election_id,
        name,
        party,
        symbolImageUrl: symbolUrl,
      });
      if (out.error) {
        setSubCandidateError(out.error);
      } else {
        setSubCandidateNameInput('');
        setSubCandidatePartyInput('');
        setSubCandidateSymbolUrlInput('');
        const fileInp = document.getElementById(
          'subadmin-candidate-symbol'
        ) as HTMLInputElement | null;
        if (fileInp) fileInp.value = '';
        setSubCandidateSuccess(
          `Candidate '${name}' (${party}) added for constituency ${formatConstituencyLabel(
            user.constituency_id,
            user.constituency_name
          )}.`
        );
      }
    } finally {
      setIsSubmittingSubCandidate(false);
    }
  };

  return (
    <BaseLayout
      title="Election Administration Portal — DVS"
      isControlPortal
      activeAdminSection={activeAdminSection}
      user={user}
      onNavigate={onNavigate}
      onLogout={onLogout}
      hideFooter
    >
      <div
        id="control-portal-root"
        className="admin-portal-shell"
        data-election-id={selectedElectionId || ''}
        data-portal-role={user.portal_role}
        data-election-role={user.portal_role}
        data-can-manage-platform={user.is_superuser ? 'true' : 'false'}
        data-can-write-election="true"
        data-can-worker-assist="true"
        data-is-auditor="false"
        data-active-section={activeAdminSection}
      >
        {activeAdminSection === 'create-elections' && user.is_superuser && (
          <div className="container voters-admin-container">
            <div className="voters-admin-stack">
              <section
                className="card voters-admin-section"
                aria-labelledby="create-election-wizard-heading"
              >
                <div className="voters-section-header">
                  <h1 id="create-election-wizard-heading">Create Elections</h1>
                  <p className="voters-format-hint">
                    {isDelegatedElectionType
                      ? 'Configure election details and include constituencies. Assigned Constituency Sub-Admins add candidates for their constituency.'
                      : 'Complete all four steps to configure and launch a new ballot.'}
                  </p>
                </div>

                <ol
                  ref={wizardStepperRef}
                  className="wizard-stepper"
                  aria-label="Create Election Steps"
                >
                  <li
                    className={`wizard-step-item ${
                      wizardStep === 1 ? 'is-active' : wizardStep > 1 ? 'is-complete' : ''
                    }`}
                    aria-current={wizardStep === 1 ? 'step' : undefined}
                  >
                    <span className="wizard-step-num">1</span>
                    <span className="wizard-step-label">Details</span>
                  </li>
                  <li
                    className={`wizard-step-item ${
                      isDelegatedElectionType
                        ? 'is-collapsed'
                        : wizardStep === 2
                        ? 'is-active'
                        : wizardStep > 2
                        ? 'is-complete'
                        : ''
                    }`}
                    aria-hidden={isDelegatedElectionType ? 'true' : undefined}
                    aria-current={!isDelegatedElectionType && wizardStep === 2 ? 'step' : undefined}
                  >
                    <span className="wizard-step-num">2</span>
                    <span className="wizard-step-label">Candidates</span>
                  </li>
                  <li
                    className={`wizard-step-item ${
                      wizardStep === 3 ? 'is-active' : wizardStep > 3 ? 'is-complete' : ''
                    }`}
                    aria-current={wizardStep === 3 ? 'step' : undefined}
                  >
                    <span className="wizard-step-num">{isDelegatedElectionType ? '2' : '3'}</span>
                    <span className="wizard-step-label">Voters</span>
                  </li>
                  <li
                    className={`wizard-step-item ${wizardStep === 4 ? 'is-active' : ''}`}
                    aria-current={wizardStep === 4 ? 'step' : undefined}
                  >
                    <span className="wizard-step-num">{isDelegatedElectionType ? '3' : '4'}</span>
                    <span className="wizard-step-label">Review</span>
                  </li>
                </ol>

                {wizardError && (
                  <div className="voters-submission-feedback is-error" role="alert">
                    <p className="voters-rejected-reason">{wizardError}</p>
                  </div>
                )}

                {wizardSuccess && (
                  <div className="voters-submission-feedback is-success" role="status">
                    <p className="voters-feedback-metric">
                      <strong>{wizardSuccess}</strong>
                    </p>
                  </div>
                )}

                <div key={`wizard-step-${wizardStep}`} className="wizard-step-panel">
                {wizardStep === 1 && (
                  <form
                    method="post"
                    action="/control/?section=create-elections"
                    className="voters-add-form"
                    noValidate
                    onSubmit={handleStep1Submit}
                  >
                    <input type="hidden" name="section" value="create-elections" />
                    <input type="hidden" name="wizard_action" value="step1_next" />

                    <div className="form-group">
                      <label htmlFor="wizard-election-title">Name</label>
                      <input
                        type="text"
                        id="wizard-election-title"
                        name="election_title"
                        className="wizard-input"
                        maxLength={200}
                        value={wizardDetails.title}
                        onChange={(e) =>
                          setWizardDetails((prev) => ({ ...prev, title: e.target.value }))
                        }
                        placeholder="e.g., 2026 General Assembly Election"
                        required
                      />
                    </div>

                    <div className="form-group">
                      <label htmlFor="wizard-election-description">Description</label>
                      <textarea
                        id="wizard-election-description"
                        name="election_description"
                        rows={3}
                        className="voters-textarea wizard-desc-textarea"
                        placeholder="Provide a concise description of the election purpose and scope."
                        value={wizardDetails.description}
                        onChange={(e) =>
                          setWizardDetails((prev) => ({ ...prev, description: e.target.value }))
                        }
                        required
                      />
                    </div>

                    <div className="form-group">
                      <label htmlFor="wizard-election-type">Type</label>
                      <select
                        id="wizard-election-type"
                        name="election_type"
                        className="wizard-select"
                        value={wizardDetails.election_type}
                        onChange={(e) => {
                          const nextType = e.target.value as WizardDetails['election_type'];
                          if ((wizardDetails.election_type === 'ELECTION') !== (nextType === 'ELECTION')) {
                            setIncludedVoterIds([]);
                            setIncludedConstituencyIds([]);
                            setIncludedCohortIds([]);
                            setIncludedVotersTextarea('');
                            setWizardVoterSubmissionResult(null);
                          }
                          setWizardDetails((prev) => ({
                            ...prev,
                            election_type: nextType,
                          }));
                        }}
                        required
                      >
                        {WIZARD_ELECTION_TYPE_CHOICES.map(([code, label]) => (
                          <option key={code} value={code}>
                            {label}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="wizard-schedule-grid">
                      <div className="form-group">
                        <label htmlFor="wizard-start-datetime">Starts</label>
                        <input
                          type="datetime-local"
                          id="wizard-start-datetime"
                          name="start_datetime"
                          className="wizard-input wizard-datetime"
                          value={wizardDetails.start_datetime_input}
                          onChange={(e) =>
                            setWizardDetails((prev) => ({
                              ...prev,
                              start_datetime_input: e.target.value,
                            }))
                          }
                          required
                        />
                      </div>

                      <div className="form-group">
                        <label htmlFor="wizard-end-datetime">Ends</label>
                        <input
                          type="datetime-local"
                          id="wizard-end-datetime"
                          name="end_datetime"
                          className="wizard-input wizard-datetime"
                          value={wizardDetails.end_datetime_input}
                          onChange={(e) =>
                            setWizardDetails((prev) => ({
                              ...prev,
                              end_datetime_input: e.target.value,
                            }))
                          }
                          required
                        />
                      </div>
                    </div>

                    <div className="wizard-nav-actions">
                      <button type="submit" className="btn btn-primary">
                        Next
                      </button>
                    </div>
                  </form>
                )}

                {wizardStep === 2 && !isDelegatedElectionType && (
                  <div className="wizard-step-stack">
                    <form
                      method="post"
                      action="/control/?section=create-elections"
                      encType="multipart/form-data"
                      className="voters-add-form"
                      noValidate
                      onSubmit={(e) => e.preventDefault()}
                    >
                      <input type="hidden" name="section" value="create-elections" />

                      <div className="wizard-candidate-fields">
                        <div className="form-group">
                          <label htmlFor="wizard-candidate-name">Candidate</label>
                          <input
                            type="text"
                            id="wizard-candidate-name"
                            name="candidate_name"
                            className="wizard-input"
                            maxLength={150}
                            value={candidateNameInput}
                            onChange={(e) => setCandidateNameInput(e.target.value)}
                            placeholder="e.g., Meera Nair"
                          />
                        </div>

                        <div className="form-group">
                          <label htmlFor="wizard-candidate-party">Party</label>
                          <input
                            type="text"
                            id="wizard-candidate-party"
                            name="candidate_party"
                            className="wizard-input"
                            maxLength={100}
                            value={candidatePartyInput}
                            onChange={(e) => setCandidatePartyInput(e.target.value)}
                            placeholder="e.g., Civic Progress Alliance"
                          />
                        </div>

                        <div className="form-group">
                          <label htmlFor="wizard-candidate-symbol">Symbol</label>
                          <input
                            type="file"
                            id="wizard-candidate-symbol"
                            name="candidate_symbol_image"
                            className="wizard-file-input"
                            accept="image/png,image/jpeg,image/webp"
                            onChange={handleCandidateFileChange}
                          />
                        </div>
                      </div>

                      <div className="voters-form-actions">
                        <button
                          type="button"
                          name="wizard_action"
                          value="add_candidate"
                          className="btn btn-secondary"
                          onClick={() => {
                            setWizardError('');
                            setWizardSuccess('');
                            addWizardCandidateRecord();
                          }}
                        >
                          Add
                        </button>
                      </div>

                      <div className="wizard-candidates-block">
                        <h2 className="wizard-sub-heading">
                          Candidates ({wizardCandidates.length})
                        </h2>
                        {wizardCandidates.length > 0 ? (
                          <div className="voters-table-wrapper">
                            <table className="voters-table">
                              <thead>
                                <tr>
                                  <th scope="col">#</th>
                                  <th scope="col">Candidate</th>
                                  <th scope="col">Party</th>
                                  <th scope="col">Symbol</th>
                                  <th scope="col">Action</th>
                                </tr>
                              </thead>
                              <tbody>
                                {wizardCandidates.map((cand, idx) => (
                                  <tr key={idx}>
                                    <td className="voters-col-id">{idx + 1}</td>
                                    <td className="voters-col-name">{cand.name}</td>
                                    <td>{cand.party}</td>
                                    <td>
                                      <img
                                        src={cand.symbol_image_url}
                                        alt={`${cand.party} symbol`}
                                        className="wizard-symbol-thumb"
                                      />
                                    </td>
                                    <td className="officials-col-action">
                                      <button
                                        type="button"
                                        name="wizard_action"
                                        value="remove_candidate"
                                        className="btn btn-secondary btn-sm"
                                        onClick={() => {
                                          const removed = wizardCandidates[idx];
                                          setWizardCandidates((prev) =>
                                            prev.filter((_, i) => i !== idx)
                                          );
                                          setWizardError('');
                                          setWizardSuccess(
                                            `Removed candidate '${removed?.name || ''}'.`
                                          );
                                        }}
                                      >
                                        Remove
                                      </button>
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        ) : (
                          <p className="voters-empty-state">
                            No candidates added yet. Use the form above to add candidates.
                          </p>
                        )}
                      </div>

                      <div className="wizard-nav-actions wizard-nav-between">
                        <button
                          type="button"
                          name="wizard_action"
                          value="go_back"
                          className="btn btn-secondary"
                          onClick={() => {
                            setWizardError('');
                            setWizardSuccess('');
                            setWizardStep(1);
                          }}
                        >
                          Back
                        </button>
                        <button
                          type="button"
                          name="wizard_action"
                          value="step2_next"
                          className="btn btn-primary"
                          onClick={() => {
                            setWizardError('');
                            setWizardSuccess('');
                            let currentCount = wizardCandidates.length;
                            if (candidateNameInput.trim() || candidatePartyInput.trim()) {
                              const ok = addWizardCandidateRecord();
                              if (!ok) return;
                              currentCount += 1;
                            }
                            if (currentCount === 0) {
                              setWizardError(
                                'Add at least one candidate with a party name and symbol image before proceeding.'
                              );
                              return;
                            }
                            setWizardStep(3);
                          }}
                        >
                          Next
                        </button>
                      </div>
                    </form>
                  </div>
                )}

                {wizardStep === 3 && (
                  <div className="wizard-step-stack">
                    {wizardVoterSubmissionResult && (
                      <div
                        className={`voters-submission-feedback ${
                          wizardVoterSubmissionResult.rejected_count > 0 &&
                          (wizardVoterSubmissionResult.included_count || 0) === 0
                            ? 'is-error'
                            : wizardVoterSubmissionResult.rejected_count > 0
                            ? 'is-partial'
                            : 'is-success'
                        }`}
                        role="status"
                        aria-live="polite"
                      >
                        <div className="voters-feedback-counts">
                          <p className="voters-feedback-metric">
                            <span className="voters-feedback-label">Included:</span>{' '}
                            <strong className="voters-feedback-value">
                              {wizardVoterSubmissionResult.included_count || 0}
                            </strong>
                          </p>
                          <p className="voters-feedback-metric">
                            <span className="voters-feedback-label">Rejected:</span>{' '}
                            <strong className="voters-feedback-value">
                              {wizardVoterSubmissionResult.rejected_count}
                            </strong>
                          </p>
                        </div>

                        {wizardVoterSubmissionResult.rejected_records.length > 0 && (
                          <div className="voters-rejected-block">
                            <p className="voters-rejected-title">Rejected</p>
                            <ul className="voters-rejected-list">
                              {wizardVoterSubmissionResult.rejected_records.map((item, idx) => (
                                <li key={idx} className="voters-rejected-item">
                                  <span className="voters-rejected-line">
                                    Line {item.line_number}
                                    {item.voter_id ? ` (${item.voter_id})` : ''}:
                                  </span>{' '}
                                  <span className="voters-rejected-reason">{item.reason}</span>
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}
                      </div>
                    )}

                    <form
                      method="post"
                      action="/control/?section=create-elections"
                      className="voters-add-form"
                      noValidate
                      onSubmit={(e) => e.preventDefault()}
                    >
                      <input type="hidden" name="section" value="create-elections" />

                      <div className="form-group">
                        <label htmlFor="wizard-included-voters-textarea">
                          {groupTerm} IDs
                        </label>
                        <textarea
                          id="wizard-included-voters-textarea"
                          name="included_voters_input"
                          rows={5}
                          className="voters-textarea"
                          placeholder={isDelegatedElectionType ? '12BLY\n12BLR\n12MYS' : 'CSE26\nFIN01'}
                          value={includedVotersTextarea}
                          onChange={(e) => setIncludedVotersTextarea(e.target.value)}
                        />
                      </div>

                      <div className="voters-form-actions">
                        <button
                          type="button"
                          name="wizard_action"
                          value="include_voters"
                          className="btn btn-secondary"
                          onClick={() => {
                            setWizardError('');
                            validateAndIncludeWizardVoters(includedVotersTextarea);
                          }}
                        >
                          Include
                        </button>
                      </div>

                      <div className="wizard-candidates-block">
                        <h2 className="wizard-sub-heading">
                          {groupTermPlural} ({includedGroupSummaries.length})
                        </h2>
                        {includedGroupSummaries.length > 0 ? (
                          <div className="voters-table-wrapper">
                            <table className="voters-table">
                              <thead>
                                <tr>
                                  <th scope="col">{groupTerm} ID</th>
                                  <th scope="col">Name</th>
                                  <th scope="col">Voters</th>
                                  <th scope="col">Action</th>
                                </tr>
                              </thead>
                              <tbody>
                                {includedGroupSummaries.map((item) => (
                                  <tr key={item.group_id}>
                                    <td className="voters-col-id">{item.group_id}</td>
                                    <td className="voters-col-name">{item.name}</td>
                                    <td className="voters-col-phone">{item.voter_count}</td>
                                    <td className="officials-col-action">
                                      <button
                                        type="button"
                                        name="wizard_action"
                                        value="remove_constituency"
                                        className="btn btn-secondary btn-sm"
                                        onClick={() => handleRemoveIncludedGroup(item.group_id)}
                                      >
                                        Remove
                                      </button>
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        ) : (
                          <p className="voters-empty-state">
                            {isDelegatedElectionType
                              ? 'No constituencies have been included in this election yet.'
                              : 'No cohorts have been included in this event yet.'}
                          </p>
                        )}
                      </div>

                      <div className="wizard-nav-actions wizard-nav-between">
                        <button
                          type="button"
                          name="wizard_action"
                          value="go_back"
                          className="btn btn-secondary"
                          onClick={() => {
                            setWizardError('');
                            setWizardStep(isDelegatedElectionType ? 1 : 2);
                          }}
                        >
                          Back
                        </button>
                        <button
                          type="button"
                          name="wizard_action"
                          value="step3_next"
                          className="btn btn-primary"
                          onClick={() => {
                            setWizardError('');
                            let totalIncluded = includedVoterIds.length;
                            if (includedVotersTextarea.trim()) {
                              const res = validateAndIncludeWizardVoters(includedVotersTextarea);
                              if (res.rejected_count > 0) return;
                              totalIncluded += res.included_count || 0;
                            }
                            if (totalIncluded === 0) {
                              setWizardError(
                                `Include at least one ${groupTerm} ID before proceeding to review.`
                              );
                              return;
                            }
                            setWizardStep(4);
                          }}
                        >
                          Next
                        </button>
                      </div>
                    </form>
                  </div>
                )}

                {wizardStep === 4 && (
                  <div className="wizard-step-stack">
                    <div className="wizard-review-block">
                      <h2 className="wizard-sub-heading">1. Details</h2>
                      <dl className="wizard-review-grid">
                        <div className="wizard-review-item">
                          <dt>Name</dt>
                          <dd>{wizardDetails.title}</dd>
                        </div>
                        <div className="wizard-review-item">
                          <dt>Type</dt>
                          <dd>{wizardDetails.election_type_label}</dd>
                        </div>
                        <div className="wizard-review-item wizard-review-item-full">
                          <dt>Description</dt>
                          <dd>{wizardDetails.description}</dd>
                        </div>
                        <div className="wizard-review-item">
                          <dt>Starts</dt>
                          <dd className="mono-inline">{wizardDetails.start_datetime_input}</dd>
                        </div>
                        <div className="wizard-review-item">
                          <dt>Ends</dt>
                          <dd className="mono-inline">{wizardDetails.end_datetime_input}</dd>
                        </div>
                      </dl>
                    </div>

                    <div className="wizard-review-block">
                      {isDelegatedElectionType ? (
                        <>
                          <h2 className="wizard-sub-heading">2. Candidates</h2>
                          <p className="voters-empty-state">
                            Candidates for Election-type ballots are added by the assigned
                            Constituency Sub-Admins for each included constituency.
                          </p>
                        </>
                      ) : (
                        <>
                          <h2 className="wizard-sub-heading">
                            2. Candidates ({wizardCandidates.length})
                          </h2>
                          <div className="voters-table-wrapper">
                            <table className="voters-table">
                              <thead>
                                <tr>
                                  <th scope="col">#</th>
                                  <th scope="col">Candidate</th>
                                  <th scope="col">Party</th>
                                  <th scope="col">Symbol</th>
                                </tr>
                              </thead>
                              <tbody>
                                {wizardCandidates.map((cand, idx) => (
                                  <tr key={idx}>
                                    <td className="voters-col-id">{idx + 1}</td>
                                    <td className="voters-col-name">{cand.name}</td>
                                    <td>{cand.party}</td>
                                    <td>
                                      <img
                                        src={cand.symbol_image_url}
                                        alt={`${cand.party} symbol`}
                                        className="wizard-symbol-thumb"
                                      />
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        </>
                      )}
                    </div>

                    <div className="wizard-review-block">
                      <h2 className="wizard-sub-heading">
                        3. {groupTermPlural} ({includedGroupSummaries.length})
                      </h2>
                      <div className="voters-table-wrapper">
                        <table className="voters-table">
                          <thead>
                            <tr>
                              <th scope="col">{groupTerm} ID</th>
                              <th scope="col">Name</th>
                              <th scope="col">Voters</th>
                            </tr>
                          </thead>
                          <tbody>
                            {includedGroupSummaries.map((item) => (
                              <tr key={item.group_id}>
                                <td className="voters-col-id">{item.group_id}</td>
                                <td className="voters-col-name">{item.name}</td>
                                <td className="voters-col-phone">{item.voter_count}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>

                    <form
                      method="post"
                      action="/control/?section=create-elections"
                      className="voters-add-form"
                      noValidate
                      onSubmit={(e) => e.preventDefault()}
                    >
                      <input type="hidden" name="section" value="create-elections" />
                      <input type="hidden" name="target_step" value="3" />
                      <div className="wizard-nav-actions wizard-nav-between">
                        <button
                          type="button"
                          name="wizard_action"
                          value="go_back"
                          className="btn btn-secondary"
                          disabled={isCreatingElection}
                          onClick={() => {
                            if (isCreatingElectionRef.current) return;
                            setWizardError('');
                            setWizardStep(3);
                          }}
                        >
                          Back
                        </button>
                        <button
                          type="button"
                          name="wizard_action"
                          value="create_election"
                          className="btn btn-primary"
                          disabled={isCreatingElection}
                          onClick={async () => {
                            if (isCreatingElectionRef.current) return;
                            isCreatingElectionRef.current = true;
                            setIsCreatingElection(true);
                            setWizardError('');
                            try {
                              const out = await onCreateElectionFromWizard({
                                details: wizardDetails,
                                candidates: wizardCandidates,
                                includedVoterIds,
                                includedConstituencyIds,
                                includedCohortIds,
                              });
                              if (out.error) {
                                setWizardError(out.error);
                              } else if (out.electionId) {
                                onNavigate(`/events/${out.electionId}/`);
                              }
                            } finally {
                              isCreatingElectionRef.current = false;
                              setIsCreatingElection(false);
                            }
                          }}
                        >
                          {isCreatingElection ? 'Creating Election...' : 'Create'}
                        </button>
                      </div>
                    </form>
                  </div>
                )}
                </div>
              </section>
            </div>
          </div>
        )}

        {activeAdminSection === 'officials' && user.is_superuser && (
          <div className="container voters-admin-container">
            <div className="voters-admin-stack">
              <section
                className="card voters-admin-section"
                aria-labelledby="add-officials-heading"
              >
                <div className="voters-section-header">
                  <h1 id="add-officials-heading">Officials</h1>
                  <p className="voters-format-hint">
                    Enter one official per line in the format:{' '}
                    <span className="mono-inline">
                      OfficialID, Name, Password, ConstituencyID
                    </span>
                  </p>
                </div>

                {officialSubmissionResult && (
                  <div
                    className={`voters-submission-feedback ${
                      officialSubmissionResult.rejected_count > 0 &&
                      officialSubmissionResult.registered_count === 0
                        ? 'is-error'
                        : officialSubmissionResult.rejected_count > 0
                        ? 'is-partial'
                        : 'is-success'
                    }`}
                    role="status"
                    aria-live="polite"
                  >
                    <div className="voters-feedback-counts">
                      <p className="voters-feedback-metric">
                        <span className="voters-feedback-label">Registered:</span>{' '}
                        <strong className="voters-feedback-value">
                          {officialSubmissionResult.registered_count}
                        </strong>
                      </p>
                      <p className="voters-feedback-metric">
                        <span className="voters-feedback-label">Rejected:</span>{' '}
                        <strong className="voters-feedback-value">
                          {officialSubmissionResult.rejected_count}
                        </strong>
                      </p>
                    </div>

                    {officialSubmissionResult.rejected_records.length > 0 && (
                      <div className="voters-rejected-block">
                        <p className="voters-rejected-title">Rejected</p>
                        <ul className="voters-rejected-list">
                          {officialSubmissionResult.rejected_records.map((item, idx) => (
                            <li key={idx} className="voters-rejected-item">
                              <span className="voters-rejected-line">
                                Line {item.line_number}
                                {item.official_id ? ` (${item.official_id})` : ''}:
                              </span>{' '}
                              <span className="voters-rejected-reason">{item.reason}</span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                )}

                <form
                  method="post"
                  action="/control/?section=officials"
                  className="voters-add-form"
                  noValidate
                  onSubmit={handleOfficialsSubmit}
                >
                  <input type="hidden" name="section" value="officials" />
                  <div className="form-group">
                    <label htmlFor="officials-input-textarea">Records</label>
                    <textarea
                      id="officials-input-textarea"
                      name="officials_input"
                      rows={6}
                      className="voters-textarea"
                      placeholder={
                        'A12B3, Rahul Kumar, SecurePassword123, 12BLY\nB45C6, Arjun Kumar, SecurePassword456, 12BLR'
                      }
                      value={officialsInputValue}
                      onChange={(e) => setOfficialsInputValue(e.target.value)}
                      required
                    />
                  </div>
                  <div className="voters-form-actions">
                    <button type="submit" className="btn btn-primary">
                      Submit
                    </button>
                  </div>
                </form>
              </section>

              <section
                className="card voters-admin-section"
                aria-labelledby="registered-officials-heading"
              >
                <div className="voters-section-header">
                  <h2 id="registered-officials-heading">Directory</h2>
                </div>

                {official2faNotice && (
                  <p className="feedback-panel is-visible feedback-info" role="status">
                    {official2faNotice}
                  </p>
                )}

                {registeredOfficials.length > 0 ? (
                  <div className="voters-table-wrapper">
                    <table className="voters-table">
                      <thead>
                        <tr>
                          <th scope="col">Official ID</th>
                          <th scope="col">Name</th>
                          <th scope="col">Constituency</th>
                          <th scope="col">2FA</th>
                          <th scope="col">Action</th>
                        </tr>
                      </thead>
                      <tbody>
                        {registeredOfficials.map((official) => {
                          const isConfirming = confirmingDeleteOfficialId === official.id;
                          return (
                            <tr key={official.id}>
                              <td className="voters-col-id">{official.official_id}</td>
                              <td className="voters-col-name">{official.name}</td>
                              <td>{formatOfficialConstituency(official)}</td>
                              <td>
                                <span
                                  className={`status-badge ${
                                    official.totp_enabled ? 'status-active' : 'status-draft'
                                  }`}
                                >
                                  {official.totp_enabled ? 'Enabled' : 'Off'}
                                </span>
                              </td>
                              <td className="officials-col-action">
                                <div className="officials-actions-row">
                                  {official.totp_enabled && onResetOfficial2fa && !isConfirming && (
                                    <button
                                      type="button"
                                      className="btn btn-secondary btn-sm"
                                      onClick={async () => {
                                        setOfficial2faNotice('');
                                        const out = await onResetOfficial2fa(official.id);
                                        if (out.error) {
                                          setOfficial2faNotice(out.error);
                                        } else {
                                          setOfficial2faNotice(
                                            `2FA reset for official '${official.official_id}'.`
                                          );
                                        }
                                      }}
                                    >
                                      Reset 2FA
                                    </button>
                                  )}
                                  <form
                                    method="post"
                                    action={`/control/officials/${official.id}/delete/`}
                                    className="official-delete-form"
                                    onSubmit={async (e) => {
                                      e.preventDefault();
                                      await onDeleteOfficial(official.id);
                                      setConfirmingDeleteOfficialId(null);
                                    }}
                                  >
                                    <button
                                      type="button"
                                      className="btn btn-secondary btn-sm js-delete-official-trigger"
                                      hidden={isConfirming}
                                      onClick={() => setConfirmingDeleteOfficialId(official.id)}
                                    >
                                      Delete
                                    </button>
                                    <div className="official-delete-confirm" hidden={!isConfirming}>
                                      <button type="submit" className="btn btn-primary btn-sm">
                                        Confirm
                                      </button>
                                      <button
                                        type="button"
                                        className="btn btn-secondary btn-sm js-delete-official-cancel"
                                        onClick={() => setConfirmingDeleteOfficialId(null)}
                                      >
                                        Cancel
                                      </button>
                                    </div>
                                  </form>
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <p className="voters-empty-state">
                    No registered election officials found in the database.
                  </p>
                )}
              </section>
            </div>
          </div>
        )}

        {activeAdminSection === 'candidates' && !user.is_superuser && (
          <div className="container voters-admin-container">
            <div className="voters-admin-stack">
              <section
                className="card voters-admin-section"
                aria-labelledby="subadmin-candidates-heading"
              >
                <div className="voters-section-header">
                  <h1 id="subadmin-candidates-heading">Candidates</h1>
                  <p className="voters-format-hint">
                    Constituency:{' '}
                    <strong className="mono-inline">
                      {formatConstituencyLabel(user.constituency_id, user.constituency_name)}
                    </strong>
                  </p>
                </div>

                {subCandidateError && (
                  <div className="voters-submission-feedback is-error" role="alert">
                    <p className="voters-rejected-reason">{subCandidateError}</p>
                  </div>
                )}

                {subCandidateSuccess && (
                  <div className="voters-submission-feedback is-success" role="status">
                    <p className="voters-feedback-metric">
                      <strong>{subCandidateSuccess}</strong>
                    </p>
                  </div>
                )}

                {subAdminElections.length === 0 ? (
                  <p className="voters-empty-state">
                    No Election-type ballots currently include your assigned constituency (
                    {formatConstituencyLabel(user.constituency_id, user.constituency_name)}).
                  </p>
                ) : (
                  <form
                    method="post"
                    action="/control/?section=candidates"
                    encType="multipart/form-data"
                    className="voters-add-form"
                    noValidate
                    onSubmit={handleSubAdminCandidateSubmit}
                  >
                    <input type="hidden" name="section" value="candidates" />

                    <div className="form-group">
                      <label htmlFor="subadmin-election-select">Election</label>
                      <select
                        id="subadmin-election-select"
                        name="election_id"
                        className="wizard-select"
                        value={activeSubAdminElection?.election_id || ''}
                        onChange={(e) => {
                          setSelectedSubAdminElectionId(Number(e.target.value));
                          setSubCandidateError('');
                          setSubCandidateSuccess('');
                        }}
                      >
                        {subAdminElections.map((el) => (
                          <option key={el.election_id} value={el.election_id}>
                            {el.title} ({el.status_label})
                          </option>
                        ))}
                      </select>
                    </div>

                    {activeSubAdminElection && activeSubAdminElection.can_modify_candidates ? (
                      <>
                        <div className="wizard-candidate-fields">
                          <div className="form-group">
                            <label htmlFor="subadmin-candidate-name">Candidate</label>
                            <input
                              type="text"
                              id="subadmin-candidate-name"
                              name="candidate_name"
                              className="wizard-input"
                              maxLength={150}
                              value={subCandidateNameInput}
                              onChange={(e) => setSubCandidateNameInput(e.target.value)}
                              placeholder="e.g., Meera Nair"
                              required
                            />
                          </div>

                          <div className="form-group">
                            <label htmlFor="subadmin-candidate-party">Party</label>
                            <input
                              type="text"
                              id="subadmin-candidate-party"
                              name="candidate_party"
                              className="wizard-input"
                              maxLength={100}
                              value={subCandidatePartyInput}
                              onChange={(e) => setSubCandidatePartyInput(e.target.value)}
                              placeholder="e.g., Civic Progress Alliance"
                              required
                            />
                          </div>

                          <div className="form-group">
                            <label htmlFor="subadmin-candidate-symbol">Symbol</label>
                            <input
                              type="file"
                              id="subadmin-candidate-symbol"
                              name="candidate_symbol_image"
                              className="wizard-file-input"
                              accept="image/png,image/jpeg,image/webp"
                              onChange={handleSubCandidateFileChange}
                            />
                          </div>
                        </div>

                        <div className="voters-form-actions">
                          <button
                            type="submit"
                            className="btn btn-primary"
                            disabled={isSubmittingSubCandidate}
                          >
                            {isSubmittingSubCandidate ? 'Adding...' : 'Add'}
                          </button>
                        </div>
                      </>
                    ) : (
                      <p className="voters-empty-state">
                        This election is closed or finalized. Candidate additions are locked.
                      </p>
                    )}
                  </form>
                )}
              </section>

              {activeSubAdminElection && (
                <section
                  className="card voters-admin-section"
                  aria-labelledby="registered-constituency-candidates-heading"
                >
                  <div className="voters-section-header">
                    <h2 id="registered-constituency-candidates-heading">
                      Roster ({activeSubAdminElection.constituency_candidates.length})
                    </h2>
                  </div>

                  {activeSubAdminElection.constituency_candidates.length > 0 ? (
                    <div className="voters-table-wrapper">
                      <table className="voters-table">
                        <thead>
                          <tr>
                            <th scope="col">#</th>
                            <th scope="col">Candidate</th>
                            <th scope="col">Party</th>
                            <th scope="col">Constituency</th>
                            <th scope="col">Symbol</th>
                            <th scope="col">Action</th>
                          </tr>
                        </thead>
                        <tbody>
                          {activeSubAdminElection.constituency_candidates.map((cand, idx) => {
                            const candDbId = cand.id || cand.candidate_id;
                            const isConfirming = confirmingDeleteSubCandidateId === candDbId;
                            return (
                              <tr key={candDbId}>
                                <td className="voters-col-id">{idx + 1}</td>
                                <td className="voters-col-name">{cand.name}</td>
                                <td>{cand.symbol}</td>
                                <td>
                                  {formatConstituencyLabel(
                                    cand.constituency_id || user.constituency_id,
                                    cand.constituency_name || user.constituency_name
                                  )}
                                </td>
                                <td>
                                  <img
                                    src={cand.symbol_src}
                                    alt={cand.symbol_alt}
                                    className="wizard-symbol-thumb"
                                  />
                                </td>
                                <td className="officials-col-action">
                                  {activeSubAdminElection.can_modify_candidates &&
                                  onSubAdminDeleteCandidate &&
                                  cand.id ? (
                                    <form
                                      method="post"
                                      action={`/api/control/subadmin/candidates/${cand.id}/delete/`}
                                      className="official-delete-form"
                                      onSubmit={async (e) => {
                                        e.preventDefault();
                                        if (!cand.id) return;
                                        setSubCandidateError('');
                                        setSubCandidateSuccess('');
                                        const out = await onSubAdminDeleteCandidate(cand.id);
                                        setConfirmingDeleteSubCandidateId(null);
                                        if (out.error) {
                                          setSubCandidateError(out.error);
                                        } else {
                                          setSubCandidateSuccess(
                                            `Removed candidate '${cand.name}'.`
                                          );
                                        }
                                      }}
                                    >
                                      <button
                                        type="button"
                                        className="btn btn-secondary btn-sm js-delete-official-trigger"
                                        hidden={isConfirming}
                                        onClick={() => setConfirmingDeleteSubCandidateId(candDbId)}
                                      >
                                        Remove
                                      </button>
                                      <div
                                        className="official-delete-confirm"
                                        hidden={!isConfirming}
                                      >
                                        <button type="submit" className="btn btn-primary btn-sm">
                                          Confirm
                                        </button>
                                        <button
                                          type="button"
                                          className="btn btn-secondary btn-sm js-delete-official-cancel"
                                          onClick={() => setConfirmingDeleteSubCandidateId(null)}
                                        >
                                          Cancel
                                        </button>
                                      </div>
                                    </form>
                                  ) : (
                                    '—'
                                  )}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <p className="voters-empty-state">
                      No candidates registered yet for your constituency in this election.
                    </p>
                  )}
                </section>
              )}
            </div>
          </div>
        )}

        {activeAdminSection === 'security' && (
          <div className="container voters-admin-container">
            <div className="voters-admin-stack">
              <section
                className="card voters-admin-section"
                aria-labelledby="security-2fa-heading"
              >
                <div className="security-header-row">
                  <div className="voters-section-header">
                    <h1 id="security-2fa-heading">Authenticator App (2FA)</h1>
                    <p className="voters-format-hint">
                      Protect staff sign-in with a 6-digit code from Google Authenticator.
                    </p>
                  </div>
                  <span
                    className={`status-badge ${
                      user.totp_enabled ? 'status-active' : 'status-draft'
                    }`}
                  >
                    {user.totp_enabled ? 'Enabled' : 'Not Set'}
                  </span>
                </div>

                {totpFeedback && (
                  <p
                    className={`feedback-panel is-visible ${
                      totpFeedback.type === 'success' ? 'feedback-success' : 'feedback-error'
                    }`}
                    role="status"
                  >
                    {totpFeedback.message}
                  </p>
                )}

                {recoveryCodes.length > 0 ? (
                  <div>
                    <p className="voters-format-hint">
                      Save these single-use recovery codes now. They will not be shown again.
                    </p>
                    <ul className="totp-recovery-grid">
                      {recoveryCodes.map((code) => (
                        <li key={code} className="totp-recovery-code">
                          {code}
                        </li>
                      ))}
                    </ul>
                    <div className="voters-form-actions">
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={() => setRecoveryCodes([])}
                      >
                        Done
                      </button>
                    </div>
                  </div>
                ) : !user.totp_enabled ? (
                  totpSetupData ? (
                    <div className="totp-setup-grid">
                      <div className="totp-qr-panel">
                        <div className="totp-qr-frame">
                          <img
                            src={totpSetupData.qr_data_url}
                            alt="Google Authenticator QR code"
                            className="totp-qr-image"
                          />
                        </div>
                        <code className="totp-manual-key">{totpSetupData.manual_key}</code>
                      </div>

                      <form
                        className="voters-add-form"
                        noValidate
                        onSubmit={async (e) => {
                          e.preventDefault();
                          if (!onEnableTotp || !totpSetupData) return;
                          setTotpFeedback(null);
                          setIsTotpSubmitting(true);
                          try {
                            const out = await onEnableTotp({
                              setup_id: totpSetupData.setup_id,
                              code: totpSetupCode.trim(),
                              current_password: totpSetupPassword,
                            });
                            if (out.error) {
                              setTotpFeedback({ type: 'error', message: out.error });
                            } else {
                              setTotpSetupData(null);
                              setTotpSetupPassword('');
                              setTotpSetupCode('');
                              setRecoveryCodes(out.recovery_codes || []);
                              setTotpFeedback({
                                type: 'success',
                                message: 'Google Authenticator 2FA is now enabled.',
                              });
                            }
                          } finally {
                            setIsTotpSubmitting(false);
                          }
                        }}
                      >
                        <div className="form-group">
                          <label htmlFor="totp-setup-password">Current Password</label>
                          <input
                            id="totp-setup-password"
                            type="password"
                            className="inp"
                            autoComplete="current-password"
                            value={totpSetupPassword}
                            onChange={(e) => setTotpSetupPassword(e.target.value)}
                            required
                          />
                        </div>

                        <div className="form-group">
                          <label htmlFor="totp-setup-code">6-Digit Code</label>
                          <input
                            id="totp-setup-code"
                            type="text"
                            className="inp"
                            inputMode="numeric"
                            autoComplete="one-time-code"
                            maxLength={6}
                            placeholder="123456"
                            value={totpSetupCode}
                            onChange={(e) => setTotpSetupCode(e.target.value)}
                            required
                          />
                        </div>

                        <div className="action-row">
                          <button
                            type="submit"
                            className="btn btn-primary"
                            disabled={isTotpSubmitting}
                          >
                            {isTotpSubmitting ? 'Verifying...' : 'Verify & Enable'}
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            disabled={isTotpSubmitting}
                            onClick={() => {
                              setTotpSetupData(null);
                              setTotpSetupPassword('');
                              setTotpSetupCode('');
                              setTotpFeedback(null);
                            }}
                          >
                            Cancel
                          </button>
                        </div>
                      </form>
                    </div>
                  ) : (
                    <div className="voters-form-actions">
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={isTotpSubmitting || !onSetupTotp}
                        onClick={async () => {
                          if (!onSetupTotp) return;
                          setTotpFeedback(null);
                          setIsTotpSubmitting(true);
                          try {
                            const out = await onSetupTotp();
                            if (out.error || !out.setup_id || !out.qr_data_url || !out.manual_key) {
                              setTotpFeedback({
                                type: 'error',
                                message: out.error || 'Could not start authenticator setup.',
                              });
                            } else {
                              setTotpSetupData({
                                setup_id: out.setup_id,
                                qr_data_url: out.qr_data_url,
                                manual_key: out.manual_key,
                              });
                            }
                          } finally {
                            setIsTotpSubmitting(false);
                          }
                        }}
                      >
                        {isTotpSubmitting ? 'Preparing...' : 'Set Up Authenticator'}
                      </button>
                    </div>
                  )
                ) : (
                  <form
                    className="voters-add-form"
                    noValidate
                    onSubmit={async (e) => {
                      e.preventDefault();
                      if (!onDisableTotp) return;
                      setTotpFeedback(null);
                      setIsTotpSubmitting(true);
                      try {
                        const out = await onDisableTotp({
                          current_password: disableTotpPassword,
                          code: disableTotpCode.trim(),
                        });
                        if (out.error) {
                          setTotpFeedback({ type: 'error', message: out.error });
                        } else {
                          setDisableTotpPassword('');
                          setDisableTotpCode('');
                          setTotpFeedback({
                            type: 'success',
                            message: 'Authenticator 2FA has been disabled.',
                          });
                        }
                      } finally {
                        setIsTotpSubmitting(false);
                      }
                    }}
                  >
                    <div className="wizard-date-grid">
                      <div className="form-group">
                        <label htmlFor="totp-disable-password">Current Password</label>
                        <input
                          id="totp-disable-password"
                          type="password"
                          className="inp"
                          autoComplete="current-password"
                          value={disableTotpPassword}
                          onChange={(e) => setDisableTotpPassword(e.target.value)}
                          required
                        />
                      </div>
                      <div className="form-group">
                        <label htmlFor="totp-disable-code">Authenticator or Recovery Code</label>
                        <input
                          id="totp-disable-code"
                          type="text"
                          className="inp"
                          autoComplete="one-time-code"
                          maxLength={12}
                          placeholder="123456 or XXXX-XXXX"
                          value={disableTotpCode}
                          onChange={(e) => setDisableTotpCode(e.target.value)}
                          required
                        />
                      </div>
                    </div>
                    <div className="voters-form-actions">
                      <button
                        type="submit"
                        className="btn btn-secondary"
                        disabled={isTotpSubmitting}
                      >
                        {isTotpSubmitting ? 'Disabling...' : 'Disable 2FA'}
                      </button>
                    </div>
                  </form>
                )}
              </section>

              <section
                className="card voters-admin-section"
                aria-labelledby="security-password-heading"
              >
                <div className="voters-section-header">
                  <h2 id="security-password-heading">Change Password</h2>
                  <p className="voters-format-hint">
                    Minimum 8 characters with letters and numbers.
                  </p>
                </div>

                {pwdFeedback && (
                  <p
                    className={`feedback-panel is-visible ${
                      pwdFeedback.type === 'success' ? 'feedback-success' : 'feedback-error'
                    }`}
                    role="status"
                  >
                    {pwdFeedback.message}
                  </p>
                )}

                {user.is_superuser && user.password_managed_by_env ? (
                  <p className="voters-empty-state">
                    Superuser password is managed by environment secret configuration.
                  </p>
                ) : (
                  <form
                    className="voters-add-form"
                    noValidate
                    onSubmit={async (e) => {
                      e.preventDefault();
                      if (!onChangePassword) return;
                      setPwdFeedback(null);
                      setIsPwdSubmitting(true);
                      try {
                        const out = await onChangePassword({
                          current_password: currentPwdInput,
                          new_password: newPwdInput,
                          confirm_password: confirmPwdInput,
                        });
                        if (out.error) {
                          setPwdFeedback({ type: 'error', message: out.error });
                        } else {
                          setCurrentPwdInput('');
                          setNewPwdInput('');
                          setConfirmPwdInput('');
                          setPwdFeedback({
                            type: 'success',
                            message: 'Password updated successfully.',
                          });
                        }
                      } finally {
                        setIsPwdSubmitting(false);
                      }
                    }}
                  >
                    <div className="form-group">
                      <label htmlFor="sec-current-password">Current Password</label>
                      <input
                        id="sec-current-password"
                        type="password"
                        className="inp"
                        autoComplete="current-password"
                        value={currentPwdInput}
                        onChange={(e) => setCurrentPwdInput(e.target.value)}
                        required
                      />
                    </div>
                    <div className="wizard-date-grid">
                      <div className="form-group">
                        <label htmlFor="sec-new-password">New Password</label>
                        <input
                          id="sec-new-password"
                          type="password"
                          className="inp"
                          autoComplete="new-password"
                          value={newPwdInput}
                          onChange={(e) => setNewPwdInput(e.target.value)}
                          required
                        />
                      </div>
                      <div className="form-group">
                        <label htmlFor="sec-confirm-password">Confirm New Password</label>
                        <input
                          id="sec-confirm-password"
                          type="password"
                          className="inp"
                          autoComplete="new-password"
                          value={confirmPwdInput}
                          onChange={(e) => setConfirmPwdInput(e.target.value)}
                          required
                        />
                      </div>
                    </div>
                    <div className="voters-form-actions">
                      <button
                        type="submit"
                        className="btn btn-primary"
                        disabled={isPwdSubmitting}
                      >
                        {isPwdSubmitting ? 'Updating...' : 'Update Password'}
                      </button>
                    </div>
                  </form>
                )}
              </section>
            </div>
          </div>
        )}
      </div>
    </BaseLayout>
  );
};
