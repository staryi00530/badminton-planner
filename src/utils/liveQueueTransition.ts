import type { ForcedFirstSlot, Player } from '../algorithm/types';
import { findCourtRestriction } from './courtRestrictions';
import type { CourtRestriction, PlannerResult, RuntimePatch, ScoresMap, WinLossMap } from '../types';
import { queueStartSlot, readyLaneCount, type GameRef } from './liveQueue';

type ScheduleLike = PlannerResult['schedule'];

export interface RegenerateArgs {
  targetFromSlot: number;
  overridePlayers?: Player[] | null;
  blockedForFirstSlot?: Set<string>;
  overrideWinLoss?: WinLossMap | null;
  overrideScores?: ScoresMap | null;
  baseResult: PlannerResult;
  forcedFirstSlot?: ForcedFirstSlot | null;
  courtOverrides?: Record<number, number>;
  actualGames?: GameRef[];
}

export interface RegeneratedPlan {
  newResult: PlannerResult;
  nextScores: ScoresMap;
}

/** Slots containing runtime records cannot be regenerated as contiguous court arrays. */
export function getFutureChangeBoundary(liveGames: GameRef[], completedGames: GameRef[]) {
  return Math.max(1, ...liveGames.map(game => game.slot + 1), ...completedGames.map(game => game.slot + 1));
}

export function canReshuffleFromCourt(result: PlannerResult, slot: number, court: number, games: GameRef[]) {
  return Number.isInteger(slot) && Number.isInteger(court) && court >= 0 &&
    slot >= (result.capacityProgressFloorSlot ?? 1) &&
    Boolean(result.schedule.find(item => item.slot === slot)?.courts[court]) &&
    !games.some(game => game.slot === slot && game.court === court);
}

export function reconcileFutureSessionChange(input: {
  result: PlannerResult;
  totalSlots: number;
  boundarySlot: number;
  boundaryCourt?: number;
  players?: Player[];
  targetCapacity: number;
  overridePlayers?: Player[];
  courtOverrides: Record<number, number>;
  liveGames: GameRef[];
  completedGames: GameRef[];
  scores: ScoresMap;
  regenerate: (args: RegenerateArgs) => RegeneratedPlan | null;
}): RuntimePatch | null {
  const { boundaryCourt } = input;
  const actualGames = [...input.completedGames, ...input.liveGames];
  const boundarySlot = boundaryCourt === undefined
    ? Math.max(input.boundarySlot, getFutureChangeBoundary(input.liveGames, input.completedGames))
    : input.boundarySlot;
  if (boundaryCourt !== undefined && !canReshuffleFromCourt(input.result, boundarySlot, boundaryCourt, actualGames)) return null;
  if (!Number.isInteger(boundarySlot) || boundarySlot > input.totalSlots) return null;
  if (!Number.isInteger(input.targetCapacity) || input.targetCapacity < 1 || input.targetCapacity > 5) return null;
  // The queue can start out of order. Pack locked courts first for generation,
  // then put them back at their original indices so runtime refs stay valid.
  const locked = (slot: number, court: number) =>
    (slot === boundarySlot && court < (boundaryCourt ?? 0)) ||
    actualGames.some(game => game.slot === slot && game.court === court);
  const indexByName = new Map((input.players ?? []).map((player, index) => [player.name, index]));
  const laterCourts: Record<number, number[][]> = {};
  for (const slot of input.result.schedule) {
    if (slot.slot < boundarySlot) continue;
    const fixed = slot.courts.filter((_, index) => locked(slot.slot, index));
    if (!fixed.length) continue;
    const indices = fixed.map(court => [...court.teamA, ...court.teamB].map(player => indexByName.get(player.name) ?? -1));
    if (indices.flat().includes(-1)) return null;
    laterCourts[slot.slot] = indices;
  }
  const forced = laterCourts[boundarySlot] ?? [];
  delete laterCourts[boundarySlot];

  // Mirror the board's preview boundary when games have started out of order.
  const firstVisible = queueStartSlot(boundarySlot, input.liveGames, input.completedGames, input.result.capacityProgressFloorSlot);
  const pending = input.result.schedule
    .filter(slot => slot.slot >= firstVisible)
    .flatMap(slot => slot.courts.map((_, court) => ({ slot: slot.slot, court })))
    .filter(candidate => !actualGames.some(game => game.slot === candidate.slot && game.court === candidate.court));
  const preview = pending[readyLaneCount(input.targetCapacity, input.liveGames.length)];
  const reshufflingNext = [pending[0], preview].some(game => game?.slot === boundarySlot && game.court === boundaryCourt);
  const busyPlayers = reshufflingNext ? input.liveGames.flatMap(game =>
    courtPlayers(input.result.schedule, game).map(name => indexByName.get(name) ?? -1)) : [];

  const regenerated = input.regenerate({
    targetFromSlot: boundarySlot,
    baseResult: input.result,
    overridePlayers: input.overridePlayers,
    courtOverrides: input.courtOverrides,
    actualGames,
    ...(busyPlayers.length || forced.length || Object.keys(laterCourts).length ? {
      forcedFirstSlot: { courts: forced, targetCourts: input.targetCapacity, laterCourts, busyPlayers },
    } : {}),
  });
  if (!regenerated) return null;
  const schedule = regenerated.newResult.schedule.filter(slot => slot.slot >= boundarySlot);
  for (const before of input.result.schedule) {
    if (before.slot < boundarySlot) continue;
    const fixed = before.courts.flatMap((_, i) => locked(before.slot, i) ? [i] : []);
    if (!fixed.length) continue;
    const index = schedule.findIndex(slot => slot.slot === before.slot);
    const slot = schedule[index];
    if (!slot || fixed.some(i => !slot.courts[i])) return null;
    let cursor = fixed.length;
    const repeatedCourts: number[] = [];
    const courts = slot.courts.map((_, i) => {
      if (fixed.includes(i)) {
        if (before.repeatedCourts.includes(i)) repeatedCourts.push(i);
        return before.courts[i]!;
      }
      if (slot.repeatedCourts.includes(cursor)) repeatedCourts.push(i);
      return { ...slot.courts[cursor++]!, court: i + 1 };
    });
    schedule[index] = { ...slot, courts, repeatedCourts };
  }
  const scores: ScoresMap = {};
  for (const [key, score] of Object.entries(input.scores)) {
    const match = key.match(/^s(\d+)c(\d+)$/);
    if (match && (Number(match[1]) < boundarySlot ||
      locked(Number(match[1]), Number(match[2])))) scores[key] = score;
  }
  return {
    result: {
      ...regenerated.newResult,
      ...(input.result.preserveLineups ? { preserveLineups: true } : {}),
      schedule: [
        ...input.result.schedule.filter(slot => slot.slot < boundarySlot),
        ...schedule,
      ],
    },
    scores,
    liveGames: input.liveGames,
    completedGames: input.completedGames,
    ...(input.overridePlayers ? { players: input.overridePlayers } : {}),
    courtOverrides: input.courtOverrides,
    fromSlot: boundarySlot,
    fromSlotCourts: input.targetCapacity,
    scheduleDirty: false,
    copied: false,
    isConfirmed: false,
    loadedPlanId: null,
  };
}

export interface LiveQueueTransitionInput {
  schedule: ScheduleLike;
  liveGames: GameRef[];
  completedGames: GameRef[];
  capacity: number;
  changedSlot: number;
  suspendedPlayerNames: string[];
  courtRestrictions?: CourtRestriction[];
  previewFromSlot?: number;
  unavailableAtSlot?: (name: string, slot: number) => boolean;
}

export interface LiveQueueTransitionResult {
  liveGames: GameRef[];
  completedGames: GameRef[];
  promotedGames: GameRef[];
}

export interface QueuePromotionDecision {
  first: GameRef | null;
  firstBlockedPlayers: string[];
  lookahead: GameRef | null;
  skipped?: number;
  upcoming?: GameRef[];
  reservedNames?: string[];
  mode: 'promote-first' | 'choose' | 'substitute-first';
}

function gameKey(game: GameRef) {
  return `${game.slot}:${game.court}`;
}

function courtPlayers(schedule: ScheduleLike, game: GameRef) {
  if (game.players?.length === 4) return [...game.players];
  const court = schedule.find(slot => slot.slot === game.slot)?.courts[game.court];
  return court ? [...court.teamA, ...court.teamB].map(player => player.name) : [];
}

function normalizeGames(games: GameRef[], schedule: ScheduleLike) {
  const seen = new Set<string>();
  return games.filter(game => {
    const key = gameKey(game);
    if (seen.has(key) || courtPlayers(schedule, game).length !== 4) return false;
    seen.add(key);
    return true;
  });
}

function playableCandidate(
  schedule: ScheduleLike,
  game: GameRef,
  liveGames: GameRef[],
  completedGames: GameRef[],
  suspendedNames: Set<string>,
) {
  if (completedGames.some(existing => gameKey(existing) === gameKey(game))) return false;
  if (liveGames.some(existing => gameKey(existing) === gameKey(game))) return false;
  const players = courtPlayers(schedule, game);
  return players.length === 4 && !players.some(name => suspendedNames.has(name));
}

/**
 * Choose an eligible near-term game when a Finish supplies the previous lineup.
 * Open-court reviews retain queue order and offer explicit alternatives.
 */
export function preferredPlayableGame<T>(candidates: T[], playable: (game: T) => boolean,
  players: (game: T) => string[], previousPlayers: string[]) {
  const previous = new Set(previousPlayers);
  let best: T | undefined;
  let fewestRepeats = Infinity;
  for (const game of candidates.slice(0, 5)) {
    if (!playable(game)) continue;
    const repeats = players(game).filter(name => previous.has(name)).length;
    if (repeats < fewestRepeats) {
      best = game;
      fewestRepeats = repeats;
      if (repeats === 0) break;
    }
  }
  return best;
}

export function getQueuePromotionDecision(input: Omit<LiveQueueTransitionInput, 'capacity'> & { reservedCount?: number; previousPlayers?: string[] }): QueuePromotionDecision {
  const completedKeys = new Set(input.completedGames.map(gameKey));
  const liveKeys = new Set(input.liveGames.map(gameKey));
  const liveNames = new Set(input.liveGames.flatMap(game => courtPlayers(input.schedule, game)));
  const suspendedNames = new Set(input.suspendedPlayerNames);
  const pending = input.schedule
    .flatMap(slot => slot.courts.map((_, court) => ({ slot: slot.slot, court })))
    .filter(game => game.slot >= (input.previewFromSlot ?? input.changedSlot + 1)
      && !completedKeys.has(gameKey(game)) && !liveKeys.has(gameKey(game))
      && (input.previewFromSlot !== undefined || !findCourtRestriction(courtPlayers(input.schedule, game), input.courtRestrictions)));
  const candidates = pending.slice(input.reservedCount ?? 0);
  const blocked = (game: GameRef) => {
    const names = courtPlayers(input.schedule, game);
    return [...new Set([
      ...names.filter(name => liveNames.has(name) || suspendedNames.has(name) || input.unavailableAtSlot?.(name, game.slot)),
      ...(findCourtRestriction(names, input.courtRestrictions) ?? []),
    ])];
  };
  const first = candidates[0] ?? null;
  if (!first) return { first: null, firstBlockedPlayers: [], lookahead: null, mode: 'substitute-first' };

  const preferred = input.previousPlayers && preferredPlayableGame(candidates,
    game => blocked(game).length === 0, game => courtPlayers(input.schedule, game), input.previousPlayers);
  if (preferred) return { first: preferred, firstBlockedPlayers: [], lookahead: null, mode: 'promote-first' };

  const firstBlockedPlayers = blocked(first);
  if (firstBlockedPlayers.length === 0) {
    return { first, firstBlockedPlayers, lookahead: null, mode: 'promote-first' };
  }

  const lookahead = (input.previewFromSlot === undefined ? candidates.slice(1, 2) : candidates.slice(1))
    .find(game => playableCandidate(input.schedule, game, input.liveGames, input.completedGames, suspendedNames) && blocked(game).length === 0) ?? null;
  return {
    first,
    firstBlockedPlayers,
    lookahead,
    skipped: lookahead ? candidates.indexOf(lookahead) : candidates.length,
    upcoming: candidates.slice(0, 3),
    reservedNames: pending.slice(0, input.reservedCount ?? 0).flatMap(game => courtPlayers(input.schedule, game)),
    mode: lookahead ? 'choose' : 'substitute-first',
  };
}

export function reconcileLiveQueue(input: LiveQueueTransitionInput): LiveQueueTransitionResult {
  const schedule = input.schedule;
  const completedGames = normalizeGames(input.completedGames, schedule);
  const liveGames = normalizeGames(input.liveGames, schedule)
    .filter(game => !completedGames.some(completed => gameKey(completed) === gameKey(game)))
    .slice(0, Math.max(0, input.capacity));
  const targetCapacity = Math.max(0, input.capacity);
  const suspendedNames = new Set(input.suspendedPlayerNames);
  const blockedNames = new Set(liveGames.flatMap(game => courtPlayers(schedule, game)));
  const promotedGames: GameRef[] = [];

  for (const slot of schedule) {
    if (slot.slot <= input.changedSlot) continue;
    for (let court = 0; court < slot.courts.length && liveGames.length < targetCapacity; court++) {
      const candidate = { slot: slot.slot, court };
      if (!playableCandidate(schedule, candidate, liveGames, completedGames, suspendedNames)) continue;
      const players = courtPlayers(schedule, candidate);
      if (players.some(name => blockedNames.has(name)) || findCourtRestriction(players, input.courtRestrictions)) continue;
      liveGames.push(candidate);
      promotedGames.push(candidate);
      players.forEach(name => blockedNames.add(name));
    }
    if (liveGames.length >= targetCapacity) break;
  }

  return { liveGames, completedGames, promotedGames };
}
