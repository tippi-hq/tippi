import type { RoleSummary } from '@tippi/protocol';

/** The picked roles, in pick order, each with the name the user gave it or the role's own. */
export function pickedHires(roles: RoleSummary[], picked: string[], names: Record<string, string>) {
  return picked.flatMap((id) => {
    const role = roles.find((each) => each.id === id);
    return role ? [{ role, name: names[id]?.trim() || role.agentName }] : [];
  });
}

/** "Max", "Max and Ada", or "Max, Ada and 2 more". */
export function namesSummary(names: string[]) {
  const [first, second, ...rest] = names;
  if (rest.length) return `${first}, ${second} and ${rest.length} more`;
  return second ? `${first} and ${second}` : (first ?? '');
}
