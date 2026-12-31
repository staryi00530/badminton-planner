import { applyReshuffle, previewReshuffle } from '../utils/queueReshuffle';
import type { ScheduleOptions } from '../algorithm/scheduler';
import type { QueueChange } from '../types';
import { recomputeStats } from '../algorithm/scheduler';
import { scoreGameQuality, type QualityWeights } from '../utils/gameQuality';
import { stampNewLiveGames, queueStartSlot, readyLaneCount } from '../utils/liveQueue';
import { findCourtRestriction } from '../utils/courtRestrictions';
import { excludeUnavailableGames } from '../utils/quarantine';
import { hasLeft } from '../utils/availability';
import { waitingPlayerStatuses, type WaitingClockState } from '../utils/waitingClock';
import { historyScheduleState, migratePlayedGames, historyGamesWaited, makePlayedGame, mergePlayedGames, type PlayedGame } from '../utils/playedHistory';
import { useCallback, useMemo } from 'react';
import type { Court, Player } from '../algorithm/types';
import type { CourtRestriction, PlannerResult, QueueRuntimeState, RuntimePatch, ScoresMap, WinLossMap } from '../types';
import { EMPTY_QUEUE_STATE } from '../utils/undoSnapshot';
export type { QueueAdjustmentNotice } from '../types';
import {
  addUniqueGame,
  contiguousGamesForSlot,
  firstIncompleteSlot,
  gameMatches,
  hasGame,
  liveQueueDebug,
  normalizeGameRefs,
} from '../utils/liveQueue';
import type { GameRef } from '../utils/liveQueue';
import { canReshuffleFromCourt, getFutureChangeBoundary, getQueuePromotionDecision, reconcileFutureSessionChange, reconcileLiveQueue } from '../utils/liveQueueTransition';
import type { RegenerateArgs, RegeneratedPlan } from '../utils/liveQueueTransition';

interface LiveQueueOptions extends QueueRuntimeState {
  recordUndo: () => void;
  result: PlannerResult | null;
  players: Player[];
  liveGames: GameRef[];
  completedGames: GameRef[];
  suspendedPlayerNames: string[];
  fromSlot: number;
  totalSlots: number;
  canPlayerJoin: boolean;
  scores: ScoresMap;
  courtOverrides: Record<number, number>;
  courtRestrictions?: CourtRestriction[];
  qualityWeights?: QualityWeights;
  getScheduleOptions?: (players: Player[]) => ScheduleOptions;
  eligiblePlayers?: Player[];
  playedGames?: PlayedGame[];
  waitingClock?: WaitingClockState;
  staggerMode?: import('../types').StaggerMode;
  courtNumber?: (index: number) => number;
  isConfirmed: boolean;
  getCourtsPerSlot: (overrides?: Record<number, number>) => number[];
  regenerate: (args: RegenerateArgs) => RegeneratedPlan | null;
  patchState: (patch: RuntimePatch) => void;
  onConfirmedScheduleChange?: (previousResult: PlannerResult) => void;
}

let queueFlowSequence = 0;

function nextQueueFlowId() {
  queueFlowSequence += 1;
  return `${Date.now()}-${queueFlowSequence}`;
}

function assignDisplayCourts(games: GameRef[], capacity: number): GameRef[] {
  const laneCount = Math.max(0, capacity, games.length, ...games.map(game => (game.displayCourt ?? -1) + 1));
  const used = new Set<number>();
  const assigned = games.map(game => ({ ...game }));

  for (const game of assigned) {
    const lane = game.displayCourt;
    if (lane != null && lane >= 0 && lane < laneCount && !used.has(lane)) used.add(lane);
    else delete game.displayCourt;
  }
  for (const game of assigned) {
    if (game.displayCourt != null) continue;
    const preferred = game.court;
    const lane = preferred >= 0 && preferred < laneCount && !used.has(preferred)
      ? preferred
      : Array.from({ length: laneCount }, (_, index) => index).find(index => !used.has(index));
    if (lane == null) continue;
    used.add(lane);
    game.displayCourt = lane;
  }
  return assigned;
}

function courtPlayersForLog(schedule: PlannerResult, game: GameRef) {
  const court = schedule.schedule.find(slot => slot.slot === game.slot)?.courts[game.court];
  return court ? [...court.teamA, ...court.teamB].map(player => player.name) : [];
}

function substituteQueuedGame(
  schedule: PlannerResult,
  game: GameRef,
  players: Player[],
  activeNames: Set<string>,
  suspendedNames: Set<string>,
  waited: Record<string, number>,
  courtRestrictions?: CourtRestriction[],
) {
  const slot = schedule.schedule.find(item => item.slot === game.slot);
  const court = slot?.courts[game.court];
  if (!slot || !court) return null;
  const originalPlayers = game.players?.length === 4
    ? [...game.players]
    : [...court.teamA, ...court.teamB].map(player => player.name);
  const playerInfo = new Map(players.map(player => [player.name, player]));
  const slotPool = [
    ...slot.sitting.map(player => player.name),
    ...slot.courts.flatMap(item => [...item.teamA, ...item.teamB].map(player => player.name)),
    ...players.map(player => player.name),
  ];
  const unavailable = (name: string) => activeNames.has(name) || suspendedNames.has(name) || !!playerInfo.get(name)?.quarantined;
  const used = new Set(originalPlayers);
  const replacements: Array<{ replacee: string; replacer: string; gamesWaited: number }> = [];
  const nextPlayers = [...originalPlayers];
  originalPlayers.forEach((name, index) => {
    if (!unavailable(name)) return;
    const gender = playerInfo.get(name)?.gender ?? [...court.teamA, ...court.teamB].find(player => player.name === name)?.gender;
    const candidates = [...new Set(slotPool)].filter(candidate => {
      if (used.has(candidate) || unavailable(candidate) || !playerInfo.has(candidate) || playerInfo.get(candidate)!.availFrom > game.slot - 1 || playerInfo.get(candidate)!.availTo < game.slot - 1) return false;
      const teammatesAndOpponents = nextPlayers.filter((player, position) => position !== index && !unavailable(player));
      return !findCourtRestriction([...teammatesAndOpponents, candidate], courtRestrictions);
    });
    const level = playerInfo.get(name)?.level ?? 3;
    candidates.sort((a, b) => (waited[b] ?? 0) - (waited[a] ?? 0)
      || Number(playerInfo.get(b)?.gender === gender) - Number(playerInfo.get(a)?.gender === gender)
      || Math.abs((playerInfo.get(a)?.level ?? 3) - level) - Math.abs((playerInfo.get(b)?.level ?? 3) - level));
    const replacer = candidates[0];
    if (!replacer) return;
    used.add(replacer);
    replacements.push({ replacee: name, replacer, gamesWaited: waited[replacer] ?? 0 });
    nextPlayers[index] = replacer;
  });
  if (findCourtRestriction(nextPlayers, courtRestrictions)) return null;
  return {
    game: { ...game, players: nextPlayers },
    conflictingPlayers: originalPlayers.filter(unavailable),
    unavailablePlayers: originalPlayers.filter(name => unavailable(name) && !replacements.some(item => item.replacee === name)),
    replacements,
  };
}

export function useLiveQueue({
  recordUndo,
  sessionChangeNotice,
  pendingSessionChange,
  queueAdjustment,
  queuePromotionPrompt,
  result,
  players,
  liveGames,
  completedGames,
  suspendedPlayerNames: transientSuspendedPlayerNames,
  fromSlot,
  totalSlots,
  canPlayerJoin,
  scores,
  courtOverrides,
  courtRestrictions,
  qualityWeights, getScheduleOptions,
  eligiblePlayers = players,
  playedGames = [], waitingClock, staggerMode = 'none',
  courtNumber = index => index + 1,
  isConfirmed,
  getCourtsPerSlot,
  regenerate,
  patchState,
  onConfirmedScheduleChange,
}: LiveQueueOptions) {
  const changeSlot = Math.max(getFutureChangeBoundary(liveGames, completedGames), result?.capacityProgressFloorSlot ?? 1);
  const attendanceSlot = Math.min(totalSlots, changeSlot);
  const awayNames = useMemo(() => players.filter(p => p.quarantined || hasLeft(p, attendanceSlot)).map(p => p.name), [players, attendanceSlot]);
  // Existing attendance snapshots win. Only a pending finish needs a new snapshot.
  const waitsFor = useCallback((completed: GameRef[], live: GameRef[]) => {
    const records = completed.flatMap(ref => {
      const game = makePlayedGame(result, eligiblePlayers, ref, scores, liveGames, Date.now(), attendanceSlot);
      return game ? [game] : [];
    });
    return historyGamesWaited(mergePlayedGames(playedGames, records), players, live);
  }, [result, eligiblePlayers, scores, liveGames, attendanceSlot, playedGames, players]);
  const suspendedPlayerNames = useMemo(() => [...new Set([...transientSuspendedPlayerNames, ...players.filter(p => p.quarantined).map(p => p.name)])], [transientSuspendedPlayerNames, players]);
  const liveCapacity = getCourtsPerSlot()[Math.min(totalSlots - 1, changeSlot - 1)] ?? 1;
  const setSessionChangeNotice = (sessionChangeNotice: QueueRuntimeState['sessionChangeNotice']) => patchState({ sessionChangeNotice });
  const setPendingSessionChange = (pendingSessionChange: QueueRuntimeState['pendingSessionChange']) => patchState({ pendingSessionChange });
  const setQueueAdjustment = (queueAdjustment: QueueRuntimeState['queueAdjustment']) => patchState({ queueAdjustment });
  const setQueuePromotionPrompt = (queuePromotionPrompt: QueueRuntimeState['queuePromotionPrompt']) => patchState({ queuePromotionPrompt });
  const describeGames = useCallback((games: GameRef[], scheduleResult = result) => games.map(game => {
    const slot = scheduleResult?.schedule.find(item => item.slot === game.slot);
    const court = slot?.courts[game.court];
    return {
      slot: game.slot,
      court: game.court + 1,
      ...(game.id ? { id: game.id } : {}),
      ...(game.displayCourt != null ? { displayCourt: game.displayCourt + 1 } : {}),
      ...(game.startedAt != null ? { startedAt: game.startedAt } : {}),
      players: game.players ? [...game.players] : court ? [...court.teamA, ...court.teamB].map(player => player.name) : [],
    };
  }), [result]);

  const snapshotGame = useCallback((slot: number, court: number): GameRef => {
    const live = liveGames.find(game => gameMatches(game, slot, court));
    const selected = result?.schedule.find(item => item.slot === slot)?.courts[court];
    return {
      slot, court, ...live,
      players: live?.players?.length === 4 ? [...live.players] : selected ? [...selected.teamA, ...selected.teamB].map(player => player.name) : [],
    };
  }, [liveGames, result]);

  const firstIncomplete = useCallback((games: GameRef[], scheduleResult = result) => {
    if (!scheduleResult) return fromSlot;
    return firstIncompleteSlot(scheduleResult.schedule, games, totalSlots);
  }, [fromSlot, result, totalSlots]);

  const livePlayerNamesFor = useCallback((games: GameRef[], scheduleResult = result) => {
    if (!scheduleResult || !games.length) return new Set<string>();
    const names = new Set<string>();
    for (const game of games) {
      const slot = scheduleResult.schedule.find(item => item.slot === game.slot);
      const court = slot?.courts[game.court];
      if (game.players?.length === 4) game.players.forEach(name => names.add(name));
      else if (court) [...court.teamA, ...court.teamB].forEach(player => names.add(player.name));
    }
    return names;
  }, [result]);

  // The scheduler represents courts as a contiguous array. A sparse live slot cannot
  // be safely forced without changing a court's identity, so regeneration skips it.
  const forcedLiveCourtsForSlot = useCallback((slotNum: number, games: GameRef[], scheduleResult = result) => {
    if (!scheduleResult) return null;
    const liveInSlot = contiguousGamesForSlot(games, slotNum);
    if (!liveInSlot) return null;
    const slot = scheduleResult.schedule.find(item => item.slot === slotNum);
    if (!slot) return null;
    const forcedCourts: number[][] = [];
    for (const game of liveInSlot) {
      if (game.court !== forcedCourts.length) return null;
      const court = slot.courts[game.court];
      if (!court) return null;
      const names = game.players?.length === 4 ? game.players : [...court.teamA, ...court.teamB].map(player => player.name);
      const indexes = names.map(name => players.findIndex(item => item.name === name));
      if (indexes.length !== 4 || indexes.some(index => index < 0)) return null;
      forcedCourts.push(indexes);
    }
    return forcedCourts;
  }, [players, result]);

  const applyLiveGamesUpdate = useCallback((newLiveGames: GameRef[], changedSlot: number, newCompletedGames = completedGames, extraPatch: RuntimePatch = {}, options: { manualEdit?: 'this-game-only' | 'apply-and-regenerate'; manualEditReason?: string; targetLiveCount?: number; suspendedPlayerNames?: string[]; overridePlayers?: Player[]; overrideResult?: PlannerResult; regenerate?: boolean; queueChoice?: 'lookahead' | 'substitute'; queueGame?: GameRef | null; flowId?: string } = {}) => {
    recordUndo();
    const scheduleResult = options.overrideResult ?? result;
    const targetLiveCount = options.targetLiveCount ?? newLiveGames.length;
    const displayCapacity = Math.max(targetLiveCount, getCourtsPerSlot()[Math.max(0, fromSlot - 1)] ?? targetLiveCount);
    const flowId = options.flowId ?? nextQueueFlowId();
    const priorFromSlot = scheduleResult ? firstIncomplete(completedGames, scheduleResult) : fromSlot;
    liveQueueDebug('apply:start', {
      flowId,
      changedSlot,
      targetLiveCount,
      displayCapacity,
      priorFromSlot,
      queueChoice: options.queueChoice ?? null,
      requestedQueueGame: options.queueGame ? describeGames([options.queueGame], scheduleResult)[0] : null,
      liveGames: describeGames(newLiveGames),
      completedGames: describeGames(newCompletedGames),
      activePlayerNames: [...livePlayerNamesFor(newLiveGames, scheduleResult)].sort(),
      extraPatch: Object.keys(extraPatch),
    });
    const normalized = scheduleResult
      ? reconcileLiveQueue({
        schedule: scheduleResult.schedule,
        liveGames: newLiveGames,
        completedGames: newCompletedGames,
        capacity: targetLiveCount,
        changedSlot: totalSlots,
        suspendedPlayerNames: options.suspendedPlayerNames ?? suspendedPlayerNames,
        courtRestrictions,
      })
      : { liveGames: normalizeGameRefs(newLiveGames, null, targetLiveCount), completedGames: newCompletedGames, promotedGames: [] };
    let nextCompletedGames = normalized.completedGames;
    let nextLiveGames = assignDisplayCourts(normalized.liveGames, displayCapacity);
    let nextResult = scheduleResult;
    let nextSuspendedPlayerNames = options.suspendedPlayerNames ?? suspendedPlayerNames;
    const shouldPromote = targetLiveCount > nextLiveGames.length;
    const queuedPreviewGame = shouldPromote && nextResult
      ? nextResult.schedule
        .flatMap(slot => slot.courts.map((_, court) => ({ slot: slot.slot, court })))
        .find(game => game.slot >= changedSlot + 1
          && !hasGame(nextCompletedGames, game.slot, game.court)
          && !hasGame(nextLiveGames, game.slot, game.court)) ?? null
      : null;
    if (shouldPromote && nextResult) {
      const blockedNames = livePlayerNamesFor(nextLiveGames, nextResult);
      liveQueueDebug('queue:scan', {
        flowId,
        changedSlot,
        capacity: targetLiveCount,
        currentLive: describeGames(nextLiveGames, nextResult),
        completed: describeGames(nextCompletedGames, nextResult),
        candidates: nextResult.schedule
          .flatMap(slot => slot.courts.map((_, court) => ({ slot: slot.slot, court })))
          .filter(game => game.slot > changedSlot && !hasGame(nextCompletedGames, game.slot, game.court) && !hasGame(nextLiveGames, game.slot, game.court))
          .slice(0, 8)
          .map(game => {
            const players = courtPlayersForLog(nextResult!, game);
            return { ...game, players, blockedByLive: players.filter(name => blockedNames.has(name)) };
          }),
      });
    }
    const queuedSubstitution = queuedPreviewGame && nextResult
      ? substituteQueuedGame(nextResult, queuedPreviewGame, options.overridePlayers ?? players, livePlayerNamesFor(nextLiveGames, nextResult), new Set([...nextSuspendedPlayerNames, ...awayNames]), waitsFor(nextCompletedGames, nextLiveGames), courtRestrictions)
      : null;
    if (shouldPromote && nextResult) {
      liveQueueDebug('queue:substitution-preview', {
        flowId,
        queuedGame: queuedPreviewGame ? describeGames([queuedPreviewGame], nextResult)[0] : null,
        activePlayerNames: [...livePlayerNamesFor(nextLiveGames, nextResult)].sort(),
        conflictingPlayers: queuedSubstitution?.conflictingPlayers ?? [],
        unavailablePlayers: queuedSubstitution?.unavailablePlayers ?? [],
        replacements: queuedSubstitution?.replacements ?? [],
        substitutedGame: queuedSubstitution ? describeGames([queuedSubstitution.game], nextResult)[0] : null,
        queueChoice: options.queueChoice ?? null,
      });
    }
    if (options.queueChoice === 'substitute' && queuedSubstitution && queuedSubstitution.unavailablePlayers.length === 0) {
      const beforeCount = nextLiveGames.length;
      nextLiveGames = addUniqueGame(nextLiveGames, queuedSubstitution.game);
      if (nextLiveGames.length > beforeCount && queuedPreviewGame && nextResult) {
        const assigned = assignDisplayCourts(nextLiveGames, displayCapacity)
          .find(game => game.slot === queuedSubstitution.game.slot && game.court === queuedSubstitution.game.court);
        liveQueueDebug('queue:substitution-applied', {
          flowId,
          queuedGame: describeGames([queuedPreviewGame], nextResult)[0],
          replacements: queuedSubstitution.replacements,
          reason: 'explicit-substitution',
          reservedLineupBefore: describeGames([queuedPreviewGame], nextResult)[0],
          reservedLineupAfter: describeGames([queuedSubstitution.game], nextResult)[0],
          reservationPreserved: true,
          promotedGame: {
            ...describeGames([queuedSubstitution.game], nextResult)[0],
            displayCourt: (assigned?.displayCourt ?? queuedSubstitution.game.court) + 1,
          },
        });
      }
    }
    if (options.queueChoice === 'lookahead' && options.queueGame &&
      !findCourtRestriction(options.queueGame.players ?? [], courtRestrictions)) {
      nextLiveGames = addUniqueGame(nextLiveGames, options.queueGame);
    }
    // Keep the queued court identity stable while regeneration finds a playable
    // replacement for anyone who is still active on another court.
    const reservedQueuedGame = queuedSubstitution && queuedSubstitution.unavailablePlayers.length === 0 && options.queueChoice !== 'lookahead'
      ? queuedSubstitution.game
      : null;
    const reservedGroupRepeats = reservedQueuedGame && nextResult
      ? (() => {
        const slot = nextResult.schedule.find(item => item.slot === reservedQueuedGame.slot);
        const court = slot?.courts[reservedQueuedGame.court];
        if (!court) return false;
        const group = [...court.teamA, ...court.teamB].map(player => player.name).sort().join('|');
        return [...nextCompletedGames, ...nextLiveGames].some(game => {
          const priorSlot = nextResult?.schedule.find(item => item.slot === game.slot);
          const priorCourt = priorSlot?.courts[game.court];
          return priorCourt && [...priorCourt.teamA, ...priorCourt.teamB].map(player => player.name).sort().join('|') === group;
        });
      })()
      : false;
    if (reservedGroupRepeats && reservedQueuedGame) {
      liveQueueDebug('queue:reservation-repeat-allowed', {
        queuedGame: describeGames([reservedQueuedGame], scheduleResult)[0],
        liveGames: describeGames(nextLiveGames, scheduleResult),
        completedGames: describeGames(nextCompletedGames, scheduleResult),
      });
    }
    const unavailableQueuedPlayers = queuedSubstitution?.conflictingPlayers ?? [];
    const patch: RuntimePatch = {
      liveGames: nextLiveGames,
      completedGames: nextCompletedGames,
      suspendedPlayerNames: nextSuspendedPlayerNames,
      fromSlot: firstIncomplete(nextCompletedGames, nextResult),
      ...extraPatch,
    };
    if (options.overrideResult) patch.result = options.overrideResult;

    const regenerateFrom = (regenFromSlot: number) => {
      if (regenFromSlot > totalSlots || !nextResult) return false;
      const gamesToPreserve = reservedQueuedGame && queuedSubstitution?.unavailablePlayers.length === 0 && reservedQueuedGame.slot === regenFromSlot && !hasGame(nextLiveGames, reservedQueuedGame.slot, reservedQueuedGame.court)
        ? [...nextLiveGames, ...nextCompletedGames, reservedQueuedGame]
        : [...nextLiveGames, ...nextCompletedGames];
      const forcedLiveCourts = forcedLiveCourtsForSlot(regenFromSlot, gamesToPreserve, nextResult);
      const forcedFirstSlot = forcedLiveCourts
        ? { courts: forcedLiveCourts, targetCourts: getCourtsPerSlot()[regenFromSlot - 1] }
        : null;
      const blockingLiveGames = forcedLiveCourts
        ? nextLiveGames.filter(game => game.slot !== regenFromSlot)
        : nextLiveGames;
      const blockedForFirstSlot = new Set([
        ...livePlayerNamesFor(blockingLiveGames, nextResult),
        ...nextSuspendedPlayerNames,
      ]);
      liveQueueDebug('regenerate:start', {
        flowId,
        regenFromSlot,
        preservedLiveGames: describeGames(nextLiveGames, nextResult),
        preservedCompletedGames: describeGames(nextCompletedGames, nextResult),
        preservedReservation: reservedQueuedGame ? describeGames([reservedQueuedGame], nextResult)[0] : null,
        blockedPlayerNames: [...blockedForFirstSlot].sort(),
        forcedFirstSlot: forcedFirstSlot?.courts ?? null,
        targetCourts: forcedFirstSlot?.targetCourts ?? getCourtsPerSlot()[regenFromSlot - 1] ?? null,
      });
      const regenerated = regenerate({
        actualGames: [...nextCompletedGames, ...nextLiveGames],
        targetFromSlot: regenFromSlot,
        overridePlayers: options.overridePlayers ?? null,
        blockedForFirstSlot,
        overrideWinLoss: (patch.winLoss as WinLossMap | undefined) ?? null,
        overrideScores: (patch.scores as ScoresMap | undefined) ?? null,
        baseResult: nextResult,
        forcedFirstSlot,
      });
      if (!regenerated) {
        liveQueueDebug('regenerate:failed', { flowId, regenFromSlot, liveGames: describeGames(nextLiveGames, nextResult), completedGames: describeGames(nextCompletedGames, nextResult) });
        return false;
      }
      const regeneratedSlots = regenerated.newResult.schedule
        .filter(slot => slot.slot >= regenFromSlot && slot.slot < regenFromSlot + 3)
        .map(slot => ({ slot: slot.slot, courts: slot.courts.map((court, index) => ({ court: index + 1, players: [...court.teamA, ...court.teamB].map(player => player.name) })) }));
      nextResult = regenerated.newResult;
      // Completion is an event, not part of the generated lineup. Keep it when
      // future slots are regenerated so a played game cannot re-enter the queue.
      nextCompletedGames = nextCompletedGames.filter(game => regenerated.newResult.schedule.some(slot => slot.slot === game.slot && slot.courts[game.court]));
      patch.result = nextResult;
      // Live/completed score drafts belong to frozen games, including when the
      // partially played slot itself is regenerated around them.
      const preservedScores = patch.scores ?? scores;
      patch.scores = { ...regenerated.nextScores };
      for (const game of [...nextLiveGames, ...nextCompletedGames]) {
        const key = `s${game.slot}c${game.court}`;
        if (preservedScores[key]) patch.scores[key] = preservedScores[key];
      }
      patch.completedGames = nextCompletedGames;
      patch.copied = false;
      patch.isConfirmed = false;
      patch.loadedPlanId = null;
      if (nextSuspendedPlayerNames.length > 0) {
        nextSuspendedPlayerNames = (options.overridePlayers ?? players).filter(p => p.quarantined).map(p => p.name);
        patch.suspendedPlayerNames = nextSuspendedPlayerNames;
      }
      liveQueueDebug('regenerate:success', {
        flowId,
        regenFromSlot,
        liveGames: describeGames(nextLiveGames, nextResult),
        completedGames: describeGames(nextCompletedGames, nextResult),
        regeneratedSlots,
      });
      return true;
    };

    const nextSafeRegenSlot = (startSlot: number) => {
      let slot = startSlot;
      const skippedSlots: Array<{ slot: number; hasLive: boolean; hasCompleted: boolean; forceable: boolean }> = [];
      while (slot <= totalSlots) {
        const hasLive = nextLiveGames.some(game => game.slot === slot);
        const hasCompleted = nextCompletedGames.some(game => game.slot === slot);
        const forceable = Boolean(forcedLiveCourtsForSlot(slot, [...nextLiveGames, ...nextCompletedGames], nextResult));
        if ((!hasLive && !hasCompleted) || forceable) break;
        skippedSlots.push({ slot, hasLive, hasCompleted, forceable });
        slot++;
      }
      liveQueueDebug('queue:regen-boundary', {
        flowId,
        requestedStartSlot: startSlot,
        selectedSlot: slot,
        skippedSlots,
      });
      return slot;
    };

    // The first pending game can be beyond an entirely live/completed slot.
    // Starting earlier would regenerate its lineup before its reservation can
    // reach forcedFirstSlot. Preserve that played/live prefix and force the
    // reserved court in the first slot that actually needs regeneration.
    const initialRegenSlot = nextSafeRegenSlot(Math.max(changedSlot + 1, reservedQueuedGame?.slot ?? 0));
    const shouldRegenerate = options.regenerate ?? Boolean(
      nextResult && (
        options.overrideResult ||
        newCompletedGames.length > completedGames.length ||
        Object.keys(extraPatch).length > 0 ||
        options.overridePlayers ||
        options.suspendedPlayerNames
      ),
    );
    liveQueueDebug('apply:regeneration-plan', {
      flowId,
      shouldRegenerate,
      initialRegenSlot,
      totalSlots,
      hasOverrideResult: Boolean(options.overrideResult),
      completedCountBefore: completedGames.length,
      completedCountAfter: newCompletedGames.length,
      extraPatchKeys: Object.keys(extraPatch),
      hasOverridePlayers: Boolean(options.overridePlayers),
      hasSuspensionUpdate: Boolean(options.suspendedPlayerNames),
    });
    if (shouldRegenerate && (regenerateFrom(initialRegenSlot) || initialRegenSlot > totalSlots)) {
      while (nextLiveGames.length < targetLiveCount) {
        const transition = reconcileLiveQueue({
          schedule: nextResult?.schedule ?? [],
          liveGames: nextLiveGames,
          completedGames: nextCompletedGames,
          capacity: nextLiveGames.length + 1,
          changedSlot,
          suspendedPlayerNames: [...nextSuspendedPlayerNames, ...awayNames],
          courtRestrictions,
        });
        const queuedGame = transition.promotedGames[0] ?? null;
        if (!queuedGame) {
          liveQueueDebug('queue:promotion-stop', {
            flowId,
            reason: 'no-playable-candidate',
            targetLiveCount,
            currentLiveCount: nextLiveGames.length,
            changedSlot,
            activePlayerNames: [...livePlayerNamesFor(nextLiveGames, nextResult)].sort(),
            remainingCandidates: nextResult?.schedule.flatMap(slot => slot.courts.map((_, court) => ({ slot: slot.slot, court })))
              .filter(game => game.slot > changedSlot && !hasGame(nextCompletedGames, game.slot, game.court) && !hasGame(nextLiveGames, game.slot, game.court))
              .slice(0, 8)
              .map(game => ({ ...game, players: courtPlayersForLog(nextResult!, game) })),
          });
          break;
        }
        const beforeCount = nextLiveGames.length;
        nextLiveGames = addUniqueGame(nextLiveGames, { ...queuedGame, players: courtPlayersForLog(nextResult!, queuedGame) });
        if (nextLiveGames.length === beforeCount) break;
        const reservationPreserved = reservedQueuedGame != null && reservedQueuedGame.slot === queuedGame.slot && reservedQueuedGame.court === queuedGame.court && JSON.stringify(reservedQueuedGame.players) === JSON.stringify(courtPlayersForLog(nextResult!, queuedGame));
        liveQueueDebug('queue:promote', {
          flowId,
          queuedGame: queuedPreviewGame ? describeGames([queuedPreviewGame], scheduleResult)[0] : null,
          promotedGame: describeGames([queuedGame], nextResult)[0],
          unavailableQueuedPlayers,
          reservedLineupBefore: reservedQueuedGame ? describeGames([reservedQueuedGame], scheduleResult)[0] : null,
          reservedLineupAfter: reservedQueuedGame ? { ...describeGames([reservedQueuedGame], nextResult)[0], players: courtPlayersForLog(nextResult!, reservedQueuedGame) } : null,
          reservationPreserved,
          reason: options.queueChoice === 'lookahead' ? 'explicit-lookahead' : queuedSubstitution?.replacements.length ? 'substitution' : reservedQueuedGame ? reservationPreserved ? 'reserved-lineup' : 'reservation-changed-during-regeneration' : 'regenerated-playable-candidate',
          promotedPhysicalCourt: (assignDisplayCourts(nextLiveGames, displayCapacity).find(game => game.slot === queuedGame.slot && game.court === queuedGame.court)?.displayCourt ?? queuedGame.court) + 1,
          beforeLiveGames: describeGames(nextLiveGames.slice(0, beforeCount), nextResult),
          afterLiveGames: describeGames(nextLiveGames, nextResult),
          completedGames: describeGames(nextCompletedGames, nextResult),
        });
        if (queuedSubstitution && queuedSubstitution.replacements.length > 0) {
          const queuedDescription = describeGames([queuedPreviewGame!], scheduleResult)[0]!;
          const promotedDescription = describeGames([queuedGame], nextResult)[0]!;
          const replacers = queuedSubstitution.replacements.map(item => item.replacer);
          const promotedWithLane = assignDisplayCourts([...nextLiveGames, queuedGame], displayCapacity)
            .find(game => game.slot === queuedGame.slot && game.court === queuedGame.court);
          const displayCourt = promotedWithLane?.displayCourt ?? queuedGame.court;
          setQueueAdjustment({
            queuedGame: queuedDescription,
            promotedGame: { ...promotedDescription, displayCourt },
            unavailablePlayers: unavailableQueuedPlayers,
            replacements: unavailableQueuedPlayers.flatMap((replacee, index) => {
              const replacer = replacers[index];
              return replacer ? [{ replacee, replacer, court: displayCourt + 1, gamesWaited: queuedSubstitution.replacements.find(item => item.replacer === replacer)?.gamesWaited }] : [];
            }),
          });
        } else {
          setQueueAdjustment(null);
        }
        regenerateFrom(nextSafeRegenSlot(queuedGame.slot + 1));
      }
    }

    nextLiveGames = assignDisplayCourts(normalizeGameRefs(nextLiveGames, nextResult?.schedule ?? null, targetLiveCount), displayCapacity);
    patch.liveGames = stampNewLiveGames(nextLiveGames, liveGames);
    patch.completedGames = nextCompletedGames;
    patch.suspendedPlayerNames = nextSuspendedPlayerNames;
    patch.fromSlot = firstIncomplete(nextCompletedGames, nextResult);
    const completionProgress = nextResult?.schedule.map(slot => ({
      slot: slot.slot,
      courtCount: slot.courts.length,
      completedCount: slot.courts.filter((_, court) => hasGame(nextCompletedGames, slot.slot, court)).length,
      liveCount: slot.courts.filter((_, court) => hasGame(nextLiveGames, slot.slot, court)).length,
    })).filter(slot => slot.completedCount > 0 || slot.liveCount > 0 || slot.slot <= Math.min(totalSlots, Math.max(priorFromSlot, patch.fromSlot ?? 1) + 1)) ?? [];
    const playerOccurrences = describeGames(nextLiveGames, nextResult).flatMap(game => game.players.map(player => ({ player, slot: game.slot, court: game.court })));
    const duplicateLivePlayers = playerOccurrences.filter((entry, index, all) => all.findIndex(other => other.player === entry.player) !== index);
    liveQueueDebug('apply:final', {
      flowId,
      changedSlot,
      liveGames: describeGames(nextLiveGames, nextResult),
      completedGames: describeGames(nextCompletedGames, nextResult),
      fromSlot: patch.fromSlot,
      completionProgress,
      duplicateLivePlayers,
      regenerated: Boolean(patch.result),
    });
    if (options.manualEdit && result && nextResult) {
      const before = result.schedule.find(slot => slot.slot === changedSlot);
      const after = nextResult.schedule.find(slot => slot.slot === changedSlot);
      const lineup = (court: Court | undefined) => court ? {
        teamA: court.teamA.map(player => player.name), teamB: court.teamB.map(player => player.name),
      } : null;
      const courts = Array.from({ length: Math.max(before?.courts.length ?? 0, after?.courts.length ?? 0) }, (_, index) => ({
        court: index + 1, before: lineup(before?.courts[index]), after: lineup(after?.courts[index]),
      })).filter(delta => JSON.stringify(delta.before) !== JSON.stringify(delta.after));
      if (courts.length) {
        const names = new Set(courts.flatMap(delta => [
          ...(delta.before?.teamA ?? []), ...(delta.before?.teamB ?? []),
          ...(delta.after?.teamA ?? []), ...(delta.after?.teamB ?? []),
        ]));
        const waited = waitsFor(completedGames, liveGames);
        liveQueueDebug('edit:applied', {
          flowId, slot: changedSlot, mode: options.manualEdit, reason: options.manualEditReason || null, courts,
          liveGamesBefore: describeGames(liveGames, result),
          players: players.filter(player => names.has(player.name)).map(player => ({
            name: player.name, level: player.level ?? 3, gamesWaited: waited[player.name] ?? 0,
          })),
        });
      }
    }
    patchState(patch);
  }, [awayNames, waitsFor, completedGames, courtRestrictions, describeGames, firstIncomplete, forcedLiveCourtsForSlot, fromSlot, getCourtsPerSlot, liveGames, livePlayerNamesFor, players, regenerate, result, scores, suspendedPlayerNames, totalSlots, patchState, recordUndo]);

  const previewFromSlot = queueStartSlot(changeSlot, liveGames, completedGames, result?.capacityProgressFloorSlot);
  const unavailableAtSlot = useCallback((name: string, slot: number) => {
    const player = eligiblePlayers.find(item => item.name === name);
    return !player || player.quarantined || hasLeft(player, Math.max(slot, attendanceSlot)) || player.availFrom > slot - 1 || player.availTo < slot - 1;
  }, [eligiblePlayers, attendanceSlot]);

  const buildPromotion = (nextLiveGames: GameRef[], nextCompletedGames: GameRef[], changedSlot: number, lane: number, targetLiveCount: number, reservedCount = 0, previousPlayers?: string[]) => {
    if (!result) return null;
    const decision = getQueuePromotionDecision({
      schedule: result.schedule, liveGames: nextLiveGames, completedGames: nextCompletedGames,
      changedSlot, previewFromSlot, reservedCount, suspendedPlayerNames, courtRestrictions, unavailableAtSlot, previousPlayers,
    });
    if (!decision.first) return null;
    const firstGame = describeGames([decision.first], result)[0]!;
    const lookaheadGame = decision.lookahead ? describeGames([decision.lookahead], result)[0]! : null;
    const usedCourts = new Set(nextLiveGames.map(game => (game.displayCourt ?? game.court) + 1));
    const openCourts = Array.from({ length: liveCapacity }, (_, index) => index + 1).filter(court => !usedCourts.has(court));
    const proposedCourt = openCourts.includes(lane + 1) ? lane + 1 : openCourts[0] ?? lane + 1;
    const busy = livePlayerNamesFor(nextLiveGames, result);
    const waited = waitsFor(nextCompletedGames, nextLiveGames);
    const byName = new Map(players.map(player => [player.name, player]));
    const reserved = firstGame.players.filter(name => !decision.firstBlockedPlayers.includes(name));
    const pool = players.filter(player => !busy.has(player.name) && !suspendedPlayerNames.includes(player.name)
      && !firstGame.players.includes(player.name) && !unavailableAtSlot(player.name, firstGame.slot));
    const replacementOptions = Object.fromEntries(decision.firstBlockedPlayers.map(name => [name, pool.filter(
      player => !findCourtRestriction([...reserved, player.name], courtRestrictions),
    ).map(player => player.name)]));
    const replacements: NonNullable<QueueRuntimeState['queuePromotionPrompt']>['prompt']['replacements'] = [];
    const usedPlayers = new Set(reserved);
    for (const replacee of decision.firstBlockedPlayers) {
      const rank = (replacer: string) => {
        const team = firstGame.players.map(name =>
          byName.get(name === replacee ? replacer : replacements.find(item => item.replacee === name)?.replacer ?? name));
        return team.every(Boolean) ? scoreGameQuality({
          court: proposedCourt, teamA: [team[0]!, team[1]!], teamB: [team[2]!, team[3]!],
        }, { players, slot: firstGame.slot }, qualityWeights).score : 0;
      };
      const candidates = replacementOptions[replacee]!.filter(name => !usedPlayers.has(name)
        && !findCourtRestriction([...usedPlayers, name], courtRestrictions));
      candidates.sort((a, b) => (waited[b] ?? 0) - (waited[a] ?? 0) || rank(b) - rank(a));
      const replacer = candidates[0];
      if (!replacer) continue;
      usedPlayers.add(replacer);
      replacements.push({ replacee, replacer, gamesWaited: waited[replacer] ?? 0 });
    }
    const blockedReasons = Object.fromEntries(decision.firstBlockedPlayers.map(name => {
      const game = nextLiveGames.find(item => livePlayerNamesFor([item], result).has(name));
      const reason = game ? `still playing on Court ${courtNumber(game.displayCourt ?? game.court)}`
        : unavailableAtSlot(name, firstGame.slot) || suspendedPlayerNames.includes(name) ? 'unavailable for this game' : 'blocked by a court restriction';
      return [name, reason];
    }));
    return {
      first: decision.first,
      pending: {
        flowId: nextQueueFlowId(),
        prompt: { completedCourt: proposedCourt, firstGame, blockedPlayers: decision.firstBlockedPlayers, blockedReasons,
          skipped: decision.skipped, upcoming: describeGames(decision.upcoming ?? [], result), reservedNames: decision.reservedNames,
          lookaheadGame, replacements, replacementOptions, openCourts },
        nextLiveGames, nextCompletedGames, lookaheadGame: decision.lookahead, changedSlot, targetLiveCount,
      } satisfies NonNullable<QueueRuntimeState['queuePromotionPrompt']>,
    };
  };

  const planQueueRepair = (pending: NonNullable<QueueRuntimeState['queuePromotionPrompt']>, previousPlayers?: string[]) => {
    if (!result) return [];
    const { nextLiveGames: live, nextCompletedGames: done, prompt, flowId } = pending;
    const records = done.flatMap(ref => {
      const game = makePlayedGame(result, eligiblePlayers, ref, scores, liveGames, Date.now(), attendanceSlot);
      return game ? [game] : [];
    });
    const upcoming = prompt.upcoming ?? [];
    const protectedIndex = previousPlayers && upcoming.findIndex(game =>
      !!(pending.completionPatch?.scores ?? scores)['s' + game.slot + 'c' + (game.court - 1)]);
    const slots = [...new Set(upcoming.map(game => game.slot))].slice(0, 2);
    const unscored = typeof protectedIndex === 'number' && protectedIndex >= 0 ? upcoming.slice(0, protectedIndex) : upcoming;
    const window = previousPlayers ? unscored.filter(game => slots.includes(game.slot)) : unscored;
    const changes = previewReshuffle({
      result, players, history: mergePlayedGames(playedGames, records), upcoming: window,
      previousPlayers,
      reservedNames: prompt.reservedNames ?? [], busy: livePlayerNamesFor(live, result),
      unavailable: (name, slot) => unavailableAtSlot(name, slot) || suspendedPlayerNames.includes(name),
      waited: waitsFor(done, live), options: getScheduleOptions?.(players) ?? { qualityWeights,
        courtRestrictions: courtRestrictions?.flatMap(pair => {
          const indices = pair.map(name => players.findIndex(p => p.name === name));
          return indices.includes(-1) ? [] : [indices as [number, number]];
        }) },
    });
    liveQueueDebug('queue:reshuffle-preview', { flowId, skipped: prompt.skipped, changes, automatic: !!previousPlayers });
    return changes;
  };

  const repairAfterFinish = (finishing: GameRef) => {
    const remaining = liveGames.filter(game => !gameMatches(game, finishing.slot, finishing.court));
    const proposal = buildPromotion(remaining, [...completedGames, finishing], finishing.slot,
      finishing.displayCourt ?? finishing.court, liveGames.length, readyLaneCount(liveCapacity, liveGames.length),
      finishing.players ?? (result ? courtPlayersForLog(result, finishing) : []));
    if (!proposal?.pending.prompt.blockedPlayers.length) return [];
    return planQueueRepair(proposal.pending, finishing.players ?? (result ? courtPlayersForLog(result, finishing) : []));
  };

  const previewFinish = (finishing: GameRef) => result ? getQueuePromotionDecision({
    schedule: result.schedule,
    liveGames: liveGames.filter(game => !gameMatches(game, finishing.slot, finishing.court)),
    completedGames: [...completedGames, finishing],
    changedSlot: finishing.slot,
    previewFromSlot,
    reservedCount: readyLaneCount(liveCapacity, liveGames.length),
    suspendedPlayerNames, courtRestrictions, unavailableAtSlot,
    previousPlayers: finishing.players ?? courtPlayersForLog(result, finishing),
  }) : null;

  const finishWithPreview = (nextLiveGames: GameRef[], changedSlot: number, nextCompletedGames: GameRef[],
    lane: number, targetLiveCount: number, completionPatch: Pick<RuntimePatch, 'scores' | 'winLoss'> = {}) => {
    const finished = nextCompletedGames.find(game => !hasGame(completedGames, game.slot, game.court));
    const previousPlayers = finished && result ? finished.players ?? courtPlayersForLog(result, finished) : undefined;
    const proposal = nextLiveGames.length < targetLiveCount
      ? buildPromotion(nextLiveGames, nextCompletedGames, changedSlot, lane, targetLiveCount,
        readyLaneCount(liveCapacity, liveGames.length), previousPlayers) : null;
    if (proposal?.pending.prompt.blockedPlayers.length) {
      const changes = previousPlayers ? planQueueRepair(proposal.pending, previousPlayers) : [];
      if (changes.length && result) {
        const updated = applyReshuffle(result, players, completionPatch.scores ?? scores, changes);
        const first = changes[0]!;
        const displayCourt = proposal.pending.prompt.completedCourt - 1;
        liveQueueDebug('queue:promote', { flowId: proposal.pending.flowId, reason: 'automatic-queue-repair', changes, promotedPhysicalCourt: displayCourt + 1 });
        applyLiveGamesUpdate([...nextLiveGames, { slot: first.slot, court: first.court - 1, displayCourt, players: first.players }],
          changedSlot, nextCompletedGames, { ...completionPatch, scores: updated.scores },
          { targetLiveCount, overrideResult: updated.result, regenerate: false });
        return;
      }
      liveQueueDebug('queue:blocked', { flowId: proposal.pending.flowId, expected: proposal.pending.prompt.firstGame,
        blockers: proposal.pending.prompt.blockedReasons, alternative: proposal.pending.prompt.lookaheadGame });
      setQueuePromotionPrompt({ ...proposal.pending, completionPatch });
      return;
    }
    const planned = proposal ? [...nextLiveGames, { ...proposal.first, players: proposal.pending.prompt.firstGame.players,
      displayCourt: proposal.pending.prompt.completedCourt - 1 }] : nextLiveGames;
    if (proposal) {
      const { firstGame, completedCourt } = proposal.pending.prompt;
      liveQueueDebug('queue:promote', {
        flowId: proposal.pending.flowId, reason: 'reserved-lineup', reservationPreserved: true,
        promotedPhysicalCourt: completedCourt, reservedLineupBefore: firstGame, reservedLineupAfter: firstGame,
      });
    }
    applyLiveGamesUpdate(planned, changedSlot, nextCompletedGames, completionPatch, { targetLiveCount: planned.length, regenerate: false });
  };

  const toggleLiveGame = useCallback((slotNum: number, court: number, displayCourt?: number) => {
    const flowId = nextQueueFlowId();
    const isLive = hasGame(liveGames, slotNum, court);
    if (!isLive && result) {
      const names = snapshotGame(slotNum, court).players ?? [];
      if (findCourtRestriction(names, courtRestrictions)) {
        setSessionChangeNotice('A court restriction blocks this lineup. Regenerate upcoming games or edit the lineup.');
        return;
      }
      const busy = livePlayerNamesFor(liveGames, result);
      if (names.some(name => busy.has(name))) {
        setSessionChangeNotice('A player in this lineup is still on court.');
        return;
      }
      if (displayCourt != null && (displayCourt < 0 || displayCourt >= liveCapacity || liveGames.some(game => (game.displayCourt ?? game.court) === displayCourt))) {
        setSessionChangeNotice('That court is unavailable. Choose an open court.');
        return;
      }
      if (names.some(name => awayNames.includes(name))) {
        setSessionChangeNotice('This game includes a player who is quarantined or has left. Regenerate upcoming games or return the player to available.');
        return;
      }
    }
    const activeCapacity = liveCapacity;
    if (!isLive && liveGames.length >= activeCapacity) {
      liveQueueDebug('toggle:blocked-capacity', {
        clicked: { slot: slotNum, court },
        activeCapacity,
        liveGames,
      });
      return;
    }
    const withoutCompleted = completedGames.filter(game => !gameMatches(game, slotNum, court));
    const nextLiveGames = isLive
      ? liveGames.filter(game => !gameMatches(game, slotNum, court))
      : addUniqueGame(liveGames, { ...snapshotGame(slotNum, court), ...(displayCourt != null ? { displayCourt } : {}) });
    const nextCompletedGames = isLive ? [...withoutCompleted, snapshotGame(slotNum, court)] : withoutCompleted;
    // Finishing replaces at most one game; new lanes still require an explicit Start.
    const targetLiveCount = Math.max(nextLiveGames.length, Math.min(activeCapacity, liveGames.length));
    liveQueueDebug('toggle', {
      flowId,
      clicked: { slot: slotNum, court },
      selectedCurrentGame: result ? { ...describeGames([snapshotGame(slotNum, court)], result)[0], renderedPlayers: courtPlayersForLog(result, { slot: slotNum, court }), physicalCourt: ((liveGames.find(game => gameMatches(game, slotNum, court))?.displayCourt ?? displayCourt) ?? court) + 1 } : null,
      action: isLive ? 'complete' : 'start',
      beforeLiveGames: describeGames(liveGames),
      beforeCompletedGames: describeGames(completedGames),
      nextLiveGames: describeGames(nextLiveGames),
      nextCompletedGames: describeGames(nextCompletedGames),
    });
    if (isLive) {
      const physicalCourt = liveGames.find(game => gameMatches(game, slotNum, court))?.displayCourt ?? court;
      finishWithPreview(nextLiveGames, slotNum, nextCompletedGames, physicalCourt, targetLiveCount);
    } else {
      applyLiveGamesUpdate(nextLiveGames, slotNum, nextCompletedGames, {}, { flowId });
    }
  }, [applyLiveGamesUpdate, completedGames, courtRestrictions, describeGames, finishWithPreview, liveCapacity, liveGames, livePlayerNamesFor, result, snapshotGame, awayNames, setSessionChangeNotice]);

  const prepareQueuePromotionForOpenCourt = (changedSlot = Math.max(0, fromSlot - 1), displayCourt?: number, reservedCount = 0) => {
    if (!result || liveGames.length >= liveCapacity) return null;
    const proposal = buildPromotion(liveGames, completedGames, changedSlot, displayCourt ?? 0, liveGames.length + 1, reservedCount);
    if (!proposal?.pending.prompt.blockedPlayers.length) return null;
    setQueuePromotionPrompt(proposal.pending);
    return proposal.pending;
  };

  const previewQueueReshuffle = () => queuePromotionPrompt ? planQueueRepair(queuePromotionPrompt) : [];

  const confirmQueueReshuffle = (changes: QueueChange[], court: number) => {
    if (!queuePromotionPrompt || !result || !changes.length) return;
    const { prompt, nextLiveGames: live, nextCompletedGames: done, completionPatch, changedSlot, flowId } = queuePromotionPrompt;
    const busy = livePlayerNamesFor(live, result);
    const valid = prompt.openCourts?.includes(court) && changes.length <= 3 &&
      new Set(changes.flatMap(g => g.players)).size === 4 * changes.length && changes.every((g, i) => {
        const expected = prompt.upcoming?.[i];
        const original = result.schedule.find(s => s.slot === g.slot)?.courts[g.court - 1];
        return expected?.slot === g.slot && expected.court === g.court && original &&
          !hasGame([...live, ...done], g.slot, g.court - 1) &&
          [...original.teamA, ...original.teamB].every((p, j) => p.name === g.before[j]) &&
          g.players.length === 4 && !findCourtRestriction(g.players, courtRestrictions) &&
          g.players.every(name => !unavailableAtSlot(name, g.slot) && !suspendedPlayerNames.includes(name) &&
            !prompt.reservedNames?.includes(name) && (i > 0 || !busy.has(name)));
      });
    if (!valid) {
      setQueuePromotionPrompt(null);
      setSessionChangeNotice('The queue changed. Review the current games before reshuffling.');
      return;
    }
    const updated = applyReshuffle(result, players, completionPatch?.scores ?? scores, changes);
    const first = changes[0]!;
    liveQueueDebug('queue:promote', { flowId, reason: 'operator-reshuffle', changes, promotedPhysicalCourt: court });
    applyLiveGamesUpdate([...live, { slot: first.slot, court: first.court - 1, displayCourt: court - 1, players: first.players }],
      changedSlot, done, { ...completionPatch, scores: updated.scores },
      { targetLiveCount: live.length + 1, overrideResult: updated.result, regenerate: false });
    setQueuePromotionPrompt(null);
  };

  const resolveQueuePromotion = (choice: 'lookahead' | 'substitute',
    choices?: Array<{ replacee: string; replacer: string }>, courtNumber?: number) => {
    if (!queuePromotionPrompt || !result) return;
    const pending = queuePromotionPrompt;
    const prompt = pending.prompt;
    const chosen = choice === 'lookahead' ? prompt.lookaheadGame : prompt.firstGame;
    if (!chosen) return;
    const lane = (courtNumber ?? prompt.completedCourt) - 1;
    const names = chosen.players.map(name => choice === 'substitute'
      ? (choices ?? prompt.replacements).find(item => item.replacee === name)?.replacer ?? name : name);
    const busy = livePlayerNamesFor(pending.nextLiveGames, result);
    const original = result.schedule.find(slot => slot.slot === chosen.slot)?.courts[chosen.court - 1];
    const stillMatches = original && [...original.teamA, ...original.teamB].every((player, index) => player.name === chosen.players[index]);
    const valid = stillMatches && new Set(names).size === 4 && !findCourtRestriction(names, courtRestrictions)
      && !names.some(name => busy.has(name) || suspendedPlayerNames.includes(name) || unavailableAtSlot(name, chosen.slot))
      && prompt.openCourts?.includes(lane + 1);
    if (!valid) {
      setSessionChangeNotice('The queued lineup or court is no longer available. Review the current games and try again.');
      setQueuePromotionPrompt(null);
      return;
    }
    let overrideResult: PlannerResult | undefined;
    if (choice === 'lookahead') liveQueueDebug('queue:promote', {
      flowId: pending.flowId, reason: 'operator-lookahead', reservedLineupBefore: prompt.firstGame,
      reservedLineupAfter: chosen, promotedPhysicalCourt: lane + 1,
    });
    const extra = { ...pending.completionPatch };
    if (choice === 'substitute') {
      const lineup = names.map(name => players.find(player => player.name === name)!);
      let schedule = result.schedule.map(slot => slot.slot !== chosen.slot ? slot : { ...slot, courts: slot.courts.map(
        (court, index) => index === chosen.court - 1 ? {
          ...court, teamA: [lineup[0]!, lineup[1]!] as Court['teamA'], teamB: [lineup[2]!, lineup[3]!] as Court['teamB'],
        } : court,
      ) });
      const activeNames = new Set([...busy, ...names]);
      const protectedGames = [...pending.nextLiveGames, ...pending.nextCompletedGames, { slot: chosen.slot, court: chosen.court - 1 }];
      for (const { replacer } of choices ?? prompt.replacements) {
        const target = schedule.flatMap(slot => slot.courts.map((court, index) => ({ slot, court, index })))
          .find(item => item.slot.slot >= chosen.slot
            && !protectedGames.some(game => game.slot === item.slot.slot && game.court === item.index)
            && [...item.court.teamA, ...item.court.teamB].some(player => player.name === replacer));
        if (!target || (extra.scores ?? scores)['s' + target.slot.slot + 'c' + target.index]) continue;
        const assigned = new Set(target.slot.courts.flatMap(court => [...court.teamA, ...court.teamB].map(player => player.name)));
        const remaining = [...target.court.teamA, ...target.court.teamB].filter(player => player.name !== replacer);
        const substituted = players.find(player => player.name === replacer);
        const candidate = players.filter(player => player.gender === substituted?.gender
          && !assigned.has(player.name) && !activeNames.has(player.name) && !suspendedPlayerNames.includes(player.name)
          && !unavailableAtSlot(player.name, target.slot.slot)
          && !findCourtRestriction([...remaining.map(item => item.name), player.name], courtRestrictions))
          .sort((a, b) => Math.abs((a.level ?? 3) - (substituted?.level ?? 3))
            - Math.abs((b.level ?? 3) - (substituted?.level ?? 3)))[0];
        if (!candidate) continue;
        const replace = (team: Court['teamA']) => team.map(player => player.name === replacer ? candidate : player) as Court['teamA'];
        schedule = schedule.map(slot => {
          if (slot !== target.slot) return slot;
          const courts = slot.courts.map((court, index) => index === target.index
            ? { ...court, teamA: replace(court.teamA), teamB: replace(court.teamB) }
            : court);
          const playing = new Set(courts.flatMap(court => [...court.teamA, ...court.teamB].map(player => player.name)));
          const sitting = slot.sitting.filter(player => !playing.has(player.name));
          if (substituted && !playing.has(replacer) && !unavailableAtSlot(replacer, slot.slot)
            && !sitting.some(player => player.name === replacer)) sitting.push(substituted);
          return { ...slot, courts, sitting };
        });
      }
      overrideResult = { ...result, ...recomputeStats(schedule, players), preserveLineups: true };
      extra.scores = { ...(extra.scores ?? scores) };
      delete extra.scores[`s${chosen.slot}c${chosen.court - 1}`];
    }
    applyLiveGamesUpdate([...pending.nextLiveGames, { slot: chosen.slot, court: chosen.court - 1, displayCourt: lane, players: names }],
      pending.changedSlot, pending.nextCompletedGames, extra, { targetLiveCount: pending.targetLiveCount, overrideResult, regenerate: false });
    if (choice === 'substitute') {
      const waited = waitsFor(pending.nextCompletedGames, pending.nextLiveGames);
      liveQueueDebug('queue:substitution-applied', {
        flowId: pending.flowId, queuedGame: chosen,
        replacements: (choices ?? prompt.replacements).map(item => ({ ...item, gamesWaited: waited[item.replacer] ?? 0 })),
        promotedGame: { ...chosen, players: names, displayCourt: lane + 1 },
      });
    }
    setQueuePromotionPrompt(null);
  };

  const cancelQueuePromotion = useCallback(() => {
    if (queuePromotionPrompt) {
      liveQueueDebug('queue:prompt-cancel', {
        flowId: queuePromotionPrompt.flowId ?? null,
        queuedGame: queuePromotionPrompt.prompt.firstGame,
        selectedAlternative: queuePromotionPrompt.prompt.lookaheadGame,
      });
    }
    patchState({ queuePromotionPrompt: null });
  }, [patchState, queuePromotionPrompt]);

  const leavePromotionCourtOpen = () => {
    if (!queuePromotionPrompt) return;
    const pending = queuePromotionPrompt;
    liveQueueDebug('queue:leave-open', { flowId: pending.flowId, expected: pending.prompt.firstGame, blockers: pending.prompt.blockedReasons });
    applyLiveGamesUpdate(pending.nextLiveGames, pending.changedSlot, pending.nextCompletedGames,
      pending.completionPatch ?? {}, { targetLiveCount: pending.nextLiveGames.length, regenerate: false });
    setQueuePromotionPrompt(null);
  };

  const applySessionChange = useCallback((change: NonNullable<typeof pendingSessionChange>) => {
    if (!result) return;
    const boundarySlot = change.boundaryCourt === undefined
      ? Math.max(change.boundarySlot, getFutureChangeBoundary(liveGames, completedGames), result.capacityProgressFloorSlot ?? 1)
      : change.boundarySlot;
    if (boundarySlot > totalSlots) {
      setSessionChangeNotice('No upcoming slot can be changed. Current and completed games are unchanged.');
      return;
    }
    if (change.boundaryCourt !== undefined) {
      const at = Date.now();
      const history = migratePlayedGames(result, players, completedGames, scores, playedGames);
      const counts = historyScheduleState(history, players).gamesPlayed;
      const waited = historyGamesWaited(history, players, liveGames);
      const rows = waitingPlayerStatuses({ players, result, liveGames, completedGames, staggerMode, suspendedPlayerNames });
      liveQueueDebug('reshuffle:requested', {
        at, slot: boundarySlot, court: change.boundaryCourt + 1, attendanceSlot,
        players: rows.map(({ player, key, status }, i) => {
          const since = waitingClock?.since[key];
          return { name: player.name, status, gamesPlayed: counts[i], gamesWaited: waited[player.name] ?? 0,
            waitMs: status === 'waiting' && since != null ? Math.max(0, at - since) : null,
            quarantined: !!player.quarantined, left: hasLeft(player, attendanceSlot),
            suspended: transientSuspendedPlayerNames.includes(player.name),
            eligibleAtTarget: !unavailableAtSlot(player.name, boundarySlot) && !suspendedPlayerNames.includes(player.name) };
        }),
      });
    }
    const patch = reconcileFutureSessionChange({
      result, totalSlots, boundarySlot, boundaryCourt: change.boundaryCourt, players, targetCapacity: change.targetCapacity,
      overridePlayers: change.overridePlayers, courtOverrides: change.courtOverrides,
      liveGames, completedGames, scores, regenerate,
    });
    if (!patch) {
      setSessionChangeNotice('Unable to update upcoming games. No session changes were applied.');
      return;
    }
    if (patch.result && change.overridePlayers?.some((player, i) =>
      hasLeft(player, boundarySlot) && player.leavesAt !== players[i]?.leavesAt)) {
      Object.assign(patch, excludeUnavailableGames(patch.result, change.overridePlayers, liveGames, completedGames,
        patch.scores ?? scores, boundarySlot));
    }
    if (change.boundaryCourt !== undefined && patch.result) {
      const ref = { slot: boundarySlot, court: change.boundaryCourt };
      const before = courtPlayersForLog(result, ref);
      const after = courtPlayersForLog(patch.result, ref);
      const busy = livePlayerNamesFor(liveGames, result);
      liveQueueDebug('reshuffle:applied', {
        ...ref, court: ref.court + 1, before, after,
        busyBefore: before.filter(name => busy.has(name)), busyAfter: after.filter(name => busy.has(name)),
        unavailable: awayNames,
      });
    }
    recordUndo();
    patchState(patch);
    if (isConfirmed && change.archiveOnConfirm) onConfirmedScheduleChange?.(result);
    setQueueAdjustment(null);
    const start = change.boundaryCourt ? `Court ${change.boundaryCourt + 1} in slot ${boundarySlot}` : `slot ${boundarySlot}`;
    setSessionChangeNotice(`${change.description} from ${start}. ${change.targetCapacity} court${change.targetCapacity === 1 ? '' : 's'} planned; ${liveGames.length} currently active. Current and completed games are unchanged.`);
  }, [attendanceSlot, playedGames, waitingClock, staggerMode, suspendedPlayerNames, transientSuspendedPlayerNames, unavailableAtSlot, completedGames, isConfirmed, liveGames, onConfirmedScheduleChange, patchState, players, regenerate, result, scores, totalSlots, recordUndo]);

  const requestSessionChange = useCallback((change: NonNullable<typeof pendingSessionChange>) => {
    if (change.boundarySlot > totalSlots) {
      setSessionChangeNotice('No upcoming slot can be changed. Current and completed games are unchanged.');
    } else if (isConfirmed) setPendingSessionChange(change);
    else applySessionChange(change);
  }, [applySessionChange, isConfirmed, totalSlots, patchState]);

  const confirmSessionChange = useCallback(() => {
    if (pendingSessionChange) applySessionChange(pendingSessionChange);
    setPendingSessionChange(null);
  }, [applySessionChange, pendingSessionChange, patchState]);
  const cancelSessionChange = useCallback(() => patchState({ pendingSessionChange: null }), [patchState]);
  const resetSessionChanges = useCallback(() => patchState({ ...EMPTY_QUEUE_STATE, undoSnapshot: null }), [patchState]);

  const regenerateUpcoming = useCallback((requestedSlot: number, targetCourts: number) => {
    if (!result || !Number.isInteger(requestedSlot) || !Number.isInteger(targetCourts) || targetCourts < 0 || targetCourts > 5) return;
    const boundarySlot = Math.max(changeSlot, requestedSlot);
    const overrides = targetCourts > 0 ? { ...courtOverrides, [boundarySlot]: targetCourts } : courtOverrides;
    requestSessionChange({
      boundarySlot, targetCapacity: getCourtsPerSlot(overrides)[boundarySlot - 1] ?? liveCapacity,
      courtOverrides: overrides, description: 'Upcoming games updated',
      archiveOnConfirm: true,
    });
  }, [changeSlot, courtOverrides, getCourtsPerSlot, liveCapacity, requestSessionChange, result]);

  const reshuffleFromCourt = useCallback((slot: number, court: number) => {
    if (!result || !canReshuffleFromCourt(result, slot, court, [...liveGames, ...completedGames])) return;
    requestSessionChange({
      boundarySlot: slot, boundaryCourt: court, targetCapacity: getCourtsPerSlot()[slot - 1] ?? liveCapacity,
      courtOverrides, description: 'Upcoming games reshuffled', archiveOnConfirm: true,
    });
  }, [completedGames, courtOverrides, getCourtsPerSlot, liveCapacity, liveGames, requestSessionChange, result]);

  const adjustCourtsAtSlot = useCallback((requestedSlot: number, delta: number) => {
    if (!result || !Number.isInteger(requestedSlot)) return;
    const boundarySlot = Math.max(changeSlot, requestedSlot);
    const currentCapacity = getCourtsPerSlot()[boundarySlot - 1] ?? liveCapacity;
    const targetCapacity = Math.max(1, Math.min(5, currentCapacity + delta));
    if (targetCapacity === currentCapacity) return;
    requestSessionChange({
      boundarySlot, targetCapacity, courtOverrides: { ...courtOverrides, [boundarySlot]: targetCapacity },
      description: delta > 0 ? 'Court added' : 'Court removed',
      archiveOnConfirm: true,
    });
  }, [changeSlot, courtOverrides, getCourtsPerSlot, liveCapacity, requestSessionChange, result]);

  const setPlayerLeaving = useCallback((index: number) => {
    if (!players[index]) return;
    requestSessionChange({
      boundarySlot: changeSlot, targetCapacity: liveCapacity, courtOverrides,
      overridePlayers: players.map((player, i) => i === index ? { ...player, leavesAt: changeSlot - 2 } : player),
      description: `${players[index]!.name} leaving`,
    });
  }, [changeSlot, courtOverrides, liveCapacity, players, requestSessionChange]);

  const setPlayerJoining = useCallback((index: number) => {
    if (!canPlayerJoin || !players[index]) return;
    requestSessionChange({
      boundarySlot: changeSlot, targetCapacity: liveCapacity, courtOverrides,
      overridePlayers: players.map((player, i) => i === index ? { ...player, availFrom: changeSlot - 1 } : player),
      description: `${players[index]!.name} here now`,
    });
  }, [canPlayerJoin, changeSlot, courtOverrides, liveCapacity, players, requestSessionChange]);

  const setPlayerBack = useCallback((index: number) => {
    if (!players[index]) return;
    requestSessionChange({
      boundarySlot: changeSlot, targetCapacity: liveCapacity, courtOverrides,
      overridePlayers: players.map((player, i) => i === index ? { ...player, leavesAt: null } : player),
      description: `${players[index]!.name} back`,
    });
  }, [changeSlot, courtOverrides, liveCapacity, players, requestSessionChange]);

  const togglePlayerQuarantined = useCallback((index: number) => {
    const player = players[index];
    if (!player) return;
    const nextPlayers = players.map((p, i) => i === index ? { ...p, quarantined: !p.quarantined } : p);
    const nextSuspended = [...new Set([
      ...transientSuspendedPlayerNames.filter(name => name !== player.name),
      ...nextPlayers.filter(p => p.quarantined).map(p => p.name),
    ])];
    if (!result) {
      recordUndo();
      patchState({ players: nextPlayers, suspendedPlayerNames: nextSuspended });
      return;
    }
    const cleaned = excludeUnavailableGames(result, nextPlayers, liveGames, completedGames, scores, attendanceSlot);
    const regenStart = Math.max(1, firstIncomplete(cleaned.completedGames, cleaned.result), getFutureChangeBoundary(cleaned.liveGames, cleaned.completedGames));
    applyLiveGamesUpdate(cleaned.liveGames, regenStart - 1, cleaned.completedGames,
      { players: nextPlayers, scores: cleaned.scores, editingSlot: null, editLayout: null, queuePromotionPrompt: null, pendingSessionChange: null },
      { suspendedPlayerNames: nextSuspended, overridePlayers: nextPlayers, overrideResult: cleaned.result });
  }, [attendanceSlot, applyLiveGamesUpdate, completedGames, firstIncomplete, liveGames, patchState, players, result, scores, transientSuspendedPlayerNames, recordUndo]);

  const blockedPlayerNames = useMemo(() => new Set([...livePlayerNamesFor(liveGames, result), ...awayNames]), [liveGames, livePlayerNamesFor, result, awayNames]);

  return {
    applyLiveGamesUpdate,
    finishWithPreview,
    previewFinish,
    repairAfterFinish,
    adjustCourtsAtSlot,
    blockedPlayerNames,
    changeSlot,
    liveCapacity,
    sessionChangeNotice,
    pendingSessionChange,
    confirmSessionChange,
    cancelSessionChange,
    resetSessionChanges,
    regenerateUpcoming,
    reshuffleFromCourt,
    firstIncomplete,
    queueAdjustment,
    queuePromotionPrompt,
    resolveQueuePromotion, previewQueueReshuffle, confirmQueueReshuffle,
    leavePromotionCourtOpen,
    prepareQueuePromotionForOpenCourt,
    cancelQueuePromotion,
    setPlayerJoining,
    setPlayerLeaving,
    setPlayerBack,
    toggleLiveGame,
    togglePlayerQuarantined,
  };
}
