import { useState } from 'react';
import { C, FONT } from '../constants';
import type { Player } from '../types';
import { identityNameKey, uniqueRosterPlayers, type SavedRosterPlayer } from '../utils/playerIdentity';
import PlayerLevelControl from './PlayerLevelControl';

interface LevelsTabProps {
  players: Player[];
  playerHistory: SavedRosterPlayer[];
  onChange: (player: SavedRosterPlayer, level: NonNullable<Player['level']>) => void;
}

function csvCell(value: string) {
  // Keep spreadsheet apps from interpreting names and aliases as formulas.
  const text = /^[\t\r\n]|^\s*[=+\-@]/.test(value) ? `'${value}` : value;
  return `"${text.replaceAll('"', '""')}"`;
}

function levelsCsvUrl(players: SavedRosterPlayer[]) {
  const rows = players.map(player => [
    csvCell(player.name),
    csvCell(player.gender),
    player.level ?? 3,
    csvCell((player.aliases ?? []).join(' | ')),
  ].join(','));
  const csv = ['Name,Gender,Level,Aliases', ...rows].join('\r\n');
  return `data:text/csv;charset=utf-8,${encodeURIComponent(`\uFEFF${csv}\r\n`)}`;
}

export default function LevelsTab({ players, playerHistory, onChange }: LevelsTabProps) {
  const [search, setSearch] = useState('');
  const query = identityNameKey(search);
  const savedPlayers = uniqueRosterPlayers([...players, ...playerHistory])
    .sort((a, b) => a.name.localeCompare(b.name));
  const matches = savedPlayers
    .filter(player => [player.name, ...(player.aliases ?? [])].some(name => identityNameKey(name).includes(query)));

  return (
    <section aria-labelledby="levels-heading">
      <h2 id="levels-heading" style={{ fontSize: 16, margin: '0 0 6px' }}>Player levels</h2>
      <p style={{ color: C.textDim, fontSize: 13, margin: '0 0 14px' }}>Private ratings for future matchups.</p>
      {savedPlayers.length > 0 && <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginBottom: 12 }}>
        <input type="search" aria-label="Find a player" placeholder="Find a player"
        value={search} onChange={event => setSearch(event.target.value)}
        style={{
          background: C.card, color: C.text, border: `1px solid ${C.border}`, borderRadius: 6,
          padding: '8px 12px', minHeight: 44, width: 'min(100%, 320px)', fontFamily: FONT,
        }} />
        <a href={levelsCsvUrl(savedPlayers)} download="badminton-player-levels.csv"
          style={{
            display: 'inline-flex', alignItems: 'center', minHeight: 44, padding: '8px 12px',
            color: C.accent, background: C.card, border: `1px solid ${C.border}`, borderRadius: 6,
            fontFamily: FONT, fontSize: 13, fontWeight: 700, textDecoration: 'none',
          }}>
          Export CSV
        </a>
      </div>}
      {matches.length === 0 && <p role="status" style={{ color: C.textDim }}>{savedPlayers.length ? 'No matching players.' : 'No saved players yet.'}</p>}
      <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
        {matches.map(player => (
          <li key={player.id ?? `${player.name}:${player.gender}`}
            style={{
              display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between',
              gap: '4px 12px', padding: '6px 8px', borderBottom: `1px solid ${C.border}`,
            }}>
            <span style={{ fontWeight: 700, overflowWrap: 'anywhere' }}>{player.name}</span>
            <PlayerLevelControl name={player.name} level={player.level} onChange={level => onChange(player, level)} />
          </li>
        ))}
      </ul>
    </section>
  );
}
