import type {
  Player,
  PlayerInGame,
  Court,
  PlayerState,
  SlotResult,
  ScheduleState,
  GeneratorYield,
  ForcedFirstSlot,
} from './types.js';
import { scoreGameQuality, type QualityWeights } from '../utils/gameQuality.js';
import { matchingWaitingGroups } from './formatGroups.js';

// ─── Utilities ───────────────────────────────────────────────────────────────

function shuffle<T>(arr: T[], rng: () => number = Math.random): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

export function groupKey(idxs: number[]): string {
  return idxs.slice().sort((a, b) => a - b).join(',');
}

export function normalizeUnstartedMixedCourts(schedule: SlotResult[], lockedGames: Set<string>): SlotResult[] {
  let scheduleChanged = false;
  const normalized = schedule.map(slot => {
    let slotChanged = false;
    const courts = slot.courts.map((court, courtIndex) => {
      if (lockedGames.has(`${slot.slot}:${courtIndex}`)) return court;
      const players = [...court.teamA, ...court.teamB];
      const women = players.filter(player => player.gender === 'F');
      const men = players.filter(player => player.gender === 'M');
      if (women.length !== 2 || men.length !== 2) return court;
      const alreadyMixed = court.teamA.some(player => player.gender === 'F')
        && court.teamA.some(player => player.gender === 'M')
        && court.teamB.some(player => player.gender === 'F')
        && court.teamB.some(player => player.gender === 'M');
      if (alreadyMixed) return court;
      slotChanged = true;
      return {
        ...court,
        teamA: [men[0]!, women[0]!] as Court['teamA'],
        teamB: [men[1]!, women[1]!] as Court['teamB'],
      };
    });
    if (!slotChanged) return slot;
    scheduleChanged = true;
    return { ...slot, courts };
  });
  return scheduleChanged ? normalized : schedule;
}

// ─── Algorithm ───────────────────────────────────────────────────────────────

export interface ScheduleOptions {
  trace?: { record: (decision: unknown) => void; finish: () => void };
  /** One-based logical slots whose full budget was consumed by retained history. */
  consumedSlots?: number[];
  preferMixedTeams?: boolean; // pack 2F+2M on one court rather than spreading 1F per court
  courtRestrictions?: Array<[number, number]>;
  preferredPairs?: Array<[number, number]>; // soft teammate preferences, expressed as player indices
  qualityWeights?: Partial<QualityWeights>;
  minimumMatchQuality?: number;
  projectedReleaseByPlayer?: ReadonlyMap<string, number>;
}

// On a next-game reshuffle, consolidate free players onto one court. Keep
// the other courts full, preferring exchanges within the selected players.
function prioritizeReadyCourt(
  groups: number[][], reserves: number[], busy: Set<number>, players: Player[],
  options: ScheduleOptions, games: number[], rested: number[], history: Set<string>,
) {
  if (!busy.size || !groups.length) return;
  const available = (i: number) => !busy.has(i);
  const ready = groups.findIndex(group => group.every(available));
  if (ready >= 0) {
    groups.unshift(...groups.splice(ready, 1));
    return;
  }
  const allowed = (group: number[]) =>
    !options.courtRestrictions?.some(([a, b]) => group.includes(a) && group.includes(b));
  const cost = (group: number[]) => {
    const odd = group.filter(i => players[i]!.gender === 'F').length % 2;
    return odd * 20 + courtLevelSpan(group, players) ** 2 + (history.has(groupKey(group)) ? 8 : 0);
  };
  let best: number[][] | undefined;
  let bestCost = Infinity;
  for (let index = 0; index < groups.length; index++) {
    const trial = groups.map(group => [...group]);
    const first = trial.splice(index, 1)[0]!;
    const bench = [...reserves];
    let changes = 0;
    for (const [i, occupant] of first.entries()) {
      if (available(occupant)) continue;
      let swap: (() => void) | undefined;
      let min = Infinity;
      for (const other of [...trial, bench]) {
        for (const [j, candidate] of other.entries()) {
          if (!available(candidate)) continue;
          const next = first.map((p, k) => k === i ? candidate : p);
          const rest = other === bench ? null : other.map((p, k) => k === j ? occupant : p);
          if (!allowed(next)) continue;
          const penalty = cost(next) + (rest ? (allowed(rest) ? cost(rest) : 100) : 10 + games[candidate]! - rested[candidate]!);
          if (penalty >= min) continue;
          min = penalty;
          swap = () => { first[i] = candidate; other[j] = occupant; };
        }
      }
      if (!swap) break;
      swap();
      changes++;
    }
    if (!first.every(available)) continue;
    const others = repairCourtGroups(trial, bench, options.courtRestrictions ?? []);
    if (others.length !== trial.length) continue;
    const score = changes + [first, ...others].reduce((sum, group) => sum + cost(group), 0);
    if (score < bestCost) { best = [first, ...others]; bestCost = score; }
  }
  if (best) groups.splice(0, groups.length, ...best);
}

// Check the displayed previous slot too. Unstarted previews deliberately
// don't contribute to played-game totals, but still matter for variety.
function diversifyAdjacentCourts(
  groups: number[][], previous: SlotResult | undefined, players: Player[],
  options: ScheduleOptions, history: Set<string>, consecutive: number[],
  reserves: number[], games: number[], mustPlay: number[], partners: number[][], opponents: number[][],
) {
  if (!groups.length || (!previous && !history.size)) return;
  const prior = (previous?.courts ?? []).map(court => new Set([...court.teamA, ...court.teamB].map(p => p.name)));
  const adjacent = (group: number[]) => {
    const overlap = Math.max(0, ...prior.map(names => group.filter(i => names.has(players[i]!.name)).length));
    return overlap === 4 ? 4 : overlap === 3 ? 1 : 0;
  };
  // Sharing a court twice matters even when the pair switched sides.
  // Prefer breaking up those pairs among otherwise comparable lineups.
  const penalty = (group: number[]) => {
    let repeats = 0;
    for (let i = 0; i < group.length; i++) for (let j = 0; j < i; j++) {
      const a = group[i]!, b = group[j]!;
      const encounters = partners[a]![b]! + opponents[a]![b]!;
      repeats += encounters >= 3 ? 2 : encounters === 2 ? 1 : 0;
    }
    return adjacent(group) * 30 + repeats;
  };
  const allowed = (before: number[], after: number[]) =>
    !history.has(groupKey(after)) &&
    courtLevelSpan(after, players) <= Math.max(1, courtLevelSpan(before, players)) &&
    !options.courtRestrictions?.some(([a, b]) => after.includes(a) && after.includes(b)) &&
    !options.preferredPairs?.some(([a, b]) => before.includes(a) && before.includes(b) && !(after.includes(a) && after.includes(b)));
  for (let pass = 0; pass < 2 * groups.length; pass++) {
    let bestGain = 0;
    let best: (() => void) | undefined;
    const costs = groups.map(penalty);
    for (const [a, left] of groups.entries()) {
      if (!costs[a]) continue;
      for (const [b, right] of groups.entries()) {
        if (b === a) continue;
        for (const x of left) for (const y of right) {
          if (players[x]!.gender !== players[y]!.gender) continue;
          const first = left.map(i => i === x ? y : i);
          const second = right.map(i => i === y ? x : i);
          const ready = (g: number[]) => g.every(i => !consecutive[i]);
          if ((ready(left) && !ready(first)) || (ready(right) && !ready(second))) continue;
          const gain = costs[a]! + costs[b]! - penalty(first) - penalty(second);
          if (gain < 30 && Math.abs((players[x]!.level ?? 3) - (players[y]!.level ?? 3)) > 1) continue;
          if (gain <= bestGain || !allowed(left, first) || !allowed(right, second)) continue;
          bestGain = gain;
          best = () => { groups[a] = first; groups[b] = second; };
        }
      }
    }
    // A women's court next to a men's court may have no same-gender
    // exchange. Use an eligible sitter without increasing the game gap.
    if (!best) {
      for (const [a, group] of groups.entries()) {
        if (!costs[a]) continue;
        for (const x of group) for (const [index, y] of reserves.entries()) {
          if (players[x]!.gender !== players[y]!.gender || mustPlay.includes(x) ||
            games[y]! > games[x]! || consecutive[y]! >= 2 ||
            (group.every(i => !consecutive[i]) && consecutive[y])) continue;
          const next = group.map(i => i === x ? y : i);
          const gain = adjacent(group) - adjacent(next);
          if (gain <= bestGain || !allowed(group, next)) continue;
          bestGain = gain;
          best = () => { groups[a] = next; reserves[index] = x; };
        }
      }
    }
    if (!best) break;
    best();
  }
}

/** Repair an invalid grouping, preferring existing selections and always returning valid courts. */
function repairCourtGroups(
  groups: number[][],
  reserves: number[],
  restrictions: Array<[number, number]>,
) {
  const allowed = (group: number[]) => !restrictions.some(([a, b]) => group.includes(a) && group.includes(b));
  if (groups.every(allowed)) return groups;

  const candidates = [...new Set([...groups.flat(), ...reserves])];
  let best = groups.filter(allowed);
  let attempts = 16000;
  const search = (pool: number[], courts: number[][], group: number[], start: number): void => {
    if (best.length === groups.length || --attempts < 0) return;
    if (group.length === 4) {
      const next = [...courts, group];
      if (next.length > best.length) best = next;
      search(pool.filter(player => !group.includes(player)), next, [], 0);
      return;
    }
    if (courts.length + Math.floor(pool.length / 4) <= best.length) return;
    for (let i = start; i <= pool.length - (4 - group.length) && attempts > 0 && best.length < groups.length; i++) {
      const next = [...group, pool[i]!];
      if (allowed(next)) search(pool, courts, next, i + 1);
      else if (--attempts < 0) return;
    }
  };
  search(candidates, [], [], 0);
  return best;
}

/** Try comparable lineups while keeping the original number of courts. */
function retryLowQualityCourts(
  groups: number[][],
  reserves: number[],
  minimum: number,
  score: (group: number[], owner: number[]) => number,
  canExchange: (first: number, second: number, fromRest: boolean) => boolean,
  canReplace: (before: number[], after: number[]) => boolean,
) {
  const scores = groups.map(group => score(group, group));
  let attempts = 32;
  const weakCourts = scores.map((_, index) => index).sort((a, b) => scores[a]! - scores[b]!);
  for (const court of weakCourts) {
    if (scores[court]! >= minimum || attempts === 0) continue;
    for (const [other, group] of [...groups, reserves].entries()) {
      if (other === court || scores[court]! >= minimum || attempts === 0) continue;
      const fromRest = other === groups.length;
      for (let i = 0; i < 4 && attempts > 0 && scores[court]! < minimum; i++) {
        for (let j = 0; j < group.length && attempts > 0 && scores[court]! < minimum; j++) {
          const current = groups[court]!;
          const first = current[i]!, second = group[j]!;
          if (!canExchange(first, second, fromRest)) continue;
          const left = [...current], right = [...group];
          left[i] = second;
          right[j] = first;
          if (!canReplace(current, left) || (!fromRest && !canReplace(group, right))) continue;
          attempts--;
          const leftScore = score(left, current);
          const rightScore = fromRest ? 0 : score(right, group);
          const otherScore = fromRest ? 0 : scores[other]!;
          const oldWorst = fromRest ? scores[court]! : Math.min(scores[court]!, otherScore);
          const newWorst = fromRest ? leftScore : Math.min(leftScore, rightScore);
          if (newWorst < oldWorst || (newWorst === oldWorst && leftScore + rightScore <= scores[court]! + otherScore)) continue;
          current[i] = second;
          group[j] = first;
          scores[court] = leftScore;
          if (!fromRest) scores[other] = rightScore;
        }
      }
    }
  }
}

function courtLevelSpan(group: number[], players: Player[]) {
  const levels = group.map(index => players[index]!.level ?? 3);
  return Math.max(...levels) - Math.min(...levels);
}

/** Search for tighter courts within the selected roster and ready-court budget. */
function packAdjacentLevels(
  groups: number[][],
  players: Player[],
  consecutivePlayed: number[],
  restrictions: Array<[number, number]>,
  courtGroupHistory: Set<string>,
  preferences: Array<[number, number]>,
) {
  const cost = (court: number[]) => Math.max(0, courtLevelSpan(court, players) - 1) ** 2;
  const ready = (court: number[]) => Number(court.every(index => consecutivePlayed[index] === 0));
  const mixed = (court: number[]) => court.filter(index => players[index]!.gender === 'F').length;
  const minimumReady = groups.reduce((total, court) => total + ready(court), 0);
  const maxOdd = groups.reduce((total, court) => total + mixed(court) % 2, 0);
  const startingCost = groups.reduce((total, court) => total + cost(court), 0);
  if (groups.length < 2 || groups.length > 5 || startingCost === 0) return groups;

  const together = preferences.filter(([x, y]) => groups.some(g => g.includes(x) && g.includes(y)));
  const selected = groups.flat().sort((a, b) => (players[a]!.level ?? 3) - (players[b]!.level ?? 3));
  type Candidate = { court: number[]; mask: number; cost: number; ready: number; odd: number; mixed: number; repeat: number };
  const candidates: Candidate[][] = selected.map(() => []);
  for (let a = 0; a < selected.length - 3; a++) for (let b = a + 1; b < selected.length - 2; b++) {
    for (let c = b + 1; c < selected.length - 1; c++) for (let d = c + 1; d < selected.length; d++) {
      const court = [selected[a]!, selected[b]!, selected[c]!, selected[d]!];
      if (restrictions.some(([x, y]) => court.includes(x) && court.includes(y))) continue;
      if (together.some(([x, y]) => court.includes(x) !== court.includes(y))) continue;
      const women = mixed(court);
      const odd = women % 2;
      if (odd > maxOdd) continue;
      candidates[a]!.push({
        court, mask: (1 << a) | (1 << b) | (1 << c) | (1 << d),
        cost: cost(court), ready: ready(court), odd, mixed: Number(women === 2), repeat: Number(courtGroupHistory.has(groupKey(court))),
      });
    }
  }
  for (const choices of candidates) choices.sort((a, b) => a.cost - b.cost || b.ready - a.ready || a.repeat - b.repeat || b.mixed - a.mixed);

  let best = groups;
  let bestCost = startingCost;
  let budget = 16_000;
  const search = (unused: number, chosen: number[][], penalty: number, readyCourts: number, oddCourts: number) => {
    if (penalty >= bestCost || readyCourts + groups.length - chosen.length < minimumReady) return;
    if (!unused) {
      best = chosen;
      bestCost = penalty;
      return;
    }
    const first = 31 - Math.clz32(unused & -unused);
    for (const candidate of candidates[first]!) {
      if (--budget < 0 || bestCost === 0) return;
      if ((candidate.mask & unused) !== candidate.mask || oddCourts + candidate.odd > maxOdd) continue;
      search(unused ^ candidate.mask, [...chosen, candidate.court], penalty + candidate.cost,
        readyCourts + candidate.ready, oddCourts + candidate.odd);
    }
  };
  search((1 << selected.length) - 1, [], 0, 0, 0);
  return best === groups ? groups : best.sort((a, b) => ready(b) - ready(a));
}

export function* generateScheduleGen(
  players: Player[],
  totalSlots: number,
  courtsPerSlot: number[],
  startFrom = 0,
  initialState: ScheduleState | null = null,
  forcedFirstSlot: ForcedFirstSlot | null = null,
  options: ScheduleOptions = {},
  rng: () => number = Math.random,
): Generator<GeneratorYield> {
  const n = players.length;
  if (n < 4) return null;
  const preferredPairKeys = new Set((options.preferredPairs ?? []).map(([a, b]) => `${Math.min(a, b)}:${Math.max(a, b)}`));

  const schedule: SlotResult[] = initialState ? [...initialState.keptSlots] : [];
  const gamesPlayed: number[] = initialState ? [...initialState.gamesPlayed] : new Array(n).fill(0);
  const consecutivePlayed: number[] = initialState ? [...initialState.consecutivePlayed] : new Array(n).fill(0);
  const consecutiveRested: number[] = initialState ? [...initialState.consecutiveRested] : new Array(n).fill(0);
  const partnerCount: number[][] = initialState
    ? initialState.partnerCount.map(r => [...r])
    : Array.from({ length: n }, () => new Array(n).fill(0));
  const opponentCount: number[][] = initialState
    ? initialState.opponentCount.map(r => [...r])
    : Array.from({ length: n }, () => new Array(n).fill(0));
  const courtGroupHistory: Set<string> = initialState?.courtGroupHistory
    ? new Set(initialState.courtGroupHistory)
    : new Set();
  // Bug fix: restore womenDoublesCount from initialState instead of always starting at 0
  let womenDoublesCount: number = initialState?.womenDoublesCount ?? 0;

  for (let slot = startFrom; slot < totalSlots; slot++) {
    const available: number[] = [];
    for (let i = 0; i < n; i++) {
      const p = players[i]!;
      if (!p.quarantined && slot >= p.availFrom && slot <= p.availTo) available.push(i);
    }

    // Compute constraints first so courtsThisSlot reflects who can actually play
    const mustPlay: number[] = [];
    const mustRest: number[] = [];
    const canPlay: number[] = [];
    for (const i of available) {
      if (consecutivePlayed[i]! >= 2) mustRest.push(i);
      else if (consecutiveRested[i]! >= 2) mustPlay.push(i);
      else canPlay.push(i);
    }

    // Use all available players for court count — mustRest players can play
    // a 3rd consecutive game rather than leaving a court empty.
    const courtsThisSlot = Math.min(courtsPerSlot[slot]!, Math.floor(available.length / 4));
    // A frozen live court can still finish when fewer than four players remain
    // eligible for new games (for example after quarantining someone on court).
    const busy = new Set(slot === startFrom && forcedFirstSlot && !Array.isArray(forcedFirstSlot)
      ? forcedFirstSlot.busyPlayers : []);
    const later = forcedFirstSlot && !Array.isArray(forcedFirstSlot) ? forcedFirstSlot.laterCourts?.[slot + 1] : undefined;
    const forcedLayout = later ? { courts: later, targetCourts: courtsPerSlot[slot] }
      : slot === startFrom && forcedFirstSlot && !Array.isArray(forcedFirstSlot) ? forcedFirstSlot : null;
    const hasPreservedCourts = Boolean(forcedLayout?.courts.length);
    if (courtsThisSlot === 0 && !hasPreservedCourts) {
      schedule.push({
        slot: slot + 1,
        courts: [],
        sitting: available.map(i => players[i] as PlayerInGame),
        playerState: players.map((p, i) => ({
          name: p.name,
          gender: p.gender,
          total: gamesPlayed[i]!,
          conPlayed: consecutivePlayed[i]!,
          conRested: consecutiveRested[i]!,
          playing: false,
          available: available.includes(i),
        }) satisfies PlayerState),
        repeatedCourts: [], // bug fix: was missing in JS version
      });
      for (const i of options.consumedSlots?.includes(slot + 1) ? [] : available) {
        consecutiveRested[i]!;
        consecutiveRested[i] = (consecutiveRested[i] ?? 0) + 1;
        consecutivePlayed[i] = 0;
      }
      yield { schedule: [...schedule], gamesPlayed: [...gamesPlayed] };
      continue;
    }

    // Phase 1 — Player selection
    // If this is the first slot being generated and a forced selection was provided,
    // skip the normal selection algorithm and use the manually chosen players.
    // forcedFirstSlot can be:
    //   - number[]            — flat list of selected player indices (auto-pair)
    //   - { courts: [[...]] } — explicit court layout, skip phase 1-3 entirely
    type Team = [number, number];
    type Pairing = [Team, Team];
    const genderType = (team: Team) => {
      const a = players[team[0]]!.gender;
      const b = players[team[1]]!.gender;
      return a === b ? `${a}${b}` : 'MF';
    };
    const viablePairings = ([a, b, c, d]: number[]): Pairing[] => {
      const all: Pairing[] = [[[a!, b!], [c!, d!]], [[a!, c!], [b!, d!]], [[a!, d!], [b!, c!]]];
      const mixed = all.filter(([first, second]) => genderType(first) === 'MF' && genderType(second) === 'MF');
      return mixed.length ? mixed : all;
    };
    const qualityContext = {
      players, slot: slot + 1,
      preferredPairs: (options.preferredPairs ?? []).map(([a, b]): [string, string] => [players[a]!.name, players[b]!.name]),
    };
    const assess = ([a, b]: Pairing) => {
      const { score, breakdown } = scoreGameQuality({
        court: 1, teamA: [players[a[0]]!, players[a[1]]!], teamB: [players[b[0]]!, players[b[1]]!],
      }, qualityContext, options.qualityWeights);
      const partners = -((partnerCount[a[0]]![a[1]] ?? 0) + (partnerCount[b[0]]![b[1]] ?? 0)) * breakdown.partners.weight;
      const opponents = -a.reduce((sum, x) => sum + b.reduce((inner, y) => inner + (opponentCount[x]![y] ?? 0), 0), 0) * breakdown.opponents.weight;
      return { score: score + partners + opponents, points: { gender: breakdown.gender.points, levels: breakdown.levels.points,
        preferred: breakdown.preferred.points, partners, opponents } };
    };
    const matchupScore = (pair: Pairing) => assess(pair).score;
    const describe = (pair: Pairing) => ({ teams: pair.map(team => team.map(i => players[i]!.name)), ...assess(pair) });
    const pairKey = (pair: Pairing) => pair.map(team => [...team].sort().join(',')).sort().join('/');
    // Save scores at evaluation time, before other courts update the history matrices.
    const trials = new Map<number[], Map<string, ReturnType<typeof describe>>>();
    const scoreTrial = (group: number[], owner: number[]) => {
      const pairs = viablePairings(group);
      if (!options.trace) return Math.max(...pairs.map(matchupScore));
      const seen = trials.get(owner) ?? new Map<string, ReturnType<typeof describe>>();
      trials.set(owner, seen);
      return Math.max(...pairs.map(pair => {
        const choice = describe(pair);
        seen.set(pairKey(pair), choice);
        return choice.score;
      }));
    };
    const record = (court: number, selected: Pairing, group: number[], mode: string, evaluated: Pairing[]) => {
      if (!options.trace) return;
      const distinct = new Map(trials.get(group));
      for (const pair of evaluated) distinct.set(pairKey(pair), describe(pair));
      distinct.delete(pairKey(selected));
      const alternatives = [...distinct.values()].sort((a, b) => b.score - a.score).slice(0, 3);
      options.trace.record({ slot: slot + 1, court: court + 1, mode, selected: describe(selected),
        alternativesConsidered: distinct.size, alternatives });
    };
    const isForcedSlot = Array.isArray(forcedFirstSlot) && slot === startFrom;
    if (forcedLayout && hasPreservedCourts) {
      const forced = forcedLayout;
      const courtsForced = forced.courts;
      const selectedForced = courtsForced.flat();
      const forcedSet = new Set(selectedForced);
      const playableCount = new Set([...available, ...selectedForced]).size;
      const targetCourts = Math.max(
        courtsForced.length,
        Math.min(forced.targetCourts ?? courtsForced.length, Math.floor(playableCount / 4), courtsPerSlot[slot]!),
      );
      const additionalNeeded = Math.max(0, targetCourts - courtsForced.length) * 4;
      const selectedAdditional: number[] = [];
      const addCandidate = (i: number) => {
        if (selectedAdditional.length >= additionalNeeded) return;
        if (forcedSet.has(i) || selectedAdditional.includes(i)) return;
        selectedAdditional.push(i);
      };
      const candidatesByRate = (idxs: number[]) => {
        const grouped: Record<string, number[]> = {};
        for (const p of idxs) {
          const avail = players[p]!.availTo - players[p]!.availFrom + 1;
          const rate = avail > 0 ? (gamesPlayed[p] ?? 0) / avail : 0;
          const key = `${Math.round(rate * 100)}`;
          if (!grouped[key]) grouped[key] = [];
          grouped[key]!.push(p);
        }
        return Object.keys(grouped)
          .sort((a, b) => Number(a) - Number(b))
          .flatMap(g => shuffle(grouped[g]!, rng));
      };
      for (const p of shuffle(mustPlay.filter(i => !forcedSet.has(i)), rng)) addCandidate(p);
      for (const p of candidatesByRate(canPlay.filter(i => !forcedSet.has(i)))) addCandidate(p);
      for (const p of shuffle(mustRest.filter(i => !forcedSet.has(i)), rng)) addCandidate(p);

      const additionalF = selectedAdditional.filter(i => players[i]!.gender === 'F');
      const swappableF = additionalF.find(i => !mustPlay.includes(i)) ?? additionalF[0];
      const unselected = available.filter(i => !forcedSet.has(i) && !selectedAdditional.includes(i));
      const unselectedM = unselected.find(i => players[i]!.gender === 'M');
      if (additionalF.length % 2 !== 0) {
        if (swappableF != null && unselectedM != null) {
          selectedAdditional[selectedAdditional.indexOf(swappableF)] = unselectedM;
        } else {
          const selectedM = selectedAdditional.find(i => players[i]!.gender === 'M' && !mustPlay.includes(i));
          const unselectedF = unselected.find(i => players[i]!.gender === 'F');
          if (selectedM != null && unselectedF != null) {
            selectedAdditional[selectedAdditional.indexOf(selectedM)] = unselectedF;
          }
        }
      }

      let courtsToBuild = [...courtsForced];
      const remF = shuffle(selectedAdditional.filter(i => players[i]!.gender === 'F'), rng);
      const remM = shuffle(selectedAdditional.filter(i => players[i]!.gender === 'M'), rng);
      while (remF.length + remM.length >= 4) {
        if (remF.length >= 2 && remM.length >= 2) {
          const f = remF.splice(0, 2), m = remM.splice(0, 2);
          courtsToBuild.push([f[0]!, m[0]!, f[1]!, m[1]!]);
        } else if (remF.length >= 4) {
          courtsToBuild.push(remF.splice(0, 4));
        } else {
          const f = remF.splice(0, Math.min(4, remF.length));
          courtsToBuild.push([...f, ...remM.splice(0, 4 - f.length)]);
        }
      }
      if (options.courtRestrictions?.length) {
        const additional = repairCourtGroups(courtsToBuild.slice(courtsForced.length), available.filter(player => !forcedSet.has(player)), options.courtRestrictions);
        courtsToBuild = [...courtsForced, ...additional];
      }
      if (targetCourts >= 2) {
        const additional = packAdjacentLevels(courtsToBuild.slice(courtsForced.length), players, consecutivePlayed, options.courtRestrictions ?? [], courtGroupHistory, options.preferredPairs ?? []);
        courtsToBuild = [...courtsForced, ...additional];
      }
      const unlocked = courtsToBuild.slice(courtsForced.length);
      const used = new Set(courtsToBuild.flat());
      diversifyAdjacentCourts(unlocked, schedule.at(-1), players, options, courtGroupHistory, consecutivePlayed,
        available.filter(i => !used.has(i)), gamesPlayed, mustPlay, partnerCount, opponentCount);
      if (busy.size) {
        const selected = new Set([...selectedForced, ...unlocked.flat()]);
        prioritizeReadyCourt(unlocked, available.filter(i => !selected.has(i)), busy, players, options, gamesPlayed, consecutiveRested, courtGroupHistory);
      }
      for (const group of unlocked) {
        const women = group.filter(i => players[i]!.gender === 'F');
        const men = group.filter(i => players[i]!.gender === 'M');
        if (women.length === 2 && players[group[0]!]!.gender === players[group[1]!]!.gender)
          group.splice(0, 4, women[0]!, men[0]!, women[1]!, men[1]!);
      }
      courtsToBuild = [...courtsForced, ...unlocked];
      const courts: Court[] = [];
      for (let c = 0; c < courtsToBuild.length; c++) {
        const cf = courtsToBuild[c]!;
        const [a1, a2, b1, b2] = [cf[0]!, cf[1]!, cf[2]!, cf[3]!];
        courts.push({
          court: c + 1,
          teamA: [players[a1] as PlayerInGame, players[a2] as PlayerInGame],
          teamB: [players[b1] as PlayerInGame, players[b2] as PlayerInGame],
        });
        record(c, [[a1, a2], [b1, b2]], cf, c < courtsForced.length ? 'locked' : 'fill-open-court', []);
        partnerCount[a1]![a2] = (partnerCount[a1]![a2] ?? 0) + 1;
        partnerCount[a2]![a1] = (partnerCount[a2]![a1] ?? 0) + 1;
        partnerCount[b1]![b2] = (partnerCount[b1]![b2] ?? 0) + 1;
        partnerCount[b2]![b1] = (partnerCount[b2]![b1] ?? 0) + 1;
        for (const x of [a1, a2]) {
          for (const y of [b1, b2]) {
            opponentCount[x]![y] = (opponentCount[x]![y] ?? 0) + 1;
            opponentCount[y]![x] = (opponentCount[y]![x] ?? 0) + 1;
          }
        }
        const genders = [players[a1]!.gender, players[a2]!.gender, players[b1]!.gender, players[b2]!.gender];
        if (genders.every(g => g === 'F')) womenDoublesCount++;
      }
      const playingSet = new Set(courtsToBuild.flat());
      for (let i = 0; i < n; i++) {
        const isAvail = available.includes(i);
        if (playingSet.has(i)) {
          gamesPlayed[i] = (gamesPlayed[i] ?? 0) + 1;
          consecutivePlayed[i] = (consecutivePlayed[i] ?? 0) + 1;
          consecutiveRested[i] = 0;
        } else if (isAvail) {
          consecutiveRested[i] = (consecutiveRested[i] ?? 0) + 1;
          consecutivePlayed[i] = 0;
        }
      }
      const sitting = available.filter(i => !playingSet.has(i)).map(i => players[i] as PlayerInGame);
      const playerState: PlayerState[] = players.map((p, i) => ({
        name: p.name,
        gender: p.gender,
        total: gamesPlayed[i]!,
        conPlayed: consecutivePlayed[i]!,
        conRested: consecutiveRested[i]!,
        playing: playingSet.has(i),
        available: available.includes(i),
      }));
      for (const cf of courtsToBuild) courtGroupHistory.add(groupKey(cf));
      schedule.push({ slot: slot + 1, courts, sitting, playerState, repeatedCourts: [] });
      yield { schedule: [...schedule], gamesPlayed: [...gamesPlayed] };
      continue;
    }

    let selected: number[];
    let remaining: number[] = [];
    if (isForcedSlot && Array.isArray(forcedFirstSlot)) {
      selected = (forcedFirstSlot as number[]).filter(i => available.includes(i));
      remaining = available.filter(i => !selected.includes(i) && !mustRest.includes(i));
    } else {
      const playersNeeded = courtsThisSlot * 4;
      const canPlayGrouped: Record<string, number[]> = {};
      for (const p of canPlay) {
        const avail = players[p]!.availTo - players[p]!.availFrom + 1;
        const rate = avail > 0 ? (gamesPlayed[p] ?? 0) / avail : 0;
        const key = `${Math.round(rate * 100)}`;
        if (!canPlayGrouped[key]) canPlayGrouped[key] = [];
        canPlayGrouped[key].push(p);
      }
      const canPlayShuffled = Object.keys(canPlayGrouped)
        .sort((a, b) => Number(a) - Number(b))
        .flatMap(g => shuffle(canPlayGrouped[g]!, rng));
      const pool = [...shuffle(mustPlay, rng), ...canPlayShuffled];
      selected = [];
      for (const p of mustPlay) {
        if (selected.length < playersNeeded) selected.push(p);
      }
      remaining = pool.filter(p => !selected.includes(p) && !mustRest.includes(p));
      for (const p of remaining) {
        if (selected.length >= playersNeeded) break;
        if (!selected.includes(p)) selected.push(p);
      }
      // Draft mustRest players if courts would otherwise be under-filled
      if (selected.length < playersNeeded) {
        for (const p of shuffle(mustRest.filter(i => !selected.includes(i)), rng)) {
          if (selected.length >= playersNeeded) break;
          selected.push(p);
        }
      }
    }

    const actualCourts = Math.min(courtsThisSlot, Math.floor(selected.length / 4));
    selected = selected.slice(0, actualCourts * 4);

    // ── Gender balance: ensure even F count so courts can be distributed
    // as 2F+2M or 4M (never 3F+1M or 1F+3M which force MF vs MM/FF).
    // Skip if the slot is forced — respect user's explicit selection even if uneven.
    const selFCount = selected.filter(i => players[i]!.gender === 'F').length;
    if (!isForcedSlot && selFCount % 2 !== 0) {
      // Odd F — try swapping one non-mustPlay F out for an unselected M
      const swappableF = selected.filter(i => players[i]!.gender === 'F' && !mustPlay.includes(i));
      const parityCandidates = [...remaining, ...mustRest];
      const unselM = parityCandidates.filter(i => players[i]!.gender === 'M' && !selected.includes(i));
      const femaleToSwap = swappableF.at(-1)
        ?? selected.find(i => players[i]!.gender === 'F');
      if (femaleToSwap != null && unselM.length > 0) {
        selected = selected.filter(i => i !== femaleToSwap);
        selected.push(unselM[0]!);
      } else {
        // If no eligible male can replace a female, trade one selected male
        // for an available female. This changes parity without changing court count.
        const unselF = parityCandidates.filter(i => players[i]!.gender === 'F' && !selected.includes(i));
        const maleToSwap = selected.find(i => players[i]!.gender === 'M' && !mustPlay.includes(i));
        if (maleToSwap != null && unselF.length > 0) {
          selected = selected.filter(i => i !== maleToSwap);
          selected.push(unselF[0]!);
        }
      }
    }

    // ── Court grouping ───────────────────────────────────────────────────────
    // Goal: avoid 1F+3M and 3F+1M courts when an even composition is possible.
    // Normal mode  → 2F+2M, 4F, or 4M per court
    // WD mode      → 4F on one court, rest get 4M (enables FF vs FF + MM vs MM)
    //   WD mode activates when: wdTarget not met AND ≥4F selected AND ≥2 courts
    //   so that grouping an all-female court is possible without leaving a
    //   short-changed court. After the target is met, revert to normal mode.
    // Helper: take exactly 4 players from remF+remM, capturing remF.length
    // BEFORE the first splice to avoid the JS mutation hazard.
    let remF = shuffle(selected.filter(i => players[i]!.gender === 'F'), rng);
    let remM = shuffle(selected.filter(i => players[i]!.gender === 'M'), rng);

    const takeGroup = (): number[] => {
      const fCount = Math.min(remF.length, 4);
      return [...remF.splice(0, fCount), ...remM.splice(0, 4 - fCount)];
    };

    const courtGroups: number[][] = [];
    const useWDGrouping = womenDoublesCount < 2 && remF.length >= 4 && actualCourts >= 2;
    if (useWDGrouping) {
      courtGroups.push(remF.splice(0, 4)); // all-female court → FF vs FF
      for (let c = 1; c < actualCourts; c++) {
        const courtsLeft = actualCourts - c;
        if (remF.length >= 2 && remM.length >= 2 && Math.ceil(remF.length / courtsLeft) >= 2) {
          courtGroups.push([...remF.splice(0, 2), ...remM.splice(0, 2)]);
        } else {
          courtGroups.push(takeGroup());
        }
      }
    } else {
      for (let c = 0; c < actualCourts; c++) {
        if (remF.length >= 2 && remM.length >= 2) {
          // 2F+2M: enables MF vs MF
          courtGroups.push([...remF.splice(0, 2), ...remM.splice(0, 2)]);
        } else if (remF.length >= 4) {
          // All-female court
          courtGroups.push(remF.splice(0, 4));
        } else {
          courtGroups.push(takeGroup());
        }
      }
    }

    // Preferred pairings need to reach the court-level grouping phase first;
    // optimizing only the final two-team split has no effect when the players
    // were drafted onto different courts.
    if (!isForcedSlot && options.preferredPairs?.length && courtGroups.length > 1) {
      const pairCount = (groups: number[][]) => options.preferredPairs!.filter(([first, second]) => {
        const firstGroup = groups.findIndex(group => group.includes(first));
        return firstGroup >= 0 && groups[firstGroup]!.includes(second);
      }).length;
      const evenFemaleCounts = (groups: number[][]) => groups.every(group =>
        group.filter(player => players[player]!.gender === 'F').length % 2 === 0,
      );
      const combinations = (values: number[], count: number): number[][] => {
        if (count === 1) return values.map(value => [value]);
        const result: number[][] = [];
        for (let i = 0; i < values.length; i++) {
          for (const rest of combinations(values.slice(i + 1), count - 1)) result.push([values[i]!, ...rest]);
        }
        return result;
      };

      for (let pass = 0; pass < options.preferredPairs.length; pass++) {
        let best: { target: number; source: number; targetGroup: number[]; sourceGroup: number[] } | null = null;
        let bestCount = pairCount(courtGroups);
        for (const [first, second] of options.preferredPairs) {
          const targetIndex = courtGroups.findIndex(group => group.includes(first));
          const sourceIndex = courtGroups.findIndex(group => group.includes(second));
          if (targetIndex < 0 || sourceIndex < 0 || targetIndex === sourceIndex) continue;
          const target = courtGroups[targetIndex]!;
          const source = courtGroups[sourceIndex]!;
          const targetChoices = [
            ...combinations(target.filter(player => player !== first), 1),
            ...combinations(target.filter(player => player !== first), 2),
          ];
          const sourceChoices = [
            ...combinations(source, 1).filter(choice => choice.includes(second)),
            ...combinations(source, 2).filter(choice => choice.includes(second)),
          ];

          for (const outgoingTarget of targetChoices) {
            for (const outgoingSource of sourceChoices) {
              if (outgoingTarget.length !== outgoingSource.length) continue;
              const nextTarget = [...target];
              const nextSource = [...source];
              outgoingTarget.forEach((player, index) => {
                nextTarget[nextTarget.indexOf(player)] = outgoingSource[index]!;
                nextSource[nextSource.indexOf(outgoingSource[index]!)] = player;
              });
              const nextGroups = courtGroups.map((group, index) =>
                index === targetIndex ? nextTarget : index === sourceIndex ? nextSource : group,
              );
              if (!evenFemaleCounts(nextGroups)) continue;
              const count = pairCount(nextGroups);
              if (count > bestCount) {
                bestCount = count;
                best = { target: targetIndex, source: sourceIndex, targetGroup: nextTarget, sourceGroup: nextSource };
              }
            }
          }
        }
        if (!best) break;
        courtGroups[best.target] = best.targetGroup;
        courtGroups[best.source] = best.sourceGroup;
      }
    }

    // Spread extreme levels across courts when the selected roster allows it.
    // This is deliberately a soft constraint: forced lineups and unavoidable
    // roster shapes must remain valid even when they contain a level gap.
    if (!isForcedSlot && courtGroups.length > 1) {
      const levelOf = (pid: number) => players[pid]!.level ?? 3;
      const groupSpan = (group: number[]) => {
        const levels = group.map(levelOf);
        return Math.max(...levels) - Math.min(...levels);
      };
      const totalSpan = () => courtGroups.reduce((sum, group) => sum + groupSpan(group), 0);
      const splitPreferredPairs = () => (options.preferredPairs ?? []).filter(([first, second]) => {
        const firstGroup = courtGroups.findIndex(group => group.includes(first));
        const secondGroup = courtGroups.findIndex(group => group.includes(second));
        return firstGroup >= 0 && secondGroup >= 0 && firstGroup !== secondGroup;
      }).length;

      for (let pass = 0; pass < courtGroups.length; pass++) {
        let improved = false;
        for (let a = 0; a < courtGroups.length; a++) {
          for (let b = a + 1; b < courtGroups.length; b++) {
            const before = totalSpan();
            const beforeSplitPreferredPairs = splitPreferredPairs();
            // A single swap cannot improve two equally mixed courts. Try
            // exchanging two same-gender players first so those courts can
            // become level-homogeneous when the roster permits it.
            for (let ai1 = 0; ai1 < courtGroups[a]!.length && !improved; ai1++) {
              for (let ai2 = ai1 + 1; ai2 < courtGroups[a]!.length && !improved; ai2++) {
                if (players[courtGroups[a]![ai1]!]!.gender !== players[courtGroups[a]![ai2]!]!.gender) continue;
                for (let bi1 = 0; bi1 < courtGroups[b]!.length && !improved; bi1++) {
                  for (let bi2 = bi1 + 1; bi2 < courtGroups[b]!.length; bi2++) {
                    if (players[courtGroups[b]![bi1]!]!.gender !== players[courtGroups[b]![bi2]!]!.gender) continue;
                    const left1 = courtGroups[a]![ai1]!;
                    const left2 = courtGroups[a]![ai2]!;
                    const right1 = courtGroups[b]![bi1]!;
                    const right2 = courtGroups[b]![bi2]!;
                    if (players[left1]!.gender !== players[right1]!.gender || players[left2]!.gender !== players[right2]!.gender) continue;
                    courtGroups[a]![ai1] = right1;
                    courtGroups[a]![ai2] = right2;
                    courtGroups[b]![bi1] = left1;
                    courtGroups[b]![bi2] = left2;
                    if (totalSpan() < before && splitPreferredPairs() <= beforeSplitPreferredPairs) {
                      improved = true;
                      break;
                    }
                    courtGroups[a]![ai1] = left1;
                    courtGroups[a]![ai2] = left2;
                    courtGroups[b]![bi1] = right1;
                    courtGroups[b]![bi2] = right2;
                  }
                }
              }
            }
            if (improved) break;
            for (let ai = 0; ai < courtGroups[a]!.length && !improved; ai++) {
              for (let bi = 0; bi < courtGroups[b]!.length; bi++) {
                const left = courtGroups[a]![ai]!;
                const right = courtGroups[b]![bi]!;
                if (players[left]!.gender !== players[right]!.gender) continue;
                courtGroups[a]![ai] = right;
                courtGroups[b]![bi] = left;
                if (totalSpan() < before && splitPreferredPairs() <= beforeSplitPreferredPairs) {
                  improved = true;
                  break;
                }
                courtGroups[a]![ai] = left;
                courtGroups[b]![bi] = right;
              }
            }
            if (improved) break;
          }
          if (improved) break;
        }
        if (!improved) break;
      }
    }

    // ── Group-repeat detection & fix ─────────────────────────────────────────
    // Try to replace 2 players (then 1) to avoid repeating the exact same
    // 4-player group on a court.  mustRest players are used as subs when
    // needed ("sacrifice" the consecutive-rest constraint to break the repeat).
    const repeatedCourts: number[] = [];
    {
      for (let ci = 0; ci < courtGroups.length; ci++) {
        const currentGroup = courtGroups[ci]!;
        if (!courtGroupHistory.has(groupKey(currentGroup))) continue;
        // Earlier repairs may already have put a sitter onto another court.
        // Rebuild the pool for each court so substitutions remain exclusive.
        const usedInGroups = new Set(courtGroups.flat());
        const freeSitters = available.filter(i => !usedInGroups.has(i));
        const normalSubs = freeSitters.filter(i => !mustRest.includes(i));
        const rstSubs = freeSitters.filter(i => mustRest.includes(i));
        const allSubs = [...normalSubs, ...rstSubs];
        let fixed = false;
        const protectedPreferredPlayers = new Set((options.preferredPairs ?? [])
          .filter(([first, second]) => currentGroup.includes(first) && currentGroup.includes(second))
          .flatMap(([first, second]) => [first, second]));
        const swappable = currentGroup
          .map((pid, pos) => ({ pid, pos }))
          .filter(({ pid }) => !mustPlay.includes(pid) && !protectedPreferredPlayers.has(pid));

        // 1. Try swapping 2 players first (game feels more different)
        outer2: for (let s1 = 0; s1 < allSubs.length; s1++) {
          for (let s2 = s1 + 1; s2 < allSubs.length; s2++) {
            for (let p1 = 0; p1 < swappable.length; p1++) {
              for (let p2 = p1 + 1; p2 < swappable.length; p2++) {
                const ng = [...currentGroup];
                ng[swappable[p1]!.pos] = allSubs[s1]!;
                ng[swappable[p2]!.pos] = allSubs[s2]!;
                if (ng.filter(i => players[i]!.gender === 'F').length % 2 !== 0) continue;
                if (courtGroupHistory.has(groupKey(ng))) continue;
                const o1 = swappable[p1]!.pid;
                const o2 = swappable[p2]!.pid;
                selected = selected.filter(i => i !== o1 && i !== o2);
                for (const sub of [allSubs[s1]!, allSubs[s2]!]) {
                  if (!selected.includes(sub)) selected.push(sub);
                }
                courtGroups[ci] = ng;
                fixed = true;
                break outer2;
              }
            }
          }
        }

        // 2. Fallback: swap 1 player (same gender to keep gender balance)
        if (!fixed) {
          outer1: for (const sub of allSubs) {
            for (const { pid, pos } of swappable) {
              if (players[pid]!.gender !== players[sub]!.gender) continue;
              const ng = [...currentGroup];
              ng[pos] = sub;
              if (courtGroupHistory.has(groupKey(ng))) continue;
              selected = selected.filter(i => i !== pid);
              if (!selected.includes(sub)) selected.push(sub);
              courtGroups[ci] = ng;
              fixed = true;
              break outer1;
            }
          }
        }

        if (!fixed) repeatedCourts.push(ci);
      }
    }

    // Maximize playable waiting groups within matching-format constraints.
    // In particular, twelve waiting players with odd F parity can supply only
    // two matching courts. Never restore a waiting cohort by breaking parity.
    if (!isForcedSlot) {
      const waiting = new Set(available.filter(i => consecutivePlayed[i] === 0));
      const priority = [...available].sort((a, b) =>
        Number(waiting.has(b)) - Number(waiting.has(a))
        || consecutiveRested[b]! - consecutiveRested[a]!
        || gamesPlayed[a]! - gamesPlayed[b]!
        || Number(selected.includes(b)) - Number(selected.includes(a)));
      const packed = matchingWaitingGroups(priority, waiting, i => players[i]!.gender === 'F', actualCourts);
      const ready = (groups: number[][]) => groups.filter(g => g.every(i => waiting.has(i))).length;
      const matching = courtGroups.every(g => g.filter(i => players[i]!.gender === 'F').length % 2 === 0);
      if (packed && (!matching || (actualCourts >= 4 && ready(packed) > ready(courtGroups)))) {
        courtGroups.splice(0, courtGroups.length, ...packed);
        selected = packed.flat();
        repeatedCourts.length = 0;
        courtGroups.forEach((group, index) => { if (courtGroupHistory.has(groupKey(group))) repeatedCourts.push(index); });
      }
      if (actualCourts >= 4) courtGroups.sort((a, b) => Number(b.every(i => waiting.has(i))) - Number(a.every(i => waiting.has(i))));
    }
    // Cohort packing can recreate an old quartet. Exchange players only within
    // the same gender and waiting status, preserving parity and ready courts.
    // Bound the search by court count and read the current groups every pass.
    if (!isForcedSlot && actualCourts >= 4) {
      const repeatCount = () => courtGroups.filter(g => courtGroupHistory.has(groupKey(g))).length;
      const softCost = () => {
        const splitPairs = (options.preferredPairs ?? []).filter(([a, b]) => !courtGroups.some(g => g.includes(a) && g.includes(b))).length;
        const span = courtGroups.reduce((sum, g) => {
          const levels = g.map(i => players[i]!.level ?? 3);
          return sum + Math.max(...levels) - Math.min(...levels);
        }, 0);
        return splitPairs * 12 + span;
      };
      for (let pass = 0; pass < actualCourts; pass++) {
        const before = repeatCount();
        if (!before) break;
        let best: { a: number; b: number; ai: number; bi: number } | null = null;
        let bestRepeats = before, bestSoft = Infinity;
        for (let a = 0; a < courtGroups.length; a++) for (let b = a + 1; b < courtGroups.length; b++) {
          for (let ai = 0; ai < 4; ai++) for (let bi = 0; bi < 4; bi++) {
            const left = courtGroups[a]![ai]!, right = courtGroups[b]![bi]!;
            if (players[left]!.gender !== players[right]!.gender || (consecutivePlayed[left] === 0) !== (consecutivePlayed[right] === 0)) continue;
            courtGroups[a]![ai] = right; courtGroups[b]![bi] = left;
            const repeats = repeatCount();
            const soft = repeats < before ? softCost() : Infinity;
            if (repeats < before && (repeats < bestRepeats || (repeats === bestRepeats && soft < bestSoft))) {
              best = { a, b, ai, bi }; bestRepeats = repeats; bestSoft = soft;
            }
            courtGroups[a]![ai] = left; courtGroups[b]![bi] = right;
          }
        }
        if (!best) break;
        const { a, b, ai, bi } = best;
        [courtGroups[a]![ai], courtGroups[b]![bi]] = [courtGroups[b]![bi]!, courtGroups[a]![ai]!];
      }
    }
    if (options.courtRestrictions?.length) {
      const reserves = [...remaining, ...available].filter(player => available.includes(player));
      const validGroups = repairCourtGroups(courtGroups, reserves, options.courtRestrictions);
      if (validGroups !== courtGroups) {
        courtGroups.splice(0, courtGroups.length, ...validGroups);
        selected = courtGroups.flat();
      }
    }
    if (!isForcedSlot && courtsThisSlot >= 2) {
      const groupedByLevel = packAdjacentLevels(courtGroups, players, consecutivePlayed, options.courtRestrictions ?? [], courtGroupHistory, options.preferredPairs ?? []);
      if (groupedByLevel !== courtGroups) courtGroups.splice(0, courtGroups.length, ...groupedByLevel);
    }
    if (!isForcedSlot && options.minimumMatchQuality !== undefined && courtGroups.length) {
      const reserves = available.filter(player => !selected.includes(player));
      retryLowQualityCourts(
        courtGroups, reserves, options.minimumMatchQuality,
        scoreTrial,
        (first, second, fromRest) => players[first]!.gender === players[second]!.gender &&
          (consecutivePlayed[first] === 0) === (consecutivePlayed[second] === 0) &&
          (!fromRest || (gamesPlayed[first] === gamesPlayed[second] && consecutivePlayed[first] === consecutivePlayed[second]
            && consecutiveRested[first] === consecutiveRested[second])),
        (before, after) => (!courtGroupHistory.has(groupKey(after)) || courtGroupHistory.has(groupKey(before))) &&
          courtLevelSpan(after, players) <= Math.max(1, courtLevelSpan(before, players)) &&
          !(options.courtRestrictions ?? []).some(([a, b]) => after.includes(a) && after.includes(b)),
      );
      selected = courtGroups.flat();
    }
    if (!isForcedSlot && slot === startFrom && options.projectedReleaseByPlayer?.size) {
      const releases = options.projectedReleaseByPlayer;
      const readyAt = (group: number[]) => Math.max(...group.map(i => releases.get(players[i]!.name) ?? 0));
      courtGroups.sort((a, b) => readyAt(a) - readyAt(b));
      const firstTimed = courtGroups.findIndex(group => readyAt(group) > 0);
      const nextGroup = courtGroups[firstTimed];
      if (nextGroup) {
        const allowed = (before: number[], after: number[]) =>
          courtLevelSpan(after, players) <= Math.max(1, courtLevelSpan(before, players)) &&
          (!courtGroupHistory.has(groupKey(after)) || courtGroupHistory.has(groupKey(before))) &&
          !(options.courtRestrictions ?? []).some(([a, b]) => after.includes(a) && after.includes(b));
        // Preserve fully available games. On the first timed game, look for an
        // earlier release among ties that preserve selection and match quality.
        for (let later = firstTimed + 1; later < courtGroups.length; later++) {
          const other = courtGroups[later]!;
          for (let a = 0; a < nextGroup.length; a++) for (let b = 0; b < other.length; b++) {
            if (players[nextGroup[a]!]!.gender !== players[other[b]!]!.gender) continue;
            const next = [...nextGroup];
            const rest = [...other];
            next[a] = other[b]!;
            rest[b] = nextGroup[a]!;
            if (readyAt(next) >= readyAt(nextGroup) || !allowed(nextGroup, next) || !allowed(other, rest)
              || scoreTrial(next, nextGroup) < scoreTrial(nextGroup, nextGroup) || scoreTrial(rest, other) < scoreTrial(other, other)) continue;
            nextGroup[a] = next[a]!;
            other[b] = rest[b]!;
          }
        }
        courtGroups.sort((a, b) => readyAt(a) - readyAt(b));
      }
    }
    if (!isForcedSlot) {
      const used = new Set(courtGroups.flat());
      diversifyAdjacentCourts(courtGroups, schedule.at(-1), players, options, courtGroupHistory, consecutivePlayed,
        available.filter(i => !used.has(i)), gamesPlayed, mustPlay, partnerCount, opponentCount);
      if (busy.size) {
        const selectedNow = new Set(courtGroups.flat());
        prioritizeReadyCourt(courtGroups, available.filter(i => !selectedNow.has(i)), busy, players, options, gamesPlayed, consecutiveRested, courtGroupHistory);
      }
      selected = courtGroups.flat();
    }
    // Later variety adjustments can undo the earlier quality repair. Recheck
    // the opening draw once every court has been assigned.
    if (!isForcedSlot && slot === 0 && !busy.size && options.minimumMatchQuality !== undefined) {
      const release = (index: number) => options.projectedReleaseByPlayer?.get(players[index]!.name) ?? 0;
      retryLowQualityCourts(courtGroups, [], options.minimumMatchQuality, scoreTrial,
        (a, b) => players[a]!.gender === players[b]!.gender && release(a) === release(b),
        (before, after) => courtLevelSpan(after, players) <= Math.max(1, courtLevelSpan(before, players)) &&
          !(options.courtRestrictions ?? []).some(([a, b]) => after.includes(a) && after.includes(b)));
      if (courtGroups[0] && scoreTrial(courtGroups[0], courtGroups[0]) < options.minimumMatchQuality) {
        const firstRelease = Math.max(...courtGroups[0].map(release));
        // A small delay is acceptable for a materially better opening game.
        // A game ready now keeps priority over one that still needs players.
        const latestRelease = firstRelease > 0 && Number.isFinite(firstRelease) ? firstRelease + 10_000 : firstRelease;
        let bestScore = options.minimumMatchQuality;
        let better = -1;
        for (const [index, group] of courtGroups.entries()) {
          if (!Number.isFinite(latestRelease) || index === 0 || Math.max(...group.map(release)) > latestRelease) continue;
          const score = scoreTrial(group, group);
          if (score >= bestScore) {
            better = index;
            bestScore = score;
          }
        }
        if (better > 0) courtGroups.unshift(...courtGroups.splice(better, 1));
      }
      selected = courtGroups.flat();
    }
    repeatedCourts.length = 0;
    courtGroups.forEach((group, index) => {
      if (courtGroupHistory.has(groupKey(group))) repeatedCourts.push(index);
      courtGroupHistory.add(groupKey(group));
    });

    const courts: Court[] = [];

    for (let c = 0; c < courtGroups.length; c++) {
      const pairingsToScore = viablePairings(courtGroups[c]!);

      let bestPairing = pairingsToScore[0]!;
      let bestScore = Infinity;
      for (const pairing of pairingsToScore) {
        const [tA, tB] = pairing;
        let score = 0;
        score += (partnerCount[tA[0]]![tA[1]] ?? 0) * 3;
        score += (partnerCount[tB[0]]![tB[1]] ?? 0) * 3;
        if (preferredPairKeys.has(`${Math.min(tA[0], tA[1])}:${Math.max(tA[0], tA[1])}`)) score -= 1000;
        if (preferredPairKeys.has(`${Math.min(tB[0], tB[1])}:${Math.max(tB[0], tB[1])}`)) score -= 1000;
        score += (opponentCount[tA[0]]![tB[0]] ?? 0) + (opponentCount[tA[0]]![tB[1]] ?? 0);
        score += (opponentCount[tA[1]]![tB[0]] ?? 0) + (opponentCount[tA[1]]![tB[1]] ?? 0);
        // Penalise unbalanced gender matchups (MF vs MM, MF vs FF, MM vs FF).
        if (genderType(tA) !== genderType(tB)) score += 15;
        if (options.preferMixedTeams && (genderType(tA) !== 'MF' || genderType(tB) !== 'MF')) score += 30;
        const skillA = (players[tA[0]]!.skill ?? 0.5) + (players[tA[1]]!.skill ?? 0.5);
        const skillB = (players[tB[0]]!.skill ?? 0.5) + (players[tB[1]]!.skill ?? 0.5);
        score += Math.abs(skillA - skillB) * 2;
        // Keep a level-1 and level-5 player from being teammates where another
        // pairing is available. A two-level difference is acceptable; larger
        // gaps are penalized softly so hard availability/format constraints win.
        const teamLevelGap = (team: [number, number]) => Math.max(0, Math.abs((players[team[0]]!.level ?? 3) - (players[team[1]]!.level ?? 3)) - 2) / 2;
        score += (teamLevelGap(tA) + teamLevelGap(tB)) * 12;
        if (options.qualityWeights || options.minimumMatchQuality !== undefined) {
          score = -matchupScore(pairing);
        }
        score += rng() * (options.minimumMatchQuality === undefined ? 1.5 : 0.5);
        if (score < bestScore) {
          bestScore = score;
          bestPairing = pairing;
        }
      }

      record(c, bestPairing, courtGroups[c]!, 'scored', pairingsToScore);
      const [teamA, teamB] = bestPairing;
      courts.push({
        court: c + 1,
        teamA: [players[teamA[0]] as PlayerInGame, players[teamA[1]] as PlayerInGame],
        teamB: [players[teamB[0]] as PlayerInGame, players[teamB[1]] as PlayerInGame],
      });
      if (genderType(teamA) === 'FF' || genderType(teamB) === 'FF') womenDoublesCount++;

      partnerCount[teamA[0]]![teamA[1]] = (partnerCount[teamA[0]]![teamA[1]] ?? 0) + 1;
      partnerCount[teamA[1]]![teamA[0]] = (partnerCount[teamA[1]]![teamA[0]] ?? 0) + 1;
      partnerCount[teamB[0]]![teamB[1]] = (partnerCount[teamB[0]]![teamB[1]] ?? 0) + 1;
      partnerCount[teamB[1]]![teamB[0]] = (partnerCount[teamB[1]]![teamB[0]] ?? 0) + 1;
      for (const a of teamA) {
        for (const b of teamB) {
          opponentCount[a]![b] = (opponentCount[a]![b] ?? 0) + 1;
          opponentCount[b]![a] = (opponentCount[b]![a] ?? 0) + 1;
        }
      }
    }

    const playingSet = new Set(selected);
    for (let i = 0; i < n; i++) {
      const isAvail = available.includes(i);
      if (playingSet.has(i)) {
        gamesPlayed[i] = (gamesPlayed[i] ?? 0) + 1;
        consecutivePlayed[i] = (consecutivePlayed[i] ?? 0) + 1;
        consecutiveRested[i] = 0;
      } else if (isAvail) {
        consecutiveRested[i] = (consecutiveRested[i] ?? 0) + 1;
        consecutivePlayed[i] = 0;
      }
    }

    const sitting = available.filter(i => !playingSet.has(i)).map(i => players[i] as PlayerInGame);
    const playerState: PlayerState[] = players.map((p, i) => ({
      name: p.name,
      gender: p.gender,
      total: gamesPlayed[i]!,
      conPlayed: consecutivePlayed[i]!,
      conRested: consecutiveRested[i]!,
      playing: playingSet.has(i),
      available: available.includes(i),
    }));

    schedule.push({ slot: slot + 1, courts, sitting, playerState, repeatedCourts });
    yield { schedule: [...schedule], gamesPlayed: [...gamesPlayed] };
  }
  options.trace?.finish();
}

// Synchronous wrapper — collects all yields and returns the final result
export function generateSchedule(
  players: Player[],
  totalSlots: number,
  courtsPerSlot: number[],
  startFrom = 0,
  initialState: ScheduleState | null = null,
  forcedFirstSlot: ForcedFirstSlot | null = null,
  options: ScheduleOptions = {},
  rng: () => number = Math.random,
): GeneratorYield | null {
  let result: GeneratorYield | null = null;
  for (result of generateScheduleGen(players, totalSlots, courtsPerSlot, startFrom, initialState, forcedFirstSlot, options, rng));
  return result;
}

// Recomputes per-slot cumulative stats (gamesPlayed/streaks/playerState) from a schedule's
// actual court/sitting assignments, without altering who plays in any slot. Used after a
// manual single-slot edit so the tracker stays accurate without cascading a regeneration
// into later slots.
export function recomputeStats(schedule: SlotResult[], players: Player[]): GeneratorYield {
  const n = players.length;
  const gamesPlayed = new Array<number>(n).fill(0);
  const consecutivePlayed = new Array<number>(n).fill(0);
  const consecutiveRested = new Array<number>(n).fill(0);
  const nameToIdx = new Map(players.map((p, i) => [p.name, i]));

  const newSchedule = schedule.map(slot => {
    const playingIdx = new Set(
      slot.courts.flatMap(c => [...c.teamA, ...c.teamB]).map(p => nameToIdx.get(p.name)).filter(i => i !== undefined),
    );
    const availableIdx = new Set([
      ...playingIdx,
      ...slot.sitting.map(p => nameToIdx.get(p.name)).filter(i => i !== undefined),
    ]);
    for (let i = 0; i < n; i++) {
      if (playingIdx.has(i)) {
        gamesPlayed[i] = (gamesPlayed[i] ?? 0) + 1;
        consecutivePlayed[i] = (consecutivePlayed[i] ?? 0) + 1;
        consecutiveRested[i] = 0;
      } else if (availableIdx.has(i)) {
        consecutiveRested[i] = (consecutiveRested[i] ?? 0) + 1;
        consecutivePlayed[i] = 0;
      }
    }
    const playerState: PlayerState[] = players.map((p, i) => ({
      name: p.name,
      gender: p.gender,
      total: gamesPlayed[i]!,
      conPlayed: consecutivePlayed[i]!,
      conRested: consecutiveRested[i]!,
      playing: playingIdx.has(i),
      available: availableIdx.has(i),
    }));
    return { ...slot, playerState };
  });

  return { schedule: newSchedule, gamesPlayed: [...gamesPlayed] };
}

export function extractState(keptSlots: SlotResult[], players: Player[]): ScheduleState {
  const n = players.length;
  const gamesPlayed = new Array<number>(n).fill(0);
  const consecutivePlayed = new Array<number>(n).fill(0);
  const consecutiveRested = new Array<number>(n).fill(0);
  const partnerCount: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  const opponentCount: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));

  if (keptSlots.length > 0) {
    const lastState = keptSlots[keptSlots.length - 1]!.playerState;
    lastState.forEach(ps => {
      const i = players.findIndex(p => p.name === ps.name);
      if (i >= 0) {
        gamesPlayed[i] = ps.total;
        consecutivePlayed[i] = ps.conPlayed;
        consecutiveRested[i] = ps.conRested;
      }
    });
    keptSlots.forEach(s => {
      s.courts.forEach(court => {
        const tA = court.teamA.map(p => players.findIndex(pl => pl.name === p.name));
        const tB = court.teamB.map(p => players.findIndex(pl => pl.name === p.name));
        if (tA.every(x => x >= 0) && tB.every(x => x >= 0)) {
          partnerCount[tA[0]!]![tA[1]!] = (partnerCount[tA[0]!]![tA[1]!] ?? 0) + 1;
          partnerCount[tA[1]!]![tA[0]!] = (partnerCount[tA[1]!]![tA[0]!] ?? 0) + 1;
          partnerCount[tB[0]!]![tB[1]!] = (partnerCount[tB[0]!]![tB[1]!] ?? 0) + 1;
          partnerCount[tB[1]!]![tB[0]!] = (partnerCount[tB[1]!]![tB[0]!] ?? 0) + 1;
          for (const a of tA) {
            for (const b of tB) {
              opponentCount[a!]![b!] = (opponentCount[a!]![b!] ?? 0) + 1;
              opponentCount[b!]![a!] = (opponentCount[b!]![a!] ?? 0) + 1;
            }
          }
        }
      });
    });
  }

  const courtGroupHistory = new Set<string>();
  keptSlots.forEach(s => {
    s.courts.forEach(court => {
      const g = [...court.teamA, ...court.teamB].map(p => players.findIndex(pl => pl.name === p.name));
      if (g.every(x => x >= 0)) courtGroupHistory.add(groupKey(g as number[]));
    });
  });

  // Bug fix: count womenDoublesCount from kept slots
  let womenDoublesCount = 0;
  keptSlots.forEach(s => {
    s.courts.forEach(court => {
      const isWD = (team: typeof court.teamA) =>
        team[0].gender === 'F' && team[1].gender === 'F';
      if (isWD(court.teamA) || isWD(court.teamB)) womenDoublesCount++;
    });
  });

  return {
    keptSlots,
    gamesPlayed,
    consecutivePlayed,
    consecutiveRested,
    partnerCount,
    opponentCount,
    courtGroupHistory,
    womenDoublesCount,
  };
}
