import type { ForcedFirstSlot, Player, ScheduleState } from '../algorithm/types';
import type { ScheduleOptions } from '../algorithm/scheduler';
import { DEFAULT_QUALITY_WEIGHTS } from './gameQuality';
import { liveQueueDebug } from './liveQueue';

// This matches the generator used by the scheduler regression fixtures.
export function scheduleRandom(seed: number) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

export function diagnosticRun(sessionId: string | undefined, players: Player[], courts: number[], start: number,
  state: ScheduleState, forced: ForcedFirstSlot | null, options: ScheduleOptions): [ScheduleOptions, () => number] {
  const seed = Math.floor(Math.random() * 4294967296);
  const runId = crypto.randomUUID();
  const decisions: unknown[] = [];
  const { projectedReleaseByPlayer, ...settings } = options;
  const { keptSlots, courtGroupHistory, partnerCount, opponentCount, ...rotation } = state;
  const sparse = (counts: number[][]) => counts.flatMap((row, i) =>
    row.flatMap((count, j) => j > i && count ? [[i, j, count]] : []));
  const metadata = { sessionId, runId, seed, schedulerVersion: typeof __BUILD_TIME__ === 'string' ? __BUILD_TIME__ : 'dev',
    random: 'lcg32-v1', firstSlot: start + 1, courts, forced, ...settings,
    qualityWeights: { ...DEFAULT_QUALITY_WEIGHTS, ...options.qualityWeights },
    releaseTimes: Array.from(projectedReleaseByPlayer ?? [], ([name, time]) => [name, Number.isFinite(time) ? time : 'untimed']),
    roster: players.map(({ name, level, skill, gender, availFrom, availTo, quarantined, leavesAt }) =>
      ({ name, level, skill, gender, availFrom, availTo, quarantined, leavesAt })),
    rotation, previous: keptSlots.at(-1)?.courts.map(c => [...c.teamA, ...c.teamB].map(p => p.name)),
    courtGroups: [...courtGroupHistory], partners: sparse(partnerCount), opponents: sparse(opponentCount) };
  liveQueueDebug('scheduler:run', metadata);
  return [{ ...options, trace: {
    record: decision => decisions.push(decision),
    finish: () => liveQueueDebug('scheduler:decisions', { sessionId, runId, decisions }),
  } }, scheduleRandom(seed)];
}
