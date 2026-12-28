import { useEffect, useRef, useState } from 'react';
import { createShare, watchRoom, transactRoom } from '../firebase';
import {
  alive,
  changeRoom,
  newSecret,
  openSettings,
  seal,
  type Room,
  type Command,
  type Preferences,
} from '../utils/coRoom';
import { field, primaryButton, secondaryButton } from '../theme';
import { plannerStorageKey } from '../utils/plannerStorage';

export function useCoOrganizers(
  session: string | null,
  admin: boolean,
  ready: boolean,
  prefs: Preferences,
  apply: (p: Preferences) => void,
  editing: boolean,
  revision: number,
) {
  const storage = plannerStorageKey('co:' + session);
  const [boundSession, bind] = useState<string | null>(null);
  const [id] = useState(() => crypto.randomUUID());
  const [invite, setInvite] = useState('');
  const [name, setName] = useState('');
  const [joined, setJoined] = useState('');
  const [room, setRoom] = useState<Room>();
  const [notice, say] = useState('');
  const [verified, verify] = useState('');
  const [pending, setPending] = useState(false);
  const [held, hold] = useState(false);
  const [address, secret] = invite.split('.');
  const active = !!(admin && session && boundSession === session && joined && address && secret);
  const synced = !!(active && room && verified === room.settings);
  const other = room?.lock && room.lock.owner !== id && alive(room.lock.at, Date.now()) ? room.lock : null;
  const latest = useRef({ session, apply, ready, revision, active, verified });
  latest.current = { session, apply, ready, revision, active, verified };
  useEffect(() => {
    bind(session);
    setJoined('');
    setInvite('');
    setRoom(undefined);
    verify('');
    hold(false);
    say('');
    if (!session) return;
    const fragment = new URLSearchParams(location.hash.slice(1)).get('co');
    if (fragment) {
      history.replaceState(null, '', location.pathname + location.search);
      sessionStorage.setItem(storage, fragment);
    }
    const token = sessionStorage.getItem(storage) ?? '';
    if (token && !/^[A-Za-z0-9_-]{20}\.[a-zA-Z0-9+/]{43}=$/.test(token)) {
      say('Invalid organizer invite.');
      return;
    }
    setInvite(token);
  }, [storage, session]);
  const send = async (cmd: Command) => {
    if (!active) return false;
    try {
      return await transactRoom(address, session, (r) => changeRoom(r, id, joined, cmd, Date.now()));
    } catch {
      say('Organizer connection interrupted. Check the board before continuing.');
      return false;
    }
  };
  useEffect(() => {
    if (!active) return;
    let stopped = false;
    const off = watchRoom(
      address,
      (r) => {
        if (stopped) return;
        if (!r || r.session !== session || !r.settings) {
          say('This invite does not match the session.');
          return;
        }
        setRoom(r);
      },
      () => say('Organizer updates paused. Rejoin to retry.'),
    );
    return () => {
      stopped = true;
      off();
    };
  }, [active, address, session]);
  const authenticated = active && !!verified;
  useEffect(() => {
    if (!authenticated) return;
    let stopped = false;
    const pulse = () =>
      void send('pulse').then((ok) => {
        if (!stopped && !ok) say('Unable to connect to the organizer room.');
      });
    pulse();
    const timer = setInterval(pulse, 15000);
    return () => {
      stopped = true;
      clearInterval(timer);
      void send('leave');
    };
  }, [authenticated, address, session, joined]);
  const settings = room?.settings;
  useEffect(() => {
    if (!active || !settings || settings === verified || !ready || editing) return;
    let stopped = false;
    void openSettings(settings, secret, session)
      .then((p) => {
        if (!stopped) {
          latest.current.apply(p);
          verify(settings);
        }
      })
      .catch(() => {
        if (!stopped) say('Could not verify private settings. Check the invite.');
      });
    return () => {
      stopped = true;
    };
  }, [active, settings, verified, ready, editing, session, secret]);
  const start = async () => {
    if (!session || !name.trim() || pending) return;
    setPending(true);
    say('');
    try {
      if (!invite) {
        const key = newSecret();
        const settings = await seal(prefs, key, session);
        const addr = await createShare({ v: 1, p: [['Organizer room', '?']], slots: [], session, settings });
        if (!addr || session !== latest.current.session) throw Error();
        const token = addr + '.' + key;
        sessionStorage.setItem(storage, token);
        setInvite(token);
        verify(settings);
      }
      setJoined(name.trim());
    } catch {
      say('Could not open organizer room. Try again.');
    } finally {
      setPending(false);
    }
  };
  const copy = async () => {
    const url = new URL(location.pathname, location.origin);
    url.searchParams.set('share', session!);
    url.hash = new URLSearchParams({ co: invite }).toString();
    try {
      await navigator.clipboard.writeText(url.href);
      say('Private invite copied. Share only with trusted organizers.');
    } catch {
      say('Clipboard unavailable. Allow clipboard access and retry.');
    }
  };
  const publish = async () => {
    if (!session || !secret || !verified) return;
    try {
      const settings = await seal(prefs, secret, session);
      say(
        (await send({ settings, previous: verified }))
          ? 'Updated shared settings.'
          : 'Settings changed or locked. Review before retrying.',
      );
    } catch {
      say('Could not update settings.');
    }
  };
  const acquire = async (task: string) => {
    if (!active) return true;
    if (!ready || !synced || !(await send({ task }))) {
      say('Schedule busy or syncing. Try again shortly.');
      return false;
    }
    if (
      latest.current.session !== session ||
      !latest.current.ready ||
      !latest.current.active ||
      latest.current.revision !== revision ||
      latest.current.verified !== verified
    ) {
      void send('release');
      return false;
    }
    hold(true);
    return true;
  };
  useEffect(() => {
    if (!held || editing || !ready) return;
    hold(false);
    void send('release');
  }, [held, editing, ready]);
  const guard = (task: string, fn: () => void) => {
    if (!active) {
      fn();
      return;
    }
    void acquire(task).then((ok) => {
      if (ok) fn();
    });
  };
  const record = (text: string) => {
    if (authenticated) void send({ text });
  };
  const panel =
    session && admin ? (
      <details style={{ marginTop: 8, overflowWrap: 'anywhere' }} open={invite && !joined ? true : undefined}>
        <summary style={{ cursor: 'pointer', paddingBlock: 6 }}>
          Co-organizers
          {synced
            ? ' · ' +
              Object.values(room?.members ?? {})
                .filter((m) => alive(m.at, Date.now()))
                .map((m) => m.name)
                .join(', ')
            : active
              ? ' · Connecting…'
              : null}
          {other ? ' · ' + room?.members?.[other.owner]?.name + ' is ' + other.task : ''}
        </summary>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBlock: 8 }}>
          {!active ? (
            <>
              <input
                style={{ ...field, width: 160, maxWidth: '100%' }}
                placeholder="Your name"
                aria-label="Organizer name"
                value={name}
                maxLength={32}
                onChange={(e) => setName(e.target.value)}
              />
              <button style={primaryButton} disabled={!ready || !name.trim() || pending} onClick={start}>
                {invite ? 'Join as co-organizer' : 'Start co-organizer mode'}
              </button>
            </>
          ) : (
            <>
              {synced && (
                <>
                  <button style={primaryButton} onClick={copy}>
                    Copy private invite
                  </button>
                  <button style={secondaryButton} disabled={!ready || !!room?.lock} onClick={publish}>
                    Publish my settings
                  </button>
                </>
              )}
              <button
                style={secondaryButton}
                onClick={() => {
                  setJoined('');
                  setRoom(undefined);
                  verify('');
                  say('');
                  hold(false);
                }}
              >
                Leave room
              </button>
            </>
          )}
        </div>
        <small>
          {invite
            ? 'Joining applies shared levels, pairing preferences and weights. Publish changes to update both devices. Leaving the room keeps the board connected.'
            : 'Create a private invite with current levels, pairing preferences and weights. Both organizers need admin access.'}
        </small>
        {notice && <p>{notice}</p>}
        {synced &&
          room?.activity
            ?.slice(-5)
            .reverse()
            .map((a, i) => (
              <div key={i}>
                <small>
                  {new Date(a.at).toLocaleTimeString()} · {a.name} · {a.text}
                </small>
              </div>
            ))}
      </details>
    ) : session && invite ? (
      <p>Unlock admin to join as co-organizer.</p>
    ) : null;
  return { active, synced, other, guard, acquire, record, panel };
}
