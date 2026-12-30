import type { Player } from '../algorithm/types';
export type IdentityPlayer = Pick<Player,'id'|'name'|'gender'|'aliases'|'statsKey'>;
export const identityNameKey=(name:string)=>name.toLocaleLowerCase().replace(/\s+/g,' ').trim();
export function sameSavedPlayer(a: IdentityPlayer, b: IdentityPlayer): boolean {
  return (a.id != null && a.id === b.id) ||
    (a.gender === b.gender && identityNameKey(a.name) === identityNameKey(b.name));
}

export function newPlayerId(): string {
  if (typeof crypto.randomUUID === 'function') return `player-${crypto.randomUUID()}`;

  // Plain HTTP can use getRandomValues even when randomUUID is unavailable.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return `player-${hex}`;
}
export function resolvePlayerIdentity<T extends IdentityPlayer>(name:string, candidates:T[], id?:string):T|undefined {
 if(id) return candidates.find(p=>p.id===id);
 const matches=candidates.filter(p=>[p.name,...p.aliases??[]].some(n=>identityNameKey(n)===identityNameKey(name)));
 const unique=new Map<string,T>();
 for(const player of matches) {
  const key=player.id??`${identityNameKey(player.name)}:${player.gender}`;
  if(!unique.has(key)) unique.set(key,player);
 }
 return unique.size===1?[...unique.values()][0]:undefined;
}
export function normalizePlayerIdentities<T extends IdentityPlayer,U extends IdentityPlayer>(players:T[],playerHistory:U[]):{players:Array<T & IdentityPlayer>;playerHistory:Array<U & IdentityPlayer>} {
 const known:IdentityPlayer[]=[...players,...playerHistory].filter(p=>p.id);
 const normalize=<V extends IdentityPlayer>(p:V):V=>{
 const match=p.id ? known.find(k=>k.id===p.id) : resolvePlayerIdentity(p.name,known.filter(k=>k.gender===p.gender));
 const next={...p,id:p.id??match?.id??newPlayerId(),statsKey:p.statsKey??match?.statsKey??p.name};
 known.push(next);return next;
 };
 const roster=players.map(normalize);return {players:roster,playerHistory:playerHistory.map(normalize)};
}
export function patchPlayerMetadata<T extends IdentityPlayer>(player:T,patch:Partial<Pick<Player,'name'|'gender'>>):T {
 const name=patch.name?.trim()||player.name;
 return {...player,...patch,name,statsKey:player.statsKey??player.name,aliases:[...new Set([...(player.aliases??[]),...(name!==player.name?[player.name]:[])])]};
}

export type SavedRosterPlayer = IdentityPlayer & Pick<Player, 'level' | 'quarantined'>;

export function uniqueRosterPlayers<T extends SavedRosterPlayer>(records: T[]) {
  const keys = records.map(record => [
    JSON.stringify([identityNameKey(record.name), record.gender]),
    ...(record.id ? [JSON.stringify([record.id])] : []),
  ]);
  const parents = records.map((_, index) => index);
  const root = (index: number) => {
    while (parents[index] !== index) {
      parents[index] = parents[parents[index]!]!;
      index = parents[index]!;
    }
    return index;
  };
  const firstByKey = new Map<string, number>();
  keys.forEach((recordKeys, index) => {
    for (const key of recordKeys) {
      const first = firstByKey.get(key);
      if (first === undefined) firstByKey.set(key, index);
      else parents[root(index)] = root(first);
    }
  });

  const options = new Map<number, T>();
  records.forEach((record, index) => {
    const group = root(index);
    const option = options.get(group);
    if (!option) {
      options.set(group, { ...record });
      return;
    }
    option.id ??= record.id;
    option.statsKey ??= record.statsKey;
    option.level ??= record.level;
    if (option.quarantined === undefined && record.quarantined !== undefined) option.quarantined = record.quarantined;
    const previousNames = identityNameKey(option.name) === identityNameKey(record.name) ? [] : [record.name];
    option.aliases = [...new Set([...(option.aliases ?? []), ...(record.aliases ?? []), ...previousNames])];
  });
  return [...options.values()];
}
