import { generateSchedule, recomputeStats, type ScheduleOptions } from '../algorithm/scheduler';
import type { Court, Player } from '../algorithm/types';
import type { PlannerResult, QueueChange, QueueLineup, ScoresMap } from '../types';
import { findCourtRestriction } from './courtRestrictions';
import { historyCourts, historyScheduleState, type PlayedGame } from './playedHistory';
import { diagnosticRun } from './schedulerDiagnostics';
import { MINIMUM_MATCHUP_QUALITY, scoreGameQuality } from './gameQuality';

interface PreviewInput {
  result: PlannerResult;
  upcoming: QueueLineup[];
  players: Player[];
  history: PlayedGame[];
  busy: Set<string>;
  reservedNames: string[];
  unavailable: (name: string, slot: number) => boolean;
  options: ScheduleOptions;
  waited: Record<string, number>;
  previousPlayers?: string[];
}

const key = (slot: number, court: number) => slot + ':' + court;

// The queue can cross nominal slots. Group the next few games as one round so
// nobody can appear twice, then write only those games back to their positions.
export function previewReshuffle(input: PreviewInput): QueueChange[] {
  const { result, upcoming, players, history, busy, options, waited } = input;
  const previous = new Set(input.previousPlayers ?? []);
  const rules = options.courtRestrictions?.map(([a,b]): [string, string] => [players[a]!.name, players[b]!.name]);
  const preferredPairs = options.preferredPairs?.map(([a,b]): [string, string] => [players[a]!.name, players[b]!.name]);
  for (let size = Math.min(3, upcoming.length); size > 0; size--) {
    const window = upcoming.slice(0, size);
    const targets = new Set(window.map(g => key(g.slot, g.court)));
    const protectedNames = new Set(input.reservedNames);
    for (const slot of result.schedule) {
      if (!window.some(g => g.slot === slot.slot)) continue;
      slot.courts.forEach((court, i) => {
        if (!targets.has(key(slot.slot, i + 1)))
          for (const p of [...court.teamA, ...court.teamB]) protectedNames.add(p.name);
      });
    }
    const eligible = players.filter(p => !protectedNames.has(p.name) &&
      window.every(g => !input.unavailable(p.name, g.slot)));
    const free = eligible.filter(p => !busy.has(p.name));
    if (eligible.length < 4 * size || free.length < 4) continue;
    const readyCount = Math.min(size, Math.floor(free.length / 4));
    const changes: QueueChange[] = [];
    const used = new Set<string>();
    for (const [count, pool] of [[readyCount, free], [size - readyCount, eligible]] as const) {
      if (!count) continue;
      let available = pool.filter(p => !used.has(p.name));
      if (changes.length) {
        // Fill the remaining places from active courts only after using
        // everyone who is free. Break release-time ties on match quality.
        const remaining = available.filter(p => !busy.has(p.name));
        const needed = 4 * count - remaining.length;
        const release = (p: Player) => options.projectedReleaseByPlayer?.get(p.name) ?? Infinity;
        const active = available.filter(p => busy.has(p.name) &&
          (needed !== 1 || !findCourtRestriction([...remaining.map(player => player.name), p.name], rules)));
        if (needed === 1) {
          const context = { players, history: historyCourts(history), slot: window[changes.length]!.slot, preferredPairs };
          const quality = (p: Player) => {
            const [a,b,c] = remaining;
            return Math.max(...[[a!,b!,c!],[a!,c!,b!],[b!,c!,a!]].map(group => scoreGameQuality(
              { court: 1, teamA: [group[0]!, group[1]!], teamB: [group[2]!, p] }, context, options.qualityWeights).score));
          };
          active.sort((a,b) => quality(b) - quality(a));
        }
        active.sort((a,b) => release(a) - release(b));
        available = [...remaining, ...active.slice(0, needed)];
      }
      const roster = players.map(p => ({ ...p, availFrom: 0, availTo: available.includes(p) ? 0 : -1 }));
      const state = historyScheduleState(history, roster);
      state.consecutiveRested = roster.map(p => waited[p.name] ?? 0);
      const settings = { ...options, minimumMatchQuality: MINIMUM_MATCHUP_QUALITY, projectedReleaseByPlayer: undefined };
      const plan = generateSchedule(roster, 1, [count], 0, state, null,
        ...diagnosticRun(result.planId, roster, [count], 0, state, null, settings));
      const courts = plan?.schedule[0]?.courts;
      if (courts?.length !== count) break;
      const wait = (court: Court) => [...court.teamA, ...court.teamB].reduce((n, p) => n + (waited[p.name] ?? 0), 0);
      const repeats = (court: Court) => [...court.teamA, ...court.teamB].filter(p => previous.has(p.name)).length;
      for (const court of [...courts].sort((a,b) => repeats(a) - repeats(b) || wait(b) - wait(a))) {
        const target = window[changes.length]!;
        const names = [...court.teamA, ...court.teamB].map(p => p.name);
        names.forEach(name => used.add(name));
        changes.push({ ...target, before: target.players, players: names, busy: names.filter(name => busy.has(name)) });
      }
    }
    if (changes.length === size && used.size === size * 4 && !changes[0]!.busy.length &&
        changes.every(g => !findCourtRestriction(g.players, rules))) return changes;
  }
  return [];
}

export function applyReshuffle(result: PlannerResult, players: Player[], scores: ScoresMap, changes: QueueChange[]) {
  const nextScores = { ...scores };
  const schedule = result.schedule.map(slot => {
    const edits = changes.filter(g => g.slot === slot.slot);
    if (!edits.length) return slot;
    const courts = slot.courts.map((court, i): Court => {
      const edit = edits.find(g => g.court === i + 1);
      if (!edit || edit.players.every((name, j) => name === edit.before[j])) return court;
      delete nextScores[`s${slot.slot}c${i}`];
      const four = edit.players.map(name => players.find(p => p.name === name)!);
      return { ...court, teamA: [four[0]!, four[1]!], teamB: [four[2]!, four[3]!] };
    });
    const playing = new Set(courts.flatMap(c => [...c.teamA, ...c.teamB].map(p => p.name)));
    const previous = [...slot.sitting, ...slot.courts.flatMap(c => [...c.teamA, ...c.teamB])];
    const sitting = [...new Map(previous.map(p => [p.name, p])).values()].filter(p => !playing.has(p.name));
    return { ...slot, courts, sitting };
  });
  return { result: { ...result, ...recomputeStats(schedule, players), preserveLineups: true }, scores: nextScores };
}
