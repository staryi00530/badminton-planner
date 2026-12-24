import { describe, it, expect } from 'vitest';
import { generateSchedule, generateScheduleGen, extractState, recomputeStats, normalizeUnstartedMixedCourts } from './scheduler.js';
import type { Court, Player, SlotResult } from './types.js';
import { MINIMUM_MATCHUP_QUALITY } from '../utils/gameQuality';
import { matchingWaitingGroups } from './formatGroups';

describe('adjacent-level courts', () => {
  it('avoids a 5/3/3/4 women’s court when the same eight players can play closer games', () => {
    const levels = [5, 3, 3, 4, 4, 5, 3, 3] as const;
    const players = makePlayers(8, 8, 1).map((p, i): Player => ({ ...p, gender: 'F', level: levels[i]! }));
    const ratings = new Map(players.map(p => [p.name, p.level!]));
    for (let seed = 1; seed <= 30; seed++) {
      const plan = generateSchedule(players, 1, [2], 0, null, null, { minimumMatchQuality: 10 }, seededRng(seed))!;
      expect(plan.schedule[0]!.courts).toHaveLength(2);
      for (const court of plan.schedule[0]!.courts) {
        const values = [...court.teamA, ...court.teamB].map(p => ratings.get(p.name)!);
        expect(Math.max(...values) - Math.min(...values)).toBeLessThanOrEqual(1);
      }
    }
  });


  it('keeps most courts within one level over a four-court session with 32 players', () => {
    const players = makePlayers(32, 0).map((player, index): Player => ({
      ...player,
      gender: index % 2 === 0 ? 'M' : 'F',
      level: (2 + Math.floor(index / 8)) as Player['level'],
    }));
    const byName = new Map(players.map(player => [player.name, player.level ?? 3]));
    const plan = generateSchedule(players, 12, Array(12).fill(4), 0, null, null,
      { minimumMatchQuality: 10, courtRestrictions: [[0, 1]] }, seededRng(25))!;
    const courts = plan.schedule.flatMap(slot => slot.courts);
    const adjacent = courts.filter(court => {
      const levels = [...court.teamA, ...court.teamB].map(player => byName.get(player.name)!);
      return Math.max(...levels) - Math.min(...levels) <= 1;
    });
    expect(courts).toHaveLength(48);
    expect(courts.some(court => {
      const names = [...court.teamA, ...court.teamB].map(player => player.name);
      return names.includes(players[0]!.name) && names.includes(players[1]!.name);
    })).toBe(false);
    expect(adjacent.length).toBeGreaterThanOrEqual(40);
    expect(Math.max(...plan.gamesPlayed) - Math.min(...plan.gamesPlayed)).toBeLessThanOrEqual(2);
  });
});

describe('low matchup quality retries', () => {
  it.each([
    { genderPoints: 15, expectedInitial: 3, improves: true },
    { genderPoints: 22, expectedInitial: 10, improves: false },
  ])('tries another lineup at $expectedInitial points only when below the cutoff', ({ genderPoints, expectedInitial, improves }) => {
    const players = makePlayers(8, 0);
    const seed = 25;
    const initial = generateSchedule(players, 1, [2], 0, null, null, {}, seededRng(seed))!;
    const indexes = new Map(players.map((player, i) => [player.name, i]));
    const quartet = [...initial.schedule[0]!.courts[0]!.teamA, ...initial.schedule[0]!.courts[0]!.teamB];
    const state = extractState([], players);
    for (const a of quartet) for (const b of quartet) {
      if (a !== b) state.opponentCount[indexes.get(a.name)!]![indexes.get(b.name)!] = 3;
    }
    const options = { qualityWeights: { gender: genderPoints, levels: 0, partners: 0, opponents: 1 } };
    const baseline = generateSchedule(players, 1, [2], 0, state, null, options, seededRng(seed))!;
    const retried = generateSchedule(players, 1, [2], 0, state, null,
      { ...options, minimumMatchQuality: MINIMUM_MATCHUP_QUALITY }, seededRng(seed))!;
    const worst = (result: typeof baseline) => Math.min(...result.schedule[0]!.courts.map(court =>
      genderPoints - court.teamA.reduce((sum, a) => sum + court.teamB.reduce((total, b) =>
        total + state.opponentCount[indexes.get(a.name)!]![indexes.get(b.name)!]!, 0), 0)));
    expect(worst(baseline)).toBe(expectedInitial);
    if (improves) expect(worst(retried)).toBeGreaterThan(expectedInitial);
    else expect(worst(retried)).toBe(expectedInitial);
    expect(retried.schedule[0]!.courts).toHaveLength(2);
    expect(retried.gamesPlayed).toEqual(baseline.gamesPlayed);
  });
});

describe('hard court restrictions', () => {
  it('finds an available substitute to keep a restricted pair off the same court', () => {
    const players = makePlayers(5, 0);
    const plan = generateSchedule(players, 6, Array(6).fill(1), 0, null, null,
      { courtRestrictions: [[0, 1]] }, seededRng(4))!;
    for (const slot of plan.schedule) {
      expect(slot.courts).toHaveLength(1);
      const names = [...slot.courts[0]!.teamA, ...slot.courts[0]!.teamB].map(player => player.name);
      expect(names.includes(players[0]!.name) && names.includes(players[1]!.name)).toBe(false);
    }
  });

  it('leaves a court empty when its only four eligible players conflict', () => {
    const plan = generateSchedule(makePlayers(4, 0), 1, [1], 0, null, null,
      { courtRestrictions: [[0, 1]] }, seededRng(4))!;
    expect(plan.schedule[0]?.courts).toEqual([]);
    expect(plan.gamesPlayed).toEqual([0, 0, 0, 0]);
  });
});

describe('waiting cohorts', () => {
  it('does not invent waiting credit in a consumed zero-budget gap', () => {
    const players = makePlayers(8);
    const state = extractState([], players);
    state.gamesPlayed.fill(2);
    state.consecutiveRested.fill(1);
    const frames = [...generateScheduleGen(players, 3, [1,0,1], 0, state, null, {consumedSlots:[2]}, seededRng(1))];
    const before = frames[0]!.schedule[0]!.playerState;
    const after = frames[2]!.schedule[2]!.playerState;
    expect(frames[1]!.schedule[1]!.courts).toEqual([]);
    for (const player of after) {
      const previous = before.find(p=>p.name===player.name)!;
      expect(player.conRested).toBe(player.playing ? 0 : previous.conRested + 1);
      expect(player.conPlayed).toBe(player.playing ? previous.conPlayed + 1 : 0);
    }
  });
  it('preserves a forced court and matches formats on automatically added mixed courts', () => {
    const players = makePlayers(8, 2);
    const result = generateSchedule(players, 1, [2], 0, null, { courts: [[2,3,4,5]], targetCourts: 2 }, {}, seededRng(2))!;
    const added = result.schedule[0]!.courts[1]!;
    expect(added.teamA[0].gender).not.toBe(added.teamA[1].gender);
    expect(added.teamB[0].gender).not.toBe(added.teamB[1].gender);
  });
  it('fills an unavoidable odd-gender extra court without incomplete teams', () => {
    const result = generateSchedule(makePlayers(8, 1), 1, [2], 0, null, { courts: [[2,3,4,5]], targetCourts: 2 }, {}, seededRng(2))!;
    expect(result.schedule[0]!.courts.flatMap(c => [...c.teamA, ...c.teamB]).every(Boolean)).toBe(true);
  });
  it('uses retained repeat matrices with configurable matchup weights', () => {
    const players = makePlayers(4);
    const state = extractState([], players);
    const plain = generateSchedule(players, 1, [1], 0, null, null, { qualityWeights: { partners: 100 } }, seededRng(1))!.schedule[0]!.courts[0]!;
    const indices = plain.teamA.map(p => players.findIndex(q => q.name === p.name));
    state.partnerCount[indices[0]!]![indices[1]!] = state.partnerCount[indices[1]!]![indices[0]!] = 100;
    const result = generateSchedule(players, 1, [1], 0, state, null, { qualityWeights: { partners: 100 } }, seededRng(1))!;
    expect([result.schedule[0]!.courts[0]!.teamA, result.schedule[0]!.courts[0]!.teamB].some(team => plain.teamA.every(p => team.some(q => q.name === p.name)))).toBe(false);
  });
  it('uses tunable weights to trade preferred teammates against level balance', () => {
    const players = makePlayers(4).map((p, i) => ({ ...p, level: (i < 2 ? 1 : 5) as 1 | 5 }));
    const balanced = generateSchedule(players, 1, [1], 0, null, null, { preferredPairs: [[0, 1]], qualityWeights: { levels: 100, preferred: 0 } }, seededRng(4))!;
    const preferred = generateSchedule(players, 1, [1], 0, null, null, { preferredPairs: [[0, 1]], qualityWeights: { levels: 0, preferred: 100 } }, seededRng(4))!;
    const together = (court: Court) => [court.teamA, court.teamB].some(team => team.some(p => p.name === 'P1') && team.some(p => p.name === 'P2'));
    expect(together(balanced.schedule[0]!.courts[0]!)).toBe(false);
    expect(together(preferred.schedule[0]!.courts[0]!)).toBe(true);
  });
  it.each([28, 30, 32])('packs fully waiting groups first for %i players', count => {
    for (let seed = 1; seed <= 12; seed++) {
      for (const femaleCount of [0, 2, 7, 8, 14, count]) {
      const { schedule } = generateSchedule(makePlayers(count, femaleCount), 3, [4, 4, 4], 0, null, null, {}, seededRng(seed))!;
      const busy = new Set(schedule[0]!.courts.flatMap(c => [...c.teamA, ...c.teamB].map(p => p.name)));
      const roster = makePlayers(count, femaleCount);
      const ids = roster.map((_, i) => i);
      const waiting = new Set(ids.filter(i => !busy.has(roster[i]!.name)));
      const feasible = matchingWaitingGroups(ids, waiting, i => roster[i]!.gender === 'F', 4)!;
      const ready = feasible.filter(g => g.every(i => waiting.has(i))).length;
      expect(schedule[1]!.courts.slice(0, ready).every(c => [...c.teamA, ...c.teamB].every(p => !busy.has(p.name)))).toBe(true);
      expect(schedule[1]!.courts.every(c => [...c.teamA, ...c.teamB].filter(p => p.gender === 'F').length % 2 === 0)).toBe(true);
      expect(new Set(schedule[1]!.courts.flatMap(c => [...c.teamA, ...c.teamB].map(p => p.name))).size).toBe(16);
      }
    }
  });
});

// ─── Helpers ─────────────────────────────────────────────────────────────────

function makePlayers(count: number, femaleCount = 0, totalSlots = 12): Player[] {
  const players: Player[] = [];
  for (let i = 0; i < count; i++) {
    players.push({
      name: `P${i + 1}`,
      gender: i < femaleCount ? 'F' : 'M',
      availFrom: 0,
      availTo: totalSlots - 1,
    });
  }
  return players;
}

/** Simple LCG for deterministic tests */
function seededRng(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 1664525 + 1013904223) & 0xffffffff;
    return ((s >>> 0) / 0x100000000);
  };
}

function courtsPerSlot(courts: number, totalSlots: number): number[] {
  return new Array(totalSlots).fill(courts);
}

describe('Queued mixed-team normalization', () => {
  it('re-pairs unstarted 2F/2M courts as MF vs MF without changing participants', () => {
    const court: Court = {
      court: 1,
      teamA: [{ name: 'F1', gender: 'F' as const }, { name: 'F2', gender: 'F' as const }],
      teamB: [{ name: 'M1', gender: 'M' as const }, { name: 'M2', gender: 'M' as const }],
    };
    const schedule = [{ slot: 1, courts: [court], sitting: [], playerState: [], repeatedCourts: [] }];
    const normalized = normalizeUnstartedMixedCourts(schedule, new Set());
    const resultCourt = normalized[0]!.courts[0]!;
    expect(resultCourt.teamA.map(player => player.gender)).toEqual(['M', 'F']);
    expect(resultCourt.teamB.map(player => player.gender)).toEqual(['M', 'F']);
    expect([...resultCourt.teamA, ...resultCourt.teamB].map(player => player.name).sort())
      .toEqual(['F1', 'F2', 'M1', 'M2']);
  });

  it('leaves locked games and courts without an even gender split unchanged', () => {
    const court: Court = {
      court: 1,
      teamA: [{ name: 'F1', gender: 'F' as const }, { name: 'F2', gender: 'F' as const }],
      teamB: [{ name: 'M1', gender: 'M' as const }, { name: 'M2', gender: 'M' as const }],
    };
    const schedule = [{ slot: 4, courts: [court], sitting: [], playerState: [], repeatedCourts: [] }];
    const normalized = normalizeUnstartedMixedCourts(schedule, new Set(['4:0']));
    expect(normalized).toBe(schedule);
    expect(normalized[0]!.courts[0]).toBe(court);
  });
});

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('Equal games', () => {
  it('8 players, 1 court, 12 slots — spread ≤ 1 always', () => {
    // With 8 players and 1 court (4 play, 4 rest per slot), the greedy algorithm
    // reliably achieves ±1 spread because the rest pool always has 4 players.
    for (let seed = 1; seed <= 20; seed++) {
      const players = makePlayers(8, 0, 12);
      const rng = seededRng(seed);
      const result = generateSchedule(players, 12, courtsPerSlot(1, 12), 0, null, null, {}, rng);
      expect(result).not.toBeNull();
      const gp = result!.gamesPlayed;
      const spread = Math.max(...gp) - Math.min(...gp);
      expect(spread, `Spread > 1 for seed ${seed}`).toBeLessThanOrEqual(1);
    }
  });

  it('10 players, 2 courts, 12 slots — spread ≤ 5', () => {
    // With 10 players and 2 courts (8 play, 2 rest per slot), mustPlay/mustRest
    // hard constraints conflict with rate-based fairness — a rested player must
    // play regardless of their higher game count, causing realistic spread of 3-4.
    // This is a known greedy-algorithm trade-off documented in the original code.
    // We test that the spread is bounded (not unbounded) at ≤5.
    for (let seed = 1; seed <= 20; seed++) {
      const players = makePlayers(10, 0, 12);
      const rng = seededRng(seed);
      const result = generateSchedule(players, 12, courtsPerSlot(2, 12), 0, null, null, {}, rng);
      expect(result).not.toBeNull();
      const gp = result!.gamesPlayed;
      const spread = Math.max(...gp) - Math.min(...gp);
      expect(spread, `Spread > 5 for seed ${seed}`).toBeLessThanOrEqual(5);
    }
  });

  it('12 players, 2 courts, 12 slots — spread ≤ 3', () => {
    // With 12 players (4 sitting per slot), resting/playing pressure is more
    // evenly distributed, giving typical spread 0-1 and at worst 2.
    for (let seed = 1; seed <= 20; seed++) {
      const players = makePlayers(12, 0, 12);
      const rng = seededRng(seed);
      const result = generateSchedule(players, 12, courtsPerSlot(2, 12), 0, null, null, {}, rng);
      expect(result).not.toBeNull();
      const gp = result!.gamesPlayed;
      const spread = Math.max(...gp) - Math.min(...gp);
      expect(spread, `Spread > 3 for seed ${seed}`).toBeLessThanOrEqual(3);
    }
  });
});

describe('Preferred pairings', () => {
  it('favors a preferred pair as teammates when the court can accommodate it', () => {
    const players = makePlayers(4, 0, 1);
    const result = generateSchedule(players, 1, [1], 0, null, null, { preferredPairs: [[0, 1]] }, seededRng(7));
    expect(result).not.toBeNull();
    const court = result!.schedule[0]!.courts[0]!;
    const teams = [court.teamA.map(player => player.name), court.teamB.map(player => player.name)];
    expect(teams.some(team => team.includes('P1') && team.includes('P2'))).toBe(true);
  });

  it('co-locates a preferred pair on a multi-court slot when the roster permits it', () => {
    const players = makePlayers(8, 0, 1);
    const result = generateSchedule(players, 1, [2], 0, null, null, { preferredPairs: [[0, 4]] }, seededRng(3));
    expect(result).not.toBeNull();
    const courts = result!.schedule[0]!.courts;
    expect(courts.some(court => [...court.teamA, ...court.teamB].some(a => a.name === 'P1') && [...court.teamA, ...court.teamB].some(b => b.name === 'P5'))).toBe(true);
  });

  it('keeps a preferred pair together through later court-level balancing', () => {
    for (let seed = 1; seed <= 100; seed++) {
      const players = makePlayers(8, 4, 1).map((player, index) => ({
        ...player,
        name: index === 0 ? 'Yiwei (F)' : index === 4 ? 'Siya' : player.name,
        level: ((index * seed + Math.floor(seed / 2)) % 3 + 1) as 1 | 2 | 3,
      }));
      const result = generateSchedule(players, 1, [2], 0, null, null, { preferredPairs: [[0, 4]] }, seededRng(seed));
      const courts = result!.schedule[0]!.courts;
      expect(courts.some(court => [court.teamA, court.teamB].some(team => team.some(player => player.name === 'Yiwei (F)') && team.some(player => player.name === 'Siya'))), `seed ${seed}`).toBe(true);
    }
  });

  it('keeps overlapping preferred pairs co-located without breaking even female counts', () => {
    for (let seed = 1; seed <= 100; seed++) {
      const players = makePlayers(8, 4, 1);
      const result = generateSchedule(players, 1, [2], 0, null, null, {
        preferredPairs: [[0, 4], [0, 5]],
      }, seededRng(seed));

      expect(result).not.toBeNull();
      const courts = result!.schedule[0]!.courts;
      for (const court of courts) {
        const femaleCount = [...court.teamA, ...court.teamB].filter(player => player.gender === 'F').length;
        expect(femaleCount % 2, `seed ${seed}`).toBe(0);
      }
      expect(courts.some(court => {
        const lineup = [...court.teamA, ...court.teamB];
        return lineup.includes(players[0]!) && lineup.includes(players[4]!) && lineup.includes(players[5]!);
      }), `seed ${seed}`).toBe(true);
    }
  });
});

describe('Level balancing', () => {
  it('avoids putting level-1 and level-5 players on the same team when possible', () => {
    const players = makePlayers(4).map((player, index) => ({
      ...player,
      level: (index < 2 ? 1 : 5) as 1 | 5,
    }));
    for (let seed = 1; seed <= 10; seed++) {
      const result = generateSchedule(players, 1, [1], 0, null, null, {}, seededRng(seed));
      expect(result).not.toBeNull();
      const court = result!.schedule[0]!.courts[0]!;
      for (const team of [court.teamA, court.teamB]) {
        const levels = team.map(player => players.find(p => p.name === player.name)!.level!);
        expect(Math.max(...levels) - Math.min(...levels)).toBeLessThanOrEqual(2);
      }
    }
  });

  it('separates level-1 and level-5 players onto different courts when possible', () => {
    const players = makePlayers(8).map((player, index) => ({
      ...player,
      level: (index < 4 ? 1 : 5) as 1 | 5,
    }));
    for (let seed = 1; seed <= 10; seed++) {
      const result = generateSchedule(players, 1, [2], 0, null, null, {}, seededRng(seed));
      expect(result).not.toBeNull();
      for (const court of result!.schedule[0]!.courts) {
        const levels = [...court.teamA, ...court.teamB].map(player => players.find(p => p.name === player.name)!.level!);
        expect(Math.max(...levels) - Math.min(...levels)).toBeLessThanOrEqual(2);
      }
    }
  });
});

describe('Availability windows respected', () => {
  it('player with availTo: 4 never appears after slot 5 (0-indexed slot 4)', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const players = makePlayers(8, 0, 12);
      // Player 0 only available for slots 0-4 (slots 1-5 in 1-based)
      players[0]!.availTo = 4;
      const rng = seededRng(seed);
      const result = generateSchedule(players, 12, courtsPerSlot(1, 12), 0, null, null, {}, rng);
      expect(result).not.toBeNull();
      const schedule = result!.schedule;
      for (const slotResult of schedule) {
        if (slotResult.slot > 5) {
          // Player P1 should not be playing or sitting (not available)
          const allPlayers = [
            ...slotResult.courts.flatMap(c => [...c.teamA, ...c.teamB]),
            ...slotResult.sitting,
          ];
          const p1InSlot = allPlayers.some(p => p.name === 'P1');
          expect(p1InSlot, `P1 should not appear in slot ${slotResult.slot} (seed ${seed})`).toBe(false);
        }
      }
    }
  });

  it('player with availFrom: 4 never appears before slot 5 (0-indexed slot 4)', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const players = makePlayers(8, 0, 12);
      // Player 0 only available from slot 4 onwards (slot 5 in 1-based)
      players[0]!.availFrom = 4;
      const rng = seededRng(seed);
      const result = generateSchedule(players, 12, courtsPerSlot(1, 12), 0, null, null, {}, rng);
      expect(result).not.toBeNull();
      const schedule = result!.schedule;
      for (const slotResult of schedule) {
        if (slotResult.slot < 5) {
          const allPlayers = [
            ...slotResult.courts.flatMap(c => [...c.teamA, ...c.teamB]),
            ...slotResult.sitting,
          ];
          const p1InSlot = allPlayers.some(p => p.name === 'P1');
          expect(p1InSlot, `P1 should not appear in slot ${slotResult.slot} (seed ${seed})`).toBe(false);
        }
      }
    }
  });
});

describe('Courts always fully filled', () => {
  it('12 players, 2 courts — every slot has exactly 2 courts', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const players = makePlayers(12, 0, 12);
      const rng = seededRng(seed);
      const result = generateSchedule(players, 12, courtsPerSlot(2, 12), 0, null, null, {}, rng);
      expect(result).not.toBeNull();
      for (const slotResult of result!.schedule) {
        expect(slotResult.courts.length, `Slot ${slotResult.slot} should have 2 courts (seed ${seed})`).toBe(2);
      }
    }
  });
});

describe('Every court has exactly 4 players (2+2)', () => {
  it('8 players, 1 court', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const players = makePlayers(8, 0, 12);
      const rng = seededRng(seed);
      const result = generateSchedule(players, 12, courtsPerSlot(1, 12), 0, null, null, {}, rng);
      expect(result).not.toBeNull();
      for (const slotResult of result!.schedule) {
        for (const court of slotResult.courts) {
          expect(court.teamA.length).toBe(2);
          expect(court.teamB.length).toBe(2);
        }
      }
    }
  });

  it('10 players, 2 courts', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const players = makePlayers(10, 0, 12);
      const rng = seededRng(seed);
      const result = generateSchedule(players, 12, courtsPerSlot(2, 12), 0, null, null, {}, rng);
      expect(result).not.toBeNull();
      for (const slotResult of result!.schedule) {
        for (const court of slotResult.courts) {
          expect(court.teamA.length).toBe(2);
          expect(court.teamB.length).toBe(2);
        }
      }
    }
  });
});

describe('No player rests more than 2 consecutive slots when pool allows', () => {
  it('8 players, 1 court: sitter pool is always 4 — no consecutive rested > 2', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const players = makePlayers(8, 0, 12);
      const rng = seededRng(seed);
      const result = generateSchedule(players, 12, courtsPerSlot(1, 12), 0, null, null, {}, rng);
      expect(result).not.toBeNull();
      const lastSlot = result!.schedule[result!.schedule.length - 1]!;
      for (const ps of lastSlot.playerState) {
        expect(ps.conRested, `${ps.name} has conRested > 2 (seed ${seed})`).toBeLessThanOrEqual(2);
      }
    }
  });
});

describe('Gender balance — even female count per court', () => {
  it('uses a must-rest player as a parity swap when the available court pool otherwise forces 3:1', () => {
    const players = makePlayers(21, 10, 2);
    for (const player of players) player.availFrom = 1;
    for (const player of [...players.slice(0, 5), ...players.slice(10, 14)]) player.availFrom = 0;
    const initialState = {
      keptSlots: [],
      gamesPlayed: new Array(players.length).fill(0),
      consecutivePlayed: new Array(players.length).fill(0),
      consecutiveRested: new Array(players.length).fill(0),
      partnerCount: Array.from({ length: players.length }, () => new Array(players.length).fill(0)),
      opponentCount: Array.from({ length: players.length }, () => new Array(players.length).fill(0)),
      courtGroupHistory: new Set<string>(),
      womenDoublesCount: 0,
    };
    initialState.consecutivePlayed[10] = 2;

    const result = generateSchedule(players, 1, [2], 0, initialState, null, {}, seededRng(3));

    expect(result).not.toBeNull();
    expect(result!.schedule[0]!.courts).toHaveLength(2);
    for (const court of result!.schedule[0]!.courts) {
      const femaleCount = [...court.teamA, ...court.teamB].filter(player => player.gender === 'F').length;
      expect(femaleCount % 2, `Court ${court.court} has ${femaleCount}F`).toBe(0);
    }
  });

  it('balances newly generated courts while preserving a forced live court', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const players = makePlayers(21, 10, 1);
      const forcedCourt = [0, 1, 2, 10];
      const result = generateSchedule(players, 1, [3], 0, null, { courts: [forcedCourt], targetCourts: 3 }, {}, seededRng(seed));

      expect(result).not.toBeNull();
      const courts = result!.schedule[0]!.courts;
      expect(courts).toHaveLength(3);
      expect([...courts[0]!.teamA, ...courts[0]!.teamB].map(player => player.name)).toEqual(forcedCourt.map(index => players[index]!.name));
      for (const court of courts.slice(1)) {
        const femaleCount = [...court.teamA, ...court.teamB].filter(player => player.gender === 'F').length;
        expect(femaleCount % 2, `Seed ${seed}, added court ${court.court} has ${femaleCount}F`).toBe(0);
      }
    }
  });

  it('keeps generated courts even-gendered across a 10F/11M roster and three courts', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const players = makePlayers(21, 10, 12);
      const result = generateSchedule(players, 12, courtsPerSlot(3, 12), 0, null, null, {}, seededRng(seed));

      expect(result).not.toBeNull();
      for (const slotResult of result!.schedule) {
        for (const court of slotResult.courts) {
          const femaleCount = [...court.teamA, ...court.teamB].filter(player => player.gender === 'F').length;
          expect(femaleCount % 2, `Seed ${seed}, slot ${slotResult.slot}, court ${court.court} has ${femaleCount}F`).toBe(0);
        }
      }
    }
  });

  it('keeps two-female rosters from splitting into two 1F+3M courts when 2F+2M and 4M courts are possible', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const players = makePlayers(8, 2, 1);
      const result = generateSchedule(players, 1, [2], 0, null, null, {}, seededRng(seed));

      expect(result).not.toBeNull();
      for (const court of result!.schedule[0]!.courts) {
        const femaleCount = [...court.teamA, ...court.teamB].filter(player => player.gender === 'F').length;
        expect(femaleCount % 2, `Seed ${seed}, court ${court.court} has an odd female count (${femaleCount})`).toBe(0);
      }
    }
  });

  it('honors mixed-team preference by pairing one female player on each side', () => {
    const players = makePlayers(4, 2, 1);
    const result = generateSchedule(players, 1, [1], 0, null, null, {}, seededRng(9));

    expect(result).not.toBeNull();
    const court = result!.schedule[0]!.courts[0]!;
    for (const team of [court.teamA, court.teamB]) {
      expect(team.filter(player => player.gender === 'F')).toHaveLength(1);
    }
  });

  it('8 players with 4 females, 1 court: each court has 0, 2, or 4 females', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const players = makePlayers(8, 4, 12);
      const rng = seededRng(seed);
      const result = generateSchedule(players, 12, courtsPerSlot(1, 12), 0, null, null, {}, rng);
      expect(result).not.toBeNull();
      for (const slotResult of result!.schedule) {
        for (const court of slotResult.courts) {
          const allOnCourt = [...court.teamA, ...court.teamB];
          const fCount = allOnCourt.filter(p => p.gender === 'F').length;
          expect(fCount % 2, `Odd F count on court in slot ${slotResult.slot} (seed ${seed})`).toBe(0);
        }
      }
    }
  });

  it('12 players with 6 females, 2 courts: females spread evenly across courts', () => {
    // The algorithm now distributes females evenly: 2F+2M per court when ≥2F per
    // court available, else 1F+3M. A court may have an odd F count (1) when the
    // selected pool has fewer than 2F per court, but females must never be packed
    // all on one court while the other gets none.
    for (let seed = 1; seed <= 20; seed++) {
      const players = makePlayers(12, 6, 12);
      const rng = seededRng(seed);
      const result = generateSchedule(players, 12, courtsPerSlot(2, 12), 0, null, null, {}, rng);
      expect(result).not.toBeNull();
      for (const slotResult of result!.schedule) {
        if (slotResult.courts.length < 2) continue;
        const fCounts = slotResult.courts.map(c => [...c.teamA, ...c.teamB].filter(p => p.gender === 'F').length);
        // WD mode deliberately puts 4F on one court — skip those slots.
        if (Math.max(...fCounts) === 4) continue;
        const maxDiff = Math.max(...fCounts) - Math.min(...fCounts);
        // Allow ≤2 diff; repeat-repair swaps can occasionally shift by 1 extra.
        // The main check is that females aren't all packed on one court (3+ diff).
        expect(maxDiff, `Seed ${seed} slot ${slotResult.slot}: females unevenly distributed ${fCounts}`).toBeLessThanOrEqual(2);
      }
    }
  });
});

describe('extractState roundtrip', () => {
  it('generate 12 slots, keep first 6, regenerate slots 7-12: final spread ≤ 1', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const players = makePlayers(8, 0, 12);
      const rng1 = seededRng(seed);
      const fullResult = generateSchedule(players, 12, courtsPerSlot(1, 12), 0, null, null, {}, rng1);
      expect(fullResult).not.toBeNull();

      // Keep first 6 slots
      const keptSlots = fullResult!.schedule.slice(0, 6);
      const state = extractState(keptSlots, players);

      // Regenerate from slot 6 (0-indexed) = slot 7 onwards (1-based)
      const rng2 = seededRng(seed + 100);
      const regenResult = generateSchedule(
        players,
        12,
        courtsPerSlot(1, 12),
        6, // startFrom slot index 6
        state,
        null,
        {},
        rng2,
      );
      expect(regenResult).not.toBeNull();
      const gp = regenResult!.gamesPlayed;
      const spread = Math.max(...gp) - Math.min(...gp);
      expect(spread, `Spread > 1 for seed ${seed}`).toBeLessThanOrEqual(1);
    }
  });

  it('kept slots are identical before and after regeneration (slots 0-5 unchanged)', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const players = makePlayers(8, 0, 12);
      const rng1 = seededRng(seed);
      const fullResult = generateSchedule(players, 12, courtsPerSlot(1, 12), 0, null, null, {}, rng1);
      expect(fullResult).not.toBeNull();

      const originalSlots = fullResult!.schedule.slice(0, 6);
      const state = extractState(originalSlots, players);

      const rng2 = seededRng(seed + 100);
      const regenResult = generateSchedule(
        players,
        12,
        courtsPerSlot(1, 12),
        6,
        state,
        null,
        {},
        rng2,
      );
      expect(regenResult).not.toBeNull();

      // The first 6 slots in the regen result should match original
      const regenSlots = regenResult!.schedule.slice(0, 6);
      for (let i = 0; i < 6; i++) {
        expect(regenSlots[i]!.slot).toBe(originalSlots[i]!.slot);
        expect(regenSlots[i]!.courts.length).toBe(originalSlots[i]!.courts.length);
        for (let c = 0; c < originalSlots[i]!.courts.length; c++) {
          const origCourt = originalSlots[i]!.courts[c]!;
          const regenCourt = regenSlots[i]!.courts[c]!;
          expect(regenCourt.teamA.map(p => p.name)).toEqual(origCourt.teamA.map(p => p.name));
          expect(regenCourt.teamB.map(p => p.name)).toEqual(origCourt.teamB.map(p => p.name));
        }
      }
    }
  });
});

describe('womenDoublesCount restored across regen (bug fix)', () => {
  it('12 players with 8 females, 2 courts, 12 slots: WD count not reset on regen', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const players = makePlayers(12, 8, 12);
      const rng1 = seededRng(seed);
      const fullResult = generateSchedule(players, 12, courtsPerSlot(2, 12), 0, null, null, {}, rng1);
      expect(fullResult).not.toBeNull();

      // Count WD courts in first 6 slots
      const firstHalf = fullResult!.schedule.slice(0, 6);
      let wdInFirstHalf = 0;
      for (const s of firstHalf) {
        for (const court of s.courts) {
          const isWDTeam = (team: typeof court.teamA) =>
            team[0].gender === 'F' && team[1].gender === 'F';
          if (isWDTeam(court.teamA) || isWDTeam(court.teamB)) wdInFirstHalf++;
        }
      }

      // extractState should correctly restore womenDoublesCount
      const state = extractState(firstHalf, players);
      expect(state.womenDoublesCount).toBe(wdInFirstHalf);

      // Regenerate second half
      const rng2 = seededRng(seed + 100);
      const regenResult = generateSchedule(
        players,
        12,
        courtsPerSlot(2, 12),
        6,
        state,
        null,
        {},
        rng2,
      );
      expect(regenResult).not.toBeNull();

      // Verify the regenerated schedule is complete (12 slots)
      expect(regenResult!.schedule.length).toBe(12);

      // Gender parity can occasionally override a consecutive-rest preference
      // when one extra player must be drafted to avoid a 3:1 court.
      const gp = regenResult!.gamesPlayed;
      const spread = Math.max(...gp) - Math.min(...gp);
      expect(spread).toBeLessThanOrEqual(3);
    }
  });
});

describe('Group repeat detection', () => {
  it('12 players, 2 courts: same 4-player group should not repeat on consecutive slots (majority of runs)', () => {
    let repeatCount = 0;
    const totalRuns = 20;

    for (let seed = 1; seed <= totalRuns; seed++) {
      const players = makePlayers(12, 0, 12);
      const rng = seededRng(seed);
      const result = generateSchedule(players, 12, courtsPerSlot(2, 12), 0, null, null, {}, rng);
      expect(result).not.toBeNull();
      const schedule = result!.schedule;

      let hadRepeat = false;
      for (let i = 1; i < schedule.length; i++) {
        const prevSlot = schedule[i - 1]!;
        const currSlot = schedule[i]!;
        for (const currCourt of currSlot.courts) {
          const currGroup = [...currCourt.teamA, ...currCourt.teamB].map(p => p.name).sort().join(',');
          for (const prevCourt of prevSlot.courts) {
            const prevGroup = [...prevCourt.teamA, ...prevCourt.teamB].map(p => p.name).sort().join(',');
            if (currGroup === prevGroup) {
              hadRepeat = true;
            }
          }
        }
      }
      if (hadRepeat) repeatCount++;
    }

    // The group-repeat prevention should eliminate repeats in the vast majority of runs
    // Allow at most 5 out of 20 runs to have a repeat (could still happen if no fix is possible)
    expect(repeatCount, `Too many runs had consecutive group repeats: ${repeatCount}/${totalRuns}`).toBeLessThanOrEqual(5);
  });
});

describe('slotResult repeatedCourts field', () => {
  it('zero-courts slot (courtsPerSlot=0 override) has repeatedCourts: []', () => {
    // Pass courtsPerSlot=[0] to force a slot with 0 courts even though players are
    // available. This exercises the early-return path that previously lacked
    // the repeatedCourts field.
    const players: Player[] = [
      { name: 'A', gender: 'M', availFrom: 0, availTo: 0 },
      { name: 'B', gender: 'M', availFrom: 0, availTo: 0 },
      { name: 'C', gender: 'M', availFrom: 0, availTo: 0 },
      { name: 'D', gender: 'M', availFrom: 0, availTo: 0 },
    ];
    // 4 players available but courtsPerSlot=0 forces 0 courts
    const result = generateSchedule(players, 1, [0], 0, null, null, {}, seededRng(1));
    expect(result).not.toBeNull();
    expect(result!.schedule[0]!.courts).toHaveLength(0);
    expect(result!.schedule[0]!.repeatedCourts).toEqual([]);
  });
});

describe('Forced court count from a mid-session slot onward (per-slot "add court" feature)', () => {
  // Mirrors what the UI's court stepper does: keep the already-played slots, then
  // regenerate from a target slot with a courtsPerSlot array whose tail is forced
  // to a new constant value — see runRegenerateFromSlotWithCourts in BadmintonPlanner.tsx.
  function regenerateFromWithForcedCourts(players: Player[], totalSlots: number, baseCourts: number, targetFromSlot: number, forcedCourts: number, seed: number) {
    const rng1 = seededRng(seed);
    const original = generateSchedule(players, totalSlots, courtsPerSlot(baseCourts, totalSlots), 0, null, null, {}, rng1);
    expect(original).not.toBeNull();

    const keptSlots = original!.schedule.slice(0, targetFromSlot - 1);
    const state = extractState(keptSlots, players);
    const courtsArr = courtsPerSlot(baseCourts, totalSlots);
    for (let i = targetFromSlot - 1; i < totalSlots; i++) courtsArr[i] = forcedCourts;

    const rng2 = seededRng(seed + 100);
    const regen = generateSchedule(players, totalSlots, courtsArr, targetFromSlot - 1, state, null, {}, rng2);
    expect(regen).not.toBeNull();
    return { original: original!, regen: regen! };
  }

  it('adding a court from slot 6 onward: slots 1-5 unchanged, slots 6-12 get the extra court', () => {
    for (let seed = 1; seed <= 10; seed++) {
      const players = makePlayers(16, 0, 12); // enough players to fill up to 4 courts
      const { original, regen } = regenerateFromWithForcedCourts(players, 12, 1, 6, 2, seed);

      for (let i = 0; i < 5; i++) {
        expect(regen.schedule[i]!.courts.length, `seed ${seed} slot ${i + 1} should be untouched`).toBe(original.schedule[i]!.courts.length);
      }
      for (let i = 5; i < 12; i++) {
        expect(regen.schedule[i]!.courts.length, `seed ${seed} slot ${i + 1} should have 2 courts`).toBe(2);
      }
    }
  });

  it('removing a court from slot 6 onward: later slots drop back down', () => {
    for (let seed = 1; seed <= 10; seed++) {
      const players = makePlayers(16, 0, 12);
      const { original, regen } = regenerateFromWithForcedCourts(players, 12, 2, 6, 1, seed);

      for (let i = 0; i < 5; i++) {
        expect(regen.schedule[i]!.courts.length, `seed ${seed} slot ${i + 1} should be untouched`).toBe(original.schedule[i]!.courts.length);
      }
      for (let i = 5; i < 12; i++) {
        expect(regen.schedule[i]!.courts.length, `seed ${seed} slot ${i + 1} should have 1 court`).toBe(1);
      }
    }
  });

  it('forcing 4 courts with only 12 players gracefully clamps to 3 courts instead of crashing', () => {
    // Regression for raising the "Re-generate from slot" cap from 3C to 4C: requesting
    // more courts than the player pool supports must degrade gracefully, not error.
    const players = makePlayers(12, 0, 12);
    const { regen } = regenerateFromWithForcedCourts(players, 12, 1, 6, 4, 1);
    for (let i = 5; i < 12; i++) {
      expect(regen.schedule[i]!.courts.length).toBeLessThanOrEqual(3);
      expect(regen.schedule[i]!.courts.length).toBeGreaterThan(0);
    }
  });

  it('forcing 4 courts with 16 players actually uses all 4', () => {
    const players = makePlayers(16, 0, 8);
    const { regen } = regenerateFromWithForcedCourts(players, 8, 1, 3, 4, 1);
    for (let i = 2; i < 8; i++) {
      expect(regen.schedule[i]!.courts.length).toBe(4);
      for (const court of regen.schedule[i]!.courts) {
        expect(court.teamA.length).toBe(2);
        expect(court.teamB.length).toBe(2);
      }
    }
  });

  it('forcing 5 courts with 20 players actually uses all 5', () => {
    const players = makePlayers(20, 0, 8);
    const { regen } = regenerateFromWithForcedCourts(players, 8, 1, 3, 5, 1);
    for (let i = 2; i < 8; i++) {
      expect(regen.schedule[i]!.courts.length).toBe(5);
      expect(regen.schedule[i]!.courts.every(court => court.teamA.length === 2 && court.teamB.length === 2)).toBe(true);
    }
  });
});

describe('recomputeStats — single-slot edit without cascading', () => {
  it('leaves untouched slots identical and recomputes stats only from real assignments', () => {
    const players = makePlayers(9, 4, 6);
    const result = generateSchedule(players, 6, courtsPerSlot(2, 6), 0, null, null, {}, seededRng(42));
    expect(result).not.toBeNull();
    const original = result!.schedule;

    // Manually swap two players between court and sitting in slot 1, leaving all other slots untouched.
    const slot0 = original[0]!;
    const sittingName = slot0.sitting[0]!.name;
    const swappedOutName = slot0.courts[0]!.teamA[0].name;
    const sittingPlayer = players.find(p => p.name === sittingName)!;
    const swappedOutPlayer = players.find(p => p.name === swappedOutName)!;

    const editedSchedule: SlotResult[] = original.map((slot, i) => {
      if (i !== 0) return slot;
      const newCourts = slot.courts.map((c, ci) =>
        ci === 0
          ? { ...c, teamA: [{ name: sittingPlayer.name, gender: sittingPlayer.gender }, c.teamA[1]] as [any, any] }
          : c
      );
      const newSitting = slot.sitting.map(p => (p.name === sittingName ? { name: swappedOutPlayer.name, gender: swappedOutPlayer.gender } : p));
      return { ...slot, courts: newCourts, sitting: newSitting };
    });

    const { schedule: recomputed, gamesPlayed } = recomputeStats(editedSchedule, players);

    // Slots after the edited one keep their exact court/sitting assignments.
    for (let i = 1; i < original.length; i++) {
      expect(recomputed[i]!.courts).toEqual(original[i]!.courts);
      expect(recomputed[i]!.sitting).toEqual(original[i]!.sitting);
    }

    // Final tally reflects the swap: the swapped-in player gained a game, the swapped-out player lost one,
    // relative to the original schedule's final gamesPlayed.
    const idxIn = players.findIndex(p => p.name === sittingName);
    const idxOut = players.findIndex(p => p.name === swappedOutName);
    expect(gamesPlayed[idxIn]).toBe(result!.gamesPlayed[idxIn]! + 1);
    expect(gamesPlayed[idxOut]).toBe(result!.gamesPlayed[idxOut]! - 1);
  });
});

describe('quarantine', () => {
  it('never selects quarantined players even when courts cannot be filled', () => {
    const players = makePlayers(8, 0, 4).map((p, i) => ({ ...p, quarantined: i < 5 }));
    const plan = generateSchedule(players, 4, [2, 2, 2, 2])!;
    expect(plan.schedule.every(s => s.courts.length === 0)).toBe(true);
    expect(plan.schedule.every(s => s.playerState.slice(0, 5).every(p => !p.available))).toBe(true);
  });
});

it('breaks up consecutive quartets and trios across two courts even with no sitters', () => {
  for (let seed = 1; seed <= 12; seed++) {
    const plan = generateSchedule(makePlayers(8), 2, [2, 2], 0, null, null, {}, seededRng(seed))!;
    const names = (c: Court) => [...c.teamA, ...c.teamB].map(p => p.name);
    for (const first of plan.schedule[0]!.courts) for (const second of plan.schedule[1]!.courts) {
      expect(names(first).filter(name => names(second).includes(name))).toHaveLength(2);
    }
  }
});

it('uses sitters to vary an unstarted women’s quartet beside a fixed men’s court', () => {
  const players = makePlayers(10, 6);
  const first = generateSchedule(players, 1, [2], 0, null, { courts: [[6,7,8,9], [0,1,2,3]] })!;
  const state = { ...extractState([], players), keptSlots: first.schedule };
  const plan = generateSchedule(players, 2, [2,2], 1, state, { courts: [[6,7,8,9]], targetCourts: 2 }, {}, () => 0.999)!;
  const second = plan.schedule[1]!.courts[1]!;
  const names = [...second.teamA, ...second.teamB].map(p => p.name);
  expect(names).toContain(players[4]!.name);
  expect(names).toContain(players[5]!.name);
});

it('splits comparable players after two shared courts, even when they switched sides', () => {
  const players = makePlayers(8);
  const indexes = new Map(players.map((p, i) => [p.name, i]));
  const first = generateSchedule(players, 1, [2], 0, null, null, {}, seededRng(8))!;
  const pair = first.schedule[0]!.courts[0]!.teamA.map(p => indexes.get(p.name)!);
  const state = extractState([], players);
  const other = first.schedule[0]!.courts[1]!.teamA.map(p => indexes.get(p.name)!);
  state.courtGroupHistory.add([...pair, ...other].sort().join(','));
  for (const a of pair) for (const b of pair) if (a !== b) {
    state.partnerCount[a]![b] = 1;
    state.opponentCount[a]![b] = 1;
  }
  const next = generateSchedule(players, 1, [2], 0, state, null, {}, seededRng(8))!;
  for (const court of next.schedule[0]!.courts) {
    expect([...court.teamA, ...court.teamB].filter(p => pair.includes(indexes.get(p.name)!))).toHaveLength(1);
  }
});

it('consolidates free players on the first unlocked court and respects locked lineups', () => {
  const players = makePlayers(16, 8);
  for (let seed = 1; seed <= 20; seed++) {
    const result = generateSchedule(players, 1, [3], 0, null, {
      courts: [[0, 1, 2, 3]], targetCourts: 3, busyPlayers: [4, 5, 6, 7, 8, 9, 10, 11],
    }, { courtRestrictions: [[4, 5]] }, seededRng(seed))!;
    const groups = result.schedule[0]!.courts.map(c => [...c.teamA, ...c.teamB].map(p => p.name));
    expect(groups[0]).toEqual(['P1', 'P2', 'P3', 'P4']);
    expect(groups[1]!.slice().sort()).toEqual(['P13', 'P14', 'P15', 'P16']);
    expect(new Set(groups.flat()).size).toBe(12);
    expect(groups.every(g => !g.includes('P5') || !g.includes('P6'))).toBe(true);
  }
});
