import * as organizerTransfer from './utils/organizerTransfer';
import { DEFAULT_QUALITY_WEIGHTS } from './utils/gameQuality';
import { migratePlayedGames } from './utils/playedHistory';
// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import BadmintonPlanner from './BadmintonPlanner';
import { createShare, fetchShare, isFirebaseConfigured, commitShare, subscribeShare, performShareAction } from './firebase';
import { buildSharePayload } from './utils/sharePayload';
import { applySharedAction, commitSharedSnapshot } from './utils/sharedSession';
import { exportLiveQueueLogs } from './utils/liveQueue';
import type { PlannerState, PlannerResult, SharePayload } from './types';
import { generateSchedule } from './algorithm/scheduler';

import * as scheduler from './algorithm/scheduler';
import type { Player } from './algorithm/types';

// These tests exercise whole organizer workflows with many real DOM interactions.
// Keep assertions intact while allowing slower shared runners to finish the workflow.
vi.setConfig({ testTimeout: 15_000 });

vi.mock('./firebase', () => ({
  isFirebaseConfigured: vi.fn(() => false),
  createShare: vi.fn(),
  updateShare: vi.fn(),
  fetchShare: vi.fn(),
  subscribeShare: vi.fn(() => () => {}),
  commitShare: vi.fn(),
  performShareAction: vi.fn(),
  loadWinLoss: vi.fn(async () => ({})),
  saveWinLoss: vi.fn(async () => {}),
}));

function makePlayer(name: string) {
  return { name, gender: 'M' };
}

function makeCourt(courtNum: number, names: string[]) {
  return {
    court: courtNum,
    teamA: names.slice(0, 2).map(makePlayer),
    teamB: names.slice(2, 4).map(makePlayer),
  };
}

function makeSlot(slotNum: number, courts: string[][], sitting: string[] = []) {
  return {
    slot: slotNum,
    courts: courts.map((names, ci) => makeCourt(ci + 1, names)),
    sitting: sitting.map(makePlayer),
    repeatedCourts: [],
    playerState: [],
  };
}

function expandPlayers() {
  const summary=screen.getByText(/^Players \(/);
  if (!(summary.closest('details') as HTMLDetailsElement).open) fireEvent.click(summary);
}

function stableCourtText(element: HTMLElement) { return element.textContent?.replace(/Elapsed (?:—|\d+(?::\d{2}){1,2})/g, 'Elapsed'); }

function sectionFor(title: string) {
  return screen.getByRole('heading', { name: title }).closest('section')!;
}

async function startNextVisibleGame(user: ReturnType<typeof userEvent.setup>) {
  const currentStarts = within(sectionFor('Current game')).queryAllByText('Start game');
  if (currentStarts.length > 0) {
    await user.click(required(currentStarts[0]));
    return;
  }
  await user.click(required(within(sectionFor('Next game')).getAllByText('Start game')[0]));
}

describe('BadmintonPlanner live game flow', () => {
  beforeEach(() => {
    vi.mocked(isFirebaseConfigured).mockReturnValue(false);
    window.history.replaceState(null, '', '/');
    localStorage.clear();
    sessionStorage.clear();
    window.FIREBASE_CONFIG = null;
    window.RECAPTCHA_SITE_KEY = null;
    window.ADMIN_PIN = null;
    window.SHARE_API_BASE = null;

    const players = Array.from({ length: 12 }, (_, i) => makePlayer(`P${i + 1}`));
    const result = {
      schedule: [
        makeSlot(1, [['P1', 'P2', 'P3', 'P4'], ['P5', 'P6', 'P7', 'P8']], ['P9', 'P10', 'P11', 'P12']),
        makeSlot(2, [['P1', 'P5', 'P9', 'P10'], ['P2', 'P6', 'P11', 'P12']], ['P3', 'P4', 'P7', 'P8']),
        makeSlot(3, [['P3', 'P7', 'P9', 'P11'], ['P4', 'P8', 'P10', 'P12']], ['P1', 'P2', 'P5', 'P6']),
      ],
      gamesPlayed: players.map(() => 1),
    };

    localStorage.setItem('bp-players', JSON.stringify(players));
    localStorage.setItem('bp-result', JSON.stringify(result));
    localStorage.setItem('bp-totalMinutes', JSON.stringify(45));
    localStorage.setItem('bp-gameMinutes', JSON.stringify(15));
    localStorage.setItem('bp-numCourts', JSON.stringify(2));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('normalizes queued mixed-gender teams but preserves a live court lineup', async () => {
    const storedResult = JSON.parse(localStorage.getItem('bp-result')!);
    const femaleNames = new Set(['P1', 'P2', 'P3', 'P4']);
    const players = JSON.parse(localStorage.getItem('bp-players')!).map((player: Player) => ({
      ...player,
      gender: femaleNames.has(player.name) ? 'F' : 'M',
    }));
    localStorage.setItem('bp-players', JSON.stringify(players));
    storedResult.schedule[0].courts = [
      {
        court: 1,
        teamA: [{ name: 'P1', gender: 'F' }, { name: 'P2', gender: 'F' }],
        teamB: [{ name: 'P5', gender: 'M' }, { name: 'P6', gender: 'M' }],
      },
      {
        court: 2,
        teamA: [{ name: 'P3', gender: 'F' }, { name: 'P4', gender: 'F' }],
        teamB: [{ name: 'P7', gender: 'M' }, { name: 'P8', gender: 'M' }],
      },
    ];
    localStorage.setItem('bp-result', JSON.stringify(storedResult));
    localStorage.setItem('bp-live-games', JSON.stringify([{ slot: 1, court: 0, players: ['P1', 'P2', 'P5', 'P6'] }]));
    render(<BadmintonPlanner />);
    await waitFor(() => {
      const updated = JSON.parse(localStorage.getItem('bp-result')!);
      expect(updated.schedule[0].courts[0].teamA.map((player: Player) => player.gender)).toEqual(['F', 'F']);
      expect(updated.schedule[0].courts[1].teamA.map((player: Player) => player.gender)).toEqual(['M', 'F']);
      expect(updated.schedule[0].courts[1].teamB.map((player: Player) => player.gender)).toEqual(['M', 'F']);
    });
  });

  it('opens the Pairings tab from the session navigation', () => {
    localStorage.setItem('bp-active-tab', JSON.stringify('pairings'));
    localStorage.setItem('bp-completed-games', JSON.stringify([
      { slot: 1, court: 0, players: ['P1', 'P2', 'P3', 'P4'] },
    ]));
    render(<BadmintonPlanner />);

    expect(screen.getByRole('button', { name: 'Pairings' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('heading', { name: 'Pairings' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Teammates' })).toHaveTextContent('P2');
    expect(screen.getByRole('region', { name: 'Opponents' })).toHaveTextContent('P3');
  });

  describe('atomic undo', () => {
    const stored = (key: string) => JSON.parse(localStorage.getItem(key)!);
    const undo = () => screen.getByRole('button', { name: 'Undo last action' });

    it.each(['new', 'update'])('invalidates undo after Start then manual Save (%s)', async mode => {
      const user = userEvent.setup();
      if (mode === 'update') {
        localStorage.setItem('bp-saved-plans', JSON.stringify([{ id: 7, tag: 'Existing', result: stored('bp-result'), savedAt: new Date().toISOString() }]));
        localStorage.setItem('bp-loaded-plan-id', '7');
      }
      render(<BadmintonPlanner />);
      await startNextVisibleGame(user);
      expect(undo()).toBeEnabled();
      await user.click(screen.getByRole('button', { name: 'Setup' }));
      await user.click(screen.getByTitle('Save plan with tag'));
      const tag = screen.getByPlaceholderText(/e.g. Wed/);
      await user.clear(tag);
      await user.type(tag, 'Keep this plan');
      await user.click(within(tag.parentElement!).getByRole('button', { name: mode === 'update' ? 'Update' : 'Save' }));
      const saved = stored('bp-saved-plans');
      const loadedId = stored('bp-loaded-plan-id');
      expect(saved).toHaveLength(1);
      expect(saved[0].tag).toBe('Keep this plan');
      expect(undo()).toBeDisabled();
      await user.click(undo());
      expect(stored('bp-saved-plans')).toEqual(saved);
      expect(stored('bp-loaded-plan-id')).toBe(loadedId);
    });

    it('invalidates undo after Start then Delete without resurrecting the loaded plan', async () => {
      const user = userEvent.setup();
      localStorage.setItem('bp-saved-plans', JSON.stringify([{ id: 7, tag: 'Delete me', result: stored('bp-result'), savedAt: new Date().toISOString() }]));
      localStorage.setItem('bp-loaded-plan-id', '7');
      render(<BadmintonPlanner />);
      await startNextVisibleGame(user);
      expect(undo()).toBeEnabled();
      await user.click(screen.getByRole('button', { name: 'Saved plans (1)' }));
      const archive = screen.getByText('Delete me').parentElement!;
      await user.click(within(archive).getAllByRole('button')[1]!);
      expect(stored('bp-saved-plans')).toEqual([]);
      expect(undo()).toBeDisabled();
      await user.click(undo());
      expect(stored('bp-saved-plans')).toEqual([]);
      expect(stored('bp-loaded-plan-id')).toBeNull();
    });

    it('invalidates undo after Start then a setup roster addition', async () => {
      const user = userEvent.setup();
      render(<BadmintonPlanner />);
      await startNextVisibleGame(user);
      expect(undo()).toBeEnabled();
      await user.click(screen.getByRole('button', { name: 'Setup' }));
      expandPlayers();
      await user.type(screen.getByPlaceholderText('Player name'), 'Keep guest');
      await user.click(screen.getByRole('button', { name: 'ADD' }));
      expect(stored('bp-players')).toHaveLength(13);
      expect(undo()).toBeDisabled();
      await user.click(undo());
      expect(stored('bp-players')).toHaveLength(13);
      expect(stored('bp-players')[12].name).toBe('Keep guest');
      await user.click(screen.getByRole('button', { name: 'Live session' }));
      expect(within(sectionFor('Current game')).getAllByText('● LIVE')).toHaveLength(1);
    });

    it('retains the last Start undo when a blocked finish decision is opened and canceled', async () => {
      const user = userEvent.setup();
      // Keep a draft on the blocked game so these tests exercise manual review.
      localStorage.setItem('bp-scores', JSON.stringify({ s2c0: { a: '1', b: '', applied: false } }));
      render(<BadmintonPlanner />);
      await startNextVisibleGame(user);
      await startNextVisibleGame(user);
      await user.click(within(sectionFor('Current game')).getAllByText('Finish game')[0]!);
      expect(screen.getByRole('heading', { name: 'Court 1 is ready' })).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Cancel' }));
      await user.click(undo());
      expect(within(sectionFor('Current game')).getAllByText('● LIVE')).toHaveLength(1);
      expect(screen.queryByRole('heading', { name: 'Court 1 is ready' })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Past games' })).toBeInTheDocument();
      expect(undo()).toBeDisabled();
    });

    it('offers one-step undo during session and across navigation without needing admin', async () => {
      const user = userEvent.setup();
      window.ADMIN_PIN = '1234';
      render(<BadmintonPlanner />);
      expect(undo()).toBeDisabled();
      await startNextVisibleGame(user);
      expect(within(sectionFor('Current game')).getAllByText('● LIVE')).toHaveLength(1);
      await user.click(screen.getByRole('button', { name: 'Past games' }));
      await user.click(undo());
      expect(undo()).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Past games' })).toHaveAttribute('aria-current', 'page');
      await user.click(screen.getByRole('button', { name: 'Live session' }));
      expect(screen.queryByText('● LIVE')).not.toBeInTheDocument();
    });

    it('previews a blocked queue without mutation and applies exactly the preview with one undo', async () => {
      const user = userEvent.setup();
      // Keep a draft on the blocked game so these tests exercise manual review.
      localStorage.setItem('bp-scores', JSON.stringify({ s2c0: { a: '1', b: '', applied: false } }));
      render(<BadmintonPlanner />);
      await startNextVisibleGame(user);
      await startNextVisibleGame(user);
      const before = stored('bp-result');
      const live = stored('bp-live-games');
      await user.click(within(sectionFor('Current game')).getAllByText('Finish game')[0]!);
      const reshuffle = () => screen.getByRole('button', { name: 'Reshuffle next games' });
      expect(reshuffle()).toHaveTextContent('Recommended');
      await user.click(reshuffle());
      await user.click(screen.getByText('Back to options'));
      expect(stored('bp-result')).toEqual(before);
      expect(stored('bp-live-games')).toEqual(live);
      await user.click(reshuffle());
      const changes = JSON.parse(exportLiveQueueLogs()).logs.findLast((e: { label: string }) => e.label === 'queue:reshuffle-preview').details.changes;
      expect(changes).toHaveLength(2);
      expect(new Set(changes.flatMap((g: { players: string[] }) => g.players)).size).toBe(8);
      expect(changes[0].busy).toEqual([]);
      await user.click(screen.getByText('Apply and start on Court 1'));
      const updated = stored('bp-result');
      expect(updated.schedule[2].courts).toEqual(before.schedule[2].courts);
      expect(updated.schedule[0].courts).toEqual(before.schedule[0].courts);
      expect(stored('bp-live-games')).toEqual(expect.arrayContaining([live[1], expect.objectContaining({ players: changes[0].players, displayCourt: 0 })]));
      expect(stored('bp-completed-games')).toHaveLength(1);
      await user.click(undo());
      expect(stored('bp-result')).toEqual(before);
      expect(stored('bp-live-games')).toEqual(live);
      expect(reshuffle()).toBeEnabled();
    });

    it.each(['Substitute unavailable players', 'Use next playable game'])('undoes a Finish with queue resolution %s without creating another undo', async choice => {
      const user = userEvent.setup();
      if (choice === 'Use next playable game') {
        const plan = stored('bp-result');
        plan.schedule[1] = makeSlot(2, [['P5', 'P9', 'P10', 'P11'], ['P1', 'P2', 'P3', 'P4']], ['P6', 'P7', 'P8', 'P12']);
        localStorage.setItem('bp-result', JSON.stringify(plan));
      }
      // Keep a draft on the blocked game so these tests exercise manual review.
      localStorage.setItem('bp-scores', JSON.stringify({ s2c0: { a: '1', b: '', applied: false } }));
      render(<BadmintonPlanner />);
      await startNextVisibleGame(user);
      await startNextVisibleGame(user);
      const before = stored('bp-result');
      await user.click(within(sectionFor('Current game')).getAllByText('Finish game')[0]!);
      if (choice === 'Substitute unavailable players') await user.click(screen.getByRole('button', { name: choice }));
      expect(screen.queryByRole('heading', { name: 'Court 1 is ready' })).not.toBeInTheDocument();
      await user.click(undo());
      expect(stored('bp-result')).toEqual(before);
      if (choice === 'Substitute unavailable players') {
        expect(screen.getByRole('heading', { name: 'Court 1 is ready' })).toBeInTheDocument();
      } else {
        expect(stored('bp-completed-games')).toHaveLength(0);
      }
      expect(within(sectionFor('Current game')).getAllByText('● LIVE')).toHaveLength(2);
      expect(undo()).toBeDisabled();
    });

    it.each(['This game only', 'Apply & regenerate after'])('restores roster, scores and live snapshots after %s', async command => {
      const user = userEvent.setup();
      const score = { a: '21', b: '19', applied: true, teamA: ['P1', 'P2'], teamB: ['P3', 'P4'] };
      localStorage.setItem('bp-scores', JSON.stringify({ s1c0: score }));
      render(<BadmintonPlanner />);
      await startNextVisibleGame(user);
      await startNextVisibleGame(user);
      const before = stored('bp-result');
      await user.click(within(sectionFor('Current game')).getAllByTitle('Edit who plays in this slot')[0]!);
      await user.selectOptions(screen.getAllByRole('combobox')[0]!, 'P9');
      await user.click(screen.getAllByRole('button', { name: command })[0]!);
      expect(stored('bp-result')).not.toEqual(before);
      await user.click(undo());
      expect(stored('bp-result')).toEqual(before);
      expect(stored('bp-scores')).toEqual({ s1c0: score });
      await user.click(screen.getAllByRole('button', { name: 'Cancel' })[0]!);
      expect(within(sectionFor('Current game')).getAllByText('● LIVE')).toHaveLength(2);
      expect(sectionFor('Current game')).toHaveTextContent('P1');
      expect(undo()).toBeDisabled();
    });

    it('updates a live game snapshot when its lineup is edited', async () => {
      const user = userEvent.setup();
      render(<BadmintonPlanner />);
      await startNextVisibleGame(user);
      await startNextVisibleGame(user);

      const firstLane = within(sectionFor('Current game')).getByRole('region', { name: /^Court 1$/ });
      await user.click(within(firstLane).getByTitle('Edit who plays in this slot'));
      await user.selectOptions(within(firstLane).getAllByRole('combobox')[0]!, 'P9');
      await user.click(within(firstLane).getByRole('button', { name: 'This game only' }));
      expect(firstLane).toHaveTextContent('P9');
      const edit = JSON.parse(exportLiveQueueLogs()).logs.findLast((entry: { label: string }) => entry.label === 'edit:applied');
      expect(edit?.details).toMatchObject({
        mode: 'this-game-only', slot: 1,
        courts: [expect.objectContaining({
          court: 1,
          before: { teamA: ['P1', 'P2'], teamB: ['P3', 'P4'] },
          after: { teamA: ['P9', 'P2'], teamB: ['P3', 'P4'] },
        })],
      });

      expect(sectionFor('Next game')).toHaveTextContent('P9 ⏳');

      await user.click(undo());
      expect(firstLane).toHaveTextContent('P1');
      expect(sectionFor('Next game')).toHaveTextContent('P1 ⏳');
      await user.selectOptions(within(firstLane).getAllByRole('combobox')[0]!, 'P9');
      await user.click(within(firstLane).getByRole('button', { name: 'This game only' }));
      expect(firstLane).not.toHaveTextContent('P1');

      await user.click(within(firstLane).getByRole('button', { name: 'Finish game' }));
      const substitute = screen.queryByRole('button', { name: 'Substitute unavailable players' });
      if (substitute) await user.click(substitute);
      await user.click(screen.getByRole('button', { name: /Past games/ }));
      const game = screen.getByText(/Game 1 · Slot 1 · Court 1/).parentElement!.parentElement!;
      expect(game).toHaveTextContent('P9');
      expect(game).not.toHaveTextContent('P1');
    });

    it('keeps a completed game historical and immutable when its schedule slot is edited', async () => {
      const user = userEvent.setup();
      render(<BadmintonPlanner />);
      await startNextVisibleGame(user);
      await user.click(within(sectionFor('Current game')).getAllByText('Finish game')[0]!);
      const substitute = screen.queryByRole('button', { name: 'Substitute unavailable players' });
      if (substitute) await user.click(substitute);

      await user.click(screen.getByRole('button', { name: 'Setup' }));
      const pastSchedule = screen.getByText(/Past games played \(1\)/).parentElement!;
      await user.click(pastSchedule.querySelector('summary')!);
      const historicalCourt = pastSchedule.querySelector<HTMLElement>('.schedule-grid > div')!;
      await user.click(within(historicalCourt).getByTitle('Edit who plays in this slot'));
      await user.selectOptions(within(historicalCourt).getAllByRole('combobox')[0]!, 'P9');
      await user.click(within(historicalCourt).getByRole('button', { name: 'This game only' }));

      await user.click(screen.getByRole('button', { name: /Past games/ }));
      const gameLabel = screen.queryByText(/Game 1 · Slot 1 · Court 1/);
      expect(gameLabel).not.toBeNull();
      const pastGame = gameLabel!.parentElement!.parentElement!;
      expect(pastGame).toHaveTextContent('P1');
      expect(pastGame).not.toHaveTextContent('P9');

      await user.click(screen.getByRole('button', { name: 'Live session' }));
      expect(sectionFor('Current game')).not.toHaveTextContent('P9 ⏳');
    });

    it('keeps a This game only edit local to its slot and preserves future scores', async () => {
      const user = userEvent.setup();
      const futureScore = { a: '21', b: '18', applied: true, teamA: ['P3', 'P7'], teamB: ['P9', 'P11'] };
      localStorage.setItem('bp-scores', JSON.stringify({ s3c0: futureScore }));
      render(<BadmintonPlanner />);
      await startNextVisibleGame(user);
      await startNextVisibleGame(user);

      const before = stored('bp-result');
      const firstLane = screen.getByRole('region', { name: /^Court 1$/ });
      await user.click(within(firstLane).getByTitle('Edit who plays in this slot'));
      await user.selectOptions(within(firstLane).getAllByRole('combobox')[0]!, 'P9');
      await user.click(within(firstLane).getByRole('button', { name: 'This game only' }));

      const after = stored('bp-result');
      expect(after.schedule[0].courts[0].teamA[0].name).toBe('P9');
      expect(after.schedule.slice(1).map((slot: any) => slot.courts)).toEqual(before.schedule.slice(1).map((slot: any) => slot.courts));
      expect(stored('bp-scores')).toEqual({ s3c0: futureScore });
      expect(undo()).toBeEnabled();
    });

    it('undoes a scored finish together with win/loss and automatic promotion', async () => {
      const user = userEvent.setup();
      localStorage.setItem('bp-scores', JSON.stringify({ s1c0: { a: '21', b: '', applied: false, teamA: ['P1', 'P2'], teamB: ['P3', 'P4'] } }));
      render(<BadmintonPlanner />);
      await startNextVisibleGame(user);
      const before = stored('bp-result');
      const scores = stored('bp-scores');
      fireEvent.change(within(sectionFor('Current game')).getAllByRole('spinbutton')[1]!, { target: { value: '19' } });
      expect(stored('bp-winloss').P1.wins).toBe(1);
      await user.click(undo());
      expect(stored('bp-result')).toEqual(before);
      expect(stored('bp-scores')).toEqual(scores);
      expect(stored('bp-winloss')).toEqual({});
      expect(within(sectionFor('Current game')).getAllByText('● LIVE')).toHaveLength(1);
      expect(undo()).toBeDisabled();
    });
  });

  describe('mid-session changes', () => {
    function seed(courts = 2, roster?: Player[]) {
      const players: Player[] = roster ?? Array.from({ length: 24 }, (_, i) => ({ name: `P${i + 1}`, gender: 'M', availFrom: 0, availTo: 5 }));
      const plan = generateSchedule(players, 6, Array(6).fill(courts), 0, null, null, {}, () => 0.5)!;
      localStorage.setItem('bp-players', JSON.stringify(players));
      localStorage.setItem('bp-result', JSON.stringify(plan));
      localStorage.setItem('bp-totalMinutes', '90');
      localStorage.setItem('bp-numCourts', JSON.stringify(courts));
      localStorage.setItem('bp-staggerMode', JSON.stringify('custom'));
      return plan;
    }
    const stored = (key: string) => JSON.parse(localStorage.getItem(key)!);
    const lane = (n: number) => screen.getByRole('region', { name: `Court ${n}` });
    const availability = (name: string) => within(screen.getByRole('group', { name: `Availability for ${name}` }));
    async function start(user: ReturnType<typeof userEvent.setup>, count: number) {
      for (let i = 0; i < count; i++) await startNextVisibleGame(user);
    }

    it('keeps arrival and court changes when a departure is undone after a Setup round trip', async () => {
      const user = userEvent.setup();
      seed(2, Array.from({ length: 24 }, (_, i) => ({ name: `P${i + 1}`, gender: 'M', availFrom: i === 23 ? 4 : 0, availTo: 5 })));
      render(<BadmintonPlanner />);
      await start(user, 2);
      const current = [stableCourtText(lane(1)), stableCourtText(lane(2))];
      const firstSlot = stored('bp-result').schedule[0];
      await user.click(screen.getByRole('button', { name: 'Add court' }));
      await user.click(availability('P24').getByRole('button', { name: 'Here now' }));
      const beforeDeparture = stored('bp-result');
      const arrivedPlayers = stored('bp-players');
      expect(arrivedPlayers.find((p: Player) => p.name === 'P24').availFrom).toBe(1);
      await user.click(availability('P1').getByRole('button', { name: 'Leaving' }));
      expect(stored('bp-result').schedule.slice(1).every((s: { courts: { teamA: Player[]; teamB: Player[] }[] }) =>
        s.courts.every(c => [...c.teamA, ...c.teamB].every(p => p.name !== 'P1')))).toBe(true);
      await user.click(screen.getByRole('button', { name: 'Setup' }));
      expect(screen.getByRole('button', { name: 'Setup' })).toHaveAttribute('aria-current', 'page');
      expect(screen.getByRole('button', { name: 'Re-roll' })).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Undo last action' }));
      expect(screen.getByRole('button', { name: 'Undo last action' })).toBeDisabled();
      expect(stored('bp-result')).toEqual(beforeDeparture);
      expect(stored('bp-players')).toEqual(arrivedPlayers);
      expect(stored('bp-courtOverrides')).toEqual({ 2: 3 });
      await user.click(screen.getByRole('button', { name: 'Live session' }));
      expect([stableCourtText(lane(1)), stableCourtText(lane(2))]).toEqual(current);
      expect(stored('bp-result').schedule[0]).toEqual(firstSlot);
      expect(sectionFor('Next game').querySelectorAll('.schedule-grid > div')).toHaveLength(3);
      expect(availability('P1').getByRole('button', { name: 'Leaving' })).toBeEnabled();
      expect(availability('P24').queryByRole('button', { name: 'Here now' })).not.toBeInTheDocument();
    });

    it.each(['Here now', 'Leaving', 'Add court', 'Remove court', 'Setup Apply'])(
      'undo restores schedule, availability, scores, notice and confirmation archive after %s', async command => {
        const user = userEvent.setup();
        seed(2, Array.from({ length: 24 }, (_, i) => ({ name: `P${i + 1}`, gender: 'M', availFrom: i === 23 ? 4 : 0, availTo: 5 })));
        localStorage.setItem('bp-is-confirmed', 'true');
        localStorage.setItem('bp-scores', JSON.stringify({ s1c0: { a: '21', b: '18', applied: true, teamA: ['P1', 'P2'], teamB: ['P3', 'P4'] } }));
        render(<BadmintonPlanner />);
        await start(user, 2);
        const keys = ['bp-result', 'bp-players', 'bp-courtOverrides', 'bp-scores', 'bp-saved-plans', 'bp-is-confirmed'];
        const before = keys.map(stored);
        const lanes = [stableCourtText(lane(1)), stableCourtText(lane(2))];
        if (command === 'Setup Apply') {
          await user.click(screen.getByRole('button', { name: 'Setup' }));
          await user.click(screen.getByRole('button', { name: '3C' }));
          await user.click(screen.getByRole('button', { name: 'Apply' }));
        } else if (command === 'Here now' || command === 'Leaving') {
          await user.click(availability(command === 'Here now' ? 'P24' : 'P1').getByRole('button', { name: command }));
        } else await user.click(screen.getByRole('button', { name: command }));
        await user.click(screen.getByRole('button', { name: 'Update upcoming games' }));
        expect(stored('bp-result')).not.toEqual(before[0]);
        await user.click(screen.getByRole('button', { name: 'Undo last action' }));
        expect(keys.map(stored)).toEqual(before);
        expect(screen.queryByRole('status', { name: 'Session change' })).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Undo last action' })).toBeDisabled();
        // Undo restores the pending confirmation as well as the session data.
        await user.click(screen.getByRole('button', { name: 'Cancel' }));
        await user.click(screen.getByRole('button', { name: 'Live session' }));
        expect([stableCourtText(lane(1)), stableCourtText(lane(2))]).toEqual(lanes);
      },
    );

    it('shows three current courts when a recovered plan still has five-court slots before slot 6', async () => {
      const plan = seed(5);
      plan.schedule[5]!.courts = plan.schedule[5]!.courts.slice(0, 3);
      localStorage.setItem('bp-result', JSON.stringify({ ...plan, capacityProgressFloorSlot: 6 }));
      localStorage.setItem('bp-numCourts', '3');
      localStorage.setItem('bp-courtOverrides', JSON.stringify({ 3: 5, 6: 3 }));
      localStorage.setItem('bp-live-games', JSON.stringify([0, 1, 2].map(court => ({ slot: 3, court, displayCourt: court }))));
      render(<BadmintonPlanner />);
      expect(within(sectionFor('Current game')).getAllByRole('region', { name: /^Court / })).toHaveLength(3);
      expect(stored('bp-result').schedule[4].courts).toHaveLength(5);
      expect(stored('bp-courtOverrides')).toEqual({ 3: 5, 6: 3 });
    });

    it('refreshes venue fields and current lanes when three courts are selected over a five-court override', async () => {
      const user = userEvent.setup();
      seed(5);
      localStorage.setItem('bp-numCourts', '3');
      localStorage.setItem('bp-courtOverrides', JSON.stringify({ 1: 5 }));
      localStorage.setItem('bp-court-numbers', JSON.stringify([2, 4, 6, 8, 10]));
      render(<BadmintonPlanner />);
      await user.click(screen.getByRole('button', { name: 'Setup' }));
      const settings = screen.getByText('Session settings');
      await user.click(settings);
      await user.click(within(settings.closest('details')!).getByRole('button', { name: '3' }));
      expect(screen.getAllByLabelText(/^Court position/)).toHaveLength(3);
      await user.click(screen.getByRole('button', { name: 'Live session' }));
      const current = within(sectionFor('Current game'));
      expect(current.getAllByRole('region', { name: /^Court / }).map(el => el.getAttribute('aria-label')))
        .toEqual(['Court 2', 'Court 4', 'Court 6']);
    });

    it.each([2, 3, 4, 5])('changes %i courts future-only from Live and Setup, retaining scores and next-game capacity', async courts => {
      const user = userEvent.setup();
      const original = seed(courts);
      const score = { a: '21', b: '18', applied: true, teamA: ['P1', 'P2'], teamB: ['P3', 'P4'] };
      localStorage.setItem('bp-scores', JSON.stringify({ s1c0: score }));
      render(<BadmintonPlanner />);
      await start(user, courts);
      const lineups = Array.from({ length: courts }, (_, i) => stableCourtText(lane(i + 1)));
      const target = courts === 5 ? 4 : courts + 1;
      await user.click(screen.getByRole('button', { name: courts === 5 ? 'Remove court' : 'Add court' }));
      expect(stored('bp-courtOverrides')).toEqual({ 2: target });
      expect(stored('bp-numCourts')).toBe(courts);
      expect(stored('bp-result').schedule[0]).toEqual(original.schedule[0]);
      expect(stored('bp-scores')).toEqual({ s1c0: score });
      for (let i = 0; i < courts; i++) expect(stableCourtText(lane(i + 1))).toBe(lineups[i]);
      expect(sectionFor('Next game').querySelectorAll('.schedule-grid > div')).toHaveLength(target);
      expect(screen.getByRole('status', { name: 'Session change' })).toHaveTextContent(`slot 2. ${target} courts`);
      await user.click(screen.getByRole('button', { name: 'Setup' }));
      await user.click(screen.getByRole('button', { name: 'Remove court' }));
      expect(stored('bp-courtOverrides')).toEqual({ 2: target - 1 });
      expect(stored('bp-result').schedule[0]).toEqual(original.schedule[0]);
      expect(stored('bp-scores')).toEqual({ s1c0: score });
    });

    it('applies Here now, Leaving and return to upcoming games without changing current lineups', async () => {
      const user = userEvent.setup();
      seed(3, Array.from({ length: 12 }, (_, i) => ({ name: `P${i + 1}`, gender: 'M', availFrom: i === 11 ? 4 : 0, availTo: 5 })));
      const score = { a: '21', b: '17', applied: true, teamA: ['P1', 'P2'], teamB: ['P3', 'P4'] };
      localStorage.setItem('bp-scores', JSON.stringify({ s1c0: score }));
      render(<BadmintonPlanner />);
      await start(user, 2);
      const before = stored('bp-result').schedule[0];
      const current = [stableCourtText(lane(1)), stableCourtText(lane(2))];
      await user.click(availability('P12').getByRole('button', { name: 'Here now' }));
      expect(stored('bp-result').schedule[0]).toEqual(before);
      expect(stored('bp-result').schedule[1].courts).toHaveLength(3);
      expect(stored('bp-result').schedule[1].courts.flatMap((c: any) => [...c.teamA, ...c.teamB]).map((p: any) => p.name)).toContain('P12');
      await user.click(availability('P1').getByRole('button', { name: 'Leaving' }));
      expect(stored('bp-result').schedule.slice(1).flatMap((s: any) => s.courts.flatMap((c: any) => [...c.teamA, ...c.teamB])).some((p: any) => p.name === 'P1')).toBe(false);
      expect(stableCourtText(lane(1))).toBe(current[0]);
      expect(stableCourtText(lane(2))).toBe(current[1]);
      expect(stored('bp-scores')).toEqual({ s1c0: score });
      expect(screen.getByRole('status', { name: 'Session change' })).toHaveTextContent(/P1 leaving from slot 2/);
      await user.click(availability('P1').getByTitle('Restore player to session'));
      expect(stored('bp-players').find((p: any) => p.name === 'P1').leavesAt).toBeNull();
      expect(stored('bp-result').schedule[1].courts).toHaveLength(3);
    });

    it('preserves completed and pulled-up games and their scores during a later capacity change', async () => {
      const user = userEvent.setup();
      seed();
      const score = { a: '21', b: '17', applied: true, teamA: ['P1', 'P2'], teamB: ['P3', 'P4'] };
      localStorage.setItem('bp-scores', JSON.stringify({ s1c0: score }));
      render(<BadmintonPlanner />);
      await start(user, 2);
      await user.click(within(lane(1)).getByRole('button', { name: 'Finish game' }));
      const substitute = screen.queryByRole('button', { name: 'Substitute unavailable players' });
      if (substitute) await user.click(substitute);
      expect(screen.getByRole('button', { name: 'Past games (1)' })).toBeInTheDocument();
      const before = stored('bp-result');
      const lineups = [stableCourtText(lane(1)), stableCourtText(lane(2))];
      await user.click(screen.getByRole('button', { name: 'Add court' }));
      expect(stored('bp-courtOverrides')).toEqual({ 3: 3 });
      expect(stored('bp-result').schedule.slice(0, 2)).toEqual(before.schedule.slice(0, 2));
      expect(stableCourtText(lane(1))).toBe(lineups[0]);
      expect(stableCourtText(lane(2))).toBe(lineups[1]);
      expect(stored('bp-scores')).toEqual({ s1c0: score });
      expect(sectionFor('Next game').querySelectorAll('.schedule-grid > div')).toHaveLength(3);
      await user.click(screen.getByRole('button', { name: 'Past games (1)' }));
      expect(screen.getByText(/Game 1.*Slot 1.*Court 1/)).toBeInTheDocument();
      expect(screen.getByText('21–17')).toBeInTheDocument();
    });

    it('drains to reduced capacity when a live game is completed by score', async () => {
      const user = userEvent.setup();
      seed(3);
      render(<BadmintonPlanner />);
      await start(user, 3);
      expect(within(sectionFor('Current game')).getAllByText('● LIVE')).toHaveLength(3);

      await user.click(screen.getByRole('button', { name: 'Remove court' }));
      expect(stored('bp-courtOverrides')).toEqual({ 2: 2 });
      const firstLane = lane(1);
      const scores = within(firstLane).getAllByRole('spinbutton');
      fireEvent.change(scores[0]!, { target: { value: '21' } });
      fireEvent.change(scores[1]!, { target: { value: '10' } });

      expect(within(sectionFor('Current game')).getAllByText('● LIVE')).toHaveLength(2);
      expect(stored('bp-scores').s1c0).toMatchObject({ a: '21', b: '10', applied: true });
      expect(stored('bp-winloss')).toEqual(expect.any(Object));
      const afterScore = stored('bp-scores');
      const afterWinLoss = stored('bp-winloss');

      await user.click(screen.getByRole('button', { name: 'Undo last action' }));
      expect(within(sectionFor('Current game')).getAllByText('● LIVE')).toHaveLength(3);
      expect(stored('bp-courtOverrides')).toEqual({ 2: 2 });
      expect(stored('bp-scores').s1c0).toMatchObject({ applied: false });
      expect(stored('bp-winloss')).not.toEqual(afterWinLoss);
      expect(stored('bp-scores')).not.toEqual(afterScore);
    });

    describe.each(['Setup Apply', 'Add court', 'Remove court'] as const)('confirmed %s auto-archive', command => {
      it.each(['success', 'cancel', 'failure'] as const)('archives only a successful confirmation: %s', async outcome => {
        const user = userEvent.setup();
        const original = seed();
        const existing = [{ id: 7, tag: 'Existing plan', result: original, savedAt: new Date().toISOString() }];
        localStorage.setItem('bp-saved-plans', JSON.stringify(existing));
        localStorage.setItem('bp-is-confirmed', 'true');
        render(<BadmintonPlanner />);
        await start(user, 2);
        const liveBefore = [stableCourtText(lane(1)), stableCourtText(lane(2))];
        const request = async () => {
          if (command === 'Setup Apply') {
            await user.click(screen.getByRole('button', { name: 'Setup' }));
            await user.click(screen.getByRole('button', { name: '3C' }));
            await user.click(screen.getByRole('button', { name: 'Apply' }));
          } else await user.click(screen.getByRole('button', { name: command }));
        };
        await request();
        expect(stored('bp-saved-plans')).toEqual(existing);
        if (outcome === 'cancel') {
          await user.click(screen.getByRole('button', { name: 'Cancel' }));
        } else {
          // Simulate the scheduler's null failure contract, not the archive callback.
          if (outcome === 'failure') vi.spyOn(scheduler, 'generateSchedule').mockReturnValueOnce(null);
          await user.click(screen.getByRole('button', { name: 'Update upcoming games' }));
        }
        if (outcome !== 'success') {
          expect(stored('bp-saved-plans')).toEqual(existing);
          expect(stored('bp-result')).toEqual(original);
          expect(stored('bp-is-confirmed')).toBe(true);
          if (outcome === 'failure') expect(screen.getByRole('status', { name: 'Session change' })).toHaveTextContent('Unable to update');
          // A retry archives once, not once for the failed/cancelled attempt too.
          await request();
          await user.click(screen.getByRole('button', { name: 'Update upcoming games' }));
        }
        const saved = stored('bp-saved-plans');
        expect(saved).toHaveLength(2);
        expect(saved[0]).toMatchObject({ tag: '', result: original });
        expect(saved.slice(1)).toEqual(existing);
        expect(stored('bp-is-confirmed')).toBe(false);
        expect(stored('bp-result').schedule[0]).toEqual(original.schedule[0]);
        expect(stored('bp-courtOverrides')).toEqual({ 2: command === 'Remove court' ? 1 : 3 });
        expect(stableCourtText(lane(1))).toBe(liveBefore[0]);
        expect(stableCourtText(lane(2))).toBe(liveBefore[1]);
        expect(screen.getByRole('button', { name: 'Saved plans (2)' })).toBeInTheDocument();
        // Subsequent unconfirmed updates must not archive again.
        await request();
        expect(stored('bp-saved-plans')).toEqual(saved);
      });
    });

    it('cancels a confirmed change without mutation and confirms only future games', async () => {
      const user = userEvent.setup();
      seed();
      localStorage.setItem('bp-is-confirmed', 'true');
      render(<BadmintonPlanner />);
      await start(user, 2);
      const before = localStorage.getItem('bp-result');
      await user.click(screen.getByRole('button', { name: 'Add court' }));
      const dialog = screen.getByRole('dialog', { name: 'Update upcoming games?' });
      expect(dialog).toHaveTextContent(/slot 2.*3 courts/);
      expect(localStorage.getItem('bp-result')).toBe(before);
      await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
      expect(localStorage.getItem('bp-result')).toBe(before);
      expect(stored('bp-is-confirmed')).toBe(true);
      await user.click(screen.getByRole('button', { name: 'Add court' }));
      await user.click(screen.getByRole('button', { name: 'Update upcoming games' }));
      expect(stored('bp-is-confirmed')).toBe(false);
      expect(stored('bp-courtOverrides')).toEqual({ 2: 3 });
      expect(stored('bp-result').schedule[0]).toEqual(JSON.parse(before!).schedule[0]);
    });

    it('cancels a confirmed departure with Escape before applying it to future games', async () => {
      const user = userEvent.setup();
      seed();
      localStorage.setItem('bp-is-confirmed', 'true');
      render(<BadmintonPlanner />);
      await start(user, 2);
      const rosterBefore = stored('bp-players');
      const scheduleBefore = stored('bp-result');
      await user.click(availability('P1').getByRole('button', { name: 'Leaving' }));
      expect(screen.getByRole('dialog', { name: 'Update upcoming games?' })).toHaveTextContent('P1 leaving from slot 2');
      await user.keyboard('{Escape}');
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(stored('bp-players')).toEqual(rosterBefore);
      expect(stored('bp-result')).toEqual(scheduleBefore);
      expect(stored('bp-is-confirmed')).toBe(true);
      await user.click(availability('P1').getByRole('button', { name: 'Leaving' }));
      await user.click(screen.getByRole('button', { name: 'Update upcoming games' }));
      expect(stored('bp-is-confirmed')).toBe(false);
      expect(stored('bp-players')[0].leavesAt).toBe(0);
      expect(stored('bp-result').schedule[0]).toEqual(scheduleBefore.schedule[0]);
    });

    it('applies selected Setup capacity through the same confirmation and future-only boundary', async () => {
      const user = userEvent.setup();
      seed();
      localStorage.setItem('bp-is-confirmed', 'true');
      render(<BadmintonPlanner />);
      await start(user, 2);
      const before = stored('bp-result').schedule.slice(0, 3);
      await user.click(screen.getByRole('button', { name: 'Setup' }));
      fireEvent.change(screen.getByRole('spinbutton', { name: 'Regenerate from slot' }), { target: { value: '4' } });
      await user.click(screen.getByRole('button', { name: '4C' }));
      await user.click(screen.getByRole('button', { name: 'Apply' }));
      const dialog = screen.getByRole('dialog', { name: 'Update upcoming games?' });
      expect(dialog).toHaveTextContent(/slot 4.*4 courts/);
      await user.click(within(dialog).getByRole('button', { name: 'Update upcoming games' }));
      expect(stored('bp-result').schedule.slice(0, 3)).toEqual(before);
      expect(stored('bp-courtOverrides')).toEqual({ 4: 4 });
    });

    it('explains unfilled future courts without dropping the current game', async () => {
      const user = userEvent.setup();
      seed(1, Array.from({ length: 4 }, (_, i) => ({ name: `P${i + 1}`, gender: 'M', availFrom: 0, availTo: 5 })));
      render(<BadmintonPlanner />);
      await start(user, 1);
      await user.click(availability('P1').getByRole('button', { name: 'Leaving' }));
      expect(within(sectionFor('Next game')).getByText(/fewer than four eligible players/i)).toBeInTheDocument();
      expect(within(lane(1)).getByRole('button', { name: 'Finish game' })).toBeEnabled();
    });

    it('disables future changes while the final slot stays live', async () => {
      const user = userEvent.setup();
      const plan = seed(1);
      localStorage.setItem('bp-result', JSON.stringify({ ...plan, schedule: plan.schedule.slice(0, 1) }));
      localStorage.setItem('bp-totalMinutes', '15');
      render(<BadmintonPlanner />);
      await start(user, 1);
      expect(screen.getByRole('button', { name: 'Add court' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Remove court' })).toBeDisabled();
      expect(availability('P1').getByRole('button', { name: 'Leaving' })).toBeDisabled();
      expect(within(lane(1)).getByRole('button', { name: 'Finish game' })).toBeEnabled();
    });

    it.each(['import', 'saved'] as const)('clears previous session overrides on %s load', async source => {
      const user = userEvent.setup();
      const plan = seed();
      localStorage.setItem('bp-courtOverrides', JSON.stringify({ 1: 5 }));
      localStorage.setItem('bp-player-level-scale', '5');
      localStorage.setItem('bp-saved-plans', JSON.stringify([{ id: 7, tag: 'Replacement', result: plan, savedAt: new Date().toISOString() }]));
      render(<BadmintonPlanner />);
      await user.click(screen.getByRole('button', { name: 'Remove court' }));
      expect(screen.getByRole('status', { name: 'Session change' })).toBeInTheDocument();
      if (source === 'saved') {
        await user.click(screen.getByRole('button', { name: 'Saved plans (1)' }));
        await user.click(screen.getByRole('button', { name: 'Load' }));
      } else {
        await user.click(screen.getByRole('button', { name: 'Setup' }));
        await user.click(screen.getByRole('button', { name: 'Import' }));
        await user.type(screen.getByPlaceholderText(/Badminton Schedule/), '--- Slot 1 (~0-15m) ---\n  P1 & P2  vs  P3 & P4');
        await user.click(within(screen.getByText('Import schedule from text').parentElement!).getByRole('button', { name: 'Import' }));
      }
      expect(stored('bp-courtOverrides')).toEqual({});
      expect(screen.queryByRole('status', { name: 'Session change' })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Add court' })).toBeEnabled();
    });
  });

  describe.each(['firebase', 'api', 'hash'] as const)('opening a %s share', source => {
    it.each(['about', 'archive'] as const)('selects Live session without replacing the personal %s selection', async activeTab => {
      const payload: SharePayload = {
        v: 1,
        p: [['Shared A', 'M'], ['Shared B', 'M'], ['Shared C', 'F'], ['Shared D', 'F']],
        cfg: { g: 15, c: 1 },
        slots: [{ s: 1, c: [[[0, 1], [2, 3]]], sit: [] }],
      };
      localStorage.setItem('bp-active-tab', JSON.stringify(activeTab));
      localStorage.setItem('bp-courtOverrides', JSON.stringify({ 1: 5 }));
      localStorage.setItem('bp-player-level-scale', '5');
      localStorage.setItem('bp-players', JSON.stringify(Array.from({ length: 12 }, (_, i) => ({ ...makePlayer(`P${i + 1}`), level: 2 }))));
      const personalResult = localStorage.getItem('bp-result');
      const personalPlayers = localStorage.getItem('bp-players');
      if (source === 'firebase') {
        vi.mocked(isFirebaseConfigured).mockReturnValue(true);
        vi.mocked(fetchShare).mockResolvedValue({ status: 'ok', data: payload });
        window.history.replaceState(null, '', '/?share=explicit-session');
      } else if (source === 'api') {
        window.SHARE_API_BASE = 'https://share.example.test';
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ data: payload }), { status: 200 }));
        window.history.replaceState(null, '', '/?share=explicit-session');
      } else {
        window.history.replaceState(null, '', `/#share=${btoa(JSON.stringify(payload))}`);
      }

      const { unmount } = render(<BadmintonPlanner />);
      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'Live session' })).toHaveAttribute('aria-current', 'page');
        expect(sectionFor('Current game')).toHaveTextContent('Shared A');
        expect(sectionFor('Current game')).toHaveTextContent('Shared D');
      });
      expect(JSON.parse(localStorage.getItem('bp-active-tab')!)).toBe(activeTab);
      expect(localStorage.getItem('bp-result')).toBe(personalResult);
      expect(localStorage.getItem('bp-players')).toBe(personalPlayers);
      expect(JSON.parse(localStorage.getItem('bp-courtOverrides')!)).toEqual({ 1: 5 });
      expect(screen.getByRole('button', { name: 'Remove court' })).toBeDisabled();

      unmount();
      sessionStorage.clear();
      window.history.replaceState(null, '', '/');
      render(<BadmintonPlanner />);
      expect(screen.getByRole('button', { name: activeTab === 'about' ? 'How it works' : /^Saved plans/ })).toHaveAttribute('aria-current', 'page');
    });
  });

  it('imports complete organizer setup as a local session without joining or crediting its source', async () => {
    const transferred:Player[]=Array.from({length:12},(_,i)=>({id:`transfer-${i}`,name:`Transferred ${i+1}`,gender:i<4?'F':'M',level:i===0?5:3,availFrom:0,availTo:5,aliases:i===0?['Alias']:[]}));
    const plan={...generateSchedule(transferred,6,[3,3,3,3,3,3])!,planId:'computer-plan'};
    const completed=[{slot:1,court:0}];
    const source={players:transferred,playerHistory:[{id:'friend',name:'Friend',gender:'F',level:2}],result:plan,totalMinutes:90,gameMinutes:15,numCourts:3,extraCourt:{enabled:false,startMin:30,durationMin:60},courtOverrides:{},staggerMode:'custom',sessionStart:'20:30',scores:{},isConfirmed:true,liveGames:[{slot:1,court:1},{slot:1,court:2}],completedGames:completed,playedGames:migratePlayedGames(plan,transferred,completed,{}),historyEpoch:2,suspendedPlayerNames:[],preferMixedTeams:true,preferredPairs:[[transferred[0]!.name,transferred[4]!.name]],fromSlot:2,fromSlotCourts:0} as unknown as PlannerState;
    const setup=organizerTransfer.buildOrganizerSetup(source,{...DEFAULT_QUALITY_WEIGHTS,levels:7});
    vi.spyOn(organizerTransfer,'decryptOrganizerSetup').mockResolvedValue(setup);
    vi.mocked(isFirebaseConfigured).mockReturnValue(true);
    vi.mocked(fetchShare).mockResolvedValue({status:'ok',data:{ciphertext:'private'}});
    vi.mocked(subscribeShare).mockClear();vi.mocked(commitShare).mockClear();
    localStorage.setItem('bp-player-history',JSON.stringify([{id:'local',name:'Local friend',gender:'M',level:4}]));
    window.history.replaceState(null,'','/?transfer=computer-copy#key=private-key');
    const {unmount}=render(<BadmintonPlanner/>);
    await screen.findByRole('button',{name:'Use on this device'});
    expect(JSON.parse(localStorage.getItem('bp-players')!)[0].name).toBe('P1');
    fireEvent.click(screen.getByRole('button',{name:'Use on this device'}));
    await waitFor(()=>expect(screen.getByRole('region',{name:'Session mode'})).toHaveTextContent('This device only'));
    expect(window.location.search+window.location.hash).toBe('');
    await waitFor(()=>expect(JSON.parse(localStorage.getItem('bp-players')!)[0]).toMatchObject({name:'Transferred 1',level:5,aliases:['Alias']}));
    expect(JSON.parse(localStorage.getItem('bp-preferred-pairs')!)).toEqual(source.preferredPairs);
    expect(JSON.parse(localStorage.getItem('bp-quality-weights')!).levels).toBe(7);
    expect(JSON.parse(localStorage.getItem('bp-played-games')!)).toHaveLength(1);
    expect(JSON.parse(localStorage.getItem('bp-live-games')!)).toHaveLength(2);
    const bank=JSON.parse(localStorage.getItem('bp-player-history')!);
    expect(bank.some((p:Player)=>p.name==='Friend'&&p.level===2)).toBe(true);
    expect(bank.some((p:Player)=>p.name==='Local friend'&&p.level===4)).toBe(true);
    expect(JSON.parse(localStorage.getItem('bp-winloss')!)).toEqual({});
    expect(subscribeShare).not.toHaveBeenCalled();expect(commitShare).not.toHaveBeenCalled();
    unmount();vi.mocked(fetchShare).mockClear();render(<BadmintonPlanner/>);
    expect(screen.getByRole('region',{name:'Session mode'})).toHaveTextContent('This device only');
    expect(fetchShare).not.toHaveBeenCalled();
    expect(screen.getByRole('button',{name:'Past games (1)'})).toBeInTheDocument();
  });

  it('confirms ending all courts, keeps the plan and restores the whole batch in one undo', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValue(true);
    try {
      localStorage.removeItem('bp-result');
      render(<BadmintonPlanner />);
      fireEvent.click(screen.getByRole('button', { name: /Generate/ }));
      fireEvent.click(await screen.findByRole('button', { name: 'Start session timers' }));
      const before = localStorage.getItem('bp-live-games');
      const plan = localStorage.getItem('bp-result');
      const end = screen.getByRole('button', { name: 'End all games' });
      fireEvent.click(end);
      expect(localStorage.getItem('bp-live-games')).toBe(before);
      fireEvent.click(end);
      expect(JSON.parse(localStorage.getItem('bp-live-games')!)).toEqual([]);
      expect(JSON.parse(localStorage.getItem('bp-played-games')!)).toHaveLength(2);
      expect(localStorage.getItem('bp-result')).toBe(plan);
      expect(JSON.parse(exportLiveQueueLogs()).logs).toContainEqual(expect.objectContaining({
        label: 'queue:outcome', details: expect.objectContaining({ reason: 'operator-end-all', actual: [] }),
      }));
      fireEvent.click(screen.getByTitle('Undo last action'));
      expect(localStorage.getItem('bp-live-games')).toBe(before);
      expect(JSON.parse(localStorage.getItem('bp-played-games')!)).toHaveLength(0);
    } finally { confirm.mockRestore(); }
  });

  it('starts one preparation clock and leaves it running when the other courts start', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000000);
    try {
      localStorage.removeItem('bp-result');
      const { unmount } = render(<BadmintonPlanner />);
      fireEvent.click(screen.getByRole('button', { name: /Generate/ }));
      fireEvent.click(await screen.findByRole('button', { name: 'Start timer on Court 2' }));
      expect(JSON.parse(localStorage.getItem('bp-live-games')!).map((g: { startedAt?: number }) => g.startedAt)).toEqual([undefined, 1000000]);
      const events = JSON.parse(exportLiveQueueLogs()).logs;
      expect(events.at(-1).sessionId).toBe(JSON.parse(localStorage.getItem('bp-result')!).planId);
      expect(events).toContainEqual(expect.objectContaining({ label: 'timer:start',
        details: expect.objectContaining({ at: 1000000, mode: 'individual', games: [expect.objectContaining({ court: 2 })] }) }));
      unmount();
      render(<BadmintonPlanner />);
      clock.mockReturnValue(2000000);
      fireEvent.click(screen.getByRole('button', { name: 'Start session timers' }));
      expect(JSON.parse(localStorage.getItem('bp-live-games')!).map((g: { startedAt?: number }) => g.startedAt)).toEqual([2000000, 1000000]);
    } finally { clock.mockRestore(); }
  });

  it('keeps preparation untimed, starts court clocks together and restores them after refresh', async () => {
    const clock=vi.spyOn(Date,'now').mockReturnValue(1000000);
    try {
      localStorage.removeItem('bp-result');
      const {unmount}=render(<BadmintonPlanner/>);
      fireEvent.click(screen.getByRole('button',{name:/Generate/}));
      const start=await screen.findByRole('button',{name:'Start session timers'});
      expect(JSON.parse(localStorage.getItem('bp-live-games')!).every((g:{startedAt?:number})=>g.startedAt===undefined)).toBe(true);
      clock.mockReturnValue(2000000);fireEvent.click(start);
      expect(screen.queryByRole('button',{name:'Start session timers'})).not.toBeInTheDocument();
      expect(JSON.parse(localStorage.getItem('bp-live-games')!).map((g:{startedAt:number})=>g.startedAt)).toEqual([2000000,2000000]);
      clock.mockReturnValue(2065000);fireEvent(document,new Event('visibilitychange'));
      expect(within(sectionFor('Current game')).getAllByText('Elapsed 01:05')).toHaveLength(2);
      unmount();render(<BadmintonPlanner/>);
      expect(within(sectionFor('Current game')).getAllByText('Elapsed 01:05')).toHaveLength(2);
      expect(JSON.parse(localStorage.getItem('bp-live-games')!)[0].startedAt).toBe(2000000);
    } finally {clock.mockRestore();}
  });

  it('uses venue court numbers from Setup and labels an added court', async () => {
    const user = userEvent.setup();
    render(<BadmintonPlanner />);
    await user.click(screen.getByRole('button', { name: 'Setup' }));
    const first = screen.getByLabelText('Court position 1');
    const second = screen.getByLabelText('Court position 2');
    await user.clear(first);
    await user.type(first, '4');
    await user.clear(second);
    await user.type(second, '5');
    await user.click(screen.getByRole('button', { name: 'Save court numbers' }));
    await user.click(screen.getByRole('button', { name: 'Live session' }));
    const current = within(sectionFor('Current game'));
    expect(current.getByRole('region', { name: 'Court 4' })).toBeInTheDocument();
    expect(current.getByRole('region', { name: 'Court 5' })).toBeInTheDocument();
    await user.type(screen.getByLabelText('New court number'), '2');
    await user.click(screen.getByRole('button', { name: 'Add court' }));
    expect(current.getByRole('region', { name: 'Court 2' })).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem('bp-court-numbers')!)).toEqual([4, 5, 2]);
  });

  it('reshuffles from the selected slot and keeps earlier slots and the live court', async () => {
    const user = userEvent.setup();
    render(<BadmintonPlanner />);
    const live = sectionFor('Current game');
    await user.click(within(live).getAllByRole('button', { name: 'Start game' })[0]!);
    const before = JSON.parse(localStorage.getItem('bp-result')!);
    const active = JSON.parse(localStorage.getItem('bp-live-games')!);
    await user.click(screen.getByText(/^Future games/));
    const reshuffle = screen.getByRole('button', { name: 'Reshuffle onwards from slot 3' });
    await user.click(reshuffle);
    expect(screen.getByRole('status', { name: 'Session change' })).toHaveTextContent(/from slot 3/);
    const after = JSON.parse(localStorage.getItem('bp-result')!);
    expect(after.schedule.slice(0, 2)).toEqual(before.schedule.slice(0, 2));
    expect(JSON.parse(localStorage.getItem('bp-live-games')!)).toEqual(active);
    expect(screen.queryByRole('button', { name: 'Reshuffle onwards from slot 1' })).not.toBeInTheDocument();
  });

  it('reshuffles from Court 2 while preserving Court 1 in the same slot', async () => {
    const user = userEvent.setup();
    const score = { a: '7', b: '5', applied: false, teamA: ['P1', 'P2'], teamB: ['P3', 'P4'] };
    localStorage.setItem('bp-scores', JSON.stringify({ s1c0: score }));
    render(<BadmintonPlanner />);
    const current = sectionFor('Current game');
    await user.click(within(current).getAllByRole('button', { name: 'Start game' })[0]!);
    const before = JSON.parse(localStorage.getItem('bp-result')!);
    const live = JSON.parse(localStorage.getItem('bp-live-games')!);
    const courtCard = within(current).getByRole('region', { name: 'Court 2' });
    await user.click(within(courtCard).getByRole('button', { name: 'Reshuffle onwards from court 2 in slot 1' }));
    expect(screen.getByRole('status', { name: 'Session change' })).toHaveTextContent(/from Court 2 in slot 1/);
    const after = JSON.parse(localStorage.getItem('bp-result')!);
    expect(after.schedule[0].courts[0]).toEqual(before.schedule[0].courts[0]);
    expect(after.schedule[0].courts).toHaveLength(2);
    expect(JSON.parse(localStorage.getItem('bp-live-games')!)).toEqual(live);
    expect(JSON.parse(localStorage.getItem('bp-scores')!).s1c0).toEqual(score);
  });

  it('lets only an admin manage court restrictions and blocks an already queued matchup', async () => {
    const user = userEvent.setup();
    window.ADMIN_PIN = '1234';
    const { unmount } = render(<BadmintonPlanner />);
    await user.click(screen.getByRole('button', { name: 'Setup' }));
    expect(screen.queryByRole('heading', { name: 'Court restrictions' })).not.toBeInTheDocument();
    await user.click(screen.getByTitle('Click to unlock score entry'));
    await user.type(screen.getByPlaceholderText('PIN'), '1234');
    await user.click(screen.getByRole('button', { name: 'Unlock' }));
    await user.selectOptions(screen.getByRole('combobox', { name: 'Restricted player 1' }), 'P1');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Restricted player 2' }), 'P2');
    await user.click(screen.getByRole('button', { name: 'Add restriction' }));
    expect(JSON.parse(localStorage.getItem('bp-court-restrictions')!)).toEqual([['P1', 'P2']]);

    await user.click(screen.getByRole('button', { name: 'Live session' }));
    const court = screen.getByRole('region', { name: /^Court 1$/ });
    expect(within(court).getByRole('button', { name: /^Waiting$/ })).toBeDisabled();
    expect(within(court).getByText(/Court restriction\. Edit the lineup/)).toBeInTheDocument();

    unmount();
    render(<BadmintonPlanner />);
    await user.click(screen.getByRole('button', { name: 'Setup' }));
    expect(screen.getByRole('button', { name: 'Remove restriction for P1 and P2' })).toBeVisible();
    await user.click(screen.getByTitle('Click to lock score entry'));
    expect(screen.queryByRole('button', { name: 'Remove restriction for P1 and P2' })).not.toBeInTheDocument();
  });

  it('shows level controls on admin unlock and refresh, and hides them on lock', async () => {
    window.ADMIN_PIN='1234';
    const {unmount}=render(<BadmintonPlanner/>);
    fireEvent.click(screen.getByRole('button',{name:'Setup'}));
    expect(screen.queryByRole('group',{name:'Level for P1'})).not.toBeInTheDocument();
    fireEvent.click(screen.getByTitle('Click to unlock score entry'));
    fireEvent.change(screen.getByPlaceholderText('PIN'),{target:{value:'1234'}});
    fireEvent.click(screen.getByRole('button',{name:'Unlock'}));
    const levels=screen.getByRole('group',{name:'Level for P1'});
    expect(levels).toBeVisible();
    const plan=JSON.parse(localStorage.getItem('bp-result')!);
    fireEvent.click(within(levels).getByRole('button',{name:'5'}));
    expect(within(levels).getByRole('button',{name:'5'})).toHaveAttribute('aria-pressed','true');
    expect(JSON.parse(localStorage.getItem('bp-result')!)).toEqual(plan);
    unmount();render(<BadmintonPlanner/>);
    expect(screen.getByRole('group',{name:'Level for P1'})).toBeVisible();
    expect(within(screen.getByRole('group',{name:'Level for P1'})).getByRole('button',{name:'5'})).toHaveAttribute('aria-pressed','true');
    fireEvent.click(screen.getByTitle('Click to lock score entry'));
    expect(screen.queryByRole('group',{name:'Level for P1'})).not.toBeInTheDocument();
  });

  it('merges existing bank duplicates and reuses the saved record when the roster is pasted', async () => {
    const user = userEvent.setup();
    localStorage.setItem('bp-bank-level-scale', '5');
    localStorage.setItem('bp-player-history', JSON.stringify([
      { id: 'chelsea', name: 'Chelsea Lee', gender: 'F', level: 4, aliases: ['Chel'] },
      { id: 'duplicate', name: '  chelsea  lee ', gender: 'F', level: 3, aliases: ['Chels'] },
      { id: 'other', name: 'Chelsea Lee', gender: 'M', level: 2 },
    ]));
    render(<BadmintonPlanner />);
    await user.click(screen.getByRole('button', { name: 'Setup' }));
    await user.click(screen.getByText('Paste roster', { exact: true }));
    await user.click(screen.getByLabelText('Paste attendee list'));
    await user.paste('Chels');
    await user.click(screen.getByRole('button', { name: 'Preview names' }));
    await user.click(screen.getByRole('button', { name: 'Replace roster with 1 player' }));

    const bank: Player[] = JSON.parse(localStorage.getItem('bp-player-history')!);
    expect(bank.filter(player => player.name.trim().toLowerCase().replace(/\s+/g, ' ') === 'chelsea lee'))
      .toEqual([
        expect.objectContaining({ id: 'chelsea', name: 'Chelsea Lee', gender: 'F', level: 4, aliases: ['Chel', 'Chels'] }),
        expect.objectContaining({ id: 'other', name: 'Chelsea Lee', gender: 'M', level: 2 }),
      ]);
    expect(JSON.parse(localStorage.getItem('bp-players')!)).toEqual([
      expect.objectContaining({ id: 'chelsea', name: 'Chelsea Lee', level: 4 }),
    ]);
  });

  it('keeps pasted guests on the roster without automatically banking them', async () => {
    const user = userEvent.setup();
    const { unmount } = render(<BadmintonPlanner />);
    await user.click(screen.getByRole('button', { name: 'Setup' }));
    await user.click(screen.getByText('Paste roster', { exact: true }));
    await user.click(screen.getByLabelText('Paste attendee list'));
    await user.paste('Chelsey\nSkye ( suebin +2 )\nKahn( suebin+1 )\nSuebin +3');
    await user.click(screen.getByRole('button', { name: 'Preview names' }));
    await user.click(screen.getByRole('button', { name: 'Replace roster with 4 players' }));
    expect(JSON.parse(localStorage.getItem('bp-players')!).map((p: Player) => p.name))
      .toEqual(['Chelsey', 'Skye', 'Kahn', 'Suebin +3']);
    const bank = JSON.parse(localStorage.getItem('bp-player-history')!).map((p: Player) => p.name);
    expect(bank).toContain('Chelsey');
    for (const guest of ['Skye', 'Kahn', 'Suebin +3']) expect(bank).not.toContain(guest);

    unmount();
    render(<BadmintonPlanner />);
    const reloadedGuests: Player[] = JSON.parse(localStorage.getItem('bp-players')!);
    expect(reloadedGuests.filter(player => player.sessionGuest).map(player => player.name))
      .toEqual(['Skye', 'Kahn', 'Suebin +3']);
    expect(JSON.parse(localStorage.getItem('bp-player-history')!)).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'Skye' }),
    ]));
  });

  it('manages roster and bank-only levels in an admin tab', async () => {
    const user = userEvent.setup();
    window.ADMIN_PIN = '1234';
    localStorage.setItem('bp-player-history', JSON.stringify([{ name: 'Bank only', gender: 'F', level: 3 }]));
    const { unmount } = render(<BadmintonPlanner />);
    expect(screen.queryByRole('button', { name: 'Levels' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByTitle('Click to unlock score entry'));
    fireEvent.change(screen.getByPlaceholderText('PIN'), { target: { value: '1234' } });
    fireEvent.click(screen.getByRole('button', { name: 'Unlock' }));
    fireEvent.click(screen.getByRole('button', { name: 'Levels' }));
    const setLevel = (name: string, value: string) =>
      fireEvent.change(screen.getByRole('combobox', { name: 'Level for ' + name }), { target: { value } });
    setLevel('P1', '5');
    setLevel('Bank only', '4');
    const levelSections = screen.getAllByRole('region', { name: /^Level \d/ });
    expect(levelSections.slice(0, 2).map(section => within(section).getByRole('heading').textContent))
      .toEqual(['Level 5 (1)', 'Level 4 (1)']);
    expect(within(levelSections[0]!).getByRole('combobox', { name: 'Level for P1' })).toBeInTheDocument();
    expect(within(levelSections[1]!).getByRole('combobox', { name: 'Level for Bank only' })).toBeInTheDocument();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Find a player' }), { target: { value: 'Bank only' } });
    await user.click(screen.getByText('Copy or export levels'));
    const exportLink = screen.getByRole('link', { name: 'Export CSV' });
    expect(exportLink).toHaveAttribute('download', 'badminton-player-levels.csv');
    const csv = decodeURIComponent(exportLink.getAttribute('href')!.split(',')[1]!);
    expect(csv).toContain('"Bank only","F",4');
    expect(csv).toContain('"P1","M",5');
    await user.click(screen.getByRole('button', { name: 'Copy JSON' }));
    expect(JSON.parse(await navigator.clipboard.readText())).toEqual(expect.arrayContaining([
      { name: 'Bank only', gender: 'F', level: 4, aliases: [] },
      { name: 'P1', gender: 'M', level: 5, aliases: [] },
    ]));
    expect(screen.getByText('Player levels copied.')).toHaveAttribute('role', 'status');
    await user.click(screen.getByRole('button', { name: 'Copy names and levels' }));
    const plainText = await navigator.clipboard.readText();
    expect(plainText.split('\n')).toEqual([
      'Group 5 (P1)',
      'Group 4 (Bank only)',
      expect.stringMatching(/^Group 3 \(P10, P11, P12, .*\)$/),
    ]);
    expect(JSON.parse(localStorage.getItem('bp-player-history')!)).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'P1', level: 5 }),
      expect.objectContaining({ name: 'Bank only', level: 4 }),
    ]));
    expect(JSON.parse(localStorage.getItem('bp-players')!)).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'Bank only' }),
    ]));

    unmount();
    render(<BadmintonPlanner />);
    expect(screen.getByRole('button', { name: 'Levels' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('combobox', { name: 'Level for Bank only' })).toHaveValue('4');
    fireEvent.click(screen.getByTitle('Click to lock score entry'));
    expect(screen.queryByRole('button', { name: 'Levels' })).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Level for Bank only' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Export CSV' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Copy JSON' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Copy names and levels' })).not.toBeInTheDocument();
  });

  it('keeps the device-only mode and level guidance visible across Live and Setup', async () => {
    const user = userEvent.setup();
    render(<BadmintonPlanner />);
    const mode = screen.getByRole('region', { name: 'Session mode' });
    expect(mode).toHaveTextContent('This device only');
    expect(mode).toHaveTextContent('Schedule edits stay in this browser');
    expect(mode).toHaveTextContent('Private levels: Setup → Players');
    await user.click(screen.getByRole('button', { name: 'Setup' }));
    expect(mode).toBeVisible();
    expect(mode).toHaveTextContent('This device only');
    expect(mode).not.toHaveTextContent('autosave to the shared session');
  });

  describe('shared session autosave and controls', () => {
    function sharedCloud() {
      const players: Player[] = Array.from({ length: 12 }, (_, i) => ({ id: `shared-${i}`, name: `Shared ${i + 1}`, gender: 'M', availFrom: 0, availTo: 5 }));
      const plan = generateSchedule(players, 6, Array(6).fill(2), 0, null, null, {})!;
      let current: SharePayload = { ...buildSharePayload({ result: plan, playersWithAvailability: players, gameMinutes: 10, numCourts: 2, scores: {}, isConfirmed: false,
        settings: { totalMinutes: 60, sessionStart: '19:30', staggerMode: 'none' },
        runtime: { live: [{ slot: 1, court: 0 }, { slot: 1, court: 1 }], completed: [] },
      })!, revision: 0 };
      let listener: ((data: SharePayload | null) => void) | undefined;
      vi.mocked(isFirebaseConfigured).mockReturnValue(true);
      vi.mocked(fetchShare).mockImplementation(async () => ({ status: 'ok', data: structuredClone(current) }));
      vi.mocked(subscribeShare).mockImplementation((_id, next) => { listener = next; return () => { listener = undefined; }; });
      vi.mocked(commitShare).mockImplementation(async (_id, revision, payload) => {
        const next = commitSharedSnapshot(current, revision, payload);
        if (!next) throw Object.assign(new Error('conflict'), { code: 'share/conflict' });
        current = next; listener?.(current); return structuredClone(current);
      });
      vi.mocked(performShareAction).mockImplementation(async (_id, action) => {
        const next = applySharedAction(current, action);
        if (!next) throw Object.assign(new Error('blocked'), { code: 'share/action-blocked' });
        current = next; listener?.(current); return structuredClone(current);
      });
      window.history.replaceState(null, '', '/?share=test-session');
      return { read: () => current };
    }
    it('reuses the shared player link only after pending edits are acknowledged', async () => {
      const cloud = sharedCloud();
      vi.mocked(createShare).mockClear();
      Object.defineProperty(document, 'execCommand', { configurable: true, value: vi.fn(() => true) });
      render(<BadmintonPlanner />);
      await screen.findByText('Shared session saved');
      let acknowledge!: (payload: SharePayload) => void;
      vi.mocked(commitShare).mockClear();
      vi.mocked(commitShare).mockImplementationOnce(() => new Promise(resolve => { acknowledge = resolve; }));
      fireEvent.click(screen.getByRole('button', { name: 'Setup' }));
      fireEvent.change(screen.getByLabelText('Gender for roster Shared 1'), { target: { value: 'F' } });
      await waitFor(() => expect(commitShare).toHaveBeenCalled());
      expect(screen.getByRole('button', { name: 'Copy player link' })).toBeDisabled();
      expect(screen.queryByRole('textbox', { name: 'Player link' })).not.toBeInTheDocument();
      const sent = vi.mocked(commitShare).mock.calls.at(-1)![2];
      acknowledge({ ...sent, revision: (cloud.read().revision ?? 0) + 1 });
      await waitFor(() => expect(screen.getByRole('button', { name: 'Copy player link' })).toBeEnabled());
      fireEvent.click(screen.getByRole('button', { name: 'Copy player link' }));
      await screen.findByRole('textbox', { name: 'Player link' });
      expect(screen.getByRole('textbox', { name: 'Player link' })).toHaveValue(`${window.location.origin}/?share=test-session&view=players`);
      expect(createShare).not.toHaveBeenCalled();
    });
    it('retains the organizer draft and URL when the player-link flush fails', async () => {
      sharedCloud();
      render(<BadmintonPlanner />);
      await screen.findByText('Shared session saved');
      vi.mocked(commitShare).mockRejectedValueOnce(Object.assign(new Error('offline'), { code: 'unavailable' }));
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      fireEvent.click(screen.getByRole('button', { name: 'Setup' }));
      fireEvent.change(screen.getByLabelText('Gender for roster Shared 1'), { target: { value: 'F' } });
      await screen.findByText('Offline — changes retained on this device');
      fireEvent.click(screen.getByRole('button', { name: 'Copy player link' }));
      await waitFor(() => expect(screen.getAllByRole('alert').some(alert => alert.textContent?.includes('Latest changes are not published'))).toBe(true));
      expect(screen.queryByRole('textbox', { name: 'Player link' })).not.toBeInTheDocument();
      expect(screen.getByLabelText('Gender for roster Shared 1')).toHaveValue('F');
      expect(window.location.search).toBe('?share=test-session');
      expect(sessionStorage.getItem('bp-share-draft:test-session')).toContain('"F"');
    });
    it('does not reattach a fresh link that finishes publishing after the organizer detaches', async () => {
      sharedCloud();
      Object.defineProperty(document, 'execCommand', { configurable: true, value: vi.fn(() => true) });
      render(<BadmintonPlanner />);
      await screen.findByText('Shared session saved');
      fireEvent.click(screen.getByRole('button', { name: 'Copy player link' }));
      await screen.findByRole('textbox', { name: 'Player link' });
      let acknowledge!: (id: string) => void;
      vi.mocked(createShare).mockImplementationOnce(() => new Promise(resolve => { acknowledge = resolve; }));
      fireEvent.click(screen.getByRole('button', { name: 'Generate a fresh link instead' }));
      await waitFor(() => expect(acknowledge).toBeTypeOf('function'));
      fireEvent.click(screen.getByRole('button', { name: 'Use on this device' }));
      await waitFor(() => expect(screen.getByRole('region', { name: 'Session mode' })).toHaveTextContent('This device only'));
      acknowledge('late-fresh-link');
      await waitFor(() => expect(screen.getByRole('button', { name: 'Share player link' })).toBeEnabled());
      expect(screen.getByRole('region', { name: 'Session mode' })).toHaveTextContent('This device only');
      expect(window.location.search).toBe('');
      expect(sessionStorage.getItem('bp-is-shared-session')).toBe('false');
      expect(sessionStorage.getItem('bp-share-id')).toBeNull();
      expect(fetchShare).not.toHaveBeenCalledWith('late-fresh-link');
      expect(screen.queryByRole('textbox', { name: 'Player link' })).not.toBeInTheDocument();
    });
    it('starts shared session timers once without completing games or autosaving every tick',async()=>{
      const cloud=sharedCloud();const clock=vi.spyOn(Date,'now').mockReturnValue(2000000);
      try{
        render(<BadmintonPlanner/>);await screen.findByText('Shared session saved');
        const calls=vi.mocked(commitShare).mock.calls.length;
        fireEvent.click(screen.getByRole('button',{name:'Start session timers'}));
        await waitFor(()=>expect(cloud.read().runtime?.live?.map(g=>g.startedAt)).toEqual([2000000,2000000]));
        expect(cloud.read().runtime?.completed).toHaveLength(0);
        clock.mockReturnValue(2065000);fireEvent(document,new Event('visibilitychange'));
        expect(within(sectionFor('Current game')).getAllByText('Elapsed 01:05')).toHaveLength(2);
        expect(vi.mocked(commitShare).mock.calls.length).toBe(calls);
      }finally{clock.mockRestore();}
    });
    it('lets an unlocked shared-session admin edit private levels without publishing them', async () => {
      const cloud=sharedCloud();
      const existing=cloud.read().p.map(([name,gender],i)=>({id:cloud.read().ids![i],name,gender,level:2,availFrom:0,availTo:5}));
      localStorage.setItem('bp-players',JSON.stringify(existing));localStorage.setItem('bp-player-history',JSON.stringify(existing));
      localStorage.setItem('bp-player-level-scale','5');localStorage.setItem('bp-bank-level-scale','5');
      const {unmount}=render(<BadmintonPlanner/>);
      await screen.findByText('Shared session saved');
      fireEvent.click(screen.getByRole('button',{name:'Setup'}));
      const levels=screen.getByRole('group',{name:'Level for Shared 1'});
      expect(levels).toBeVisible();
      const commits=vi.mocked(commitShare).mock.calls.length;
      fireEvent.click(within(levels).getByRole('button',{name:'5'}));
      expect(within(levels).getByRole('button',{name:'5'})).toHaveAttribute('aria-pressed','true');
      expect(JSON.parse(localStorage.getItem('bp-player-history')!).some((p:Player)=>p.name==='Shared 1'&&p.level===5)).toBe(true);
      await new Promise(resolve=>setTimeout(resolve,450));
      expect(vi.mocked(commitShare).mock.calls.length).toBe(commits);
      expect(JSON.stringify(cloud.read())).not.toMatch(/"level"|"levels"/);
      expect(JSON.parse(localStorage.getItem('bp-players')!)[0].level).toBe(2);
      unmount();render(<BadmintonPlanner/>);
      await screen.findByText('Shared session saved');
      fireEvent.click(screen.getByRole('button',{name:'Setup'}));
      expect(within(screen.getByRole('group',{name:'Level for Shared 1'})).getByRole('button',{name:'5'})).toHaveAttribute('aria-pressed','true');
    });
    it('keeps shared mode, autosave and private-level restrictions explicit after a remembered-share refresh', async () => {
      sharedCloud();
      const { unmount } = render(<BadmintonPlanner />);
      await waitFor(() => expect(screen.getByText('Shared session saved')).toBeInTheDocument());
      let mode = screen.getByRole('region', { name: 'Session mode' });
      expect(mode).toHaveTextContent('Shared session');
      expect(mode).toHaveTextContent('Organizer edits autosave to this shared session');
      expect(mode).toHaveTextContent('Level changes stay on this device');
      unmount();
      window.history.replaceState(null, '', '/');
      render(<BadmintonPlanner />);
      await waitFor(() => expect(screen.getByText('Shared session saved')).toBeInTheDocument());
      mode = screen.getByRole('region', { name: 'Session mode' });
      expect(mode).toHaveTextContent('Shared session');
      expect(mode).not.toHaveTextContent('This device only');
    });
    it('labels a one-time shared snapshot without promising live autosave', async () => {
      const cloud = sharedCloud();
      vi.mocked(isFirebaseConfigured).mockReturnValue(false);
      window.history.replaceState(null, '', '/#share=' + btoa(JSON.stringify(cloud.read())));
      render(<BadmintonPlanner />);
      const mode = screen.getByRole('region', { name: 'Session mode' });
      await waitFor(() => expect(mode).toHaveTextContent('Shared snapshot'));
      expect(mode).toHaveTextContent('Changes stay in this browser until you publish them');
      expect(mode).not.toHaveTextContent('autosave');
    });
    it('does not discard a retained Finish when a cold shared-session connection fails', async () => {
      const cloud=sharedCloud();
      sessionStorage.setItem('bp-share-draft:test-session',JSON.stringify({base:cloud.read(),draft:cloud.read()}));
      const pending=JSON.stringify({type:'finish',id:'unconfirmed',gameId:'pending-game'});
      sessionStorage.setItem('bp-share-action:test-session',pending);
      vi.mocked(fetchShare).mockRejectedValue(new Error('offline'));
      render(<BadmintonPlanner/>);
      await waitFor(()=>expect(screen.getByText('Offline — changes retained on this device')).toBeInTheDocument());
      fireEvent.click(screen.getByRole('button',{name:'Use on this device'}));
      expect(screen.getByRole('region',{name:'Session mode'})).toHaveTextContent('Shared session');
      expect(sessionStorage.getItem('bp-share-action:test-session')).toBe(pending);
      expect(window.location.search).toBe('?share=test-session');
    });
    it('keeps the loaded session as a durable local copy and stops shared updates', async () => {
      sharedCloud();
      const { unmount } = render(<BadmintonPlanner />);
      await waitFor(() => expect(screen.getByText('Shared session saved')).toBeInTheDocument());
      const names=JSON.parse(localStorage.getItem('bp-players')!).map((p:Player)=>p.name);
      expect(names[0]).toBe('P1');
      const commits=vi.mocked(commitShare).mock.calls.length;
      fireEvent.click(screen.getByRole('button',{name:'Use on this device'}));
      await waitFor(()=>expect(screen.getByRole('region',{name:'Session mode'})).toHaveTextContent('This device only'));
      expect(window.location.search).toBe('');
      expect(sessionStorage.getItem('bp-is-shared-session')).toBe('false');
      expect(sessionStorage.getItem('bp-share-id')).toBeNull();
      fireEvent.click(screen.getByRole('button',{name:'Setup'}));
      expandPlayers();
      expect(screen.getByTitle('Private level used for balancing')).toBeVisible();
      await waitFor(()=>expect(JSON.parse(localStorage.getItem('bp-players')!)[0].name).toBe('Shared 1'));
      expect(screen.getByRole('button',{name:'Download previous device setup'})).toBeInTheDocument();
      unmount();vi.mocked(fetchShare).mockClear();vi.mocked(subscribeShare).mockClear();
      render(<BadmintonPlanner />);
      expect(screen.getByRole('region',{name:'Session mode'})).toHaveTextContent('This device only');
      expect(fetchShare).not.toHaveBeenCalled();expect(subscribeShare).not.toHaveBeenCalled();
      expect(vi.mocked(commitShare).mock.calls.length).toBe(commits);
      expect(JSON.parse(localStorage.getItem('bp-live-games')!)).toHaveLength(2);
    });
    it('opens the explicit URL share instead of a different share remembered in the same tab', async () => {
      sessionStorage.setItem('bp-share-id', JSON.stringify('previous-share'));
      sessionStorage.setItem('bp-is-shared-session', 'true');
      sharedCloud();
      render(<BadmintonPlanner />);
      await waitFor(() => expect(screen.getByText('Shared session saved')).toBeInTheDocument());
      expect(fetchShare).toHaveBeenLastCalledWith('test-session');
      expect(sessionStorage.getItem('bp-share-id')).toBe(JSON.stringify('test-session'));
    });
    it('autosaves a metadata edit and restores the shared settings and edit after remount', async () => {
      const cloud = sharedCloud();
      const { unmount } = render(<BadmintonPlanner />);
      await waitFor(() => expect(screen.getByText('Shared session saved')).toBeInTheDocument());
      expect(sectionFor('Current game')).toHaveTextContent('Shared');
      fireEvent.click(screen.getByRole('button', { name: 'Setup' }));
      fireEvent.change(screen.getByLabelText('Gender for roster Shared 1'), { target: { value: 'F' } });
      await waitFor(() => expect(cloud.read().p[0]?.[1]).toBe('F'));
      const lineups = cloud.read().slots;
      expect(cloud.read().cfg).toMatchObject({ totalMinutes: 60, g: 10, sessionStart: '19:30' });
      unmount();
      render(<BadmintonPlanner />);
      await waitFor(() => expect(screen.getByText('Shared session saved')).toBeInTheDocument());
      expect(cloud.read().slots).toEqual(lineups);
      fireEvent.click(screen.getByRole('button', { name: 'Setup' }));
      expect(screen.getByLabelText('Gender for roster Shared 1')).toHaveValue('F');
    });
    it('autosaves clearing the shared plan instead of restoring the old schedule on refresh', async () => {
      const cloud = sharedCloud();
      const { unmount } = render(<BadmintonPlanner />);
      await waitFor(() => expect(screen.getByText('Shared session saved')).toBeInTheDocument());
      fireEvent.click(screen.getByRole('button', { name: 'Setup' }));
      fireEvent.click(screen.getByTitle('Clear schedule'));
      await waitFor(() => expect(cloud.read().slots).toHaveLength(0));
      unmount();
      render(<BadmintonPlanner />);
      await waitFor(() => expect(screen.getByText('Shared session saved')).toBeInTheDocument());
      expect(screen.getByRole('button', { name: 'Live session' })).toBeDisabled();
    });
    it('finishes a shared game and confirms before undoing its promoted replacement', async () => {
      const cloud = sharedCloud();
      render(<BadmintonPlanner />);
      await waitFor(() => expect(screen.getByText('Shared session saved')).toBeInTheDocument());
      fireEvent.click(within(sectionFor('Current game')).getAllByRole('button', { name: 'Finish game' })[0]!);
      await waitFor(() => expect(cloud.read().runtime?.completed).toHaveLength(1));
      await waitFor(() => expect(screen.getByRole('button', { name: 'Undo last Finish' })).toBeEnabled());
      fireEvent.click(screen.getByRole('button', { name: 'Undo last Finish' }));
      if (cloud.read().actions?.at(-1)?.promoted?.length) {
        expect(screen.getByRole('alertdialog', { name: 'Undo Finish' })).toBeInTheDocument();
        expect(cloud.read().runtime?.completed).toHaveLength(1);
        fireEvent.click(screen.getByRole('button', { name: 'Undo Finish and stop replacement' }));
      }
      await waitFor(() => expect(cloud.read().runtime?.completed ?? []).toHaveLength(0));
      expect(cloud.read().runtime?.live).toHaveLength(2);
    });
  });

  describe('share load failures', () => {
    it('detaches a missing remembered share so a personal plan cannot be saved into it', async () => {
      vi.mocked(isFirebaseConfigured).mockReturnValue(true);
      vi.mocked(fetchShare).mockResolvedValue({ status: 'expired' });
      sessionStorage.setItem('bp-share-id', JSON.stringify('old-share'));
      sessionStorage.setItem('bp-is-shared-session', 'true');
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      render(<BadmintonPlanner />);
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('expired'));
      await waitFor(() => expect(sessionStorage.getItem('bp-share-id')).toBeNull());
      expect(sessionStorage.getItem('bp-is-shared-session')).toBe('false');
      expect(window.location.search).toBe('?share=old-share');
    });
    it.each(['not_found', 'expired', 'rejected', 'invalid'] as const)('shows and logs %s without replacing the personal schedule or losing the link', async failure => {
      vi.mocked(isFirebaseConfigured).mockReturnValue(true);
      if (failure === 'rejected') vi.mocked(fetchShare).mockRejectedValue(Object.assign(new Error('private error text'), { code: 'PERMISSION_DENIED' }));
      else if (failure === 'invalid') vi.mocked(fetchShare).mockResolvedValue({ status: 'ok', data: { v: 1, p: [], slots: [{ s: 1 }] } });
      else vi.mocked(fetchShare).mockResolvedValue({ status: failure });
      const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const personal = localStorage.getItem('bp-result');
      window.history.replaceState(null, '', '/?share=private-link-id');
      render(<BadmintonPlanner />);
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/share link|shared schedule/i));
      const mode = screen.getByRole('region', { name: 'Session mode' });
      expect(mode).toHaveTextContent('Shared saving is paused');
      expect(mode).not.toHaveTextContent('Organizer edits autosave');
      expect(mode).not.toHaveTextContent('levels are hidden');
      expect(window.location.search).toBe('?share=private-link-id');
      expect(localStorage.getItem('bp-result')).toBe(personal);
      expect(JSON.stringify(log.mock.calls)).toContain('share.load');
      expect(JSON.stringify(log.mock.calls)).not.toMatch(/private-link-id|private error text/);
      expect(exportLiveQueueLogs()).toContain('share.load');
    });
  });

  it('waits for Firebase before showing a successfully published share link', async () => {
    const user = userEvent.setup();
    vi.mocked(isFirebaseConfigured).mockReturnValue(true);
    let acknowledge!: (id: string) => void;
    vi.mocked(createShare).mockReturnValue(new Promise(resolve => { acknowledge = resolve; }));
    vi.mocked(fetchShare).mockImplementation(async () => ({ status: 'ok', data: vi.mocked(createShare).mock.calls.at(-1)![0] }));
    Object.defineProperty(document, 'execCommand', { configurable: true, value: vi.fn(() => false) });
    render(<BadmintonPlanner />);
    await user.click(screen.getByRole('button', { name: /^Share$/ }));
    expect(screen.queryByText(/\?share=/)).not.toBeInTheDocument();
    acknowledge('acknowledged-share');
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Player link' })).toHaveValue(`${window.location.origin}/?share=acknowledged-share&view=players`));
    expect(screen.getByRole('textbox', { name: 'Organizer session link' })).toHaveValue(`${window.location.origin}/?share=acknowledged-share`);
    expect(window.location.search).toBe('?share=acknowledged-share');
    expect(screen.getByRole('region', { name: 'Player sharing' })).toBeInTheDocument();
  });

  it('does not substitute a snapshot when Firebase returns no live share ID', async () => {
    vi.mocked(isFirebaseConfigured).mockReturnValue(true);
    vi.mocked(createShare).mockResolvedValue(null);
    window.SHARE_API_BASE = 'https://snapshot.example';
    const fallback = vi.spyOn(window, 'fetch');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    render(<BadmintonPlanner />);
    fireEvent.click(screen.getByRole('button', { name: /^Share$/ }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Could not publish'));
    expect(screen.queryByRole('textbox', { name: 'Player link' })).not.toBeInTheDocument();
    expect(fallback).not.toHaveBeenCalled();
    expect(window.location.search).toBe('');
    expect(sessionStorage.getItem('bp-share-id')).toBeNull();
  });

  it('does not connect an old acknowledged snapshot over edits made while creating a player link', async () => {
    vi.mocked(isFirebaseConfigured).mockReturnValue(true);
    let acknowledge!: (id: string) => void;
    vi.mocked(createShare).mockReturnValue(new Promise(resolve => { acknowledge = resolve; }));
    vi.mocked(fetchShare).mockClear();
    render(<BadmintonPlanner />);
    fireEvent.click(screen.getByRole('button', { name: /^Share$/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Setup' }));
    fireEvent.change(screen.getByLabelText('Gender for roster P1'), { target: { value: 'F' } });
    acknowledge('older-snapshot');
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Latest changes are not published'));
    expect(screen.getByLabelText('Gender for roster P1')).toHaveValue('F');
    expect(window.location.search).toBe('');
    expect(fetchShare).not.toHaveBeenCalled();
    expect(screen.queryByRole('textbox', { name: 'Player link' })).not.toBeInTheDocument();
  });

  it('shows a failed publish without creating a phantom share session', async () => {
    const user = userEvent.setup();
    vi.mocked(isFirebaseConfigured).mockReturnValue(true);
    vi.mocked(createShare).mockRejectedValue(Object.assign(new Error('denied'), { code: 'PERMISSION_DENIED' }));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    render(<BadmintonPlanner />);
    await user.click(screen.getByRole('button', { name: /^Share$/ }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Could not publish'));
    expect(sessionStorage.getItem('bp-share-id')).toBeNull();
    expect(exportLiveQueueLogs()).toContain('PERMISSION_DENIED');
  });

  it('preserves a clearly labeled snapshot fallback when live sharing is not configured', () => {
    Object.defineProperty(document, 'execCommand', { configurable: true, value: vi.fn(() => false) });
    render(<BadmintonPlanner />);
    fireEvent.click(screen.getByRole('button', { name: /^Share$/ }));
    expect((screen.getByRole('textbox', { name: 'Snapshot link' }) as HTMLInputElement).value).toContain('#share=');
    expect(screen.getByText('Published snapshot')).toBeInTheDocument();
    expect(screen.getByText(/does not receive live game updates/)).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'Player link' })).not.toBeInTheDocument();
  });

  it('generates a schedule into Live session with all initial courts live', async () => {
    const user = userEvent.setup();
    localStorage.removeItem('bp-result');
    localStorage.setItem('bp-courtOverrides', JSON.stringify({ 1: 5 }));
      localStorage.setItem('bp-player-level-scale', '5');
    render(<BadmintonPlanner />);

    expect(screen.getByRole('button', { name: 'Setup' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('button', { name: 'Live session' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: /Generate \(3 slots\)/ }));

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Live session' })).toHaveAttribute('aria-current', 'page');
      expect(within(sectionFor('Current game')).getAllByText('● LIVE')).toHaveLength(2);
    });
    expect(screen.getByRole('region', { name: 'Live session board' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Re-roll' })).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText('Player name')).not.toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem('bp-courtOverrides')!)).toEqual({});
  });

  it('re-rolls from Setup into Live session with all initial courts live', async () => {
    const user = userEvent.setup();
    localStorage.setItem('bp-courtOverrides', JSON.stringify({ 1: 5 }));
      localStorage.setItem('bp-player-level-scale', '5');
    render(<BadmintonPlanner />);
    await user.click(screen.getByRole('button', { name: 'Setup' }));
    await user.click(screen.getByRole('button', { name: 'Re-roll' }));

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Live session' })).toHaveAttribute('aria-current', 'page');
      expect(within(sectionFor('Current game')).getAllByText('● LIVE')).toHaveLength(2);
    });
    expect(JSON.parse(localStorage.getItem('bp-courtOverrides')!)).toEqual({});
  });

  it('retains Setup on refresh and can return to Live session', async () => {
    const user = userEvent.setup();
    const { unmount } = render(<BadmintonPlanner />);
    await user.click(screen.getByRole('button', { name: 'Setup' }));
    unmount();
    render(<BadmintonPlanner />);

    expect(screen.getByRole('button', { name: 'Setup' })).toHaveAttribute('aria-current', 'page');
    await user.click(screen.getByRole('button', { name: 'Live session' }));
    expect(screen.getByRole('button', { name: 'Live session' })).toHaveAttribute('aria-current', 'page');
    expect(sectionFor('Current game')).toBeInTheDocument();
  });

  it('returns to Setup when the active schedule is cleared', async () => {
    const user = userEvent.setup();
    localStorage.setItem('bp-courtOverrides', JSON.stringify({ 1: 5 }));
      localStorage.setItem('bp-player-level-scale', '5');
    render(<BadmintonPlanner />);
    await user.click(screen.getByRole('button', { name: 'Setup' }));
    await user.click(screen.getByRole('button', { name: 'Clear' }));

    expect(screen.getByRole('button', { name: 'Setup' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('button', { name: /Generate \(3 slots\)/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Live session' })).toBeDisabled();
    expect(JSON.parse(localStorage.getItem('bp-courtOverrides')!)).toEqual({});
  });

  it('keeps setup and admin controls off Live and one navigation action away', async () => {
    const user = userEvent.setup();
    render(<BadmintonPlanner />);

    expect(screen.getByRole('button', { name: 'Download debug logs' })).toBeVisible();

    expect(screen.queryByText('Session settings')).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText('Player name')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Preferred pairing first player')).not.toBeInTheDocument();
    for (const name of ['Re-roll', 'Import', 'Clear', 'Admin view']) {
      expect(screen.queryByRole('button', { name: new RegExp('^' + name + '$') })).not.toBeInTheDocument();
    }
    expect(screen.queryByText('Re-generate from slot')).not.toBeInTheDocument();
    expect(screen.getAllByTitle('Player is done for today').length).toBeGreaterThan(0);

    await user.click(screen.getByRole('button', { name: 'Setup' }));
    expect(screen.getByRole('button', { name: 'Setup' })).toHaveAttribute('aria-current', 'page');
    for (const name of ['Re-roll', 'Import', 'Clear']) {
      expect(screen.getByRole('button', { name: new RegExp('^' + name + '$') })).toBeVisible();
    }
    expect(screen.getByText('Re-generate from slot')).toBeVisible();
    await user.click(screen.getByText('Session settings'));
    expect(screen.getByLabelText('Preferred pairing first player')).toBeVisible();
    await user.selectOptions(screen.getByLabelText('Preferred pairing first player'), 'P1');
    await user.selectOptions(screen.getByLabelText('Preferred pairing second player'), 'P2');
    await user.click(screen.getByRole('button', { name: 'Add' }));
    expandPlayers();
    expect(screen.getByPlaceholderText('Player name')).toBeVisible();
    expect(screen.getByTitle('Private level used for balancing')).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'Live session' }));
    expect(screen.queryByPlaceholderText('Player name')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Exit admin view' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Setup' }));
    await user.click(screen.getByText('Session settings'));
    expect(screen.getByRole('button', { name: 'Remove preferred pairing P1 and P2' })).toBeVisible();
  });

  it('preserves unsaved setup selections and bank drafts across a visit to Live', async () => {
    const user = userEvent.setup();
    localStorage.setItem('bp-player-history', JSON.stringify([{ name: 'Bank guest', gender: 'M', level: 2 }]));
    render(<BadmintonPlanner />);
    await user.click(screen.getByRole('button', { name: 'Setup' }));
    await user.click(screen.getByText('Session settings'));
    await user.selectOptions(screen.getByLabelText('Preferred pairing first player'), 'P1');
    await user.selectOptions(screen.getByLabelText('Preferred pairing second player'), 'P2');
    expandPlayers();
    await user.click(screen.getByTitle('Select Bank guest'));
    const bankDraft = screen.getByPlaceholderText("Add to bank (not today's roster)");
    await user.type(bankDraft, 'Draft guest');
    await user.click(within(bankDraft.parentElement!).getByRole('button', { name: '♀' }));

    await user.click(screen.getByRole('button', { name: 'Live session' }));
    expect(screen.getByRole('button', { name: 'Live session' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('region', { name: 'Live session board' })).toBeVisible();
    expect(screen.queryByPlaceholderText("Add to bank (not today's roster)")).not.toBeInTheDocument();
    expect(screen.queryByTitle('Deselect Bank guest')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Preferred pairing first player')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Re-roll' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Setup' }));
    await user.click(screen.getByText('Session settings'));
    expandPlayers();
    expect.soft(screen.getByLabelText('Preferred pairing first player')).toHaveValue('P1');
    expect.soft(screen.getByLabelText('Preferred pairing second player')).toHaveValue('P2');
    expect.soft(screen.getByPlaceholderText("Add to bank (not today's roster)")).toHaveValue('Draft guest');
    expect.soft(screen.queryByTitle('Deselect Bank guest')).toBeInTheDocument();
    expect.soft(screen.queryByRole('button', { name: 'Add Selected (1)' })).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem('bp-preferred-pairs')!)).toEqual([]);
    await user.click(screen.getByRole('button', { name: '+ Bank' }));
    expect(JSON.parse(localStorage.getItem('bp-player-history')!)).toContainEqual(expect.objectContaining({ name: 'Draft guest', gender: 'F' }));
  });

  it.each(['Past games', 'Saved plans', 'How it works'])('does not expose setup controls on %s', async name => {
    const user = userEvent.setup();
    render(<BadmintonPlanner />);
    await user.click(screen.getByRole('button', { name }));
    expect(screen.queryByPlaceholderText('Player name')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Re-roll' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Admin view$/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Download debug logs' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Setup' }));
    expect(screen.getByRole('button', { name: 'Re-roll' })).toBeVisible();
  });

  it('starts a ready lineup on the selected open court', async () => {
    const user = userEvent.setup();
    render(<BadmintonPlanner />);
    const current = sectionFor('Current game');
    const firstCourt = within(current).getByRole('region', { name: 'Court 1' });
    await user.selectOptions(within(firstCourt).getByLabelText('Court number for slot 1 game 1'), '1');
    await user.click(within(firstCourt).getByRole('button', { name: 'Start game' }));
    const secondCourt = within(current).getByRole('region', { name: 'Court 2' });
    expect(secondCourt).toHaveTextContent('● LIVE');
    expect(secondCourt).toHaveTextContent('P1');
  });

  it('starts the advertised lineup and preserves the other queued games', async () => {
    const user = userEvent.setup();
    const players = Array.from({ length: 16 }, (_, index) => makePlayer(`P${index + 1}`));
    localStorage.setItem('bp-players', JSON.stringify(players));
    localStorage.setItem('bp-result', JSON.stringify({ schedule: [
      makeSlot(1, [['P1', 'P2', 'P3', 'P4'], ['P5', 'P6', 'P7', 'P8']], []),
      makeSlot(2, [['P9', 'P10', 'P11', 'P12'], ['P13', 'P14', 'P15', 'P16']], []),
    ], gamesPlayed: players.map(() => 1), preserveLineups: true }));
    render(<BadmintonPlanner />);

    await startNextVisibleGame(user);
    await startNextVisibleGame(user);
    const preview = sectionFor('Next game');
    expect(preview).toHaveTextContent('P9');
    const scheduleBefore = JSON.parse(localStorage.getItem('bp-result')!).schedule;
    await user.click(within(sectionFor('Current game')).getAllByText('Finish game')[0]!);

    expect(sectionFor('Current game')).toHaveTextContent('P9');
    expect(sectionFor('Current game')).toHaveTextContent('P12');
    expect(sectionFor('Next game')).toHaveTextContent('P13');
    expect(JSON.parse(localStorage.getItem('bp-result')!).schedule).toEqual(scheduleBefore);
  });

  it('promotes the first queued game with a substitution when its player is still live', async () => {
    const user = userEvent.setup();
    // Keep a draft on the blocked game so these tests exercise manual review.
    localStorage.setItem('bp-scores', JSON.stringify({ s2c0: { a: '1', b: '', applied: false } }));
    render(<BadmintonPlanner />);

    await startNextVisibleGame(user);
    await startNextVisibleGame(user);
    await user.click(required(within(sectionFor('Current game')).getAllByText('Finish game')[0]));
    const substitute = (screen.getByRole('combobox', { name: /^Substitute for/ }) as HTMLSelectElement).value;
    expect(substitute).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Substitute unavailable players' }));

    await waitFor(() => {
      const currentSection = sectionFor('Current game');
      const current = within(currentSection);
      expect(current.getByText(/SLOT 1 .* COURT 2/)).toBeInTheDocument();
      expect(current.getByText(/SLOT 2 .* COURT 1/)).toBeInTheDocument();
      expect(currentSection).toHaveTextContent('P5');
      expect(currentSection).toHaveTextContent('P8');
      expect(currentSection).toHaveTextContent('P1');
      expect(currentSection).toHaveTextContent('P9');
      expect(currentSection).toHaveTextContent('P10');
      expect(currentSection).toHaveTextContent(substitute);
      expect(current.getAllByText('● LIVE')).toHaveLength(2);
    });
  });

  it('automatically promotes the next playable game without cascading further', async () => {
    const user = userEvent.setup();
    const players = Array.from({ length: 12 }, (_, i) => makePlayer(`P${i + 1}`));
    const result = {
      schedule: [
        makeSlot(1, [['P1', 'P2', 'P3', 'P4'], ['P5', 'P6', 'P7', 'P8']], ['P9', 'P10', 'P11', 'P12']),
        makeSlot(2, [['P5', 'P9', 'P10', 'P11'], ['P1', 'P2', 'P3', 'P4']], ['P6', 'P7', 'P8', 'P12']),
      ],
      gamesPlayed: players.map(() => 1),
    };
    localStorage.setItem('bp-players', JSON.stringify(players));
    localStorage.setItem('bp-result', JSON.stringify(result));
    localStorage.setItem('bp-totalMinutes', JSON.stringify(30));
    localStorage.setItem('bp-numCourts', JSON.stringify(2));

    render(<BadmintonPlanner />);

    await startNextVisibleGame(user);
    await startNextVisibleGame(user);
    await user.click(required(within(sectionFor('Current game')).getAllByText('Finish game')[0]));

    expect(screen.queryByRole('button', { name: 'Use next playable game' })).not.toBeInTheDocument();

    await waitFor(() => {
      const current = sectionFor('Current game');
      expect(within(current).getAllByText('● LIVE')).toHaveLength(2);
      expect(current).toHaveTextContent('SLOT 1');
      expect(current).toHaveTextContent('SLOT 2');
      expect(current).toHaveTextContent('P1');
      expect(current).toHaveTextContent('P4');
    });
  });

  it('keeps live game count at court capacity as a pulled-up slot expands', async () => {
    const user = userEvent.setup();
    const players = Array.from({ length: 12 }, (_, i) => makePlayer(`P${i + 1}`));
    const result = {
      schedule: [
        makeSlot(1, [['P1', 'P2', 'P3', 'P4'], ['P5', 'P6', 'P7', 'P8'], ['P9', 'P10', 'P11', 'P12']]),
        makeSlot(2, [['P1', 'P5', 'P9', 'P10'], ['P2', 'P6', 'P11', 'P12'], ['P3', 'P4', 'P7', 'P8']]),
        makeSlot(3, [['P1', 'P6', 'P7', 'P12'], ['P2', 'P5', 'P8', 'P9'], ['P3', 'P4', 'P10', 'P11']]),
      ],
      gamesPlayed: players.map(() => 1),
    };
    localStorage.setItem('bp-players', JSON.stringify(players));
    localStorage.setItem('bp-result', JSON.stringify(result));
    localStorage.setItem('bp-numCourts', JSON.stringify(3));

    // Keep a draft on the blocked game so these tests exercise manual review.
    localStorage.setItem('bp-scores', JSON.stringify({ s2c0: { a: '1', b: '', applied: false } }));
    render(<BadmintonPlanner />);

    await startNextVisibleGame(user);
    await startNextVisibleGame(user);
    await startNextVisibleGame(user);
    await user.click(required(within(sectionFor('Current game')).getAllByText('Finish game')[0]));
    await user.click(screen.getByRole('button', { name: 'Substitute unavailable players' }));
    await waitFor(() => {
      const current = sectionFor('Current game');
      expect(within(current).getAllByText('● LIVE')).toHaveLength(3);
      const cards = current.querySelectorAll('.schedule-grid > div');
      expect(cards[0]).toHaveTextContent(/SLOT 2/);
      expect(cards[1]).toHaveTextContent(/SLOT 1 .* COURT 2/);
      expect(cards[2]).toHaveTextContent(/SLOT 1 .* COURT 3/);
    });

    // Court 1 is now the promoted game, so finish the unchanged court 2 lane.
    await user.click(required(within(sectionFor('Current game')).getAllByText('Finish game')[1]));
    await waitFor(() => {
      expect(within(sectionFor('Current game')).getAllByText('● LIVE')).toHaveLength(3);
      expect(within(sectionFor('Current game')).getAllByText(/SLOT 2/).length).toBeGreaterThan(0);
    });
  });

  it('does not allow manually starting a third game on two courts', async () => {
    const user = userEvent.setup();
    render(<BadmintonPlanner />);

    await startNextVisibleGame(user);
    await startNextVisibleGame(user);

    await waitFor(() => {
      expect(within(sectionFor('Current game')).getAllByText('● LIVE')).toHaveLength(2);
    });
    expect(within(sectionFor('Next game')).getAllByRole('button', { name: 'Waiting' }).length).toBeGreaterThan(0);
    expect(within(sectionFor('Next game')).getAllByRole('button', { name: 'Waiting' }).every(button => (button as HTMLButtonElement).disabled)).toBe(true);
  });

  it('fills a freed court from the next playable queued game even when the same court index disappears', async () => {
    const user = userEvent.setup();
    const players = Array.from({ length: 10 }, (_, i) => makePlayer(`P${i + 1}`));
    const result = {
      schedule: [
        makeSlot(1, [['P1', 'P2', 'P3', 'P4'], ['P5', 'P6', 'P7', 'P8']], ['P9', 'P10']),
        makeSlot(2, [['P1', 'P5', 'P9', 'P10'], ['P2', 'P6', 'P7', 'P8']], ['P3', 'P4']),
        makeSlot(3, [['P3', 'P4', 'P5', 'P6'], ['P1', 'P2', 'P7', 'P8']], ['P9', 'P10']),
      ],
      gamesPlayed: players.map(() => 1),
    };
    localStorage.setItem('bp-players', JSON.stringify(players));
    localStorage.setItem('bp-result', JSON.stringify(result));
    localStorage.setItem('bp-numCourts', JSON.stringify(2));

    // Keep a draft on the blocked game so these tests exercise manual review.
    localStorage.setItem('bp-scores', JSON.stringify({ s2c0: { a: '1', b: '', applied: false } }));
    render(<BadmintonPlanner />);

    await startNextVisibleGame(user);
    await startNextVisibleGame(user);
    await user.click(required(within(sectionFor('Current game')).getAllByText('Finish game')[1]));
    await user.click(screen.getByRole('button', { name: 'Substitute unavailable players' }));

    await waitFor(() => {
      const currentSection = sectionFor('Current game');
      const current = within(currentSection);
      expect(current.getAllByText('● LIVE')).toHaveLength(2);
      expect(current.getByText(/SLOT 1 .* COURT 1/)).toBeInTheDocument();
      expect(current.getByText(/SLOT 2 .* COURT 1/)).toBeInTheDocument();
      expect(currentSection).toHaveTextContent('P1');
      expect(currentSection).toHaveTextContent('P4');
    });
  });

  it('keeps both active courts unchanged when a player is marked done for the day', async () => {
    const user = userEvent.setup();
    render(<BadmintonPlanner />);

    await startNextVisibleGame(user);
    await startNextVisibleGame(user);
    const currentBefore = sectionFor('Current game').textContent;

    await user.click(required(screen.getAllByTitle('Player is done for today')[0]));

    await waitFor(() => {
      const current = sectionFor('Current game');
      expect(current).toHaveTextContent('● LIVE');
      expect(current).toHaveTextContent('P1');
      expect(current).toHaveTextContent('P8');
      expect(current.textContent).toContain(currentBefore!.match(/P1.*P4/)?.[0] ?? 'P1');
    });
  });

  it.each(['This game only', 'Apply & regenerate after'])('blocks a cross-slot busy player before %s changes the live session', async command => {
    const user=userEvent.setup();
    const names=Array.from({length:12},(_,i)=>`P${i+1}`);
    const result={planId:'cross-slot-edit',schedule:[
      makeSlot(1,[names.slice(0,4)],names.slice(4)),
      makeSlot(2,[names.slice(4,8)],[...names.slice(0,4),...names.slice(8)]),
      makeSlot(3,[names.slice(8,12)],names.slice(0,8)),
    ],gamesPlayed:names.map(()=>1)};
    const lives=[{id:'first',slot:1,court:0,displayCourt:0,startedAt:Date.now()-60_000,players:names.slice(0,4)},
      {id:'second',slot:2,court:0,displayCourt:1,startedAt:Date.now()-30_000,players:names.slice(4,8)}];
    localStorage.setItem('bp-result',JSON.stringify(result));
    localStorage.setItem('bp-live-games',JSON.stringify(lives));
    render(<BadmintonPlanner />);
    const beforeResult=localStorage.getItem('bp-result');
    const beforeLives=localStorage.getItem('bp-live-games');
    const generate=vi.spyOn(scheduler,'generateSchedule');
    await user.click(within(sectionFor('Current game')).getAllByTitle('Edit who plays in this slot')[0]!);
    await user.selectOptions(screen.getAllByRole('combobox')[0]!,'P5');
    await user.click(within(sectionFor('Current game')).getAllByRole('button',{name:command})[0]!);
    expect(within(sectionFor('Current game')).getByRole('alert')).toHaveTextContent(/P5 is still playing on Court 2/);
    expect(generate).not.toHaveBeenCalled();
    expect(localStorage.getItem('bp-result')).toBe(beforeResult);
    expect(localStorage.getItem('bp-live-games')).toBe(beforeLives);
    const log=JSON.parse(exportLiveQueueLogs()).logs.findLast((entry:{label:string;details:{reason?:string}})=>entry.label==='edit:blocked'&&entry.details.reason==='player-busy-on-other-live-court');
    expect(log.details.conflicts[0]).toMatchObject({name:'P5',otherGame:{id:'second',slot:2,court:0,displayCourt:1},editedLineup:['P5','P2','P3','P4']});
  });

  it.each(['This game only', 'Apply & regenerate after'])('keeps an unaffected live court and stable identities when another court is edited with %s', async command => {
    const user = userEvent.setup();
    const roster=JSON.parse(localStorage.getItem('bp-players')!).map((player:Player)=>({...player,id:`stable:${player.name}`}));
    localStorage.setItem('bp-players',JSON.stringify(roster));
    const initial=JSON.parse(localStorage.getItem('bp-result')!);
    initial.planId='stable-edit-plan';
    for(const slot of initial.schedule){
      for(const court of slot.courts)for(const player of [...court.teamA,...court.teamB])player.id=`stable:${player.name}`;
      for(const player of slot.sitting)player.id=`stable:${player.name}`;
    }
    localStorage.setItem('bp-result',JSON.stringify(initial));
    render(<BadmintonPlanner />);

    await startNextVisibleGame(user);
    await startNextVisibleGame(user);
    const current = sectionFor('Current game');
    await user.click(required(within(current).getAllByTitle('Edit who plays in this slot')[0]));
    const editors = screen.getAllByRole('combobox');
    await user.selectOptions(editors[0]!, 'P9');
    const otherBefore=JSON.parse(localStorage.getItem('bp-live-games')!)[1];
    await user.click(within(sectionFor('Current game')).getAllByRole('button', { name: command })[0]!);

    await waitFor(() => {
      expect(within(sectionFor('Current game')).getAllByText('● LIVE')).toHaveLength(2);
      expect(within(sectionFor('Current game')).getByText(/SLOT 1 .* COURT 2/)).toBeInTheDocument();
    });
    const after=JSON.parse(localStorage.getItem('bp-result')!);
    expect(after.planId).toBe('stable-edit-plan');
    expect([...after.schedule[0].courts[0].teamA,...after.schedule[0].courts[0].teamB]).toEqual(expect.arrayContaining([expect.objectContaining({name:'P9',id:'stable:P9'})]));
    expect(JSON.parse(localStorage.getItem('bp-live-games')!)[1]).toEqual({...otherBefore,players:['P5','P6','P7','P8']});
  });

  it('keeps every other live court running when one current court is regenerated', async () => {
    const user = userEvent.setup();
    const players = Array.from({ length: 13 }, (_, i) => makePlayer(`P${i + 1}`));
    const result = {
      schedule: [
        makeSlot(1, [
          ['P1', 'P2', 'P3', 'P4'],
          ['P5', 'P6', 'P7', 'P8'],
          ['P9', 'P10', 'P11', 'P12'],
        ], ['P13']),
        makeSlot(2, [
          ['P1', 'P5', 'P9', 'P10'],
          ['P2', 'P6', 'P11', 'P12'],
          ['P3', 'P4', 'P7', 'P8'],
        ], ['P13']),
      ],
      gamesPlayed: players.map(() => 1),
    };
    localStorage.setItem('bp-players', JSON.stringify(players));
    localStorage.setItem('bp-result', JSON.stringify(result));
    localStorage.setItem('bp-numCourts', JSON.stringify(3));

    render(<BadmintonPlanner />);

    await startNextVisibleGame(user);
    await startNextVisibleGame(user);
    await startNextVisibleGame(user);
    const current = sectionFor('Current game');
    await user.click(required(within(current).getAllByTitle('Edit who plays in this slot')[0]));
    const editors = screen.getAllByRole('combobox');
    await user.selectOptions(editors[0]!, 'P13');
    await user.click(within(sectionFor('Current game')).getAllByRole('button', { name: 'Apply & regenerate after' })[0]!);

    await waitFor(() => {
      const currentAfter = sectionFor('Current game');
      expect(within(currentAfter).getAllByText('● LIVE')).toHaveLength(3);
      expect(currentAfter).toHaveTextContent('P5');
      expect(currentAfter).toHaveTextContent('P8');
      expect(currentAfter).toHaveTextContent('P9');
      expect(currentAfter).toHaveTextContent('P12');
    });

    // Editing another current court must reconcile the queue again rather than
    // leaving only the edited court visible.
    const currentAfterFirstEdit = sectionFor('Current game');
    await user.click(within(currentAfterFirstEdit).getAllByTitle('Edit who plays in this slot')[2]!);
    const secondEditSelects = within(sectionFor('Current game')).getAllByRole('combobox');
    await user.selectOptions(secondEditSelects[0]!, 'P13');
    await user.click(within(sectionFor('Current game')).getAllByRole('button', { name: 'Apply & regenerate after' })[0]!);

    await waitFor(() => {
      expect(within(sectionFor('Current game')).getAllByText('● LIVE')).toHaveLength(3);
    });
  });

  it('keeps live and completed courts and scores across a pending gap after an earlier edit', async () => {
    const user = userEvent.setup();
    const players = Array.from({ length: 13 }, (_, i) => makePlayer(`P${i + 1}`));
    const schedule = Array.from({ length: 7 }, (_, i) => makeSlot(i + 1, [
      ['P1', 'P2', 'P3', 'P4'], ['P5', 'P6', 'P7', 'P8'], ['P9', 'P10', 'P11', 'P12'],
    ], ['P13']));
    localStorage.setItem('bp-players', JSON.stringify(players));
    localStorage.setItem('bp-result', JSON.stringify({ schedule, gamesPlayed: players.map(() => 2) }));
    localStorage.setItem('bp-totalMinutes', '105');
    localStorage.setItem('bp-numCourts', '3');
    localStorage.setItem('bp-live-games', JSON.stringify([
      { slot: 4, court: 0, players: ['P1', 'P2', 'P3', 'P4'] },
      { slot: 4, court: 1, players: ['P5', 'P6', 'P7', 'P8'] },
      { slot: 6, court: 2, players: ['P9', 'P10', 'P11', 'P12'] },
    ]));
    localStorage.setItem('bp-completed-games', JSON.stringify([{ slot: 6, court: 0, players: ['P1', 'P2', 'P3', 'P4'] }]));
    const draft = { a: '9', b: '8', applied: false, teamA: ['P9', 'P10'], teamB: ['P11', 'P12'] };
    const finished = { a: '21', b: '18', applied: true, teamA: ['P1', 'P2'], teamB: ['P3', 'P4'] };
    const other = { ...draft, teamA: ['P5', 'P6'], teamB: ['P7', 'P8'] };
    localStorage.setItem('bp-scores', JSON.stringify({ s4c0: { ...finished, applied: false }, s4c1: other,
      s5c2: draft, s6c0: finished, s6c2: draft }));
    render(<BadmintonPlanner />);
    const current = within(sectionFor('Current game'));
    await user.click(current.getAllByTitle('Edit who plays in this slot')[0]!);
    await user.selectOptions(current.getAllByRole('combobox')[0]!, 'P13');
    await user.click(current.getAllByRole('button', { name: 'Apply & regenerate after' })[0]!);

    const saved = JSON.parse(localStorage.getItem('bp-result')!);
    expect(saved.schedule[3].courts[0].teamA[0].name).toBe('P13');
    expect(saved.schedule[5].courts).toEqual(schedule[5]!.courts);
    expect(JSON.parse(localStorage.getItem('bp-scores')!)).toEqual({ s4c1: other, s6c0: finished, s6c2: draft });
    expect(JSON.parse(localStorage.getItem('bp-completed-games')!)).toContainEqual(expect.objectContaining({ slot: 6, court: 0 }));
  });

  it('preserves later live slots and generates the tail from their actual rotation history', async () => {
    const user = userEvent.setup();
    const players = Array.from({ length: 13 }, (_, i) => makePlayer(`P${i + 1}`));
    const schedule = Array.from({ length: 7 }, (_, i) => makeSlot(i + 1, [
      ['P1', 'P2', 'P3', 'P4'],
      ['P5', 'P6', 'P7', 'P8'],
      ['P9', 'P10', 'P11', 'P12'],
    ], ['P13']));
    const result = { planId: 'retained-edit-plan', schedule, gamesPlayed: players.map(() => 2) };
    const snapshot = (name: string) => ({ id: 'legacy:' + name.toLowerCase(), name, gender: 'M' });
    localStorage.setItem('bp-played-games', JSON.stringify([{ id: 'prior-game', planId: 'prior-plan', slot: 1, court: 0, completedAt: 1, teamA: [snapshot('P1'),snapshot('P2')], teamB: [snapshot('P3'),snapshot('P13')], waitingIds: [] }]));
    localStorage.setItem('bp-players', JSON.stringify(players));
    localStorage.setItem('bp-result', JSON.stringify(result));
    localStorage.setItem('bp-totalMinutes', JSON.stringify(105));
    localStorage.setItem('bp-numCourts', JSON.stringify(3));
    localStorage.setItem('bp-live-games', JSON.stringify([
      { slot: 4, court: 0, players: ['P1', 'P2', 'P3', 'P4'] },
      { slot: 5, court: 1, players: ['P5', 'P6', 'P7', 'P8'] },
      { slot: 6, court: 2, players: ['P9', 'P10', 'P11', 'P12'] },
    ]));
    const generateSpy = vi.spyOn(scheduler, 'generateSchedule');
    render(<BadmintonPlanner />);

    const current = sectionFor('Current game');
    await user.click(within(current).getAllByTitle('Edit who plays in this slot')[0]!);
    await user.click(within(sectionFor('Current game')).getByRole('button', { name: 'Apply & regenerate after' }));

    await waitFor(() => {
      const saved = JSON.parse(localStorage.getItem('bp-result')!);
      const lineups = (slots: typeof schedule) => slots.map(slot => slot.courts.map(court => [
        ...court.teamA.map(player => player.name),
        ...court.teamB.map(player => player.name),
      ]));
      expect(lineups(saved.schedule.slice(4, 6))).toEqual(lineups(schedule.slice(4, 6)));
      expect(saved.schedule[5].playerState.find((player: { name: string }) => player.name === 'P9').total).toBe(6);
      expect(within(sectionFor('Current game')).getAllByText('● LIVE')).toHaveLength(3);
    });
    const regenerateAfterLastRuntimeSlot = generateSpy.mock.calls.find(call => call[3] === 6);
    expect(regenerateAfterLastRuntimeSlot).toBeDefined();
    const state = regenerateAfterLastRuntimeSlot![4]!;
    const rowLineup = (slot: { courts: Array<{ teamA: Array<{ name: string }>; teamB: Array<{ name: string }> }> }) => slot.courts.map(court => [
      ...court.teamA.map(player => player.name),
      ...court.teamB.map(player => player.name),
    ]);
    expect(rowLineup(state.keptSlots[4]!)).toEqual(rowLineup(schedule[4]!));
    expect(rowLineup(state.keptSlots[5]!)).toEqual(rowLineup(schedule[5]!));
    // Only the three live references count as played history; abandoned plan rows do not.
    expect(state.gamesPlayed[8]).toBe(1);
    expect(state.gamesPlayed[0]).toBe(2);
    expect(state.gamesPlayed[12]).toBe(1);
    expect(JSON.parse(localStorage.getItem('bp-result')!).planId).toBe('retained-edit-plan');
    generateSpy.mockRestore();
  });

  it('quarantines a player from all upcoming games until explicitly returned', async () => {
    const user = userEvent.setup();
    const players = ['SkipMe', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7', 'P8', 'P9', 'P10', 'P11', 'P12'].map(makePlayer);
    const result = {
      schedule: [
        makeSlot(1, [['SkipMe', 'P2', 'P3', 'P4'], ['P5', 'P6', 'P7', 'P8']], ['P9', 'P10', 'P11', 'P12']),
        makeSlot(2, [['SkipMe', 'P5', 'P9', 'P10'], ['P2', 'P6', 'P11', 'P12']], ['P3', 'P4', 'P7', 'P8']),
        makeSlot(3, [['P3', 'P7', 'P9', 'P11'], ['P4', 'P8', 'P10', 'P12']], ['SkipMe', 'P2', 'P5', 'P6']),
      ],
      gamesPlayed: players.map(() => 1),
    };
    localStorage.setItem('bp-players', JSON.stringify(players));
    localStorage.setItem('bp-result', JSON.stringify(result));

    render(<BadmintonPlanner />);

    expect(sectionFor('Current game')).toHaveTextContent('SkipMe');
    await user.click(screen.getByRole('button', { name: 'Quarantine SkipMe' }));

    await waitFor(() => {
      expect(sectionFor('Current game')).not.toHaveTextContent('SkipMe');
      expect(screen.getByRole('region', { name: 'Quarantine' })).toHaveTextContent('SkipMe');
      const stored = JSON.parse(localStorage.getItem('bp-result')!) as PlannerResult;
      expect(stored.schedule.flatMap(s => s.courts.flatMap(c => [...c.teamA, ...c.teamB])).some(p => p.name === 'SkipMe')).toBe(false);
    });
  });
  it('cannot swap a quarantined player out of a live court into an upcoming court', async () => {
    const user = userEvent.setup();
    render(<BadmintonPlanner />);
    await user.click(within(sectionFor('Current game')).getAllByRole('button', { name: 'Start game' })[0]!);
    await user.click(screen.getByRole('button', { name: 'Quarantine P1' }));
    const before = JSON.parse(localStorage.getItem('bp-result')!) as PlannerResult;
    await user.click(within(sectionFor('Current game')).getAllByTitle('Edit who plays in this slot')[0]!);
    const selectors = within(sectionFor('Current game')).getAllByRole('combobox');
    const quarantinedSelector = selectors.find(select => (select as HTMLSelectElement).value === 'P1')!;
    await user.selectOptions(quarantinedSelector, 'P5');
    expect(quarantinedSelector).toHaveValue('P1');
    await user.click(within(sectionFor('Current game')).getAllByRole('button', { name: 'This game only' })[0]!);
    const after = JSON.parse(localStorage.getItem('bp-result')!) as PlannerResult;
    expect(after.schedule[0]!.courts[0]!.teamA).toEqual(before.schedule[0]!.courts[0]!.teamA);
    expect(after.schedule.slice(1).flatMap(slot => slot.courts.flatMap(c => [...c.teamA, ...c.teamB])).some(p => p.name === 'P1')).toBe(false);
  });

});

function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error('Expected test element to exist');
  return value;
}
