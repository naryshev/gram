import { isPhantomSelfGroup, type GroupRecord } from "./groups.js";

export interface MutualGroup {
  id: string;
  name: string;
}

/**
 * Groups that both the signed-in wallet and the peer are members of.
 *
 * Uses only the local group list for the signed-in account (already scoped per
 * account by the session store), so it needs no extra network request. Channels
 * and phantom self-groups are excluded. The peer must be a native 0.0.x account.
 */
export function mutualGroups(
  groups: readonly GroupRecord[],
  selfId: string,
  peerId: string,
  displayName: (group: GroupRecord) => string = (group) => group.name,
): MutualGroup[] {
  if (!selfId || !peerId || selfId === peerId) return [];
  const seen = new Set<string>();
  const result: MutualGroup[] = [];
  for (const group of groups) {
    if (group.kind !== "group") continue;
    if (isPhantomSelfGroup(group, selfId)) continue;
    if (!group.members.includes(selfId) || !group.members.includes(peerId)) continue;
    if (seen.has(group.id)) continue;
    seen.add(group.id);
    result.push({ id: group.id, name: displayName(group) });
  }
  return result.toSorted((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
}
