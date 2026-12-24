// @vitest-environment jsdom
import { useState, type ComponentProps } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Court, Player, SlotResult } from '../algorithm/types';
import LiveSessionBoard from './LiveSessionBoard';
import { useLiveQueue } from '../hooks/useLiveQueue';
import type { PlannerResult, RuntimePatch, QueueRuntimeState } from '../types';
import type { GameRef } from '../utils/liveQueue';
import { migratePlayedGames } from '../utils/playedHistory';

const players: Player[] = Array.from({ length: 24 }, (_, i) => ({ name: `P${i + 1}`, gender: 'M', availFrom: 0, availTo: 10 }));
const court = (number: number, names: number[]): Court => ({
  court: number,
  teamA: [players[names[0]! - 1]!, players[names[1]! - 1]!],
  teamB: [players[names[2]! - 1]!, players[names[3]! - 1]!],
});
const slot = (number: number, courts: Court[]): SlotResult => ({ slot: number, courts, sitting: [], repeatedCourts: [], playerState: [] });
const schedule = [
  slot(1, Array.from({ length: 5 }, (_, ci) => court(ci + 1, [1, 2, 3, 4].map(n => n + ci * 4)))),
  slot(2, [court(1, [5, 21, 22, 23]), court(2, [1, 2, 3, 4])]),
  slot(3, [court(1, [21, 22, 23, 24])]),
];

function props(overrides: Partial<ComponentProps<typeof LiveSessionBoard>> = {}): ComponentProps<typeof LiveSessionBoard> {
  return {
    result: { schedule, gamesPlayed: players.map(() => 1) }, players, scores: {},
    editingSlot: null, editLayout: null, isAdmin: false, scheduleRef: { current: null },
    minGames: 1, maxGames: 1, slotTime: n => `t${n}`, startSlotEdit: vi.fn(),
    applySlotEdit: vi.fn(), applySlotEditOnly: vi.fn(), cancelSlotEdit: vi.fn(),
    assignToPosition: vi.fn(), updateScore: vi.fn(), onToggleLive: vi.fn(),
    liveGames: [], completedGames: [], fromSlot: 1, liveCapacity: 5, ...overrides,
  };
}

function lane(n: number) { return screen.getByRole('region', { name: `Court ${n}` }); }
function guidance() { return within(screen.getByRole('region', { name: 'What happens now?' })); }

function InteractiveBoard({ result, completedGames }: { result: PlannerResult; completedGames: GameRef[] }) {
  const [state, setState] = useState<QueueRuntimeState & { result: PlannerResult; completedGames: GameRef[]; liveGames: GameRef[]; fromSlot: number }>({ result, completedGames, liveGames: [] as GameRef[], fromSlot: 1, sessionChangeNotice: null, pendingSessionChange: null, queueAdjustment: null, queuePromotionPrompt: null });
  const queue = useLiveQueue({
    ...state, players, suspendedPlayerNames: [], scores: {}, courtOverrides: {}, isConfirmed: false, totalSlots: result.schedule.length,
    canPlayerJoin: true, getCourtsPerSlot: () => result.schedule.map(() => 2),
    regenerate: () => null,
    recordUndo: () => {},
    patchState: (patch: RuntimePatch) => setState(previous => ({ ...previous, ...patch, result: patch.result ?? previous.result })),
  });
  return <LiveSessionBoard {...props({ ...state, liveCapacity: 2, onToggleLive: queue.toggleLiveGame })} />;
}

describe('LiveSessionBoard', () => {
  it('shows live and projected card quality directly for admins and hides it from players', () => {
    const many = [slot(1, [court(1, [1,2,3,4])]), slot(2, [court(1, [1,2,3,4])]), slot(3, [court(1, [1,2,3,4])])];
    const setup = props({ isAdmin: true, result: { schedule: many, gamesPlayed: [] }, liveCapacity: 1, liveGames: [{ slot: 1, court: 0 }] });
    const { rerender } = render(<LiveSessionBoard {...setup} waitingPanel={<div>Waiting panel fixture</div>} />);
    expect(within(lane(1)).getByLabelText('Matchup quality score')).toHaveTextContent('Quality: 15 points');
    expect(screen.getAllByLabelText('Matchup quality score').map(item => item.textContent)).toEqual(['Quality: 15 points', 'Quality: 15 points', 'Quality: 5 points']);
    expect(screen.getByText('Waiting panel fixture')).toBeInTheDocument();
    expect(screen.getAllByLabelText('Game quality breakdown')).toHaveLength(3);
    rerender(<LiveSessionBoard {...setup} isAdmin={false} waitingPanel={<div>Waiting panel fixture</div>} />);
    expect(screen.queryAllByLabelText('Matchup quality score')).toHaveLength(0);
    expect(screen.queryAllByLabelText('Game quality breakdown')).toHaveLength(0);
    expect(screen.queryByText('Waiting panel fixture')).not.toBeInTheDocument();
  });
  it('uses retained completions once when current slot numbers are reused', () => {
    const oldResult = { planId: 'old', schedule: [slot(1, [court(1, [1,2,3,4])])], gamesPlayed: [] };
    const playedGames = migratePlayedGames(oldResult, players, [{slot:1,court:0}], {});
    render(<LiveSessionBoard {...props({ isAdmin:true, result:{planId:'new',schedule:[slot(1,[court(1,[1,2,3,4])])],gamesPlayed:[]},playedGames })} />);
    const quality = screen.getByRole('region', {name:'Game quality'});
    expect(quality).toHaveTextContent('5.0 points across 1 unplayed games');
    expect(quality).toHaveTextContent('P1: 1 completed');
  });
  it('counts waiting only during attendance for late arrivals and departed players', () => {
    const attending = players.map(player => player.name === 'P21' ? { ...player, availFrom: 1 } : player.name === 'P22' ? { ...player, availTo: 0 } : player);
    render(<LiveSessionBoard {...props({ isAdmin: true, players: attending, fromSlot: 2, completedGames: [{ slot: 1, court: 0 }, { slot: 2, court: 1 }] })} />);
    const quality = screen.getByRole('region', { name: 'Game quality' });
    expect(quality).toHaveTextContent('P21: 1 games waited');
    expect(quality).toHaveTextContent('P22: 1 games waited');
    expect(quality).toHaveTextContent('P23: 2 games waited');
  });
  it('offers organizer quality weights and keeps private quality context out of player view', async () => {
    const { rerender } = render(<LiveSessionBoard {...props({ isAdmin: true })} />);
    expect(screen.getByRole('region', { name: 'Game quality' })).toHaveTextContent('MF/MM/FF');
    expect(screen.queryByRole('spinbutton', { name: 'Waiting fairness weight' })).not.toBeInTheDocument();
    const waiting = screen.getByRole('spinbutton', { name: 'Level balance weight' });
    await userEvent.clear(waiting);
    await userEvent.type(waiting, '20');
    expect(waiting).toHaveValue(20);
    rerender(<LiveSessionBoard {...props({ isAdmin: false })} />);
    expect(screen.queryByRole('region', { name: 'Game quality' })).not.toBeInTheDocument();
  });
  it('projects the entire pending plan in order and keeps busy matchups assessable', () => {
    const many = Array.from({ length: 12 }, (_, i) => slot(i + 1, [court(1, [1, 2, 3, 4])]));
    render(<LiveSessionBoard {...props({ isAdmin: true, result: { schedule: many, gamesPlayed: [] }, liveGames: [{ slot: 1, court: 0 }] })} />);
    const quality = screen.getByRole('region', { name: 'Game quality' });
    expect(quality).toHaveTextContent('11 unplayed games');
    expect(quality).toHaveTextContent('Slot 12');
    expect(quality).toHaveTextContent('Blocked now');
    expect(quality).toHaveTextContent('Projected average matchup');
  });
  it.each([2, 3, 4, 5])('retains all %i live lanes, names and Finish actions when upcoming capacity decreases', courts => {
    const initial = props({
      liveCapacity: courts, changeSlot: 2, changeCapacity: courts,
      result: { schedule: schedule.slice(0, 2).map(s => ({ ...s, courts: schedule[0]!.courts.slice(0, courts) })), gamesPlayed: [] },
      liveGames: Array.from({ length: courts }, (_, court) => ({ slot: 1, court, displayCourt: court })),
      onAdjustCourts: vi.fn(),
    });
    const { rerender } = render(<LiveSessionBoard {...initial} />);
    const lanes = Array.from({ length: courts }, (_, i) => lane(i + 1));
    rerender(<LiveSessionBoard {...initial} changeCapacity={courts - 1} result={{
      ...initial.result,
      schedule: [initial.result.schedule[0]!, { ...initial.result.schedule[1]!, courts: initial.result.schedule[1]!.courts.slice(0, courts - 1) }],
    }} />);
    for (let i = 0; i < courts; i++) {
      expect(lane(i + 1)).toBe(lanes[i]);
      expect(within(lane(i + 1)).getByRole('button', { name: 'Finish game' })).toBeEnabled();
      for (const player of players.slice(i * 4, i * 4 + 4)) expect(lane(i + 1)).toHaveTextContent(player.name);
    }
    expect(screen.getByRole('region', { name: 'Session summary' })).toHaveTextContent(new RegExp(`Active courts\\s*${courts}`));
    if (courts === 2) expect(screen.getByRole('button', { name: 'Remove court' })).toBeDisabled();
    else expect(screen.getByRole('button', { name: 'Remove court' })).toBeEnabled();
  });

  it('offers bounded court changes from the first mutable slot and delegates the command', async () => {
    const input = props({ liveCapacity: 4, changeSlot: 2, changeCapacity: 4, onAdjustCourts: vi.fn() });
    const { rerender } = render(<LiveSessionBoard {...input} />);
    await userEvent.click(screen.getByRole('button', { name: 'Add court' }));
    expect(input.onAdjustCourts).toHaveBeenCalledWith(2, 1);
    await userEvent.click(screen.getByRole('button', { name: 'Remove court' }));
    expect(input.onAdjustCourts).toHaveBeenCalledWith(2, -1);
    rerender(<LiveSessionBoard {...input} changeCapacity={5} />);
    expect(screen.getByRole('button', { name: 'Add court' })).toBeDisabled();
    rerender(<LiveSessionBoard {...input} changeCapacity={1} />);
    expect(screen.getByRole('button', { name: 'Remove court' })).toBeDisabled();
    rerender(<LiveSessionBoard {...input} changeSlot={4} />);
    expect(screen.getByRole('button', { name: 'Add court' })).toBeDisabled();
    expect(screen.getByText(/no upcoming slot/i)).toBeInTheDocument();
  });

  it('keeps all five physical lanes stable when a promoted game has another schedule court index', () => {
    const initial = props({ liveGames: [0, 1, 2, 3, 4].map(ci => ({ slot: 1, court: ci, displayCourt: ci })) });
    const { rerender } = render(<LiveSessionBoard {...initial} />);
    const unchanged = lane(3);
    rerender(<LiveSessionBoard {...initial} completedGames={[{ slot: 1, court: 1 }]} liveGames={[
      { slot: 1, court: 0, displayCourt: 0 }, { slot: 2, court: 0, displayCourt: 1 },
      ...[2, 3, 4].map(ci => ({ slot: 1, court: ci, displayCourt: ci })),
    ]} />);
    expect(screen.getAllByRole('region', { name: /^Court [1-5]$/ }).map(el => el.getAttribute('aria-label')))
      .toEqual(['Court 1', 'Court 2', 'Court 3', 'Court 4', 'Court 5']);
    expect(lane(3)).toBe(unchanged);
    expect(lane(2)).toHaveTextContent('P21');
    expect(lane(3)).toHaveTextContent('P9');
    expect(within(lane(2)).getByText('Court 2')).toBeInTheDocument();
  });

  it('delegates Finish game to the original game reference without mutating the board', async () => {
    const input = props({ result: { schedule: [schedule[1]!], gamesPlayed: [] }, liveCapacity: 2, completedGames: [{ slot: 2, court: 1 }], liveGames: [{ slot: 2, court: 0, displayCourt: 1 }] });
    render(<LiveSessionBoard {...input} />);
    await userEvent.click(within(lane(2)).getByRole('button', { name: 'Finish game' }));
    expect(input.onToggleLive).toHaveBeenCalledTimes(1);
    expect(input.onToggleLive).toHaveBeenCalledWith(2, 0);
    expect(within(lane(2)).getByRole('button', { name: 'Finish game' })).toBeEnabled();
    expect(guidance().getByText(/Finish game.*when.*over/i)).toBeInTheDocument();
  });

  it('offers Start game and direct instructions when a court is ready', async () => {
    const input = props();
    render(<LiveSessionBoard {...input} />);
    expect(guidance().getByText(/Court 1 is ready.*Send these four players to Court 1/)).toBeInTheDocument();
    await userEvent.click(within(lane(1)).getByRole('button', { name: 'Start game' }));
    expect(input.onToggleLive).toHaveBeenCalledTimes(1);
    expect(input.onToggleLive).toHaveBeenCalledWith(1, 0, 0);
  });

  it('keeps a ready game on its available physical court after an earlier court finishes', () => {
    render(<LiveSessionBoard {...props({
      result: { schedule: [slot(1, schedule[0]!.courts.slice(0, 2))], gamesPlayed: [] },
      liveCapacity: 2, completedGames: [{ slot: 1, court: 0 }],
    })} />);
    expect(within(lane(1)).getByText('Done')).toBeInTheDocument();
    expect(lane(2)).toHaveTextContent('P5');
    expect(within(lane(2)).getByRole('button', { name: 'Start game' })).toBeEnabled();
  });

  it('keeps the open lane lineup visible when a later slot starts first', () => {
    render(<LiveSessionBoard {...props({
      fromSlot: 3, liveCapacity: 2,
      result: { schedule: [slot(1, schedule[0]!.courts.slice(0, 2)), schedule[1]!], gamesPlayed: [] },
      completedGames: [{ slot: 1, court: 0 }],
      liveGames: [{ slot: 2, court: 0, displayCourt: 0 }],
    })} />);
    expect(lane(2)).toHaveTextContent('SLOT 1');
    expect(lane(2)).toHaveTextContent('P5');
  });

  it('does not resurface unplayed games from slots before the current queue boundary', () => {
    const currentSlot = slot(3, [
      court(1, [21, 22, 23, 24]),
      court(2, [5, 6, 7, 8]),
    ]);
    render(<LiveSessionBoard {...props({
      fromSlot: 3,
      liveCapacity: 2,
      result: { schedule: [schedule[0]!, schedule[1]!, currentSlot], gamesPlayed: [] },
      liveGames: [{ slot: 3, court: 0, displayCourt: 0 }],
    })} />);

    expect(lane(2)).toHaveTextContent('SLOT 3');
    expect(lane(2)).toHaveTextContent('P5');
    expect(lane(2)).toHaveTextContent('P8');
    expect(screen.queryByText('P1 · P2')).not.toBeInTheDocument();
  });

  it.each([
    {
      name: 'the remaining scheduled Court 2 game',
      schedule: [slot(1, schedule[0]!.courts.slice(0, 2))],
      completedGames: [{ slot: 1, court: 0 }],
    },
    {
      name: 'a pending scheduled Court 1 game reassigned to Court 2',
      schedule: [slot(1, [court(1, [1, 2, 3, 4])]), slot(2, [court(1, [5, 6, 7, 8])])],
      completedGames: [],
    },
  ])('keeps $name on the advertised court after Start and rerender', async fixture => {
    render(<InteractiveBoard result={{ schedule: fixture.schedule, gamesPlayed: [] }} completedGames={fixture.completedGames} />);
    const advertisedLane = lane(2);
    for (const name of ['P5', 'P6', 'P7', 'P8']) expect(advertisedLane).toHaveTextContent(name);
    await userEvent.click(within(advertisedLane).getByRole('button', { name: 'Start game' }));
    expect(lane(2)).toBe(advertisedLane);
    expect(within(lane(2)).getByRole('button', { name: 'Finish game' })).toBeEnabled();
    for (const name of ['P5', 'P6', 'P7', 'P8']) expect(lane(2)).toHaveTextContent(name);
    expect(within(lane(1)).queryByRole('button', { name: 'Finish game' })).not.toBeInTheDocument();
    expect(lane(1)).not.toHaveTextContent('P5');
  });

  it('names every blocked player and their physical live court even beyond fromSlot', () => {
    render(<LiveSessionBoard {...props({
      liveCapacity: 2, fromSlot: 1,
      result: { schedule: [slot(3, [court(1, [5, 6, 21, 22]), court(2, [9, 10, 11, 12])])], gamesPlayed: [] },
      liveGames: [{ slot: 3, court: 1, displayCourt: 1, players: ['P5', 'P6', 'P7', 'P8'] }],
    })} />);
    expect(within(lane(1)).getByRole('button', { name: 'Waiting' })).toBeDisabled();
    expect(lane(1)).toHaveTextContent(/P5 is still playing on Court 2/);
    expect(lane(1)).toHaveTextContent(/P6 is still playing on Court 2/);
    expect(guidance().getByText(/Court 1 is waiting.*P5.*Court 2/)).toBeInTheDocument();
  });

  it('summarizes actual on-court players, available waiting players and completed games', () => {
    render(<LiveSessionBoard {...props({
      players: [...players.slice(0, 9), { ...players[9]!, availFrom: 5 }, { ...players[10]!, leavesAt: 0 }],
      staggerMode: 'custom', fromSlot: 2,
      liveGames: [{ slot: 1, court: 0, players: ['P1', 'P2', 'P3', 'P4'] }], completedGames: [{ slot: 1, court: 1 }],
    })} />);
    const summary = screen.getByRole('region', { name: 'Session summary' });
    expect(summary).toHaveTextContent(/Active courts\s*1/);
    expect(summary).toHaveTextContent(/Players on court\s*4/);
    expect(summary).toHaveTextContent(/Waiting players\s*5/);
    expect(summary).toHaveTextContent(/Completed games\s*1/);
  });

  it('shows Done lanes and no-more-games guidance at the end', () => {
    render(<LiveSessionBoard {...props({ completedGames: schedule.flatMap(s => s.courts.map((_, ci) => ({ slot: s.slot, court: ci }))) })} />);
    expect(guidance().getByText(/No more games.*session is complete/i)).toBeInTheDocument();
    expect(within(lane(5)).getByText('Done')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Start game' })).not.toBeInTheDocument();
  });

  it('explains an unfilled planned court without dropping its lane', () => {
    render(<LiveSessionBoard {...props({ result: { schedule: [slot(1, [])], gamesPlayed: [] }, liveCapacity: 2 })} />);
    expect(lane(2)).toHaveTextContent(/fewer than four eligible players/i);
    expect(guidance().getByText(/fewer than four eligible players/i)).toBeInTheDocument();
  });

  it('keeps substitution guidance visible even if no queued games remain', () => {
    render(<LiveSessionBoard {...props({
      result: { schedule: [schedule[0]!], gamesPlayed: [] },
      liveGames: [0, 1, 2, 3, 4].map(ci => ({ slot: 1, court: ci })),
      queueAdjustment: {
        queuedGame: { slot: 1, court: 0, players: ['P5'] },
        promotedGame: { slot: 1, court: 0, displayCourt: 0, players: ['P21'] },
        unavailablePlayers: ['P5'], replacements: [{ court: 1, replacee: 'P5', replacer: 'P21' }],
      },
    })} />);
    expect(screen.getByText(/Court 1 updated: P21 replaced P5 because P5 is still playing/)).toBeInTheDocument();
  });

  it('keeps the physical court label while editing a promoted game', () => {
    render(<LiveSessionBoard {...props({
      liveGames: [{ slot: 2, court: 0, displayCourt: 1 }], editingSlot: 2,
      editLayout: { courts: [['P5', 'P21', 'P22', 'P23'], ['P1', 'P2', 'P3', 'P4']], sitting: [] },
    })} />);
    expect(within(lane(2)).getByText('Court 2')).toBeInTheDocument();
    expect(within(lane(2)).queryByText('Court 1')).not.toBeInTheDocument();
  });

  it('explains a temporarily unfilled court while other courts remain live', () => {
    render(<LiveSessionBoard {...props({
      result: { schedule: [slot(1, [court(1, [1, 2, 3, 4])])], gamesPlayed: [] },
      liveCapacity: 2, liveGames: [{ slot: 1, court: 0 }],
    })} />);
    expect(lane(2)).toHaveTextContent(/Waiting.*fewer than four eligible players/i);
    expect(guidance().getByText(/Court 2 is waiting/)).toBeInTheDocument();
  });

  it('counts only the currently available group as waiting', () => {
    render(<LiveSessionBoard {...props({
      players: [{ ...players[0]!, group: 'early' }, { ...players[1]!, group: 'late' }],
      staggerMode: 'group',
      result: { schedule: Array.from({ length: 10 }, (_, i) => slot(i + 1, [])), gamesPlayed: [] },
    })} />);
    expect(screen.getByRole('region', { name: 'Session summary' })).toHaveTextContent(/Waiting players\s*1/);
  });

  it('does not label a planned future court Done before it becomes available', () => {
    render(<LiveSessionBoard {...props({
      result: { schedule: [slot(1, schedule[0]!.courts.slice(0, 2)), slot(2, schedule[0]!.courts.slice(0, 3))], gamesPlayed: [] },
      liveCapacity: 2, liveGames: [{ slot: 1, court: 0 }, { slot: 1, court: 1 }],
    })} />);
    expect(lane(3)).toHaveTextContent(/Waiting.*not available in the current slot/i);
    expect(guidance().getByText(/Finish game.*when.*over/i)).toBeInTheDocument();
  });
});

describe('LiveSessionBoard session timer start', () => {
  it('offers the admin a preparation start action and delegates without mutating live games', async () => {
    const liveGames = [{ slot: 1, court: 0 }, { slot: 1, court: 1, startedAt: 1000 }];
    const start = vi.fn();
    render(<LiveSessionBoard {...props({ isAdmin: true, liveGames, onStartSessionTimers: start })} />);
    expect(screen.getByText(/During preparation.*when play begins/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Start session timers' }));
    expect(start).toHaveBeenCalledExactlyOnceWith();
    expect(liveGames).toEqual([{ slot: 1, court: 0 }, { slot: 1, court: 1, startedAt: 1000 }]);
  });

  it('disables timer start while the session is busy', () => {
    render(<LiveSessionBoard {...props({ isAdmin: true, liveGames: [{ slot: 1, court: 0 }], onStartSessionTimers: vi.fn(), sessionTimersDisabled: true })} />);
    expect(screen.getByRole('button', { name: 'Start session timers' })).toBeDisabled();
  });

  it.each([
    { isAdmin: false, liveGames: [{ slot: 1, court: 0 }] },
    { isAdmin: true, liveGames: [{ slot: 1, court: 0, startedAt: 1000 }] },
    { isAdmin: true, liveGames: [] },
    { isAdmin: true, liveGames: [{ slot: 99, court: 0 }] },
  ])('hides start unless an admin has a current live game without a timestamp: %j', input => {
    render(<LiveSessionBoard {...props({ ...input, onStartSessionTimers: vi.fn() })} />);
    expect(screen.queryByRole('button', { name: 'Start session timers' })).not.toBeInTheDocument();
  });
});

it('keeps Reshuffle on Next game when a later slot is already live', async () => {
  const reshuffle = vi.fn();
  render(<LiveSessionBoard {...props({
    liveCapacity: 1, liveGames: [{ slot: 3, court: 0 }], changeSlot: 4,
    onReshuffleFromCourt: reshuffle,
  })} />);
  const next = screen.getByText('Next game').closest('section')!;
  await userEvent.click(within(next).getByRole('button', { name: 'Reshuffle onwards from slot 1' }));
  expect(reshuffle).toHaveBeenCalledWith(1, 0);
});
