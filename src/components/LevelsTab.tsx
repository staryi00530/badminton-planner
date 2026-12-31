import { useState, type CSSProperties } from 'react';
import { C } from '../constants';
import type { Player } from '../types';
import { identityNameKey, uniqueRosterPlayers, type SavedRosterPlayer } from '../utils/playerIdentity';
import { field, secondaryButton, settingsBox } from '../theme';

interface LevelsTabProps {
  players: Player[];
  playerHistory: SavedRosterPlayer[];
  onChange: (player: SavedRosterPlayer, level: NonNullable<Player['level']>) => void;
  onCopy: (text: string) => boolean;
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

function groupByLevel(players: SavedRosterPlayer[]) {
  return ([5, 4, 3, 2, 1] as const)
    .map(level => ({ level, group: players.filter(player => (player.level ?? 3) === level) }))
    .filter(({ group }) => group.length > 0);
}

const exportControlStyle: CSSProperties = {
  ...secondaryButton, display: 'inline-flex', alignItems: 'center', minHeight: 44, textDecoration: 'none',
};

export default function LevelsTab({ players, playerHistory, onChange, onCopy }: LevelsTabProps) {
  const [search, setSearch] = useState('');
  const [copyFeedback, setCopyFeedback] = useState<{ copied: true } | { copied: false; text: string } | null>(null);
  const query = identityNameKey(search);
  const savedPlayers = uniqueRosterPlayers([...players, ...playerHistory])
    .sort((a, b) => a.name.localeCompare(b.name));
  const matches = savedPlayers
    .filter(player => [player.name, ...(player.aliases ?? [])].some(name => identityNameKey(name).includes(query)));

  const copyLevels = async (text: string) => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        setCopyFeedback({ copied: true });
        return;
      }
    } catch {
      // Try the app's existing copy method if clipboard access was denied.
    }
    setCopyFeedback(onCopy(text) ? { copied: true } : { copied: false, text });
  };

  const copyNamesAndLevels = () => copyLevels(groupByLevel(savedPlayers)
    .map(({ level, group }) => `Group ${level} (${group.map(player => player.name).join(', ')})`)
    .join('\n'));

  const copyLevelsJson = () => copyLevels(JSON.stringify(savedPlayers.map(({ name, gender, level, aliases }) => ({
    name, gender, level: level ?? 3, aliases: aliases ?? [],
  })), null, 2));

  return (
    <section aria-labelledby="levels-heading">
      <h2 id="levels-heading" style={{ fontSize: 16, margin: '0 0 6px' }}>Player levels</h2>
      <p style={{ color: C.textDim, fontSize: 13, margin: '0 0 14px' }}>Private ratings for future matchups.</p>
      {savedPlayers.length > 0 && <div style={{ ...settingsBox, display: 'grid', gap: 8, marginBottom: 12 }}>
        <input type="search" aria-label="Find a player" placeholder="Find a player"
          value={search} onChange={event => setSearch(event.target.value)}
          style={{ ...field, minHeight: 44, width: '100%', maxWidth: 360 }} />
        <details>
          <summary style={{ cursor: 'pointer', fontSize: 13, paddingBlock: 8 }}>Copy or export levels</summary>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, paddingBottom: 4 }}>
            <button type="button" onClick={copyNamesAndLevels} style={exportControlStyle}>Copy names and levels</button>
            <a href={levelsCsvUrl(savedPlayers)} download="badminton-player-levels.csv" style={exportControlStyle}>
              Export CSV
            </a>
            <button type="button" onClick={copyLevelsJson} style={exportControlStyle}>Copy JSON</button>
          </div>
        </details>
      </div>}
      {copyFeedback && <p role="status" style={{ color: C.textDim, fontSize: 13 }}>
        {copyFeedback.copied ? 'Player levels copied.' : 'Clipboard unavailable. Select and copy the text below.'}
      </p>}
      {copyFeedback?.copied === false && <textarea aria-label="Player levels to copy" readOnly value={copyFeedback.text}
        onFocus={event => event.currentTarget.select()} rows={6}
        style={{ display: 'block', width: '100%', background: C.card, color: C.text, marginBottom: 12 }} />}
      {matches.length === 0 && <p role="status" style={{ color: C.textDim }}>{savedPlayers.length ? 'No matching players.' : 'No saved players yet.'}</p>}
      {groupByLevel(matches).map(({ level, group }) => {
        const headingId = `player-level-${level}`;

        return (
          <section key={level} aria-labelledby={headingId} style={{ ...settingsBox, marginTop: 12, padding: 0 }}>
            <h3 id={headingId} style={{
              margin: 0, padding: '10px 12px', borderBottom: '1px solid ' + C.border, color: C.text, fontSize: 14,
            }}>
              Level {level} <span style={{ color: C.textDim, fontWeight: 400 }}>({group.length})</span>
            </h3>
            <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
              {group.map(player => (
                <li key={player.id ?? `${player.name}:${player.gender}`}
                  style={{
                    display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', alignItems: 'center',
                    gap: 12, padding: '4px 12px', borderBottom: '1px solid ' + C.border,
                  }}>
                  <span style={{ fontWeight: 700, overflowWrap: 'anywhere' }}>{player.name}</span>
                  <select aria-label={'Level for ' + player.name} value={level} style={{ ...field, minHeight: 44 }}
                    onChange={event => onChange(player, Number(event.target.value) as NonNullable<Player['level']>)}>
                    {([1, 2, 3, 4, 5] as const).map(value => <option value={value} key={value}>Level {value}</option>)}
                  </select>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </section>
  );
}
