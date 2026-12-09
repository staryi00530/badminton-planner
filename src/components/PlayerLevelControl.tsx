import { C, FONT } from '../constants';
import type { Player } from '../types';

type Level = NonNullable<Player['level']>;

export default function PlayerLevelControl({ name, level = 3, onChange }: {
  name: string;
  level?: Level;
  onChange: (level: Level) => void;
}) {
  return (
    <div role="group" aria-label={`Level for ${name}`} title="Private balancing level" style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
      <span style={{ fontSize: 10, color: C.textMuted }}>Level</span>
      {([1, 2, 3, 4, 5] as const).map(option => (
        <button key={option} type="button" aria-pressed={level === option} onClick={() => onChange(option)}
          style={{
            background: level === option ? C.accentDim : 'transparent', color: level === option ? '#fff' : C.textMuted,
            border: 'none', borderRadius: 5, minWidth: 44, minHeight: 44, padding: 6, fontSize: 13,
            fontWeight: 700, fontFamily: FONT, cursor: 'pointer',
          }}>
          {option}
        </button>
      ))}
    </div>
  );
}
