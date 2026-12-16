import AnnounceNameButton from './AnnounceNameButton';
import { C, COURT_BG, COURT_COLORS, FONT } from '../constants';
import { field } from '../theme';
import CourtElapsedTime from './CourtElapsedTime';
import GameQualityBreakdown, { type GameQualityAssessment } from './GameQualityBreakdown';
import { useState, type CSSProperties } from 'react';
import type { Court, Player, SlotResult } from '../algorithm/types';
import type { EditLayout, ScoresMap } from '../types';
import type { GameRef } from '../utils/liveQueue';

type Position = { type: 'court'; ci: number; idx: number } | { type: 'sit'; idx: number };

interface SlotCardProps {
  slot: SlotResult;
  scores: ScoresMap;
  editing: boolean;
  editLayout: EditLayout | null;
  editNotice?: string | null;
  editReason?: string;
  onEditReasonChange?: (reason: string) => void;
  isAdmin: boolean;
  slotTime: (slot: number) => string;
  startSlotEdit: (slot: number) => void;
  applySlotEdit: () => void;
  applySlotEditOnly: () => void;
  cancelSlotEdit: () => void;
  assignToPosition: (position: Position, name: string) => void;
  editOptions?: Player[];
  updateScore: (slot: number, court: number, a: string, b: string, teamA: string[], teamB: string[]) => void;
  liveGames?: GameRef[];
  completedGames?: GameRef[];
  onToggleLive?: (slot: number, court: number, displayCourt?: number) => void;
  onAdjustCourts?: (slot: number, delta: number) => void;
  onReshuffleFromCourt?: (slot: number, court: number) => void;
  reshuffleCourt?: number;
  blockedPlayerNames?: Set<string>;
  canShowReady: boolean;
  canStartGame?: boolean;
  visibleCourtIndexes?: number[];
  compactGameView?: boolean;
  courtNumber?: (index: number) => number;
  displayCourt?: number;
  openCourtIndexes?: number[];
  sessionActions?: boolean;
  waitingReason?: string;
  qualityScore?: number;
  qualityAssessment?: GameQualityAssessment;
}

export default function SlotCard({
  slot,
  scores,
  editing,
  editLayout,
  editNotice,
  editReason,
  onEditReasonChange,
  isAdmin,
  slotTime,
  startSlotEdit,
  applySlotEdit,
  applySlotEditOnly,
  cancelSlotEdit,
  assignToPosition,
  editOptions = [],
  updateScore,
  liveGames,
  completedGames = [],
  onToggleLive,
  onAdjustCourts,
  onReshuffleFromCourt,
  reshuffleCourt,
  blockedPlayerNames,
  canShowReady,
  canStartGame = true,
  visibleCourtIndexes,
  compactGameView = false,
  courtNumber = index => index + 1,
  displayCourt,
  openCourtIndexes,
  sessionActions = false,
  waitingReason,
  qualityScore,
  qualityAssessment,
}: SlotCardProps) {
  const [selectedCourt, setSelectedCourt] = useState<number>();
  const assignedCourt = selectedCourt != null && openCourtIndexes?.includes(selectedCourt) ? selectedCourt : displayCourt;
  const stepBtnStyle = { background: 'none', border: `1px solid ${C.border}`, borderRadius: 4, color: C.textMuted, fontSize: 12, fontWeight: 700, fontFamily: FONT, width: 20, height: 20, lineHeight: 1, cursor: 'pointer' };
  const visibleCourts = (visibleCourtIndexes ?? slot.courts.map((_, ci) => ci))
    .map(ci => ({ ci, court: slot.courts[ci] }))
    .filter((item): item is { ci: number; court: Court } => item.court != null);
  const isSingleCourtView = visibleCourts.length === 1 && visibleCourtIndexes;
  const headerCourt = isSingleCourtView ? visibleCourts[0]?.court ?? null : null;
  const slotPicker = (pos: Position, currentName: string, genderByName: Map<string, string>, allNames: string[]) => {
    const g = genderByName.get(currentName);
    const color = g === 'F' ? C.pink : C.accent;
    return (
      <select
        value={currentName}
        onChange={e => assignToPosition(pos, e.target.value)}
        style={{ background: C.bg, color, border: `1.5px solid ${g === 'F' ? C.pinkDim : C.accentDim}`, borderRadius: 8, padding: '8px 10px', fontSize: 14, fontWeight: 600, fontFamily: FONT, minHeight: 38, minWidth: 92 }}
      >
        {allNames.map(name => (
          <option key={name} value={name}>{name}</option>
        ))}
      </select>
    );
  };

  return (
    <div className="slot-card" style={{ background: `var(--match-card, ${C.card})`, border: `1px solid ${editing ? C.amber : `var(--match-border, ${C.border})`}`, borderRadius: 10, boxShadow: C.shadow }}>
      <div className="slot-card-header">
        <span style={{ fontSize: 13, color: `var(--match-label, ${C.textDim})`, fontWeight: 600 }}>
          SLOT {slot.slot}{headerCourt ? ` · COURT ${courtNumber(headerCourt.court - 1)}` : ''}
        </span>
        <div className="slot-card-header-controls" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ fontSize: 12, color: `var(--match-label, ${C.textMuted})` }}>{slotTime(slot.slot)}</span>
          {onAdjustCourts && !editing && !isSingleCourtView && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 3 }}>
              <button onClick={() => onAdjustCourts(slot.slot, -1)} disabled={slot.courts.length <= 1} title="Remove a court, starting this slot through the rest of the session" style={{ ...stepBtnStyle, opacity: slot.courts.length <= 1 ? 0.35 : 1 }}>
                −
              </button>
              <span style={{ fontSize: 11, color: C.textMuted, minWidth: 16, textAlign: 'center' }}>{slot.courts.length}C</span>
              <button onClick={() => onAdjustCourts(slot.slot, 1)} disabled={slot.courts.length >= 4} title="Add a court, starting this slot through the rest of the session" style={{ ...stepBtnStyle, opacity: slot.courts.length >= 4 ? 0.35 : 1 }}>
                +
              </button>
            </div>
          )}
          {editing ? (
            <span style={{ fontSize: 11, color: C.amber, fontWeight: 700, textTransform: 'uppercase' }}>Editing</span>
          ) : (
            <button onClick={() => startSlotEdit(slot.slot)} title="Edit who plays in this slot" style={{ display: 'inline-flex', alignItems: 'center', gap: 4, background: 'none', border: 'none', color: C.textMuted, fontSize: 13, fontWeight: 700, padding: '6px 8px', lineHeight: 1, cursor: 'pointer', minHeight: 36 }}>
              <span aria-hidden="true">✏️</span> Edit
            </button>
          )}
        </div>
      </div>

      {onReshuffleFromCourt && reshuffleCourt !== undefined && !editing && (
        <button type="button" aria-label={reshuffleCourt === 0
          ? `Reshuffle onwards from slot ${slot.slot}`
          : `Reshuffle onwards from court ${courtNumber(reshuffleCourt)} in slot ${slot.slot}`}
          onClick={() => onReshuffleFromCourt(slot.slot, reshuffleCourt)}
          style={{ background: C.bg, color: C.accent, border: `1px solid ${C.border}`, borderRadius: 6,
            minHeight: 36, marginBottom: 10, padding: '5px 8px', fontSize: 12, fontFamily: FONT }}>
          Reshuffle onwards
        </button>
      )}

      {isAdmin && qualityScore != null && Number.isFinite(qualityScore) && <p aria-label="Matchup quality score" title="Matchup points: format, level balance, repeated partners/opponents and preferred pairings. Higher is better; waiting priority is assessed separately." style={{ margin: '0 0 10px', fontSize: 13, fontWeight: 700, color: C.accent }}>Quality: {qualityScore} points</p>}
      {isAdmin && qualityAssessment && <GameQualityBreakdown quality={qualityAssessment} />}
      {editing && editLayout && (() => {
        const genderByName = new Map<string, string>([
          ...editOptions.map(p => [p.name, p.gender] as [string, string]),
          ...slot.courts.flatMap(c => [...c.teamA, ...c.teamB]).map(p => [p.name, p.gender] as [string, string]),
          ...slot.sitting.map(p => [p.name, p.gender] as [string, string]),
        ]);
        const allNames = [...new Set([...editLayout.courts.flat(), ...editLayout.sitting, ...editOptions.map(p => p.name)])]
          .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
        return (
          <div style={{ marginBottom: 12 }}>
            <p style={{ fontSize: 11, color: C.textDim, marginBottom: 8, fontWeight: 600 }}>Tap any name to swap with another player</p>
            {(visibleCourtIndexes ?? editLayout.courts.map((_, ci) => ci)).map((ci) => {
              const court = editLayout.courts[ci];
              if (!court) return null;
              return (
              <div key={ci} className="slot-court" style={{ background: COURT_BG[ci], borderLeft: `3px solid ${COURT_COLORS[ci]}`, borderRadius: 6, marginBottom: 6 }}>
                {(editLayout.courts.length > 1 || isSingleCourtView) && <div style={{ fontSize: 10, color: COURT_COLORS[ci], fontWeight: 700, marginBottom: 4, textTransform: 'uppercase' }}>Court {courtNumber(displayCourt ?? ci)}</div>}
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <div className="slot-edit-team" style={{ display: 'flex', gap: 4 }}>
                    {slotPicker({ type: 'court', ci, idx: 0 }, court[0] ?? '', genderByName, allNames)}
                    {slotPicker({ type: 'court', ci, idx: 1 }, court[1] ?? '', genderByName, allNames)}
                  </div>
                  <span style={{ color: C.textMuted, fontSize: 11, fontWeight: 700 }}>VS</span>
                  <div className="slot-edit-team" style={{ display: 'flex', gap: 4 }}>
                    {slotPicker({ type: 'court', ci, idx: 2 }, court[2] ?? '', genderByName, allNames)}
                    {slotPicker({ type: 'court', ci, idx: 3 }, court[3] ?? '', genderByName, allNames)}
                  </div>
                </div>
              </div>
              );
            })}
            {editLayout.sitting.length > 0 && (
              <div className="slot-edit-sitting" style={{ marginTop: 6, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                <span style={{ fontSize: 11, color: C.textMuted }}>Sit:</span>
                {editLayout.sitting.map((name, si) => (
                  <span key={si}>{slotPicker({ type: 'sit', idx: si }, name, genderByName, allNames)}</span>
                ))}
              </div>
            )}
            {onEditReasonChange && <label style={{ display: 'grid', gap: 4, color: C.textDim, fontSize: 12, marginTop: 8 }}>
              Edit reason (optional)
              <select style={field} value={editReason ?? ''} onChange={event => onEditReasonChange(event.target.value)}>
                <option value="">No reason selected</option>
                <option value="Better matchup">Better matchup</option>
                <option value="Player request">Player request</option>
                <option value="Timing or rotation">Timing or rotation</option>
                <option value="Other">Other</option>
              </select>
            </label>}
            {editNotice && <p role="alert" style={{ color: C.amber, fontSize: 12, marginTop: 8 }}>{editNotice}</p>}
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 10 }}>
              <button onClick={applySlotEditOnly} title="Swap players in this game only — every other slot stays exactly as already generated/shared" style={{ background: C.card, color: C.text, border: `1px solid ${C.accentDim}`, borderRadius: 6, padding: '6px 10px', fontSize: 11, fontWeight: 700, fontFamily: FONT, minHeight: 30 }}>
                This game only
              </button>
              <button onClick={applySlotEdit} title="Apply and regenerate every later slot for fairness" style={{ background: C.accentDim, color: '#fff', border: 'none', borderRadius: 6, padding: '6px 10px', fontSize: 11, fontWeight: 700, fontFamily: FONT, minHeight: 30 }}>
                Apply &amp; regenerate after
              </button>
              <button onClick={cancelSlotEdit} style={{ background: C.card, color: C.textMuted, border: `1px solid ${C.border}`, borderRadius: 6, padding: '6px 10px', fontSize: 11, fontFamily: FONT, minHeight: 30 }}>
                Cancel
              </button>
            </div>
          </div>
        );
      })()}

      {!editing && visibleCourts.map(({ court, ci }, visibleIdx) => {
        const liveGame = liveGames?.find(lg => lg.slot === slot.slot && lg.court === ci);
        const isLive = liveGame != null;
        const isCompleted = completedGames?.some(game => game.slot === slot.slot && game.court === ci) ?? false;
        const hasBlockedPlayer = blockedPlayerNames && blockedPlayerNames.size > 0 &&
          [...court.teamA, ...court.teamB].some(p => blockedPlayerNames.has(p.name));
        // "Ready" = every player on this court is currently free (not stuck in a live
        // game elsewhere) — only meaningful when something else actually IS live, and
        // gated to canShowReady (the slot right after fromSlot) since fromSlot itself
        // is ambiguous — its courts could be live, already Done, or about to start.
        const isWaiting = !isLive && !isCompleted && (hasBlockedPlayer || Boolean(waitingReason));
        const isReady = canShowReady && canStartGame && !isLive && !isCompleted && blockedPlayerNames && blockedPlayerNames.size > 0 && !hasBlockedPlayer;
        const isQueued = !isLive && !isCompleted && !isWaiting && !canStartGame;
        const actionLabel = isLive ? (sessionActions ? 'Finish game' : '✓ Done') : isCompleted ? 'Restart' : isWaiting ? 'Waiting' : isQueued ? 'Queued' : (sessionActions ? 'Start game' : 'Start');
        const actionColor = isLive ? 'var(--match-on-accent, #fff)' : isWaiting ? C.amber : isCompleted ? C.green : `var(--match-action, ${C.accent})`;
        const actionBorder = isLive ? '#ef4444' : isWaiting ? C.amber : isCompleted ? C.green : C.accentDim;
        const actionTitle = isLive ? 'Mark game as finished' : isWaiting ? 'Waiting for players still on court' : isQueued ? 'Queued until a court is free' : isCompleted ? 'Restart this game' : 'Start this game';
        return (
        <div key={ci} className="slot-court match-lineup" data-live={isLive} data-ready={isReady || (!isLive && !isCompleted && !isQueued && !isWaiting)} style={{ background: `var(--match-lineup, ${COURT_BG[ci] ?? C.card})`, borderLeft: `var(--match-stripe, 3px) solid ${isLive ? '#ef4444' : isCompleted ? C.green : isWaiting ? C.amber : COURT_COLORS[ci]}`, borderRadius: 6, marginBottom: visibleIdx < visibleCourts.length - 1 ? 6 : 0 }}>
          {(slot.courts.length > 1 || isSingleCourtView || slot.repeatedCourts?.includes(ci) || onToggleLive || isLive || isReady || isWaiting) && (
            <div style={{ fontSize: 10, fontWeight: 700, marginBottom: 4, textTransform: 'uppercase', display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              {(slot.courts.length > 1 || isSingleCourtView) && <span style={{ color: isLive ? '#ef4444' : isCompleted ? C.green : isWaiting ? C.amber : COURT_COLORS[ci] }}>Court {courtNumber(displayCourt ?? ci)}</span>}
              {slot.repeatedCourts?.includes(ci) && <span style={{ color: C.amber }}>⚠ repeat group</span>}
              {isLive && <span style={{ color: 'var(--match-live, #ef4444)' }}>● LIVE</span>}
              {isLive && <CourtElapsedTime startedAt={liveGame.startedAt} />}
              {isCompleted && !isLive && <span style={{ color: C.green }}>✓ DONE</span>}
              {isWaiting && <span style={{ color: C.amber }}>⏳ WAITING</span>}
              {isReady && <span style={{ color: C.green }} title="Everyone on this court is free to start">✓ Ready</span>}
            </div>
          )}
          <div className="slot-lineup">
            {[court.teamA, court.teamB].map((team, teamIndex) => (
              <div key={teamIndex} className="slot-team" role="group" aria-label={teamIndex === 0 ? 'Team A' : 'Team B'}
                style={teamIndex === 1 ? { borderColor: C.border } : undefined}>
                {team.map(player => {
                  const blocked = !isLive && blockedPlayerNames?.has(player.name);
                  return (
                    <div key={player.name} className="slot-team-player" style={{ color: player.gender === 'F' ? C.pink : C.accent }}>
                      <span>{player.name}{blocked ? ' ⏳' : ''}</span>
                      <AnnounceNameButton name={player.name} />
                    </div>
                  );
                })}
              </div>
            ))}
          </div>

          {isWaiting && waitingReason && <p style={{ margin: '8px 0 0', fontSize: 12, color: C.amber, overflowWrap: 'anywhere', whiteSpace: 'pre-line' }}>{waitingReason}</p>}

          {(() => {
            const key = `s${slot.slot}c${ci}`;
            const sc = scores[key] ?? { a: '', b: '', applied: false, teamA: [], teamB: [] };
            const tA = court.teamA.map(p => p.name);
            const tB = court.teamB.map(p => p.name);
            const inputStyle = (active: boolean): CSSProperties => ({
              width: 38,
              background: C.bg,
              border: `1px solid ${active ? C.green : C.border}`,
              borderRadius: 4,
              padding: '4px 0',
              color: C.text,
              fontSize: 13,
              fontFamily: FONT,
              textAlign: 'center',
              outline: 'none',
            });
            return (
              <div className="slot-score-row" style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 8 }}>
                <input type="number" min={0} max={30} value={sc.a} onChange={e => updateScore(slot.slot, ci, e.target.value, sc.b, tA, tB)} placeholder="–" disabled={!isAdmin} title={!isAdmin ? 'Unlock admin to enter scores' : undefined} style={{ ...inputStyle(sc.applied), opacity: isAdmin ? 1 : 0.4 }} />
                <span style={{ color: C.textMuted, fontSize: 12, fontWeight: 600 }}>–</span>
                <input type="number" min={0} max={30} value={sc.b} onChange={e => updateScore(slot.slot, ci, sc.a, e.target.value, tA, tB)} placeholder="–" disabled={!isAdmin} title={!isAdmin ? 'Unlock admin to enter scores' : undefined} style={{ ...inputStyle(sc.applied), opacity: isAdmin ? 1 : 0.4 }} />
                {sc.applied && <span style={{ fontSize: 11, color: C.green, fontWeight: 600 }}>{parseInt(sc.a) > parseInt(sc.b) ? tA.join(' & ') : tB.join(' & ')} won</span>}
              </div>
            );
          })()}
          {onToggleLive && <div className="match-game-controls">
              {!editing && !isLive && !isWaiting && !isQueued && displayCourt != null && (openCourtIndexes?.length ?? 0) > 1 && (
                <select aria-label={`Court number for slot ${slot.slot} game ${ci + 1}`} value={assignedCourt}
                  onChange={event => setSelectedCourt(Number(event.target.value))}>
                  {openCourtIndexes?.map(index => <option key={index} value={index}>Court {courtNumber(index)}</option>)}
                </select>
              )}
                <button className={isLive ? "slot-court-action slot-court-action-live" : "slot-court-action"} onClick={() => !isLive && assignedCourt != null ? onToggleLive(slot.slot, ci, assignedCourt) : onToggleLive(slot.slot, ci)} disabled={isWaiting || isQueued} title={actionTitle} style={{ background: isLive ? 'var(--match-live, #ef4444)' : 'none', color: actionColor, border: `1px solid ${actionBorder}`, borderRadius: 4, fontWeight: 700, fontFamily: FONT, cursor: isWaiting || isQueued ? 'not-allowed' : 'pointer', lineHeight: 1.4, opacity: isWaiting || isQueued ? 0.75 : 1 }}>
                  {actionLabel}
                </button>
          </div>}
        </div>
        );
      })}

      {slot.courts.length === 0 && <div style={{ textAlign: 'center', padding: 10, color: C.textMuted, fontSize: 12 }}>Not enough players</div>}

      {!editing && !compactGameView && slot.sitting && slot.sitting.length > 0 && (
        <div style={{ marginTop: 8, textAlign: 'center' }}>
          <span style={{ fontSize: 12, color: C.textMuted }}>Sit: {slot.sitting.map(p => p.name).join(', ')}</span>
        </div>
      )}

      {!compactGameView && <div className="player-tracker" style={{ borderTop: `1px solid ${C.border}` }}>
        {slot.playerState.filter(ps => ps.available).map((ps, pi) => (
          <div key={pi} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4 }}>
            <span style={{ fontSize: 12, fontWeight: 700, color: ps.playing ? (ps.gender === 'F' ? C.pink : C.accent) : C.textMuted }}>{ps.name}</span>
            <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
              <span style={{ fontSize: 11, fontWeight: 600, background: ps.playing ? 'rgba(125,211,252,0.15)' : 'rgba(100,116,139,0.15)', color: ps.playing ? C.green : C.textMuted, padding: '2px 6px', borderRadius: 4 }}>
                {ps.playing ? `ON ${ps.conPlayed}` : `OFF ${ps.conRested}`}
              </span>
              <span style={{ fontSize: 11, fontWeight: 600, color: C.text, background: 'rgba(226,232,240,0.1)', padding: '2px 6px', borderRadius: 4 }}>
                {ps.total}
              </span>
            </div>
          </div>
        ))}
      </div>}
    </div>
  );
}
