import { diagnosticRun } from '../utils/schedulerDiagnostics';
import { hasLeft } from '../utils/availability';
import { computeSkill as computePlayerSkill } from '../utils/skill';
import { useCallback } from 'react';
import type { ForcedFirstSlot, GeneratorYield, Player } from '../algorithm/types';
import { generateSchedule, generateScheduleGen } from '../algorithm/scheduler';
import type { ScheduleOptions } from '../algorithm/scheduler';
import type { PlannerResult, PlannerState, RuntimePatch, ScoresMap, WinLossMap } from '../types';
import { initialLiveGamesForSchedule, liveQueueDebug } from '../utils/liveQueue';
import { getFutureChangeBoundary, reconcileFutureSessionChange } from '../utils/liveQueueTransition';
import type { GameRef } from '../utils/liveQueue';
import { historyScheduleState, makePlayedGame, mergePlayedGames, migratePlayedGames, remainingCourtsPerSlot, type PlayedGame } from '../utils/playedHistory';
import type { SlotResult } from '../algorithm/types';

interface RegeneratedPlan {
  newResult: PlannerResult;
  nextScores: ScoresMap;
}

interface ScheduleActionOptions {
  recordUndo: () => void;
  players: Player[];
  result: PlannerResult | null;
  totalSlots: number;
  isGenerating: boolean;
  isConfirmed: boolean;
  scores: ScoresMap;
  winLoss: WinLossMap;
  liveGames: PlannerState['liveGames'];
  completedGames: PlannerState['completedGames'];
  fromSlot: number;
  fromSlotCourts: number;
  courtOverrides?: Record<number, number>;
  suspendedPlayerNames?: string[];
  scheduleDirty?: boolean;
  loadedPlanId?: number | null;
  activeTab?: PlannerState['activeTab'];
  playedGames?: PlayedGame[];
  historyEpoch?: number;
  configuredNumCourts?: number;
  computeSkill: (name: string, level?: 1 | 2 | 3 | 4 | 5) => number;
  getPlayersWithAvailability: () => Player[];
  applyAvailability: (players: Player[]) => Player[];
  getCourtsPerSlot: (overrides?: Record<number, number>) => number[];
  getScheduleOptions: (players: Player[]) => ScheduleOptions;
  patchState: (patch: RuntimePatch) => void;
  keepGamesBeforeSlot: (games: PlannerState['liveGames'], slot: number) => PlannerState['liveGames'];
}

/** Current-plan completions occupy protected prefix courts; earlier plans consume nominal budget. */
export function remainingPlanCourts(base: PlannerResult, history: PlayedGame[], nominal: number[]): number[] {
  return remainingCourtsPerSlot(history.filter(game => game.planId !== (base.planId ?? 'legacy')), nominal);
}

/** Preserve the prefix for display, but seed decisions only from completed/live reality. */
export function regenerationState(base: PlannerResult, players: Player[], completed: GameRef[], actual: GameRef[],
  scores: ScoresMap, history: PlayedGame[], targetSlot: number) {
  const retained = migratePlayedGames(base, players, completed.filter(ref => ref.slot < targetSlot), scores, history);
  const provisional = actual.filter(ref => ref.slot < targetSlot).flatMap((ref, index) => {
    const record = makePlayedGame(base, players, ref, scores, actual, index);
    // A live lineup informs pairing and rotation, but no one has waited
    // through that game yet. Completed snapshots retain their actual waits.
    return record ? [{ ...record, waitingIds: [] }] : [];
  });
  return historyScheduleState(mergePlayedGames(retained, provisional), players, base.schedule.slice(0, targetSlot - 1));
}

function logRosterSnapshot(players: Player[], phase: 'initial-generation' | 'regeneration', fromSlot: number) {
  liveQueueDebug('roster:snapshot', {
    phase,
    fromSlot,
    players: players.map(({ name, gender, level, availFrom, availTo }) => ({
      name,
      gender,
      level: level ?? null,
      availFrom,
      availTo,
    })),
  });
}

export function useScheduleActions({
  recordUndo,
  players,
  result,
  totalSlots,
  isGenerating,
  isConfirmed,
  scores,
  winLoss,
  liveGames,
  completedGames,
  fromSlot,
  fromSlotCourts,
  courtOverrides = {},
  suspendedPlayerNames = [],
  scheduleDirty = false,
  loadedPlanId = null,
  activeTab = 'setup',
  playedGames = [],
  historyEpoch = 0,
  configuredNumCourts,
  computeSkill,
  getPlayersWithAvailability,
  applyAvailability,
  getCourtsPerSlot,
  getScheduleOptions,
  patchState,
  keepGamesBeforeSlot,
}: ScheduleActionOptions) {
  const runGenerate = useCallback((resetHistory = false) => {
    if (players.length < 4 || isGenerating) return;
    const historyBefore = migratePlayedGames(result, players, completedGames, scores, playedGames);
    const retained = resetHistory ? [] : historyBefore;
    const recoveringHistory = !resetHistory && retained.length > 0;
    const effectiveCourts = getCourtsPerSlot(courtOverrides);
    const nominalCourts = recoveringHistory ? effectiveCourts : getCourtsPerSlot({});
    const courtsPerSlot = remainingCourtsPerSlot(retained, nominalCourts);
    const firstIndex = courtsPerSlot.findIndex(count => count > 0);
    const sourceCapacitySlot = Math.max(1, Math.min(Math.max(getFutureChangeBoundary(liveGames, completedGames), result?.capacityProgressFloorSlot ?? 1), effectiveCourts.length));
    const sourceCapacity = effectiveCourts[sourceCapacitySlot - 1] ?? 0;
    const plannedInitialCapacity = firstIndex < 0 ? 0 : recoveringHistory ? sourceCapacity || nominalCourts[firstIndex] || 0 : nominalCourts[firstIndex] ?? 0;
    const nextCourtOverrides = recoveringHistory ? { ...courtOverrides } : {};
    const planId = crypto.randomUUID();
    const historyEpochAfter = resetHistory ? historyEpoch + 1 : historyEpoch;
    const generationIntent = {
      generationId: planId, previousPlanId: result?.planId ?? null, intent: resetHistory ? 'reset-history' : 'keep-history', resetHistory,
      capacityIntent: recoveringHistory ? 'history-recovery' : 'fresh-configuration',
      historyCountBefore: historyBefore.length, retainedHistoryCount: retained.length,
      historyEpochBefore: historyEpoch, historyEpochAfter, configuredNumCourts: configuredNumCourts ?? null,
      nominalCourtsPerSlot: [...nominalCourts], remainingCourtsPerSlot: [...courtsPerSlot],
      courtOverridesBefore: { ...courtOverrides }, courtOverridesAfter: nextCourtOverrides,
      sourceCapacitySlot, sourceCapacity, plannedInitialCapacity,
    };
    if (firstIndex < 0) {
      liveQueueDebug('generate:blocked', { ...generationIntent, historyEpochAfter: historyEpoch, courtOverridesAfter: { ...courtOverrides }, historyResetApplied: false, reason: 'no-remaining-games' });
      patchState({ sessionChangeNotice: 'No remaining games in this session. Extend the session or choose Reset history to start a fresh block.' }); return;
    }
    recordUndo();
    // Keep the prior plan/history intact until the replacement is fully generated.
    patchState({ isGenerating: true, genSlot: 0, sessionChangeNotice: null });
    let lastValue: GeneratorYield | null = null;
    let gen: ReturnType<typeof generateScheduleGen>;
    let hasCourtRestrictions = false;
    const fail = (error: unknown) => {
      const failedSlot = (lastValue?.schedule.length ?? 0) + 1;
      liveQueueDebug('generate:failed', { ...generationIntent, historyEpochAfter: historyEpoch, courtOverridesAfter: { ...courtOverrides }, historyResetApplied: false, failedSlot, totalSlots, playerCount: players.length,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      patchState({ ...(result ? { result } : {}), scores, liveGames, completedGames, courtOverrides, suspendedPlayerNames,
        fromSlot, fromSlotCourts, isConfirmed, scheduleDirty, loadedPlanId, activeTab,
        isGenerating: false, genSlot: 0,
        sessionChangeNotice: `Generation failed at slot ${failedSlot} of ${totalSlots}. ${result ? 'Your previous schedule was restored.' : 'No schedule was saved.'} Try again, or download debug logs if it repeats.`,
      });
    };
    function step() {
      try {
        const { value, done } = gen.next();
        if (value) {
          lastValue = value;
          liveQueueDebug('generate:progress', { generationId: planId, completedSlots: value.schedule.length, totalSlots });
          patchState({ genSlot: value.schedule.length });
        }
        if (done) {
          const newResult = lastValue ? { ...lastValue, planId, ...(recoveringHistory ? { capacityProgressFloorSlot: sourceCapacitySlot } : {}) } : null;
          const initialLiveGames = newResult
            ? initialLiveGamesForSchedule(newResult, plannedInitialCapacity)
            : [];
          const firstSlotScheduledGameCount = newResult?.schedule.find(slot => slot.slot === firstIndex + 1)?.courts.length ?? 0;
          const activeFirstSlotCount = initialLiveGames.filter(game => game.slot === firstIndex + 1).length;
          liveQueueDebug('generate:complete', { ...generationIntent, historyResetApplied: resetHistory,
            completedSlots: lastValue?.schedule.length ?? 0, totalSlots, firstPlayableSlot: firstIndex + 1,
            initialNominalCapacity: nominalCourts[firstIndex] ?? 0, firstSlotScheduledGameCount, activeFirstSlotCount,
            deferredFirstSlotCount: Math.max(0, firstSlotScheduledGameCount - activeFirstSlotCount),
            initialLiveGameCount: initialLiveGames.length, activeLaterSlotCount: initialLiveGames.length - activeFirstSlotCount,
          });
          patchState({ result: newResult, playedGames: retained, historyEpoch: historyEpochAfter,
            liveGames: initialLiveGames, completedGames: [], scores: {}, courtOverrides: nextCourtOverrides, suspendedPlayerNames: [],
            fromSlot: firstIndex + 1, fromSlotCourts: 0, activeTab: newResult ? 'live' : 'setup', scheduleDirty: false, isGenerating: false,
            copied: false, isConfirmed: false, loadedPlanId: null,
            ...(hasCourtRestrictions && !newResult?.schedule.some(slot => slot.courts.length > 0)
              ? { sessionChangeNotice: 'No playable lineup found. Review player availability and court restrictions.' } : {}),
          });
        }
        else requestAnimationFrame(step);
      } catch (error) { fail(error); }
    }
    try {
      const playersWithSkill = getPlayersWithAvailability().map(p => ({ ...p, ...(recoveringHistory && hasLeft(p, sourceCapacitySlot) ? { availTo: -1 } : {}), skill: computeSkill(p.name, p.level) }));
      const options = { ...getScheduleOptions(playersWithSkill), consumedSlots: courtsPerSlot.flatMap((count, i) => count === 0 ? [i + 1] : []) };
      hasCourtRestrictions = Boolean(options.courtRestrictions?.length);
      const snapshot = historyScheduleState(retained, playersWithSkill);
      const prefix: SlotResult[] = Array.from({ length: firstIndex }, (_, index) => ({ slot: index + 1, courts: [], sitting: [], repeatedCourts: [],
        playerState: playersWithSkill.map((p, i) => ({ name: p.name, gender: p.gender, total: snapshot.gamesPlayed[i] ?? 0,
          conPlayed: snapshot.consecutivePlayed[i] ?? 0, conRested: snapshot.consecutiveRested[i] ?? 0, playing: false, available: false })),
      }));
      snapshot.keptSlots = prefix;
      logRosterSnapshot(playersWithSkill, 'initial-generation', 1);
      liveQueueDebug('generate:start', { ...generationIntent, historyResetApplied: false, totalSlots, courtsPerSlot, playerCount: playersWithSkill.length, options,
        firstPlayableSlot: firstIndex + 1, initialNominalCapacity: nominalCourts[firstIndex] ?? 0,
      });
      gen = generateScheduleGen(playersWithSkill, totalSlots, courtsPerSlot, firstIndex, snapshot, null,
        ...diagnosticRun(planId, playersWithSkill, courtsPerSlot, firstIndex, snapshot, null, options));
      requestAnimationFrame(step);
    } catch (error) { fail(error); }
  }, [computeSkill, getCourtsPerSlot, getPlayersWithAvailability, getScheduleOptions, isGenerating, patchState, players, totalSlots, result, scores, liveGames, completedGames, courtOverrides, suspendedPlayerNames, fromSlot, fromSlotCourts, isConfirmed, scheduleDirty, loadedPlanId, activeTab, playedGames, historyEpoch, configuredNumCourts, recordUndo]);

  const runRegenerateFromSlotWithCourts = useCallback((targetFromSlot: number, targetCourts: number) => {
    const fail = (reason: string) => { liveQueueDebug('regenerate:blocked', { reason, targetFromSlot, targetCourts, totalSlots }); patchState({ sessionChangeNotice: reason }); };
    if (players.length < 4 || !result) { fail('Add at least four eligible players and generate a schedule before regenerating games.'); return; }
    if (!Number.isInteger(targetFromSlot) || !Number.isInteger(targetCourts) || targetFromSlot < 1 || targetCourts < 0 || targetCourts > 5) { fail('Choose a valid starting slot and between one and five courts.'); return; }
    let boundarySlot = Math.max(targetFromSlot, getFutureChangeBoundary(liveGames, completedGames), result?.capacityProgressFloorSlot ?? 1);
    if (boundarySlot > totalSlots) { fail('No upcoming slot can be regenerated. Extend the session duration to add more games.'); return; }
    const nextOverrides = targetCourts > 0 ? { ...courtOverrides, [boundarySlot]: targetCourts } : courtOverrides;
    const nominalCourts = getCourtsPerSlot(nextOverrides);
    const courtsArr = remainingPlanCourts(result, playedGames, nominalCourts);
    const playableIndex = courtsArr.findIndex((count, index) => index >= boundarySlot - 1 && count > 0);
    if (playableIndex < 0) {
      fail('No remaining games in this session. Extend the session or choose Reset history to start a fresh block.');
      return;
    }
    boundarySlot = playableIndex + 1;
    const patch = reconcileFutureSessionChange({
      result, totalSlots, boundarySlot, targetCapacity: nominalCourts[boundarySlot - 1] ?? 1,
      courtOverrides: nextOverrides, liveGames, completedGames, scores,
      regenerate: () => {
        const playersWithSkill = getPlayersWithAvailability().map(p => ({ ...p, skill: computeSkill(p.name, p.level) }));
        const snapshot = regenerationState(result, playersWithSkill, completedGames, [...completedGames, ...liveGames], scores, playedGames, boundarySlot);
        const newResult = generateSchedule(playersWithSkill, totalSlots, courtsArr, boundarySlot - 1, snapshot, null,
          ...diagnosticRun(result.planId, playersWithSkill, courtsArr, boundarySlot - 1, snapshot, null,
            { ...getScheduleOptions(playersWithSkill), consumedSlots: courtsArr.flatMap((count, index) => count === 0 ? [index + 1] : []) }));
        return newResult ? { newResult: { ...newResult, planId: result.planId, capacityProgressFloorSlot: result.capacityProgressFloorSlot }, nextScores: {} } : null;
      },
    });
    if (patch) {
      recordUndo();
      patchState({ ...patch, sessionChangeNotice: `Upcoming games regenerated from slot ${boundarySlot}. Current and completed games are unchanged.` });
      liveQueueDebug('regenerate:applied', { boundarySlot, totalSlots });
    } else fail('Unable to regenerate upcoming games with the current roster and availability. Review attendance and quarantine, then retry.');
  }, [completedGames, computeSkill, courtOverrides, getCourtsPerSlot, getPlayersWithAvailability, getScheduleOptions, liveGames, patchState, players.length, result, scores, totalSlots, recordUndo, playedGames]);

  const runRegenerateRemaining = useCallback(() => runRegenerateFromSlotWithCourts(fromSlot, fromSlotCourts), [fromSlot, fromSlotCourts, runRegenerateFromSlotWithCourts]);

  const regenerateRemaining = useCallback(() => {
    if (players.length < 4 || !result) return;
    if (isConfirmed) patchState({ pendingOverwrite: 'regenerateRemaining' });
    else runRegenerateRemaining();
  }, [isConfirmed, patchState, players.length, result, runRegenerateRemaining]);

  const runClearSchedule = useCallback(() => patchState({ result: null, activeTab: 'setup', scheduleDirty: false, scores: {}, fromSlot: 1, fromSlotCourts: 0, courtOverrides: {}, isConfirmed: false, loadedPlanId: null, liveGames: [], completedGames: [], suspendedPlayerNames: [] }), [patchState]);
  const clearSchedule = useCallback(() => {
    if (isConfirmed) patchState({ pendingOverwrite: 'clear' });
    else runClearSchedule();
  }, [isConfirmed, patchState, runClearSchedule]);
  const confirmSchedule = useCallback(() => patchState({ isConfirmed: true }), [patchState]);
  const unconfirmSchedule = useCallback(() => patchState({ isConfirmed: false }), [patchState]);

  const doRegen = useCallback((targetFromSlot: number, overridePlayers: Player[] | null, blockedForFirstSlot: Set<string> = new Set(), overrideWinLoss: WinLossMap | null = null, overrideScores: ScoresMap | null = null, baseResult: PlannerResult | null = result, forcedFirstSlot: ForcedFirstSlot | null = null, overrideCourtOverrides?: Record<number, number>, actualGames: GameRef[] = [...completedGames, ...liveGames]): RegeneratedPlan | null => {
    if (!baseResult) return null;
    const basePlayers = overridePlayers ?? players;
    const targetSlotIdx = targetFromSlot - 1;
    const sourceWinLoss = overrideWinLoss ?? winLoss;
    const skillFor = (name: string, level?: Player['level']) => computePlayerSkill(basePlayers.find(p => p.name === name)?.statsKey ?? name, sourceWinLoss, level);
    const attendanceSlot = Math.min(totalSlots, Math.max(baseResult.capacityProgressFloorSlot ?? 1, getFutureChangeBoundary(actualGames, [])));
    const playersWithSkill = applyAvailability(basePlayers).map(p => ({ ...p,
      ...(hasLeft(p, attendanceSlot) ? { availTo: -1 } : {}), skill: skillFor(p.name, p.level), ...(blockedForFirstSlot.has(p.name) && targetSlotIdx >= p.availFrom && targetSlotIdx <= p.availTo ? { availFrom: Math.max(p.availFrom, targetSlotIdx + 1) } : {}) }));
    logRosterSnapshot(playersWithSkill, 'regeneration', targetFromSlot);
    const retained = forcedFirstSlot && !Array.isArray(forcedFirstSlot)
      ? playedGames.filter(game => game.planId !== (baseResult.planId ?? 'legacy') || game.slot < targetFromSlot ||
        (forcedFirstSlot.laterCourts === undefined
          ? game.slot !== targetFromSlot || game.court >= forcedFirstSlot.courts.length
          : !actualGames.some(ref => ref.slot === game.slot && ref.court === game.court)))
      : playedGames;
    const stateSnapshot = regenerationState(baseResult, playersWithSkill, completedGames, actualGames, overrideScores ?? scores, retained, targetFromSlot);
    const courtsArr = remainingPlanCourts(baseResult, playedGames, getCourtsPerSlot(overrideCourtOverrides));
    const newResult = generateSchedule(playersWithSkill, totalSlots, courtsArr, targetFromSlot - 1, stateSnapshot, forcedFirstSlot,
      ...diagnosticRun(baseResult.planId, playersWithSkill, courtsArr, targetFromSlot - 1, stateSnapshot, forcedFirstSlot,
        { ...getScheduleOptions(playersWithSkill), consumedSlots: courtsArr.flatMap((count, index) => count === 0 ? [index + 1] : []) }));
    if (!newResult) return null;
    const nextScores: ScoresMap = {};
    const sourceScores = overrideScores ?? scores;
    for (const key in sourceScores) {
      const match = key.match(/^s(\d+)c/);
      if (match && parseInt(match[1]!, 10) < targetFromSlot && sourceScores[key]) nextScores[key] = sourceScores[key];
    }
    return { newResult: { ...newResult, planId: baseResult.planId, capacityProgressFloorSlot: baseResult.capacityProgressFloorSlot }, nextScores };
  }, [applyAvailability, getCourtsPerSlot, getScheduleOptions, players, result, scores, totalSlots, winLoss, liveGames, completedGames, playedGames]);

  return { runGenerate, runRegenerateFromSlotWithCourts, runRegenerateRemaining, regenerateRemaining, runClearSchedule, clearSchedule, confirmSchedule, unconfirmSchedule, doRegen };
}
