import { expect, it } from 'vitest';
import type { Player } from '../algorithm/types';
import type { PlayedGame } from './playedHistory';
import { analyzeGames } from './sessionLab';

it('separates repeat partners from opponents and excludes unknown ratings', () => {
  const players: Player[] = Array.from({ length: 4 }, (_, i) => ({
    id: String(i), name: 'Player ' + i, gender: 'F', availFrom: 0, availTo: 5, level: i ? 3 : 5,
  }));
  const [a,b,c,d] = players.map(p => ({ ...p, id: p.id! }));
  const game: PlayedGame = { id: 'one', planId: 'p', slot: 1, court: 0, completedAt: 1,
    teamA: [a!,b!], teamB: [c!,d!], waitingIds: [] };
  const history = [game, { ...game, id: 'two', slot: 2, teamA: game.teamB, teamB: game.teamA }];
  const result = analyzeGames(history, players);
  expect(result.wide).toHaveLength(2);
  expect(result.repeats.filter(p => p.partners === 2)).toHaveLength(2);
  expect(result.repeats.filter(p => p.opponents === 2)).toHaveLength(4);
  expect(analyzeGames(history, players.slice(1)).rated).toBe(0);
});
