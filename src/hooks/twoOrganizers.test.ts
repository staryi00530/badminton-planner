// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, expect, it } from 'vitest';
import { useSharedSessionSync, type SharedTransport } from './useSharedSessionSync';
import type { SharePayload } from '../types';
import { commitSharedSnapshot, applySharedAction, sharedGameId, finishExpectation } from '../utils/sharedSession';

import { useState } from 'react';
function transport(initial: SharePayload) {
  let current = initial;
  const subscribers = new Set<(p: SharePayload | null) => void>();
  const api: SharedTransport = {
    fetch: async () => ({ status: 'ok', data: current }),
    subscribe: (_, callback) => {
      subscribers.add(callback);
      return () => {
        subscribers.delete(callback);
      };
    },
    commit: async (_, rev, payload) => {
      const next = commitSharedSnapshot(current, rev, payload);
      if (!next) throw Object.assign(new Error('conflict'), { code: 'share/conflict' });
      current = next;
      subscribers.forEach((callback) => callback(current));
      return current;
    },
    action: async (_, action) => {
      if (delayed) await Promise.resolve();
      const next = applySharedAction(current, action);
      if (!next) throw Object.assign(new Error('blocked'), { code: 'share/action-blocked' });
      current = next;
      subscribers.forEach((callback) => callback(current));
      return current;
    },
  };
  return {
    api,
    read: () => current,
  };
}

function pair() {
  const initial: SharePayload = {
    v: 1,
    revision: 0,
    p: Array.from({ length: 16 }, (_, i) => ['P' + i, 'M']),
    cfg: { c: 2, g: 15 },
    slots: [
      {
        s: 1,
        c: [
          [
            [0, 1],
            [2, 3],
          ],
          [
            [4, 5],
            [6, 7],
          ],
        ],
        sit: [8, 9, 10, 11, 12, 13, 14, 15],
      },
      {
        s: 2,
        c: [
          [
            [8, 9],
            [10, 11],
          ],
          [
            [12, 13],
            [14, 15],
          ],
        ],
        sit: [0, 1, 2, 3, 4, 5, 6, 7],
      },
    ],
    runtime: {
      live: [
        { slot: 1, court: 0, displayCourt: 0 },
        { slot: 1, court: 1, displayCourt: 1 },
      ],
      completed: [],
    },
  };
  const cloud = transport(initial);
  const device = (recoveryStorage: Storage) =>
    renderHook(() => {
      const [payload, set] = useState(initial);
      const sync = useSharedSessionSync({
        shareId: 'mock',
        payload,
        isAdmin: true,
        applyRemote: (p) => {
          set(p);
          return p;
        },
        transport: cloud.api,
        recoveryStorage,
      });
      return { payload, set, ...sync };
    });
  const a = device(sessionStorage),
    b = device(localStorage);
  const finish = (court: number) => ({
    type: 'finish' as const,
    id: crypto.randomUUID(),
    at: 100,
    gameId: sharedGameId(initial, 1, court),
    ...finishExpectation(initial, initial.runtime!.live!, [], 0),
  });
  return { cloud, a, b, initial, finish };
}
beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
});
let delayed = false;
it.each([
  'duplicate',
  'different',
  'timers',
  'dirty',
  'duplicate-async',
  'different-async',
  'timers-async',
  'dirty-async',
])('two organizers %s', async (scenario) => {
  delayed = scenario.endsWith('-async');
  const mode = scenario.split('-')[0];
  const { cloud, a, b, initial, finish } = pair();
  const A = () => a.result.current,
    B = () => b.result.current;
  await waitFor(() => expect([A().status, B().status]).toEqual(['saved', 'saved']));
  if (mode === 'dirty') {
    act(() => B().set({ ...initial, confirmed: true }));
    await act(async () => {
      await A().performAction(finish(0));
    });
    expect(B().status).toBe('conflict');
    expect(B().payload.confirmed).toBe(true);
    expect(cloud.read().runtime?.completed).toHaveLength(1);
    return;
  }
  const press = (i: number) =>
    mode === 'timers'
      ? {
          type: 'start_timers' as const,
          id: crypto.randomUUID(),
          at: 100 + i,
          gameIds: [sharedGameId(initial, 1, i)],
        }
      : finish(mode === 'duplicate' ? 0 : i);
  await act(async () => {
    const results = await Promise.all([A().performAction(press(0)), B().performAction(press(1))]);
    expect(results).toEqual([true, true]);
  });
  await waitFor(() => expect([A().payload, B().payload]).toEqual([cloud.read(), cloud.read()]));
  if (mode === 'timers') expect(cloud.read().runtime?.live?.map((g) => g.startedAt)).toEqual([100, 101]);
  else if (mode === 'duplicate') expect(cloud.read().history).toHaveLength(1);
  if (mode === 'different') {
    expect(cloud.read().runtime?.live?.map((g) => [g.slot, g.court, g.displayCourt])).toEqual([
      [2, 0, 0],
      [2, 1, 1],
    ]);
    expect(cloud.read().history).toHaveLength(2);
    expect(A().payload).toEqual(B().payload);
  }
});

it('rejects a changed follow-up or an unrelated intervening write', () => {
  const { initial, finish } = pair();
  const after = applySharedAction(initial, finish(0))!;
  const second = finish(1);
  expect(
    applySharedAction(after, { ...second, concurrentFinish: { revision: 0, following: 'changed' } }),
  ).toBeNull();
  expect(applySharedAction({ ...after, revision: 2 }, second)).toBeNull();
  expect(applySharedAction({ ...after, receipts: ['unrelated'] }, second)).toBeNull();
});
it.each([3, 5])('preserves queue order across repeated simultaneous finishes on %i courts', (courts) => {
  const size = courts * 4;
  let board: SharePayload = {
    v: 1,
    revision: 0,
    p: Array.from({ length: size * 8 }, (_, i) => ['P' + i, 'M']),
    cfg: { g: 15, c: courts },
    slots: Array.from({ length: 8 }, (_, i) => ({
      s: i + 1,
      sit: [],
      c: Array.from({ length: courts }, (_, j) => {
        const k = i * size + j * 4;
        return [
          [k, k + 1],
          [k + 2, k + 3],
        ];
      }),
    })),
    runtime: {
      live: Array.from({ length: courts }, (_, court) => ({ slot: 1, court, displayCourt: court })),
      completed: [],
    },
  };
  const promoted: string[] = [];
  for (let round = 0; round < 3 * courts; round++) {
    const live = board.runtime!.live!;
    const seen = finishExpectation(board, live, board.runtime!.completed!, board.revision);
    const press = live
      .slice(0, 2)
      .map((g) => ({
        type: 'finish' as const,
        id: crypto.randomUUID(),
        at: round + 1,
        gameId: sharedGameId(board, g.slot, g.court),
        ...seen,
      }));
    for (const action of round % 2 ? press.reverse() : press) {
      board = applySharedAction(board, action)!;
      expect(board.runtime?.live).toHaveLength(courts);
      promoted.push(board.actions!.at(-1)!.promoted![0]!.id!);
    }
  }
  expect(promoted).toEqual(
    Array.from({ length: 6 * courts }, (_, i) => sharedGameId(board, 2 + Math.floor(i / courts), i % courts)),
  );
  expect(board.history).toHaveLength(6 * courts);
});
