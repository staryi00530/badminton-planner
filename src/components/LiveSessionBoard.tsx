import { canReshuffleFromCourt } from '../utils/liveQueueTransition';
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import type { SlotResult } from '../algorithm/types';
import { C, FONT } from '../constants';
import { courtNumberField, disabledControl, secondaryButton, settingsBox } from '../theme';
import { liveQueueDebug, lastQueueSequence, recentQueueEvents, queueStartSlot, readyLaneCount, type GameRef } from '../utils/liveQueue';
import { findCourtRestriction } from '../utils/courtRestrictions';
import type { CourtRestriction, StaggerMode } from '../types';
import { LucideIcon } from './PlannerModals';
import { SessionSummary } from './SessionStatusPanel';
import ScheduleGrid, { ScheduleGame, type ScheduledGame, type ScheduleGridProps } from './ScheduleGrid';
import { DEFAULT_QUALITY_WEIGHTS, scoreGameQuality, type QualityWeights } from '../utils/gameQuality';
import { actualGamesWaited } from '../utils/gamesWaited';
import { historyCourts, historyGamesWaited, type PlayedGame } from '../utils/playedHistory';

interface LiveSessionBoardProps extends ScheduleGridProps {
  staggerMode?: StaggerMode;
  changeSlot?: number;
  changeCapacity?: number;
  plannedCourtsPerSlot?: number[];
  courtRestrictions?: CourtRestriction[];
  preferredQualityPairs?: Array<[string, string]>;
  qualityWeights?: QualityWeights;
  onQualityWeightsChange?: (weights: QualityWeights) => void;
  playedGames?: PlayedGame[];
  onEndAllGames?: () => void;
  endAllDisabled?: boolean;
  onStartSessionTimers?: (target?: GameRef) => void;
  onAddVenueCourt?: (slot: number, number: string) => void;
  previewNextAfterFinish?: (game: GameRef) => GameRef | undefined;
  onReviewQueuedGame?: (court: number) => void;
  sessionTimersDisabled?: boolean;
  waitingPanel?: ReactNode;
}

const key = (slot: number, court: number) => `${slot}:${court}`;

export default function LiveSessionBoard(props: LiveSessionBoardProps) {
  const [addedCourt, setAddedCourt] = useState('');
  const courtNumber = props.courtNumber ?? (index => index + 1);
  const [localQualityWeights, setQualityWeights] = useState(DEFAULT_QUALITY_WEIGHTS);
  const qualityWeights = props.qualityWeights ?? localQualityWeights;
  const { result, liveGames = [], completedGames = [], fromSlot, queueAdjustment } = props;
  const allGames = result.schedule.flatMap(slot => slot.courts.map((_, court) => ({ slot, court })));
  const completed = new Set(completedGames.map(game => key(game.slot, game.court)));
  const live = liveGames.flatMap(ref => {
    const slot = result.schedule.find(slot => slot.slot === ref.slot);
    return slot?.courts[ref.court] ? [{ slot, court: ref.court, displayCourt: ref.displayCourt ?? ref.court, ref }] : [];
  });
  const liveKeys = new Set(live.map(game => key(game.slot.slot, game.court)));
  const firstVisibleSlot = queueStartSlot(fromSlot, liveGames, completedGames, result.capacityProgressFloorSlot);
  const pending = allGames.filter(game => game.slot.slot >= firstVisibleSlot
    && !completed.has(key(game.slot.slot, game.court))
    && !liveKeys.has(key(game.slot.slot, game.court)));
  const plannedCapacity = props.liveCapacity ?? Math.max(0, ...result.schedule.map(slot => slot.courts.length));
  const capacity = Number.isFinite(plannedCapacity) ? plannedCapacity : 5;
  useEffect(() => setAddedCourt(''), [capacity]);
  const changeSlot = props.changeSlot ?? fromSlot;
  const changeCapacity = props.changeCapacity ?? capacity;
  const lastSlot = Math.max(0, ...result.schedule.map(slot => slot.slot));
  const canChange = changeSlot <= lastSlot;
  const upcomingSlot = result.schedule.find(slot => slot.slot >= changeSlot);
  // Recovered slots can contain more queued games than physical courts.
  // Only show extra lanes for live games or an actual upcoming expansion.
  const upcomingCapacity = Math.max(capacity, ...result.schedule
    .filter(slot => slot.slot >= changeSlot)
    .map(slot => Math.min(slot.courts.length, props.plannedCourtsPerSlot?.[slot.slot - 1] ?? slot.courts.length)));
  const laneCount = Math.min(5, Math.max(upcomingCapacity, ...live.map(game => game.displayCourt + 1)));
  const busyPlayers = new Map<string, number>();
  for (const game of live) {
    const court = game.slot.courts[game.court];
    if (!court) continue;
    for (const name of game.ref.players ?? [...court.teamA, ...court.teamB].map(player => player.name)) busyPlayers.set(name, courtNumber(game.displayCourt));
  }
  const blockedPlayerNames = new Set([...busyPlayers.keys(), ...(props.blockedPlayerNames ?? [])]);
  const waitingReason = (game: ScheduledGame) => {
    const court = game.slot.courts[game.court];
    if (!court) return '';
    const lineup = [...court.teamA, ...court.teamB];
    if (findCourtRestriction(lineup.map(player => player.name), props.courtRestrictions)) {
      return 'Court restriction. Edit the lineup or regenerate upcoming games.';
    }
    return lineup.filter(player => blockedPlayerNames.has(player.name)).map(player => {
      const lane = busyPlayers.get(player.name);
      return lane ? `${player.name} is still playing on Court ${lane}.` : `${player.name} is unavailable for this game.`;
    }).join('\n');
  };
  const laneGames = new Map<number, ScheduledGame>(live.map(game => [game.displayCourt, game]));
  const readyGames = pending.slice(0, readyLaneCount(capacity, live.length));
  // Mirror physical lane preferences for display only; queue transitions stay in useLiveQueue.
  for (const game of readyGames) {
    const lane = game.court < capacity && !laneGames.has(game.court)
      ? game.court
      : Array.from({ length: capacity }, (_, index) => index).find(index => !laneGames.has(index));
    if (lane != null) laneGames.set(lane, game);
  }
  const lanes = Array.from({ length: laneCount }, (_, index) => {
    const current = live.find(game => game.displayCourt === index);
    const game = laneGames.get(index);
    const reason = !current && game ? waitingReason(game) : '';
    const unfilled = !game && index < capacity && upcomingSlot != null && upcomingSlot.courts.length < capacity;
    const notYetAvailable = !game && index >= capacity && pending.some(game => game.court === index);
    const explanation = notYetAvailable ? 'This court is not available in the current slot.'
      : unfilled ? 'Fewer than four eligible players are available for this court.' : reason;
    return { index, game, current, explanation, status: current ? 'Live' : explanation ? 'Waiting' : game ? 'Ready' : 'Done' };
  }).filter(lane => lane.index < upcomingCapacity || lane.current);
  const upcoming = pending.slice(readyGames.length);
  const nextGames = upcoming.slice(0, capacity);
  const finishPreviews = new Map(live.map(game => [key(game.slot.slot, game.court), props.previewNextAfterFinish?.(game.ref)]));
  const blockedHead = nextGames[0] && waitingReason(nextGames[0]);
  const nextPlayable = blockedHead ? upcoming.find(game => !waitingReason(game)) : undefined;
  const futureGames = upcoming.slice(capacity);
  const futureSlots = [...new Set(futureGames.map(game => game.slot.slot))];
  const ready = lanes.find(lane => lane.status === 'Ready');
  const waiting = lanes.find(lane => lane.index < capacity && lane.status === 'Waiting');
  const instruction = ready
    ? `Court ${courtNumber(ready.index)} is ready. Send these four players to Court ${courtNumber(ready.index)}, then select Start game.`
    : waiting
      ? `Court ${courtNumber(waiting.index)} is waiting:\n${waiting.explanation}`
      : live.length > 0
        ? 'Games are live. Select Finish game on the court when its game is over.'
        : 'No more games. The session is complete.';
  type Preview = { slot: number; court: number; players: string[] };
  const previous = useRef<{ plan?: string; expected?: Preview; finishOptions?: Map<string, Preview>; completed: Set<string>; live: Set<string>; sequence: number } | null>(null);
  useEffect(() => {
    const describe = (game: { slot: SlotResult; court: number }) => {
      const court = game.slot.courts[game.court];
      return {
        slot: game.slot.slot,
        court: game.court + 1,
        players: court ? [...court.teamA, ...court.teamB].map(player => player.name) : [],
      };
    };
    const prior = previous.current;
    if (prior && prior.plan === result.planId) {
      const finished = completedGames.filter(g => !prior.completed.has(key(g.slot, g.court)) && prior.live.has(key(g.slot, g.court)));
      if (finished.length) {
        const actual = live.filter(g => !prior.live.has(key(g.slot.slot, g.court)))
          .map(g => ({ ...describe(g), players: g.ref.players ?? describe(g).players,
            venueCourt: courtNumber(g.displayCourt), startedAt: g.ref.startedAt }));
        const expected = prior.finishOptions
          ? prior.finishOptions.get(key(finished[0]!.slot, finished[0]!.court))
          : prior.expected;
        const promoted = actual[0];
        const matched = !!expected && !!promoted && expected.slot === promoted.slot && expected.court === promoted.court
          && expected.players.every((name, i) => name === promoted.players[i]);
        const decision = recentQueueEvents().reverse().find(e => e.sequence > prior.sequence &&
          ['queue:end-all', 'queue:leave-open', 'queue:promote', 'queue:substitution-applied'].includes(e.label));
        const reason = decision?.details.reason ?? decision?.label ?? (matched ? 'preview-matched'
          : promoted ? 'different-lineup' : !expected ? 'queue-empty' : live.length >= capacity ? 'capacity-reached' : 'court-open');
        liveQueueDebug('queue:outcome', { finished: finished.map(g => ({ slot: g.slot, court: g.court + 1 })),
          expected: expected ?? null, actual, matched, reason, flowId: decision?.details.flowId });
      }
    }
    const finishOptions = props.previewNextAfterFinish ? new Map([...finishPreviews].flatMap(([game, next]) => {
      const slot = next && result.schedule.find(item => item.slot === next.slot);
      return slot && next ? [[game, describe({ slot, court: next.court })] as const] : [];
    })) : undefined;
    previous.current = { plan: result.planId, expected: nextGames[0] && describe(nextGames[0]), finishOptions, completed, live: liveKeys,
      sequence: lastQueueSequence() };
    liveQueueDebug('board:render', {
      fromSlot,
      changeSlot,
      plannedCapacity: capacity,
      liveCount: live.length,
      liveGames: live.map(game => ({
        ...describe(game),
        displayCourt: game.displayCourt + 1,
        startedAt: game.ref.startedAt ?? null,
        playerSnapshot: game.ref.players ?? null,
      })),
      completedGames: completedGames.map(game => ({ slot: game.slot, court: game.court + 1, players: game.players ?? null })),
      upcomingSlot: upcomingSlot?.slot ?? null,
      nextGames: nextGames.map(describe),
      waitingGames: pending.filter(game => waitingReason(game).length > 0).slice(0, 8).map(game => ({ ...describe(game), reason: waitingReason(game) })),
      slotProgress: result.schedule
        .filter(slot => slot.slot >= Math.max(1, Math.min(fromSlot, changeSlot) - 1) && slot.slot <= Math.max(fromSlot, changeSlot) + 2)
        .map(slot => ({
          slot: slot.slot,
          courtCount: slot.courts.length,
          completed: slot.courts.filter((_, court) => completed.has(key(slot.slot, court))).length,
          live: slot.courts.filter((_, court) => liveKeys.has(key(slot.slot, court))).length,
        })),
      queueAdjustment: queueAdjustment ? {
        queuedGame: queueAdjustment.queuedGame,
        promotedGame: queueAdjustment.promotedGame,
        unavailablePlayers: queueAdjustment.unavailablePlayers,
        replacements: queueAdjustment.replacements,
      } : null,
    });
  }, [capacity, changeSlot, completedGames, fromSlot, liveGames, queueAdjustment, result.schedule]);
  const actualHistory = props.playedGames ? historyCourts(props.playedGames) : completedGames.flatMap(ref => {
    const court = result.schedule.find(slot => slot.slot === ref.slot)?.courts[ref.court];
    return court ? [court] : [];
  });
  const waited = props.playedGames ? historyGamesWaited(props.playedGames, props.players, liveGames) : actualGamesWaited(result.schedule, props.players, completedGames, liveGames);
  const qualityLabels = { gender: 'MF/MM/FF', levels: 'Level balance', partners: 'Repeated partners', opponents: 'Repeated opponents', preferred: 'Preferred pairings' };
  const projectionHistory = [...actualHistory];
  const projections = allGames.filter(game => !completed.has(key(game.slot.slot, game.court)) && !liveKeys.has(key(game.slot.slot, game.court))).map(game => {
    const court = game.slot.courts[game.court]!;
    const quality = scoreGameQuality(court, { players: props.players, slot: game.slot.slot, busyNames: blockedPlayerNames, waited, history: projectionHistory, preferredPairs: props.preferredQualityPairs }, qualityWeights);
    projectionHistory.push(court);
    return { game, court, quality };
  });
  const projectedAverage = projections.length ? projections.reduce((sum, p) => sum + p.quality.score, 0) / projections.length : null;
  const liveQualities = live.map(game => ({ game, quality: scoreGameQuality(game.slot.courts[game.court]!, { players: props.players, slot: game.slot.slot, history: actualHistory, preferredPairs: props.preferredQualityPairs }, qualityWeights) }));
  const gameQualityScores = new Map([...projections, ...liveQualities].map(({ game, quality }) => [key(game.slot.slot, game.court), quality.score]));
  const gameQualityAssessments = new Map([...projections, ...liveQualities].map(({ game, quality }) => [key(game.slot.slot, game.court), quality]));
  const actualGames = [...liveGames, ...completedGames];
  const reshuffleGameKeys = new Set(pending
    .filter(game => canReshuffleFromCourt(result, game.slot.slot, game.court, actualGames))
    .map(game => key(game.slot.slot, game.court)));
  const gameProps = { ...props, blockedPlayerNames, gameQualityScores, gameQualityAssessments, reshuffleGameKeys };
  return <div ref={props.scheduleRef} role="region" aria-label="Live session board" style={{ minWidth: 0, marginBottom: 24 }}>
    <SessionSummary players={props.players} liveGames={liveGames} completedGames={completedGames} result={result} fromSlot={fromSlot} staggerMode={props.staggerMode ?? 'none'} />
    {props.isAdmin && props.waitingPanel}
    {props.isAdmin && props.onEndAllGames && live.length > 0 && (
      <div style={{ display: 'flex', justifyContent: 'flex-end', marginBlock: 10 }}>
        <button type="button" onClick={props.onEndAllGames} disabled={props.sessionTimersDisabled || props.endAllDisabled}
          style={{ ...secondaryButton, minHeight: 44, color: C.pink,
            ...(props.sessionTimersDisabled || props.endAllDisabled ? disabledControl : {}) }}>End all games</button>
      </div>
    )}
    {props.isAdmin && props.onStartSessionTimers && live.some(game => game.ref.startedAt == null) && (
      <section aria-label="Session timers" style={{ marginBottom: 16 }}>
        <p style={{ color: C.textDim, fontSize: 12 }}>During preparation, timers wait. Start each court separately or start all remaining timers when play begins. Timers already running keep their start times.</p>
        <button type="button" onClick={() => props.onStartSessionTimers?.()} disabled={props.sessionTimersDisabled} style={{ background: C.accentDim, color: '#fff', border: 'none', borderRadius: 6, padding: '10px 16px', minHeight: 44, fontSize: 14, fontWeight: 700, fontFamily: FONT, cursor: props.sessionTimersDisabled ? 'not-allowed' : 'pointer', opacity: props.sessionTimersDisabled ? 0.6 : 1 }}>Start session timers</button>
      </section>
    )}
    {props.isAdmin && <section aria-label="Game quality" style={{ marginBottom: 16 }}><details>
      <summary>Game quality and weights</summary>
      <p style={{ fontSize: 12 }}>Higher matchup points mean a better fit. Rotation priority and play eligibility are separate. {props.onQualityWeightsChange ? 'Weights apply to future generated team splits and compare planned games; current lineups remain unchanged.' : 'These local weights compare planned games; they do not change lineups.'} Waiting counts eligible completed games since last play; unknown levels use 3. Level balance penalizes uneven team totals and gaps of two or more levels across the court.</p>
      <p>Projected average matchup: {projectedAverage == null ? 'No unplayed games' : `${projectedAverage.toFixed(1)} points across ${projections.length} unplayed games`}. Assumes retained completed history plus earlier projected games in plan order; waiting adds no points. {live.length} live games assessed separately.</p>
      {liveQualities.map(({ game, quality }) => {
        return <p key={`live:${key(game.slot.slot, game.court)}`}>Live Court {courtNumber(game.displayCourt)}: {quality.score} matchup points · {quality.format}{quality.formatCompromise && ` · ${quality.formatCompromise}`}</p>;
      })}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }}>
        {(Object.keys(qualityLabels) as Array<keyof typeof qualityLabels>).map(name => <label key={name} style={{ fontSize: 12 }}>{qualityLabels[name]} weight <input aria-label={`${qualityLabels[name]} weight`} type="number" min={0} max={100} value={qualityWeights[name]} onChange={event => { const next = { ...qualityWeights, [name]: Math.max(0, Math.min(100, Number(event.target.value) || 0)) }; setQualityWeights(next); props.onQualityWeightsChange?.(next); }} style={{ width: 56 }} /></label>)}
      </div>
      {projections.map(({game, court, quality}) => {
        return <details key={key(game.slot.slot, game.court)} style={{ marginTop: 8 }}><summary>Slot {game.slot.slot} · Court {courtNumber(game.court)}: {quality.score} matchup points · {quality.format}{!quality.eligible && ' · Blocked now'}</summary>
          {quality.reasons.length > 0 && <p>{quality.reasons.join('; ')}</p>}
          {quality.formatCompromise && <p>{quality.formatCompromise}</p>}
          {quality.assumedLevels.length > 0 && <p>Assumed level 3: {quality.assumedLevels.join(', ')}</p>}
          <p>{[...court.teamA, ...court.teamB].map(p => `${p.name}: ${waited[p.name] ?? 0} games waited`).join(' · ')}</p>
          <p>Rotation: {[...court.teamA, ...court.teamB].map(p => `${p.name}: ${actualHistory.filter(h => [...h.teamA, ...h.teamB].some(q => p.id && q.id ? p.id === q.id : p.name === q.name)).length} completed, ${blockedPlayerNames.has(p.name) ? 'busy' : 'available now'}`).join(' · ')}. More eligible games waited and fewer completed games raise selection priority.</p>
          <ul>{(Object.keys(qualityLabels) as Array<keyof typeof qualityLabels>).map(name => <li key={name}>{qualityLabels[name]}: {quality.breakdown[name].raw} × {quality.breakdown[name].weight} = {quality.breakdown[name].points}</li>)}</ul>
        </details>;
      })}
    </details></section>}
    {props.onAdjustCourts && <section aria-label="Court capacity" style={{ ...settingsBox, marginBottom: 16 }}>
      <p style={{ margin: '0 0 8px', color: C.textDim, fontSize: 12 }}>
        {canChange ? `Court changes from slot ${changeSlot}: ${changeCapacity} court${changeCapacity === 1 ? '' : 's'} planned.` : 'No upcoming slot can be changed.'}
      </p>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
        {props.onAddVenueCourt && <label style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, color: C.textDim, fontSize: 12 }}>
          New court number{' '}
          <input type="number" min="1" step="1" value={addedCourt} onChange={event => setAddedCourt(event.target.value)}
            placeholder={String(courtNumber(changeCapacity))} disabled={!canChange || changeCapacity >= 5} style={courtNumberField} />
        </label>}
        {([{ label: 'Add court', delta: 1, icon: 'chevron-up', disabled: changeCapacity >= 5 }, { label: 'Remove court', delta: -1, icon: 'chevron-down', disabled: changeCapacity <= 1 }]).map(action =>
          <button key={action.label} onClick={() => {
            if (action.delta === 1 && props.onAddVenueCourt) props.onAddVenueCourt(changeSlot, addedCourt);
            else props.onAdjustCourts?.(changeSlot, action.delta);
          }} disabled={!canChange || action.disabled} title={`${action.label} from slot ${changeSlot}; current games stay on court`} style={{ ...secondaryButton, display: 'flex', alignItems: 'center', gap: 6, ...((!canChange || action.disabled) ? disabledControl : {}) }}>
            <LucideIcon name={action.icon} size={14} />{action.label}
          </button>
        )}
      </div>
    </section>}
    <section aria-label="What happens now?" style={{ borderLeft: `3px solid ${waiting && !ready ? C.amber : C.green}`, padding: '8px 12px', marginBottom: 16, overflowWrap: 'anywhere' }}>
      <h2 style={{ fontSize: 15, margin: '0 0 6px' }}>What happens now?</h2>
      <p role="status" style={{ margin: 0, fontSize: 14, whiteSpace: 'pre-line' }}>{instruction}</p>
      {waiting?.game && pending[0] === waiting.game && props.onReviewQueuedGame && (
        <button type="button" onClick={() => props.onReviewQueuedGame?.(waiting.index)}>Review lineup options</button>
      )}
      {queueAdjustment && <p role="status" style={{ margin: '8px 0 0', color: C.amber, fontSize: 13 }}>
        {queueAdjustment.replacements.length > 0
          ? queueAdjustment.replacements.map(({ court, replacer, replacee }) => `Court ${court} updated: ${replacer} replaced ${replacee} because ${replacee} is still playing.`).join(' ')
          : `Court ${courtNumber(queueAdjustment.promotedGame.displayCourt)} updated: the next playable game is now on court because ${queueAdjustment.unavailablePlayers.join(', ')} ${queueAdjustment.unavailablePlayers.length === 1 ? 'is' : 'are'} still playing.`}
      </p>}
    </section>
    <div className="court-board-scroll" role="region" aria-label="Court rows" tabIndex={0}>
    <div className="court-board" style={{ '--court-columns': Math.max(1, lanes.length) } as CSSProperties}>
    <section className="match-center-current" style={{ marginBottom: 18 }}>
      <h3 style={{ fontSize: 14, margin: '0 0 10px' }}>Current game</h3>
      <div className="schedule-grid court-row">
        {lanes.map(lane => <div key={lane.index} role="region" aria-label={'Court ' + courtNumber(lane.index)} style={{ minWidth: 0 }}>
          {props.isAdmin && props.onStartSessionTimers && lane.current && lane.current.ref.startedAt == null &&
            <button type="button" style={{ ...secondaryButton, width: '100%', minHeight: 44 }}
              disabled={props.sessionTimersDisabled} aria-label={`Start timer on Court ${courtNumber(lane.index)}`}
              onClick={() => props.onStartSessionTimers?.(lane.current!.ref)}>Start timer · Court {courtNumber(lane.index)}</button>}
          {lane.game ? <ScheduleGame props={gameProps} game={{ ...lane.game, displayCourt: lane.index }} sessionActions waitingReason={lane.explanation} />
            : <div style={{ padding: '14px 16px', borderBottom: `1px solid ${C.border}`, overflowWrap: 'anywhere' }}>
              <h4 style={{ fontSize: 14, margin: '0 0 6px' }}>Court {courtNumber(lane.index)}</h4>
              <strong style={{ color: lane.status === 'Waiting' ? C.amber : C.green }}>{lane.status}</strong>
              {lane.explanation && <p style={{ fontSize: 12, whiteSpace: 'pre-line' }}>{lane.explanation}</p>}
            </div>}
        </div>)}
      </div>
    </section>
    {(nextGames.length > 0 || (upcomingSlot && upcomingSlot.courts.length < capacity)) && <section className="match-center-next" style={{ marginBottom: 18 }}>
      <h3 style={{ fontSize: 14, margin: '0 0 10px' }}>Next game</h3>
      {nextGames.length > 0 && <p style={{ fontSize: 12, color: C.textMuted }}>After a Finish, the board checks the next five queued games for an available lineup with fewer repeat players.</p>}
      {props.previewNextAfterFinish && live.length > 0 && <ul aria-label="After Finish by court"
        style={{ margin: '0 0 10px', paddingLeft: 18, fontSize: 12, color: C.textDim }}>
        {live.map(game => {
          const gameKey = key(game.slot.slot, game.court);
          const next = finishPreviews.get(gameKey);
          return <li key={gameKey}>Court {courtNumber(game.displayCourt)}: {next
            ? 'slot ' + next.slot + ', scheduled court ' + courtNumber(next.court) : 'no automatic promotion'}</li>;
        })}
      </ul>}
      {blockedHead && <p style={{ fontSize: 12, color: C.amber }}>
        First in queue is blocked. {nextPlayable
          ? 'Next playable option is slot ' + nextPlayable.slot.slot + ', scheduled court ' + courtNumber(nextPlayable.court) + '.'
          : 'No other queued lineup is currently playable.'}
      </p>}
      {upcomingSlot && upcomingSlot.courts.length < capacity && <p role="status" style={{ color: C.amber, fontSize: 12 }}>Slot {upcomingSlot.slot}: fewer than four eligible players are available for every planned court. Current games remain on court.</p>}
      <div className="schedule-grid court-row">{nextGames.map(game => <ScheduleGame key={key(game.slot.slot, game.court)} props={gameProps} game={game} sessionActions waitingReason={waitingReason(game)} />)}</div>
    </section>}
    {futureGames.length > 0 && <details style={{ marginBottom: 18 }}>
      <summary style={{ cursor: 'pointer', color: C.textDim }}>Future games ({futureGames.length})</summary>
      {futureSlots.map(slot => (
        <section key={slot} style={{ marginTop: 12 }}>
          <h4 style={{ fontSize: 13, margin: '0 0 8px' }}>Slot {slot}</h4>
          <div className="schedule-grid court-row">
            {futureGames.filter(game => game.slot.slot === slot).map(game => (
              <div key={game.court} style={{ gridColumn: game.court + 1 }}>
                <ScheduleGame props={gameProps} game={game} />
              </div>
            ))}
          </div>
        </section>
      ))}
    </details>}
    </div>
    </div>
    <ScheduleGrid {...gameProps} futureGames={[]} />
  </div>;
}
