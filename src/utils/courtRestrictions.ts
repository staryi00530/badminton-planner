import type { Court } from '../algorithm/types';
import type { CourtRestriction } from '../types';

export function findCourtRestriction(names: readonly string[], rules: readonly CourtRestriction[] = []) {
  return rules.find(([first, second]) => names.includes(first) && names.includes(second));
}

export function editsViolateCourtRestriction(
  courts: string[][], originalCourts: Court[], lockedCourts: Set<number>, rules: CourtRestriction[],
) {
  return courts.some((names, index) => {
    if (!findCourtRestriction(names, rules)) return false;
    const original = originalCourts[index];
    return !lockedCourts.has(index) || !original ||
      [...original.teamA, ...original.teamB].some((player, position) => player.name !== names[position]);
  });
}
