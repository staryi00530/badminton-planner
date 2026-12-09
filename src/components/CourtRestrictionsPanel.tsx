import { useState } from 'react';
import { C, FONT } from '../constants';
import type { CourtRestriction } from '../types';
import type { SavedRosterPlayer } from '../utils/playerIdentity';

export default function CourtRestrictionsPanel({ players, rules, onChange }: {
  players: SavedRosterPlayer[];
  rules: CourtRestriction[];
  onChange: (rules: CourtRestriction[]) => void;
}) {
  const [first, setFirst] = useState('');
  const [second, setSecond] = useState('');
  const names = [...new Set(players.map(player => player.name))].sort((a, b) => a.localeCompare(b));
  const existing = rules.some(([a, b]) => (a === first && b === second) || (a === second && b === first));
  const canAdd = first !== second && names.includes(first) && names.includes(second) && !existing;
  const selectStyle = {
    flex: '1 1 120px', minWidth: 0, minHeight: 36, fontFamily: FONT, background: C.bg, color: C.text,
    border: `1px solid ${C.border}`, borderRadius: 6, padding: '6px 8px',
  };
  return (
    <section aria-labelledby="court-restrictions" style={{ borderBottom: `1px solid ${C.border}`, paddingBottom: 16, marginBottom: 20 }}>
      <h2 id="court-restrictions" style={{ fontSize: 14, margin: '0 0 6px' }}>Court restrictions</h2>
      <p style={{ color: C.textDim, fontSize: 12, margin: '0 0 8px' }}>
        Keep two players off the same court. If no valid lineup is available, the court stays empty.
      </p>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
        <select aria-label="Restricted player 1" value={first} onChange={event => setFirst(event.target.value)} style={selectStyle}>
          <option value="">Player 1</option>
          {names.map(name => <option key={name} value={name}>{name}</option>)}
        </select>
        <select aria-label="Restricted player 2" value={second} onChange={event => setSecond(event.target.value)} style={selectStyle}>
          <option value="">Player 2</option>
          {names.map(name => <option key={name} value={name}>{name}</option>)}
        </select>
        <button type="button" disabled={!canAdd} onClick={() => {
          if (!canAdd) return;
          onChange([...rules, [first, second]]);
          setFirst('');
          setSecond('');
        }} style={{ ...selectStyle, flex: '0 0 auto', background: C.card }}>Add restriction</button>
      </div>
      {rules.length > 0 && (
        <ul style={{ listStyle: 'none', margin: '8px 0 0', padding: 0 }}>
          {rules.map(([a, b], index) => (
            <li key={JSON.stringify([a, b])} style={{ display: 'flex', alignItems: 'center', gap: 8, color: C.textDim, fontSize: 13 }}>
              <span style={{ overflowWrap: 'anywhere' }}>{a} and {b}</span>
              <button type="button" aria-label={`Remove restriction for ${a} and ${b}`}
                onClick={() => onChange(rules.filter((_, i) => i !== index))}
                style={{ ...selectStyle, flex: '0 0 auto', marginLeft: 'auto', background: C.card }}>Remove</button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
