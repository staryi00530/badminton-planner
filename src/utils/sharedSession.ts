import { preferredPlayableGame } from './liveQueueTransition';
import { hasLeft } from './availability';
import { reconcileWaitingClock, waitingPlayerStatuses, validWaitingClock } from './waitingClock';
import type { QueueChange, SharePayload } from '../types';
import { findCourtRestriction } from './courtRestrictions';
import { queueStartSlot, readyLaneCount, type GameRef } from './liveQueue';
import { computeCourtsPerSlot } from './courtsPerSlot';
import { reconstructScheduleFromSharePayload } from './sharePayload';
import { makePlayedGame, mergePlayedGames } from './playedHistory';
import { publicPlayedGames } from './playedHistoryCodec';

export type SharedAction =
  | { type: 'finish' | 'start'; id: string; gameId: string; reshuffle?: { revision: number; changes: QueueChange[] }; concurrentFinish?: { revision: number; following: string | null }; expectedNextGameId?: string | null; preferenceCandidates?: string[]; automaticRepair?: { revision: number; changes: QueueChange[] }; at?: number; displayCourt?: number; replacements?: Array<{ replacee: string; replacer: string }> }
  | { type: 'finish_all'; id: string; at: number; gameIds: string[] }
  | { type: 'start_timers'; id: string; at: number; gameIds: string[] }
  | { type: 'undo'; id: string; target: string; at?: number; confirmDependents?: boolean };

const same = (a: GameRef, b: GameRef) => a.slot === b.slot && a.court === b.court;
function indices(data: SharePayload, game: GameRef): number[] {
  return data.slots.find(slot => slot.s === game.slot)?.c?.[game.court]?.flat() ?? [];
}

/** Stable across revisions, but changes whenever the planned lineup changes. */
export function sharedGameId(data: SharePayload, slot: number, court: number): string {
  const lineup = indices(data, { slot, court }).map(i => data.ids?.[i] ?? data.p[i]?.[0] ?? '?');
  return JSON.stringify(data.planId ? [data.planId, slot, court, lineup] : [slot, court, lineup]);
}

function sharedCapacity(data: SharePayload, live: GameRef[], completed: GameRef[]) {
  const totalSlots = Math.max(1, ...data.slots.map(slot => slot.s));
  const boundary = Math.min(totalSlots, Math.max(1, data.cfg?.capacityProgressFloorSlot ?? 1, ...live.map(g => g.slot + 1), ...completed.map(g => g.slot + 1)));
  const capacity = computeCourtsPerSlot({ totalSlots, gameMinutes: data.cfg?.g ?? 15, numCourts: data.cfg?.c ?? 1,
    extraCourt: data.cfg?.extraCourt ?? { enabled: false, startMin: 0, durationMin: 0 }, courtOverrides: data.cfg?.courtOverrides })[boundary - 1] ?? 1;
  return { boundary, capacity };
}

function queuedGames(data: SharePayload, live: GameRef[], completed: GameRef[]) {
  const latest = Math.max(0, ...live.map(game => game.slot), ...completed.map(game => game.slot));
  const boundary = Math.max(1, latest + 1, data.cfg?.capacityProgressFloorSlot ?? 1);
  const firstVisible = queueStartSlot(boundary, live, completed, data.cfg?.capacityProgressFloorSlot);
  return data.slots.flatMap(slot => (slot.c ?? []).map((_, court) => ({ slot: slot.s, court })))
    .filter(game => game.slot >= firstVisible && !completed.some(item => same(item, game)) && !live.some(item => same(item, game))).slice(readyLaneCount(sharedCapacity(data, live, completed).capacity, live.length));
}

function sharedPlayerAvailable(data: SharePayload, index: number, slot: number, boundary: number) {
  const player = data.p[index];
  const availability = data.availability?.[index];
  return !!player && !data.q?.includes(index) && !data.runtime?.suspended?.includes(player[0])
    && (!availability || (slot - 1 >= availability.from && slot - 1 <= availability.to
      && !hasLeft(availability, Math.max(boundary, slot))));
}

export function preferredSharedFinishGame(data: SharePayload, live: GameRef[], completed: GameRef[], finishing: GameRef) {
  const { boundary } = sharedCapacity(data, live, completed);
  const busy = new Set(live.filter(game => !same(game, finishing)).flatMap(game => indices(data, game)));
  const names = (game: GameRef) => indices(data, game).map(index => data.p[index]?.[0] ?? '');
  return preferredPlayableGame(queuedGames(data, live, completed), game => {
    const lineup = indices(data, game);
    return lineup.length === 4 && new Set(lineup).size === 4 && !findCourtRestriction(names(game), data.courtRestrictions)
      && lineup.every(index => !busy.has(index) && sharedPlayerAvailable(data, index, game.slot, boundary));
  }, names, finishing.players ?? names(finishing));
}

export function firstQueuedSharedGame(data: SharePayload, live: GameRef[], completed: GameRef[]) {
  return queuedGames(data, live, completed)[0];
}

export function finishExpectation(data: SharePayload, live: GameRef[], completed: GameRef[], revision?: number) {
  const queue = queuedGames(data, live, completed);
  const [head, following] = queue;
  return {
    expectedNextGameId: head ? sharedGameId(data, head.slot, head.court) : null,
    preferenceCandidates: queue.slice(0, 6).map(game => sharedGameId(data, game.slot, game.court)),
    ...(revision !== undefined && head ? { concurrentFinish: { revision, following: following ? sharedGameId(data, following.slot, following.court) : null } } : {}),
  };
}

export function commitSharedSnapshot(current: SharePayload | null, expectedRevision: number, next: SharePayload): SharePayload | null {
  if (!current || (current.revision ?? 0) !== expectedRevision) return null;
  const decoded = reconstructScheduleFromSharePayload(current, { currentGameMinutes: 15, currentNumCourts: 1 });
  if (next.courtRestrictions === undefined && current.courtRestrictions?.length) {
    next = { ...next, courtRestrictions: current.courtRestrictions };
  }
  if (next.runtime?.live?.some(game => {
    if (!findCourtRestriction(indices(next, game).map(i => next.p[i]?.[0] ?? ''), next.courtRestrictions)) return false;
    return !current.runtime?.live?.some(active => same(active, game) &&
      sharedGameId(current, active.slot, active.court) === sharedGameId(next, game.slot, game.court));
  })) return null;
  const epoch = current.historyEpoch ?? 0, nextEpoch = next.historyEpoch ?? epoch;
  const newPlan = (next.planId ?? 'legacy') !== (current.planId ?? 'legacy');
  const incoming = next.history ? publicPlayedGames(next.history) : [];
  if (nextEpoch !== epoch && !(nextEpoch === epoch + 1 && newPlan && incoming.length === 0)) return null;
  // Older organizer clients omit the recovery phase; retain it within the session.
  if (nextEpoch === epoch && current.cfg?.capacityProgressFloorSlot !== undefined && next.cfg?.capacityProgressFloorSlot === undefined) {
    next = { ...next, cfg: { ...next.cfg, capacityProgressFloorSlot: current.cfg.capacityProgressFloorSlot } };
  }
  const history = nextEpoch !== epoch ? [] : mergePlayedGames(decoded.playedGames, incoming).map(game => {
    const changed = incoming.find(item => item.id === game.id);
    return changed?.score ? { ...game, score: changed.score } : game;
  });
  const runtime = next.runtime && { ...next.runtime, live: next.runtime.live?.map(game => {
    const active = !newPlan && current.runtime?.live?.find(item => same(item, game)
      && sharedGameId(current, item.slot, item.court) === sharedGameId(next, game.slot, game.court));
    if (!active) return game;
    const { startedAt: _incomingStart, ...rest } = game;
    return { ...rest, ...(active.startedAt !== undefined ? { startedAt: active.startedAt } : {}) };
  }) };
  if (runtime) {
    if (nextEpoch !== epoch) runtime.waitingClock = { since: {} };
    else if (runtime.waitingClock === undefined && current.runtime?.waitingClock !== undefined) {
      // Older organizer clients cannot silently erase a newer session's clocks.
      const context = reconstructScheduleFromSharePayload(next, { currentGameMinutes: 15, currentNumCourts: 1 });
      const waiting = new Set(waitingPlayerStatuses(context).filter(row => row.status === 'waiting').map(row => row.key));
      runtime.waitingClock = { ...decoded.waitingClock, since: Object.fromEntries(Object.entries(decoded.waitingClock.since).filter(([key]) => waiting.has(key))) };
    }
  }
  // Receipts outlive replaced plans so delayed requests cannot replay an undone action.
  return { ...next, ...(runtime ? { runtime } : {}), history, historyEpoch: nextEpoch, actions: newPlan ? [] : current.actions ?? [], receipts: current.receipts ?? [], revision: expectedRevision + 1, schema: 3 };
}

/** Pure RTDB transaction reducer; no random IDs, side effects or client clocks. */
export function applySharedAction(current: SharePayload | null, action: SharedAction): SharePayload | null {
  if (!current) return null;
  if (current.receipts?.includes(action.id)) return current;
  if (action.type === 'start_timers') {
    if (typeof action.at !== 'number' || !Number.isInteger(action.at) || action.at < 0
      || !Array.isArray(action.gameIds) || !action.gameIds.every(id => typeof id === 'string')) return null;
    const requested = new Set(action.gameIds);
    const live = current.runtime?.live?.map(game => game.startedAt === undefined && requested.has(sharedGameId(current, game.slot, game.court))
      ? { ...game, startedAt: action.at } : game);
    const before = reconstructScheduleFromSharePayload(current, { currentGameMinutes: 15, currentNumCourts: 1 });
    const waitingClock = reconcileWaitingClock(before.waitingClock, before, { ...before, liveGames: live ?? [] }, action.at,
      { start: before.liveGames.some(game => requested.has(sharedGameId(current, game.slot, game.court))) });
    return { ...current, ...(current.runtime ? { runtime: { ...current.runtime, waitingClock, ...(live ? { live } : {}) } } : {}),
      receipts: [...(current.receipts ?? []), action.id].slice(-1000), revision: (current.revision ?? 0) + 1, schema: 3 };
  }
  const activation = action.type !== 'undo' && action.at !== undefined && Number.isInteger(action.at) && action.at >= 0 ? { startedAt: action.at } : {};
  const data = structuredClone(current);
  const decoded = reconstructScheduleFromSharePayload(data, { currentGameMinutes: 15, currentNumCourts: 1 });
  data.history = decoded.playedGames;
  data.historyEpoch = decoded.historyEpoch;
  let live = data.runtime?.live ?? [];
  let completed = data.runtime?.completed ?? [];
  const history = data.actions ?? [];
  const acknowledgeDuplicate = () => ({ ...current, receipts: [...(current.receipts ?? []), action.id], revision: (current.revision ?? 0) + 1 });
  const { boundary, capacity } = sharedCapacity(data, live, completed);
  const allowedCourt = (game: GameRef) => !findCourtRestriction(indices(data, game).map(i => data.p[i]?.[0] ?? ''), decoded.courtRestrictions);
  const available = (game: GameRef) => {
    const roster = indices(data, game);
    return roster.length === 4 && new Set(roster).size === 4 && allowedCourt(game)
      && roster.every(i => sharedPlayerAvailable(data, i, game.slot, boundary));
  };
  const hasConflict = (game: GameRef, others: GameRef[]) => {
    const roster = new Set(indices(data, game));
    return others.some(other => indices(data, other).some(i => roster.has(i)));
  };
  if (action.type === 'finish_all') {
    if (!live.length || !Number.isSafeInteger(action.at) || action.at < 0 ||
        !Array.isArray(action.gameIds) || action.gameIds.length !== live.length) return null;
    const ids = new Set(action.gameIds);
    const batch = [];
    for (const game of live) {
      const gameId = sharedGameId(data, game.slot, game.court);
      if (!ids.delete(gameId) || completed.some(done => same(done, game))) return null;
      const record = makePlayedGame(decoded.result, decoded.players, { ...game, id: gameId }, decoded.scores, live, action.at, boundary);
      if (!record) return null;
      data.history = mergePlayedGames(data.history, [record]);
      batch.push({ game, gameId, playedGameId: record.id });
    }
    data.actions = [...history, { id: action.id, ...batch[0]!, batch, waitingClockBefore: decoded.waitingClock }].slice(-20);
    completed = [...completed, ...live];
    live = [];
  } else if (action.type === 'undo' && history.find(item => item.id === action.target)?.batch) {
    const prior = history.find(item => item.id === action.target)!;
    const batch = prior.batch!;
    if (!batch.length || live.length || history.at(-1) !== prior || batch.some(({ game, gameId }) =>
      !completed.some(done => same(done, game)) || !allowedCourt(game) ||
      sharedGameId(data, game.slot, game.court) !== gameId)) return null;
    live = batch.map(item => item.game);
    completed = completed.filter(game => !live.some(active => same(game, active)));
    data.history = data.history.filter(record => !batch.some(item => item.playedGameId === record.id));
    data.actions = history.slice(0, -1);
  } else if (action.type === 'undo') {
    const prior = history.find(item => item.id === action.target);
    if (!prior || sharedGameId(data, prior.game.slot, prior.game.court) !== prior.gameId) return null;
    // A replacement that has already finished (or changed lineup) is a dependency.
    const promoted = prior.promoted ?? [];
    if (promoted.length && !action.confirmDependents) return null;
    if (!completed.some(game => same(game, prior.game)) || promoted.some(game => !live.some(item => same(item, game)) || game.id !== sharedGameId(data, game.slot, game.court))) return null;
    const remaining = live.filter(game => !promoted.some(item => same(item, game)));
    if (remaining.length >= capacity || !allowedCourt(prior.game) || hasConflict(prior.game, remaining)) return null;
    const used = new Set(remaining.map(g => g.displayCourt ?? g.court));
    const originalLane = prior.game.displayCourt ?? prior.game.court;
    const lane = originalLane < capacity && !used.has(originalLane) ? originalLane : Array.from({ length: capacity }, (_, i) => i).find(i => !used.has(i));
    if (lane == null) return null;
    live = [...remaining, { ...prior.game, displayCourt: lane }].sort((a, b) => (a.displayCourt ?? a.court) - (b.displayCourt ?? b.court));
    completed = completed.filter(game => !same(game, prior.game));
    data.actions = history.filter(item => item.id !== prior.id);
    data.history = data.history.filter(record => record.id !== prior.playedGameId && !(record.planId === (data.planId ?? 'legacy') && record.slot === prior.game.slot && record.court === prior.game.court));
  } else {
    const game = data.slots.flatMap(slot => (slot.c ?? []).map((_, court) => ({ slot: slot.s, court })))
      .find(item => sharedGameId(data, item.slot, item.court) === action.gameId);
    if (!game) return null;
    if (action.type === 'finish') {
      // Duplicate completion is a successful no-op, even with a new request ID.
      if (completed.some(item => same(item, game))) return acknowledgeDuplicate();
      const active = live.find(item => same(item, game));
      if (!active) return null;
      const queue = queuedGames(data, live, completed);
      const head = queue[0];
      const nextId = head ? sharedGameId(data, head.slot, head.court) : null;
      if (action.expectedNextGameId !== undefined && action.expectedNextGameId !== nextId) {
        // Only follow one intervening Finish that consumed exactly the rendered head.
        const prior = current.actions?.at(-1);
        const seen = action.concurrentFinish;
        if (!seen || current.revision !== seen.revision + 1 || seen.following !== nextId ||
            !prior || prior.batch || prior.id !== current.receipts?.at(-1) ||
            !action.expectedNextGameId || prior.promoted?.[0]?.id !== action.expectedNextGameId) return null;
      }
      const preferred = action.preferenceCandidates ? preferredSharedFinishGame(data, live, completed, active) : undefined;
      const played = makePlayedGame(decoded.result, decoded.players, { ...active, id: action.gameId }, decoded.scores, live, action.at ?? 0, boundary);
      if (!played) return null;
      data.history = mergePlayedGames(data.history, [played]);
      live = live.filter(item => !same(item, game));
      completed = [...completed, active];
      const next = action.preferenceCandidates ? preferred
        : head && available(head) && !hasConflict(head, live) ? head : undefined;
      if (next && action.preferenceCandidates && !action.preferenceCandidates.includes(sharedGameId(data, next.slot, next.court))) return null;
      const used = new Set(live.map(g => g.displayCourt ?? g.court));
      const finishingLane = active.displayCourt ?? active.court;
      const lane = finishingLane < capacity && !used.has(finishingLane) ? finishingLane : Array.from({ length: capacity }, (_, i) => i).find(i => !used.has(i));
      const promoted: GameRef[] = next && live.length < capacity && lane != null ? [{ ...next, ...activation, id: sharedGameId(data, next.slot, next.court), displayCourt: lane, players: indices(data, next).map(i => data.p[i]![0]) }] : [];
      live = [...live, ...promoted];
      data.actions = [...history, { id: action.id, gameId: action.gameId, game: active, promoted, playedGameId: played.id, waitingClockBefore: decoded.waitingClock }].slice(-20);
    } else {
      if (live.some(item => same(item, game))) return acknowledgeDuplicate();
      if (completed.some(item => same(item, game))) return null;
      if (action.reshuffle) {
        // Compare and start in a single transaction. Never overwrite a newer
        // lineup, even if another organizer changed only a later game.
        const { revision, changes } = action.reshuffle;
        if (revision !== (current.revision ?? 0) || action.replacements?.length ||
            !changes.length || changes.length > 3 || changes[0]!.slot !== game.slot || changes[0]!.court !== game.court + 1) return null;
        const pending = data.slots.flatMap(slot => (slot.c ?? []).map((_, court) => ({ slot: slot.s, court })))
          .filter(ref => ![...live, ...completed].some(other => same(ref, other)));
        const start = pending.findIndex(ref => same(ref, game));
        const usedPlayers = new Set<number>();
        const touched = new Set<number>();
        for (const [i, change] of changes.entries()) {
          const ref = pending[start + i];
          if (!ref || ref.slot !== change.slot || ref.court !== change.court - 1 ||
              change.players.length !== 4 || change.before.length !== 4 ||
              indices(data, ref).some((id, j) => data.p[id]?.[0] !== change.before[j])) return null;
          const slot = data.slots.find(s => s.s === ref.slot)!;
          const ids = change.players.map(name => data.p.findIndex(p => p[0] === name));
          for (const id of ids) {
            if (id < 0 || usedPlayers.has(id)) return null;
            usedPlayers.add(id);
          }
          if (!change.players.every((name, j) => change.before[j] === name)) {
            slot.sit = [...new Set([...(slot.sit ?? []), ...indices(data, ref)])];
            slot.c[ref.court] = [ids.slice(0, 2), ids.slice(2)];
            if (data.scores) delete data.scores[`s${ref.slot}c${ref.court}`];
          }
          if (!available(ref)) return null;
          touched.add(ref.slot);
        }
        for (const slot of data.slots.filter(s => touched.has(s.s))) {
          const names = slot.c.flat(2);
          if (new Set(names).size !== names.length) return null;
          slot.sit = (slot.sit ?? []).filter(id => !names.includes(id));
        }
      }
      if (action.replacements?.length) {
        const court = data.slots.find(slot => slot.s === game.slot)!.c[game.court]!;
        const original = new Set(court.flat());
        const replaced = new Set<number>();
        for (const replacement of action.replacements) {
          const oldIndex = data.p.findIndex(p => p[0] === replacement.replacee);
          const newIndex = data.p.findIndex(p => p[0] === replacement.replacer);
          if (oldIndex < 0 || newIndex < 0 || !original.has(oldIndex) || replaced.has(oldIndex)) return null;
          replaced.add(oldIndex);
          for (const team of court) for (let i = 0; i < team.length; i++) if (team[i] === oldIndex) team[i] = newIndex;
        }
        if (data.scores) delete data.scores[`s${game.slot}c${game.court}`];
      }
      if (completed.some(item => same(item, game)) || live.length >= capacity || !available(game) || hasConflict(game, live)) return null;
      const used = new Set(live.map(item => item.displayCourt ?? item.court));
      const lane = action.displayCourt ?? Array.from({ length: capacity }, (_, i) => i).find(i => !used.has(i));
      if (lane == null || lane < 0 || lane >= capacity || used.has(lane)) return null;
      const started = { ...game, ...activation, id: sharedGameId(data, game.slot, game.court), displayCourt: lane, players: indices(data, game).map(i => data.p[i]![0]) };
      live = [...live, started];
      // Repair one upcoming appearance per substitute without changing queue order.
      if (action.replacements?.length) {
        const busy = new Set(live.flatMap(ref => indices(data, ref)));
        const protectedGames = [...live, ...completed];
        const pending = data.slots.flatMap(slot => slot.c.map((_, court) => ({ slot: slot.s, court })))
          .filter(ref => ref.slot >= game.slot && !protectedGames.some(item => same(item, ref)));
        for (const { replacer } of action.replacements) {
          const index = data.p.findIndex(player => player[0] === replacer);
          const next = pending.find(ref => indices(data, ref).includes(index));
          if (!next || data.scores?.['s' + next.slot + 'c' + next.court]) continue;
          const slot = data.slots.find(item => item.s === next.slot)!;
          const assigned = new Set(slot.c.flat(2));
          const court = slot.c[next.court]!;
          const lineup = court.flat().filter(player => player !== index);
          const replacement = data.p.findIndex((player, i) =>
            player[1] === data.p[index]![1] && !assigned.has(i) && !busy.has(i) && sharedPlayerAvailable(data, i, next.slot, boundary)
            && !findCourtRestriction([...lineup, i].map(id => data.p[id]![0]), decoded.courtRestrictions));
          if (replacement < 0) continue;
          slot.c[next.court] = court.map(team => team.map(i => i === index ? replacement : i));
          const stillAssigned = new Set(slot.c.flat(2));
          slot.sit = (slot.sit ?? []).filter(i => !stillAssigned.has(i));
          if (!stillAssigned.has(index) && sharedPlayerAvailable(data, index, next.slot, boundary) && !slot.sit.includes(index)) slot.sit.push(index);
        }
      }
      // An explicitly accepted substitution fills the free lane left by this Finish.
      const priorFinish = [...history].reverse().find(item => !item.batch && (item.game.displayCourt ?? item.game.court) === lane && !(item.promoted?.length) && completed.some(done => same(done, item.game)));
      if (priorFinish) data.actions = history.map(item => item.id === priorFinish.id ? { ...item, promoted: [started] } : item);
    }
  }
  data.runtime = { ...data.runtime, live, completed };
  if (typeof action.at === 'number' && Number.isSafeInteger(action.at) && action.at >= 0) {
    const after = reconstructScheduleFromSharePayload(data, { currentGameMinutes: 15, currentNumCourts: 1 });
    const waitingClock = reconcileWaitingClock(decoded.waitingClock, decoded, after, action.at);
    if (action.type === 'undo') {
      const prior = history.find(item => item.id === action.target);
      const previouslyWaiting = new Set(waitingPlayerStatuses(decoded).filter(row => row.status === 'waiting').map(row => row.key));
      for (const row of waitingPlayerStatuses(after)) if (row.status === 'waiting' && !previouslyWaiting.has(row.key)) {
        const original = validWaitingClock(prior?.waitingClockBefore) ? prior.waitingClockBefore.since?.[row.key] : undefined;
        if (original !== undefined) waitingClock.since[row.key] = original;
      }
    }
    data.runtime.waitingClock = waitingClock;
  }
  // Keep request receipts after Undo so a delayed retry cannot repeat an undone Finish.
  data.receipts = [...(data.receipts ?? []), action.id].slice(-1000);
  data.revision = (current.revision ?? 0) + 1;
  data.schema = 3;
  if (action.type === 'finish' && action.automaticRepair?.revision === (current.revision ?? 0)) {
    const finished = data.actions?.at(-1);
    const changes = action.automaticRepair.changes;
    const first = changes[0];
    const head = firstQueuedSharedGame(current, current.runtime?.live ?? [], current.runtime?.completed ?? []);
    if (finished?.id === action.id && !finished.promoted?.length && first && head
      && first.slot === head.slot && first.court - 1 === head.court
      && changes.every(change => !current.scores?.['s' + change.slot + 'c' + (change.court - 1)])) {
      const repaired = applySharedAction(data, {
        type: 'start', id: action.id + ':repair', gameId: sharedGameId(data, first.slot, first.court - 1),
        at: action.at, displayCourt: finished.game.displayCourt ?? finished.game.court,
        reshuffle: { revision: data.revision, changes },
      });
      if (repaired) return { ...repaired, revision: data.revision, receipts: data.receipts };
    }
  }
  return data;
}
