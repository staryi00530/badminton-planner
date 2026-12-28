import { it, expect } from 'vitest';
import { changeRoom, newSecret, openSettings, seal } from './coRoom';
import { DEFAULT_QUALITY_WEIGHTS } from './gameQuality';
const room = { session: 'a', settings: 'old' };
it('reserves edits, releases on departure and recovers abandoned previews', () => {
  const busy = changeRoom(room, 'a', 'Alex', { task: 'reshuffling' }, 0)!;
  expect(changeRoom(busy, 'b', 'Sam', { task: 'editing' }, 100)).toBeUndefined();
  expect(changeRoom(busy, 'b', 'Sam', { settings: 'new', previous: 'old' }, 100)).toBeUndefined();
  expect(changeRoom(busy, 'a', 'Alex', 'leave', 100)?.lock).toBeUndefined();
  const recovered = changeRoom(busy, 'b', 'Sam', { task: 'editing' }, 46000)!;
  expect(recovered.lock?.owner).toBe('b');
  expect(recovered.members?.a).toBeUndefined();
  expect(changeRoom(recovered, 'a', 'Alex', 'release', 47000)?.lock?.owner).toBe('b');
  expect(changeRoom(room, 'b', 'Sam', { settings: 'new', previous: 'stale' }, 100)).toBeUndefined();
});
it('binds private preferences to this session and invite', async () => {
  const prefs = {
    levels: { Alex: 3 },
    preferredPairs: [],
    preferMixedTeams: true,
    qualityWeights: DEFAULT_QUALITY_WEIGHTS,
  };
  const key = newSecret();
  const settings = await seal(prefs, key, 'a');
  expect(settings).not.toContain('Alex');
  expect(await openSettings(settings, key, 'a')).toEqual(prefs);
  await expect(openSettings(settings, key, 'b')).rejects.toThrow();
  await expect(openSettings(settings, newSecret(), 'a')).rejects.toThrow();
});
