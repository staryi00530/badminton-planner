// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { generateSchedule } from '../algorithm/scheduler';
import type { Player } from '../algorithm/types';
import { historyScheduleState } from './playedHistory';
import { latestScheduleEvents, recentQueueEvents, setDiagnosticSession } from './liveQueue';
import { diagnosticRun, scheduleRandom } from './schedulerDiagnostics';

it('replays a traced run with its seed and captures bounded, scored alternatives without changing lineups', () => {
  const players: Player[] = Array.from({ length: 12 }, (_, i) => ({
    name: 'Player ' + i, gender: 'F', level: i < 6 ? 3 : 4, availFrom: 0, availTo: 2,
  }));
  const state = historyScheduleState([], players);
  const options = { minimumMatchQuality: 100, qualityWeights: { levels: 7 } };
  const courts = [2, 2, 2];
  const run = diagnosticRun('test-plan', players, courts, 0, state, null, options);
  const result = generateSchedule(players, 3, courts, 0, state, null, ...run)!;
  const [start, end] = recentQueueEvents().slice(-2);
  setDiagnosticSession('test-plan');
  expect(latestScheduleEvents()).toEqual([start, end]);
  setDiagnosticSession('other-plan');
  expect(latestScheduleEvents()).toEqual([]);
  setDiagnosticSession();
  expect(start).toMatchObject({ label: 'scheduler:run', sessionId: 'test-plan',
    details: { schedulerVersion: expect.any(String), qualityWeights: { levels: 7 } } });
  expect(end).toMatchObject({ label: 'scheduler:decisions', details: { runId: start!.details.runId } });
  expect(generateSchedule(players, 3, courts, 0, state, null, options, scheduleRandom(Number(start!.details.seed)))).toEqual(result);
  type Choice = { score: number; teams: string[][]; points: Record<string, number> };
  const decisions = end!.details.decisions as { selected: Choice; alternatives: Choice[] }[];
  expect(decisions).toHaveLength(6);
  expect(decisions[0]!.alternatives).toHaveLength(3);
  decisions.forEach(({ selected, alternatives }, i) => {
    const actual = result.schedule.flatMap(slot => slot.courts)[i]!;
    expect(selected.teams).toEqual([actual.teamA, actual.teamB].map(t => t.map(p => p.name)));
    expect(alternatives.length).toBeLessThanOrEqual(3);
    expect(alternatives.map(a => a.score)).toEqual(alternatives.map(a => a.score).sort((a, b) => b - a));
    for (const choice of [selected, ...alternatives])
      expect(Object.values(choice.points).reduce((a, b) => a + b, 0)).toBe(choice.score);
  });
});
