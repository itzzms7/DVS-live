import React, { useState, useMemo, useEffect } from 'react';
import { BaseLayout } from '../components/BaseLayout';
import {
  AuthUser,
  CandidateRosterItem,
  DVS_PARTY_COLOR_KEYS,
  ElectionConstituencyBreakdown,
  ElectionResultRow,
  PartyColorKey,
  PublicElectionDetail,
} from '../types/dvs';
import {
  INDIA_CONSTITUENCIES_GEO,
  INDIA_STATES_GEO,
  STATE_CODE_NAMES,
  computeGeoBoundingBox,
  projectRingsToSvgPath,
} from '../utils/indiaElectionGeo';

interface ElectionDetailViewProps {
  user: AuthUser | null;
  election: PublicElectionDetail | null;
  messages?: string[];
  onNavigate: (path: string) => void;
  onLogout: () => void;
}

type GeographyScopeMode = 'COUNTRY' | 'STATE' | 'CONSTITUENCY';

function formatDateTimeDisplay(iso: string | null): string {
  if (!iso) return 'Not set';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });
}

function getPartyColorClass(colorKey?: PartyColorKey | null): string {
  if (!colorKey) return 'is-party-neutral';
  return `is-party-${colorKey}`;
}

export const ElectionDetailView: React.FC<ElectionDetailViewProps> = ({
  user,
  election,
  messages = [],
  onNavigate,
  onLogout,
}) => {
  const pageTitle = election ? `${election.title} — DVS` : 'Election Not Found — DVS';
  const backHref =
    election && (election.status === 'CLOSED' || election.status === 'FINALIZED')
      ? '/events/?status=COMPLETED'
      : '/events/';

  const isElectionType = election?.election_type === 'ELECTION';

  const constituencyBreakdowns: ElectionConstituencyBreakdown[] = useMemo(() => {
    if (!election || !isElectionType) return [];
    if (
      Array.isArray(election.constituency_breakdown) &&
      election.constituency_breakdown.length > 0
    ) {
      return election.constituency_breakdown;
    }
    return INDIA_CONSTITUENCIES_GEO.map((geo) => ({
      constituency_id: geo.constituency_id,
      constituency_name: geo.name,
      state_code: geo.state_code,
      state_name: geo.state_name,
      turnout: {
        eligible_voters: 0,
        votes_cast: 0,
        participation_rate_percent: 0,
      },
      candidates: [],
      result_rows: [],
      total_tally: 0,
      winner: null,
    }));
  }, [election, isElectionType]);

  const alphabeticalPartyColorMap = useMemo(() => {
    const partySet = new Set<string>();
    if (election?.candidate_roster) {
      for (const c of election.candidate_roster) {
        const p = String(c.symbol || '').trim();
        if (p) partySet.add(p);
      }
    }
    for (const b of constituencyBreakdowns) {
      for (const c of b.candidates) {
        const p = String(c.symbol || '').trim();
        if (p) partySet.add(p);
      }
      if (b.winner?.symbol) {
        const p = String(b.winner.symbol).trim();
        if (p) partySet.add(p);
      }
    }
    const sortedParties = Array.from(partySet).sort((a, b) =>
      a.localeCompare(b, undefined, { sensitivity: 'base' })
    );
    const map = new Map<string, PartyColorKey>();
    sortedParties.forEach((partyName, idx) => {
      map.set(
        partyName.toLowerCase(),
        DVS_PARTY_COLOR_KEYS[idx % DVS_PARTY_COLOR_KEYS.length]
      );
    });
    return map;
  }, [election?.candidate_roster, constituencyBreakdowns]);

  const availableStates = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of constituencyBreakdowns) {
      if (!map.has(item.state_code)) {
        map.set(
          item.state_code,
          item.state_name || STATE_CODE_NAMES[item.state_code] || `State ${item.state_code}`
        );
      }
    }
    return Array.from(map.entries()).map(([code, name]) => ({
      state_code: code,
      state_name: name,
    }));
  }, [constituencyBreakdowns]);

  const [scopeMode, setScopeMode] = useState<GeographyScopeMode>('COUNTRY');
  const [selectedStateCode, setSelectedStateCode] = useState<string>('');
  const [selectedConstituencyId, setSelectedConstituencyId] = useState<string>('');

  useEffect(() => {
    setScopeMode('COUNTRY');
    setSelectedStateCode(availableStates[0]?.state_code || '');
    setSelectedConstituencyId(constituencyBreakdowns[0]?.constituency_id || '');
  }, [election?.election_id, availableStates, constituencyBreakdowns]);

  const visibleBreakdowns = useMemo(() => {
    if (!isElectionType) return [];
    if (scopeMode === 'STATE' && selectedStateCode) {
      return constituencyBreakdowns.filter((b) => b.state_code === selectedStateCode);
    }
    if (scopeMode === 'CONSTITUENCY' && selectedConstituencyId) {
      return constituencyBreakdowns.filter(
        (b) => b.constituency_id.toUpperCase() === selectedConstituencyId.toUpperCase()
      );
    }
    return constituencyBreakdowns;
  }, [
    isElectionType,
    scopeMode,
    selectedStateCode,
    selectedConstituencyId,
    constituencyBreakdowns,
  ]);

  const scopedViewData = useMemo(() => {
    if (!election) {
      return {
        scopeLabel: '',
        eligibleVoters: 0,
        participationRate: 0,
        roster: [] as CandidateRosterItem[],
        resultRows: [] as ElectionResultRow[],
        officialWinner: null as ElectionResultRow | null,
      };
    }

    if (!isElectionType || scopeMode === 'COUNTRY' || visibleBreakdowns.length === 0) {
      return {
        scopeLabel: 'Country',
        eligibleVoters: election.turnout.eligible_voters,
        participationRate: election.turnout.participation_rate_percent,
        roster: election.candidate_roster,
        resultRows: election.result_rows,
        officialWinner: election.official_winner,
      };
    }

    if (scopeMode === 'CONSTITUENCY') {
      const target = visibleBreakdowns[0];
      return {
        scopeLabel: `${target.constituency_id} (${target.constituency_name})`,
        eligibleVoters: target.turnout.eligible_voters,
        participationRate: target.turnout.participation_rate_percent,
        roster: target.candidates,
        resultRows: target.result_rows,
        officialWinner: target.winner,
      };
    }

    // STATE scope aggregation
    const stateObj = availableStates.find((s) => s.state_code === selectedStateCode);
    const eligibleSum = visibleBreakdowns.reduce(
      (acc, b) => acc + b.turnout.eligible_voters,
      0
    );
    const votesCastSum = visibleBreakdowns.reduce(
      (acc, b) => acc + b.turnout.votes_cast,
      0
    );
    const participation =
      eligibleSum > 0 ? Math.round((votesCastSum / eligibleSum) * 1000) / 10 : 0.0;

    const seenCandIds = new Set<number>();
    const stateRoster: CandidateRosterItem[] = [];
    const rawResults: ElectionResultRow[] = [];

    for (const b of visibleBreakdowns) {
      for (const c of b.candidates) {
        if (!seenCandIds.has(c.candidate_id)) {
          seenCandIds.add(c.candidate_id);
          stateRoster.push(c);
        }
      }
      for (const r of b.result_rows) {
        if (!rawResults.some((existing) => existing.candidate_id === r.candidate_id)) {
          rawResults.push({ ...r });
        }
      }
    }

    const stateTotalTally = rawResults.reduce((acc, r) => acc + r.votes, 0);
    const stateResultRows = rawResults.map((r) => ({
      ...r,
      vote_share_percent:
        stateTotalTally > 0
          ? Math.round((r.votes / stateTotalTally) * 1000) / 10
          : 0.0,
    }));

    let stateWinner: ElectionResultRow | null = null;
    if (election.results.visible && stateTotalTally > 0 && stateResultRows.length > 0) {
      const maxVotes = Math.max(...stateResultRows.map((r) => r.votes));
      const topRows = stateResultRows.filter((r) => r.votes === maxVotes);
      if (maxVotes > 0 && topRows.length === 1) {
        stateWinner = topRows[0];
      }
    }

    return {
      scopeLabel: stateObj
        ? `${stateObj.state_code} — ${stateObj.state_name}`
        : `State ${selectedStateCode}`,
      eligibleVoters: eligibleSum,
      participationRate: participation,
      roster: stateRoster,
      resultRows: stateResultRows,
      officialWinner: stateWinner,
    };
  }, [
    election,
    isElectionType,
    scopeMode,
    visibleBreakdowns,
    availableStates,
    selectedStateCode,
  ]);

  const partyWiseResults = useMemo(() => {
    if (!election || !isElectionType) {
      return {
        totalConstituencies: 0,
        rows: [] as Array<{
          party: string;
          colorKey: PartyColorKey;
          wonCount: number;
          seatSharePercent: number;
        }>,
        leadingParty: null as {
          party: string;
          colorKey: PartyColorKey;
          wonCount: number;
          seatSharePercent: number;
        } | null,
      };
    }

    const partyDisplayMap = new Map<string, string>();
    for (const b of visibleBreakdowns) {
      for (const c of b.candidates) {
        const clean = String(c.symbol || '').trim();
        if (clean && !partyDisplayMap.has(clean.toLowerCase())) {
          partyDisplayMap.set(clean.toLowerCase(), clean);
        }
      }
      if (b.winner?.symbol) {
        const clean = String(b.winner.symbol).trim();
        if (clean && !partyDisplayMap.has(clean.toLowerCase())) {
          partyDisplayMap.set(clean.toLowerCase(), clean);
        }
      }
    }

    if (partyDisplayMap.size === 0 && election.candidate_roster) {
      for (const c of election.candidate_roster) {
        const clean = String(c.symbol || '').trim();
        if (clean && !partyDisplayMap.has(clean.toLowerCase())) {
          partyDisplayMap.set(clean.toLowerCase(), clean);
        }
      }
    }

    const winCounts = new Map<string, number>();
    for (const b of visibleBreakdowns) {
      if (b.winner?.symbol) {
        const key = String(b.winner.symbol).trim().toLowerCase();
        winCounts.set(key, (winCounts.get(key) || 0) + 1);
      }
    }

    const totalConstituencies = visibleBreakdowns.length;
    const rows = Array.from(partyDisplayMap.entries())
      .map(([key, displayParty]) => {
        const wonCount = winCounts.get(key) || 0;
        const seatSharePercent =
          totalConstituencies > 0
            ? Math.round((wonCount / totalConstituencies) * 1000) / 10
            : 0.0;
        const colorKey = alphabeticalPartyColorMap.get(key) || 'party-1';
        return {
          party: displayParty,
          colorKey,
          wonCount,
          seatSharePercent,
        };
      })
      .sort(
        (a, b) =>
          b.wonCount - a.wonCount ||
          a.party.localeCompare(b.party, undefined, { sensitivity: 'base' })
      );

    let leadingParty: (typeof rows)[number] | null = null;
    if (election.results.visible && rows.length > 0) {
      const maxWon = Math.max(...rows.map((r) => r.wonCount));
      const topParties = rows.filter((r) => r.wonCount === maxWon);
      if (maxWon > 0 && topParties.length === 1) {
        leadingParty = topParties[0];
      }
    }

    return {
      totalConstituencies,
      rows,
      leadingParty,
    };
  }, [election, isElectionType, visibleBreakdowns, alphabeticalPartyColorMap]);

  const mapProjection = useMemo(() => {
    if (!isElectionType) return null;
    const SVG_W = 800;
    const SVG_H = 500;

    const includedStateCodes = new Set(constituencyBreakdowns.map((b) => b.state_code));

    let statesForBounds = INDIA_STATES_GEO;
    let constituenciesForBounds = INDIA_CONSTITUENCIES_GEO.filter((c) =>
      constituencyBreakdowns.some(
        (b) => b.constituency_id.toUpperCase() === c.constituency_id.toUpperCase()
      )
    );

    if (scopeMode === 'STATE' && selectedStateCode) {
      const matchedStates = INDIA_STATES_GEO.filter(
        (s) => s.state_code === selectedStateCode
      );
      if (matchedStates.length > 0) {
        statesForBounds = matchedStates;
      }
      constituenciesForBounds = constituenciesForBounds.filter(
        (c) => c.state_code === selectedStateCode
      );
    } else if (scopeMode === 'CONSTITUENCY' && selectedConstituencyId) {
      const matchedConst = INDIA_CONSTITUENCIES_GEO.filter(
        (c) => c.constituency_id.toUpperCase() === selectedConstituencyId.toUpperCase()
      );
      if (matchedConst.length > 0) {
        constituenciesForBounds = matchedConst;
        statesForBounds = [];
      }
    }

    const boundsRings =
      scopeMode === 'CONSTITUENCY' && constituenciesForBounds.length > 0
        ? constituenciesForBounds.map((c) => c.rings)
        : statesForBounds.length > 0
        ? statesForBounds.map((s) => s.rings)
        : INDIA_STATES_GEO.map((s) => s.rings);

    const bounds = computeGeoBoundingBox(boundsRings);

    const renderedStates = (
      scopeMode === 'COUNTRY'
        ? INDIA_STATES_GEO
        : scopeMode === 'STATE'
        ? INDIA_STATES_GEO.filter((s) => s.state_code === selectedStateCode)
        : []
    ).map((st) => {
      const proj = projectRingsToSvgPath(st.rings, bounds, SVG_W, SVG_H, 32);
      return {
        state_code: st.state_code,
        state_name: st.state_name,
        isIncluded: includedStateCodes.has(st.state_code),
        ...proj,
      };
    });

    const renderedConstituencies = visibleBreakdowns
      .map((b) => {
        const geo =
          INDIA_CONSTITUENCIES_GEO.find(
            (g) => g.constituency_id.toUpperCase() === b.constituency_id.toUpperCase()
          ) ||
          INDIA_STATES_GEO.find((s) => s.state_code === b.state_code);
        if (!geo) return null;
        const proj = projectRingsToSvgPath(geo.rings, bounds, SVG_W, SVG_H, 32);
        return {
          breakdown: b,
          ...proj,
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);

    return {
      width: SVG_W,
      height: SVG_H,
      renderedStates,
      renderedConstituencies,
    };
  }, [
    isElectionType,
    constituencyBreakdowns,
    visibleBreakdowns,
    scopeMode,
    selectedStateCode,
    selectedConstituencyId,
  ]);

  return (
    <BaseLayout
      title={pageTitle}
      containerClass="election-detail-container"
      navElectionsActive
      user={user}
      onNavigate={onNavigate}
      onLogout={onLogout}
    >
      {!election ? (
        <section className="state-panel" role="alert">
          <h1>Not Found</h1>
          <p>No election record exists for the requested election.</p>
          <div className="action-row">
            <a
              href="/events/"
              className="btn btn-primary"
              onClick={(e) => {
                e.preventDefault();
                onNavigate('/events/');
              }}
            >
              Elections
            </a>
          </div>
        </section>
      ) : (
        <div className="election-detail-stack">
          <div className="election-back-row">
            <a
              href={backHref}
              className="btn btn-secondary btn-inline"
              onClick={(e) => {
                e.preventDefault();
                onNavigate(backHref);
              }}
            >
              <svg
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M19 12H5" />
                <path d="m12 19-7-7 7-7" />
              </svg>
              Elections
            </a>
          </div>
          {messages.map((message, idx) => (
            <div
              key={idx}
              className="voters-submission-feedback is-success"
              role="status"
              aria-live="polite"
            >
              <p className="voters-feedback-metric">
                <strong>{message}</strong>
              </p>
            </div>
          ))}

          <section className="card election-detail-section" aria-labelledby="election-title-heading">
            <div className="election-identity-header">
              <h1 id="election-title-heading">{election.title}</h1>
              <strong className={`badge ${election.status_badge_class}`}>
                {election.status_label}
              </strong>
            </div>

            <p className="election-status-sentence">{election.status_sentence}</p>

            <dl className="election-dates-row">
              <div className="meta-item">
                <dt className="meta-term">Starts</dt>
                <dd className="meta-detail">
                  {election.start_datetime ? (
                    <time dateTime={election.start_datetime}>
                      {formatDateTimeDisplay(election.start_datetime)}
                    </time>
                  ) : (
                    'Not set'
                  )}
                </dd>
              </div>
              <div className="meta-item">
                <dt className="meta-term">Ends</dt>
                <dd className="meta-detail">
                  {election.end_datetime ? (
                    <time dateTime={election.end_datetime}>
                      {formatDateTimeDisplay(election.end_datetime)}
                    </time>
                  ) : (
                    'Not set'
                  )}
                </dd>
              </div>
            </dl>
          </section>

          {isElectionType && mapProjection && (
            <section
              className="card election-detail-section"
              aria-labelledby="constituency-map-heading"
            >
              <div className="election-geo-header">
                <div className="election-section-heading">
                  <h2 id="constituency-map-heading">Constituency Map</h2>
                </div>

                <div className="election-geo-filter-bar">
                  <div
                    className="election-scope-switch"
                    role="tablist"
                    aria-label="Geography scope filter"
                    data-scope={scopeMode}
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={scopeMode === 'COUNTRY' ? 'true' : 'false'}
                      className={`election-scope-btn ${scopeMode === 'COUNTRY' ? 'is-active' : ''}`}
                      onClick={() => setScopeMode('COUNTRY')}
                    >
                      Country
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={scopeMode === 'STATE' ? 'true' : 'false'}
                      className={`election-scope-btn ${scopeMode === 'STATE' ? 'is-active' : ''}`}
                      onClick={() => {
                        if (!selectedStateCode && availableStates.length > 0) {
                          setSelectedStateCode(availableStates[0].state_code);
                        }
                        setScopeMode('STATE');
                      }}
                    >
                      State
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={scopeMode === 'CONSTITUENCY' ? 'true' : 'false'}
                      className={`election-scope-btn ${
                        scopeMode === 'CONSTITUENCY' ? 'is-active' : ''
                      }`}
                      onClick={() => {
                        if (!selectedConstituencyId && constituencyBreakdowns.length > 0) {
                          setSelectedConstituencyId(constituencyBreakdowns[0].constituency_id);
                        }
                        setScopeMode('CONSTITUENCY');
                      }}
                    >
                      Constituency
                    </button>
                  </div>

                  {scopeMode === 'STATE' && (
                    <div className="election-scope-selector-group">
                      <label htmlFor="election-state-filter-select" className="sr-only">
                        Select State
                      </label>
                      <select
                        id="election-state-filter-select"
                        className="wizard-select"
                        value={selectedStateCode}
                        onChange={(e) => setSelectedStateCode(e.target.value)}
                      >
                        {availableStates.map((st) => (
                          <option key={st.state_code} value={st.state_code}>
                            {st.state_code} — {st.state_name}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}

                  {scopeMode === 'CONSTITUENCY' && (
                    <div className="election-scope-selector-group">
                      <label htmlFor="election-constituency-filter-select" className="sr-only">
                        Select Constituency
                      </label>
                      <select
                        id="election-constituency-filter-select"
                        className="wizard-select"
                        value={selectedConstituencyId}
                        onChange={(e) => setSelectedConstituencyId(e.target.value)}
                      >
                        {constituencyBreakdowns.map((c) => (
                          <option key={c.constituency_id} value={c.constituency_id}>
                            {c.constituency_id} — {c.constituency_name}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                </div>
              </div>

              <div className="election-geo-map-frame">
                <svg
                  key={`geo-svg-${scopeMode}-${selectedStateCode}-${selectedConstituencyId}`}
                  className="election-geo-svg"
                  viewBox={`0 0 ${mapProjection.width} ${mapProjection.height}`}
                  role="img"
                  aria-label={`Constituency map for ${scopedViewData.scopeLabel}`}
                >
                  <g className="geo-states-layer">
                    {mapProjection.renderedStates.map((st) => (
                      <path
                        key={`${st.state_code}-${st.state_name}`}
                        d={st.pathD}
                        className={`geo-state-path ${st.isIncluded ? 'is-included-state' : ''}`}
                        onClick={() => {
                          if (st.isIncluded) {
                            setSelectedStateCode(st.state_code);
                            setScopeMode('STATE');
                          }
                        }}
                      >
                        <title>{`${st.state_code} — ${st.state_name}`}</title>
                      </path>
                    ))}
                  </g>

                  <g className="geo-constituencies-layer">
                    {mapProjection.renderedConstituencies.map((item) => {
                      const { breakdown } = item;
                      const winner = breakdown.winner;
                      const resolvedColorKey: PartyColorKey = winner
                        ? alphabeticalPartyColorMap.get(
                            String(winner.symbol || '').trim().toLowerCase()
                          ) ||
                          winner.party_color_key ||
                          'party-1'
                        : 'neutral';
                      const colorClass = getPartyColorClass(resolvedColorKey);
                      const isSelected =
                        scopeMode === 'CONSTITUENCY' &&
                        selectedConstituencyId.toUpperCase() ===
                          breakdown.constituency_id.toUpperCase();
                      const showPin = item.bboxWidth < 14 && item.bboxHeight < 14;
                      const mapStatusLabel =
                        scopeMode === 'CONSTITUENCY'
                          ? winner
                            ? `${winner.name} (${winner.symbol})`
                            : 'Pending'
                          : winner
                          ? winner.symbol
                          : 'Pending';

                      return (
                        <g
                          key={breakdown.constituency_id}
                          className="geo-constituency-group"
                          tabIndex={0}
                          role="button"
                          aria-label={`${breakdown.constituency_id} ${breakdown.constituency_name}: ${mapStatusLabel}`}
                          onClick={() => {
                            setSelectedConstituencyId(breakdown.constituency_id);
                            setScopeMode('CONSTITUENCY');
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              setSelectedConstituencyId(breakdown.constituency_id);
                              setScopeMode('CONSTITUENCY');
                            }
                          }}
                        >
                          <title>
                            {`${breakdown.constituency_id} (${breakdown.constituency_name}) — ${mapStatusLabel}`}
                          </title>
                          <path
                            d={item.pathD}
                            className={`geo-constituency-path ${colorClass} ${
                              isSelected ? 'is-selected' : ''
                            }`}
                          />
                          {showPin && (
                            <circle
                              cx={item.centroidX}
                              cy={item.centroidY}
                              r={6.5}
                              className={`geo-constituency-pin ${colorClass}`}
                            />
                          )}
                          <text
                            x={item.centroidX}
                            y={scopeMode === 'CONSTITUENCY' && winner ? item.centroidY - 5 : item.centroidY + 3}
                            textAnchor="middle"
                            className="geo-map-label"
                          >
                            {breakdown.constituency_id}
                          </text>
                          {scopeMode === 'CONSTITUENCY' && winner && (
                            <text
                              x={item.centroidX}
                              y={item.centroidY + 9}
                              textAnchor="middle"
                              className="geo-map-winner-label"
                            >
                              {winner.name}
                            </text>
                          )}
                        </g>
                      );
                    })}
                  </g>
                </svg>
              </div>
            </section>
          )}

          <section className="card election-detail-section" aria-labelledby="turnout-heading">
            <div className="election-section-heading">
              <h2 id="turnout-heading">Participation</h2>
            </div>

            <div className="participation-grid-2">
              <div className="kpi-box">
                <p className="kpi-label">Voters</p>
                <p className="kpi-value">{scopedViewData.eligibleVoters}</p>
              </div>
              <div className="kpi-box">
                <p className="kpi-label">Turnout</p>
                <p className="kpi-value">{scopedViewData.participationRate}%</p>
              </div>
            </div>
          </section>

          {(!isElectionType || scopeMode === 'CONSTITUENCY') && (
            <section className="card election-detail-section" aria-labelledby="roster-section-heading">
              <div className="election-section-heading">
                <h2 id="roster-section-heading">Candidates</h2>
              </div>

              {scopedViewData.roster.length > 0 ? (
                <div className="candidate-roster-list">
                  {scopedViewData.roster.map((cand) => (
                    <article key={cand.candidate_id} className="candidate-roster-row">
                      <img
                        src={cand.symbol_src}
                        alt={cand.symbol_alt}
                        className="candidate-emblem-sm"
                        width={40}
                        height={40}
                      />
                      <div className="candidate-roster-info">
                        <h3 className="candidate-title">{cand.name}</h3>
                        <p className="candidate-party">
                          {cand.symbol}
                          {cand.constituency_id
                            ? ` • ${cand.constituency_id}${
                                cand.constituency_name ? ` (${cand.constituency_name})` : ''
                              }`
                            : ''}
                        </p>
                      </div>
                    </article>
                  ))}
                </div>
              ) : (
                <div className="state-panel">
                  <p>No candidates have been published for this selection yet.</p>
                </div>
              )}
            </section>
          )}

          {election.status === 'CLOSED' || election.status === 'FINALIZED' ? (
            <section className="card election-detail-section" aria-labelledby="results-section-heading">
              <div className="election-section-heading">
                <h2 id="results-section-heading">
                  {isElectionType && scopeMode !== 'CONSTITUENCY' ? 'Party Results' : 'Results'}
                </h2>
              </div>

              {isElectionType && scopeMode !== 'CONSTITUENCY' ? (
                <>
                  {partyWiseResults.leadingParty && (
                    <div className="election-winner-banner" role="status">
                      <p className="election-winner-label">Leader</p>
                      <p className="election-winner-name">
                        {partyWiseResults.leadingParty.party} &mdash;{' '}
                        {partyWiseResults.leadingParty.wonCount} won (
                        {partyWiseResults.leadingParty.seatSharePercent}%)
                      </p>
                    </div>
                  )}

                  {election.results.visible && partyWiseResults.rows.length > 0 ? (
                    <div className="result-list">
                      {partyWiseResults.rows.map((row) => (
                        <article key={row.party} className="result-item">
                          <div className="result-item-header">
                            <div className="result-candidate-identity">
                              <div
                                className={`party-color-dot ${getPartyColorClass(row.colorKey)}`}
                                aria-hidden="true"
                              />
                              <h3 className="candidate-title">{row.party}</h3>
                            </div>
                            <p className="result-tally">
                              {row.wonCount} won ({row.seatSharePercent}%)
                            </p>
                          </div>
                          <progress className="meter-bar" value={row.seatSharePercent} max={100}>
                            {row.seatSharePercent}%
                          </progress>
                        </article>
                      ))}
                    </div>
                  ) : (
                    <div className="state-panel" role="status">
                      <p>Final election results are awaiting official publication.</p>
                    </div>
                  )}
                </>
              ) : (
                <>
                  {scopedViewData.officialWinner && (
                    <div className="election-winner-banner" role="status">
                      <p className="election-winner-label">Winner</p>
                      <p className="election-winner-name">
                        {scopedViewData.officialWinner.name} ({scopedViewData.officialWinner.symbol})
                        &mdash; {scopedViewData.officialWinner.votes}{' '}
                        {scopedViewData.officialWinner.votes === 1 ? 'vote' : 'votes'} (
                        {scopedViewData.officialWinner.vote_share_percent}%)
                      </p>
                    </div>
                  )}

                  {election.results.visible && scopedViewData.resultRows.length > 0 ? (
                    <div className="result-list">
                      {scopedViewData.resultRows.map((row) => (
                        <article key={row.candidate_id} className="result-item">
                          <div className="result-item-header">
                            <h3 className="candidate-title">
                              {row.name}
                              {row.constituency_id ? ` (${row.constituency_id})` : ''}
                            </h3>
                            <p className="result-tally">
                              {row.votes} {row.votes === 1 ? 'vote' : 'votes'} (
                              {row.vote_share_percent}%)
                            </p>
                          </div>
                          <progress className="meter-bar" value={row.vote_share_percent} max={100}>
                            {row.vote_share_percent}%
                          </progress>
                        </article>
                      ))}
                    </div>
                  ) : (
                    <div className="state-panel" role="status">
                      <p>Final election results are awaiting official publication.</p>
                    </div>
                  )}
                </>
              )}
            </section>
          ) : election.status !== 'ACTIVE' ? (
            <section className="card election-detail-section" aria-labelledby="voting-status-heading">
              <div className="election-section-heading">
                <h2 id="voting-status-heading">Status</h2>
              </div>
              <p className="election-voting-message">Voting is not currently open for this election.</p>
            </section>
          ) : null}
        </div>
      )}
    </BaseLayout>
  );
};
