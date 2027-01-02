/**
 * Group photo updates travel to other members as MLS application messages on the group
 * topic (the same encrypted channel as chat messages), because the server conversation
 * record only stores a name (PATCH /v1/conversations/:id accepts { name } only).
 *
 * One HCS message holds at most 6 chunks x 1024 bytes, so a small avatar data URL is split
 * across several parts. Each part is a normal text app message whose body starts with a
 * marker; clients that do not understand it simply skip it.
 */
export const GROUP_PHOTO_MARKER = "gram:group-photo:v1:";
/** Characters of data URL per part. Keeps the encrypted envelope well under 6 KiB. */
export const GROUP_PHOTO_PART_CHARS = 3000;
export const GROUP_PHOTO_MAX_CHARS = 60_000;

export interface GroupPhotoPart {
  id: string;
  index: number;
  total: number;
  /** Empty for a removal. */
  data: string;
  removed: boolean;
}

const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const DATA_RE = /^data:image\/(?:webp|jpeg|png);base64,[A-Za-z0-9+/]+={0,2}$/;

export function isGroupPhotoBody(body: string | undefined): boolean {
  return typeof body === "string" && body.startsWith(GROUP_PHOTO_MARKER);
}

export function encodeGroupPhotoParts(photo: string | null, id: string = crypto.randomUUID()): string[] {
  if (photo === null) return [`${GROUP_PHOTO_MARKER}${id}:0:1:r:`];
  const chunks: string[] = [];
  for (let offset = 0; offset < photo.length; offset += GROUP_PHOTO_PART_CHARS) {
    chunks.push(photo.slice(offset, offset + GROUP_PHOTO_PART_CHARS));
  }
  if (chunks.length === 0) chunks.push("");
  return chunks.map(
    (chunk, index) => `${GROUP_PHOTO_MARKER}${id}:${index}:${chunks.length}:u:${chunk}`,
  );
}

export function parseGroupPhotoPart(body: string | undefined): GroupPhotoPart | null {
  if (!isGroupPhotoBody(body)) return null;
  const rest = body!.slice(GROUP_PHOTO_MARKER.length);
  const match = /^([^:]+):(\d{1,3}):(\d{1,3}):([ur]):([\s\S]*)$/.exec(rest);
  if (!match) return null;
  const [, id, indexRaw, totalRaw, flag, data] = match;
  if (!id || !ID_RE.test(id)) return null;
  const index = Number(indexRaw);
  const total = Number(totalRaw);
  if (!Number.isInteger(total) || total < 1 || total > 40) return null;
  if (!Number.isInteger(index) || index < 0 || index >= total) return null;
  return { id, index, total, data: data ?? "", removed: flag === "r" };
}

export function assembleGroupPhoto(parts: Map<number, GroupPhotoPart>): string | null | undefined {
  const first = parts.get(0);
  if (!first) return undefined;
  if (parts.size < first.total) return undefined;
  if (first.removed) return null;
  let joined = "";
  for (let i = 0; i < first.total; i++) {
    const part = parts.get(i);
    if (!part || part.total !== first.total) return undefined;
    joined += part.data;
  }
  if (joined.length > GROUP_PHOTO_MAX_CHARS || !DATA_RE.test(joined)) return undefined;
  return joined;
}
