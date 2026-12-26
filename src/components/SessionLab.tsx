import { useEffect, useState } from 'react';
import type { Player } from '../algorithm/types';
import { C } from '../constants';
import { field, secondaryButton, settingsBox } from '../theme';
import type { PlayedGame } from '../utils/playedHistory';
import { LIVE_QUEUE_LOG_LIMIT, latestScheduleEvents, observeQueueEvents, recentQueueEvents } from '../utils/liveQueue';
import { analyzeGames, archiveEvents } from '../utils/sessionLab';

const button = { ...secondaryButton, minHeight: 44 };

function Analysis({ games, players }: { games: PlayedGame[]; players: Player[] }) {
  if (!games.length) return <p>Finish a game to see partnership and level trends.</p>;
  const { rated, wide, repeats } = analyzeGames(games, players);
  return <>
    <strong>{games.length} completed games</strong>
    <details>
      <summary>{wide.length} of {rated} rated games spanned two or more levels</summary>
      <p>Uses current roster levels. Games with missing ratings are excluded.</p>
      {wide.map((line, i) => <div key={i}>{line}</div>)}
    </details>
    <details>
      <summary>{repeats.length} pairs shared a court more than once</summary>
      <div style={{ maxHeight: 220, overflow: 'auto' }}>
        {repeats.map((pair, i) => <div key={i} style={{ borderTop: `1px solid ${C.border}`, paddingBlock: 5 }}>
          <strong>{pair.names}</strong> · {pair.partners} as partners · {pair.opponents} as opponents
        </div>)}
      </div>
    </details>
  </>;
}

function EventFeed() {
  const [events, setEvents] = useState(recentQueueEvents);
  const [paused, pause] = useState(false);
  const [filter, search] = useState('');
  useEffect(() => {
    if (paused) return;
    const refresh = () => setEvents(recentQueueEvents());
    refresh();
    return observeQueueEvents(refresh);
  }, [paused]);
  const matches = events.filter(e => e.label.toLowerCase().includes(filter.trim().toLowerCase()));
  const count = (label: string) => events.filter(e => e.label === label).length;
  return <>
    <p>In this page’s last {events.length} events · {count('reshuffle:applied')} reshuffles · {count('queue:substitution-applied')} substitutions · {events.filter(e => e.details.reason === 'operator-lookahead').length} later games chosen</p>
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
      <input type="search" style={{ ...field, flex: '1 1 160px', minWidth: 0, minHeight: 44 }} value={filter}
        placeholder="Filter by event name" aria-label="Filter by event name" onChange={e => search(e.target.value)} />
      <button style={button} onClick={() => pause(!paused)}>{paused ? 'Resume feed' : 'Pause feed'}</button>
    </div>
    <div style={{ maxHeight: 220, overflow: 'auto', marginBlock: 8 }}>
      {!matches.length && <p>No matching events</p>}
      {matches.slice(-40).reverse().map(event => <details key={event.sequence}>
        <summary>{event.timestamp.slice(11, 19)} UTC · {event.label}</summary>
        <pre style={{ whiteSpace: 'pre-wrap', fontSize: 12 }}>{JSON.stringify(event.details, null, 2)}</pre>
      </details>)}
    </div>
  </>;
}

export default function SessionLab({ visible, games, players, download }: {
  visible: boolean; games: PlayedGame[]; players: Player[]; download: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const fail = () => { setSaving(false); setMessage('Browser storage unavailable. Download the current page log instead.'); };
  useEffect(() => {
    if (!saving) return;
    const save = (event: ReturnType<typeof recentQueueEvents>[number]) => { void archiveEvents(event).catch(fail); };
    latestScheduleEvents().forEach(save);
    return observeQueueEvents(save);
  }, [saving]);
  async function saved(clear: boolean) {
    try {
      const logs = await archiveEvents(clear ? 'clear' : 'read');
      if (clear || !logs.length) { setMessage(clear ? 'Saved log cleared.' : 'No saved events yet.'); return; }
      const file = JSON.stringify({ formatVersion: 2, exportedAt: new Date().toISOString(), logs });
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([file], { type: 'application/json' }));
      link.download = 'badminton-saved-events.json';
      link.click();
      URL.revokeObjectURL(link.href);
      setMessage(`Exported ${logs.length} events.`);
    } catch { fail(); }
  }
  if (!visible) return null;
  return <details open={open} onToggle={e => setOpen(e.currentTarget.open)}
    style={{ ...settingsBox, fontSize: 13, lineHeight: 1.7, overflowWrap: 'anywhere', marginBottom: 16 }}>
    <summary style={{ cursor: 'pointer', fontWeight: 700 }}>Session lab · Experimental{saving && <span style={{ color: C.green }}> · Saving locally</span>}</summary>
    {open && <>
      <Analysis games={games} players={players} />
      <h4 style={{ marginBottom: 0 }}>Live event log</h4>
      <EventFeed />
      <button style={button} onClick={download}>Download page log</button>
      <p>Save the latest available scheduler run and new events on this browser, including names and ratings. Recording stops on reload, admin lock or session close. The latest {LIVE_QUEUE_LOG_LIMIT} saved events remain until cleared or browser storage expires.</p>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        <button style={button} onClick={() => { setMessage(''); setSaving(!saving); }}>{saving ? 'Stop saving' : 'Save new events'}</button>
        <button style={button} onClick={() => void saved(false)}>Download saved log</button>
        <button style={button} onClick={() => { if (window.confirm('Clear all saved events on this browser?')) void saved(true); }}>Clear saved log</button>
      </div>
      {message && <p role="status">{message}</p>}
    </>}
  </details>;
}
