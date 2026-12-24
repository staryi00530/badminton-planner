import type { Player } from '../algorithm/types';
import { matchesPlayer, type PlayedGame } from './playedHistory';
import { LIVE_QUEUE_LOG_LIMIT, type QueueEvent } from './liveQueue';
import { plannerStorageKey } from './plannerStorage';

export function analyzeGames(games: PlayedGame[], players: Player[]) {
  const pairs = new Map<string, { names: string; partners: number; opponents: number }>();
  const wide: string[] = [];
  let rated = 0;
  for (const game of games) {
    const four = [...game.teamA, ...game.teamB];
    const levels = four.map(p => players.find(current => matchesPlayer(p, current))?.level)
      .filter((level): level is NonNullable<typeof level> => level != null);
    if (levels.length === 4) {
      rated++;
      if (Math.max(...levels) - Math.min(...levels) >= 2)
        wide.push(`Slot ${game.slot} · ${four.map(p => p.name).join(', ')} (${Math.min(...levels)}–${Math.max(...levels)})`);
    }
    four.forEach((p, i) => four.slice(i + 1).forEach((q, offset) => {
      const key = JSON.stringify([p.id, q.id].sort());
      const pair = pairs.get(key) ?? { names: [p.name, q.name].join(' + '), partners: 0, opponents: 0 };
      if ((i < 2) === (i + offset + 1 < 2)) pair.partners++;
      else pair.opponents++;
      pairs.set(key, pair);
    }));
  }
  const repeats = [...pairs.values()].filter(pair => pair.partners + pair.opponents >= 2)
    .sort((a, b) => b.partners + b.opponents - a.partners - a.opponents || b.partners - a.partners);
  return { rated, wide, repeats };
}

// Append only new events. One transaction per write keeps large session snapshots
// out of synchronous web storage and bounds the archive across tabs and reloads.
export function archiveEvents(action: QueueEvent | 'read' | 'clear'): Promise<QueueEvent[]> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(plannerStorageKey('bp-session-events'), 1);
    request.onupgradeneeded = () => request.result.createObjectStore('events', { autoIncrement: true });
    request.onerror = request.onblocked = () => reject(new Error('Archive unavailable'));
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction('events', action === 'read' ? 'readonly' : 'readwrite');
      db.close();
      const store = tx.objectStore('events');
      let result: QueueEvent[] = [];
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(tx.error);
      if (action === 'read') {
        const read = store.getAll();
        read.onsuccess = () => { result = read.result; };
      } else if (action === 'clear') store.clear();
      else {
        const added = store.add({ ...action, buildTime: typeof __BUILD_TIME__ === 'string' ? __BUILD_TIME__ : 'unknown' });
        added.onsuccess = () => {
          const cutoff = Number(added.result) - LIVE_QUEUE_LOG_LIMIT;
          if (cutoff > 0) store.delete(cutoff);
        };
      }
    };
  });
}
