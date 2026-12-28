import type { PlannerState } from '../types';
import { DEFAULT_QUALITY_WEIGHTS, type QualityWeights } from './gameQuality';

export type Preferences = Pick<PlannerState, 'preferredPairs' | 'preferMixedTeams'> & {
  levels: Record<string, number | null>;
  qualityWeights: QualityWeights;
};
export interface Room {
  session: string;
  settings: string;
  members?: Record<string, { name: string; at: number }>;
  lock?: { owner: string; task: string; at: number };
  activity?: Array<{ name: string; text: string; at: number }>;
}
export type Command =
  'leave' | 'release' | 'pulse' | { task: string } | { text: string } | { settings: string; previous: string };
export const alive = (at: number, now: number) => now - at < 45000;
export function changeRoom(room: Room, id: string, name: string, cmd: Command, now: number): Room | undefined {
  const members = Object.fromEntries(Object.entries(room.members ?? {}).filter(([, m]) => alive(m.at, now)));
  const next = { ...room, members };
  if (cmd === 'leave') delete members[id];
  else members[id] = { name, at: now };
  if (next.lock && !alive(next.lock.at, now)) delete next.lock;
  if (next.lock?.owner === id) {
    if (cmd === 'leave' || cmd === 'release') delete next.lock;
    else next.lock = { ...next.lock, at: now };
  }
  if (typeof cmd === 'object') {
    if ('task' in cmd) {
      if (next.lock && next.lock.owner !== id) return;
      next.lock = { owner: id, task: cmd.task, at: now };
    } else if ('settings' in cmd) {
      if (room.settings !== cmd.previous || next.lock) return;
      next.settings = cmd.settings;
    } else next.activity = [...(room.activity ?? []), { name, text: cmd.text, at: now }].slice(-20);
  }
  return next;
}

const bytes = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const base64 = (data: Uint8Array) => btoa(Array.from(data, (b) => String.fromCharCode(b)).join(''));
export const newSecret = () => base64(crypto.getRandomValues(new Uint8Array(32)));
const key = (secret: string) =>
  crypto.subtle.importKey('raw', bytes(secret), 'AES-GCM', false, ['encrypt', 'decrypt']);
export async function seal(settings: Preferences, secret: string, session: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const enc = new TextEncoder();
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: enc.encode(session) },
    await key(secret),
    enc.encode(JSON.stringify(settings)),
  );
  return base64(iv) + '.' + base64(new Uint8Array(encrypted));
}
export async function openSettings(value: string, secret: string, session: string): Promise<Preferences> {
  const [iv, cipher] = value.split('.');
  const raw = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: bytes(iv!), additionalData: new TextEncoder().encode(session) },
    await key(secret),
    bytes(cipher!),
  );
  const p: Preferences = JSON.parse(new TextDecoder().decode(raw));
  if (
    typeof p.preferMixedTeams !== 'boolean' ||
    !Array.isArray(p.preferredPairs) ||
    !p.preferredPairs.every(
      (pair) => Array.isArray(pair) && pair.length === 2 && pair.every((n) => typeof n === 'string'),
    ) ||
    !Object.values(p.levels).every((n) => n === null || (Number.isInteger(n) && n >= 1 && n <= 5)) ||
    !Object.keys(DEFAULT_QUALITY_WEIGHTS).every((k) => {
      const n = p.qualityWeights[k as keyof QualityWeights];
      return Number.isFinite(n) && n >= 0 && n <= 100;
    })
  )
    throw Error('Invalid preferences');
  return p;
}
