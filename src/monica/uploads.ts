import { randomBytes } from "node:crypto";
import type { Database } from "bun:sqlite";
import { hashToken, type AuthPrincipal } from "../auth/tokens.ts";
import type { MonicaClient } from "./client.ts";

export const UPLOAD_TTL_S = 10 * 60;
export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;

export interface PhotoUpload {
  tokenHash: string;
  contactId: number;
  setAvatar: boolean;
  /** Who asked for the link; `principal.userId` is the tenant the upload runs as. */
  principal: AuthPrincipal;
}

interface Row {
  token_hash: string;
  user_id: number;
  contact_id: number;
  set_avatar: number;
  actor_kind: AuthPrincipal["kind"];
  actor_id: string;
  actor_name: string;
}

/** Mint a single-use upload token (only its hash is stored). */
export function createPhotoUpload(
  db: Database,
  principal: AuthPrincipal,
  contactId: number,
  setAvatar: boolean,
): { token: string; expiresAt: number } {
  const token = randomBytes(32).toString("base64url");
  const expiresAt = Math.floor(Date.now() / 1000) + UPLOAD_TTL_S;
  db.query(
    `INSERT INTO photo_uploads (token_hash, user_id, contact_id, set_avatar, actor_kind, actor_id, actor_name, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    hashToken(token),
    principal.userId,
    contactId,
    setAvatar ? 1 : 0,
    principal.kind,
    principal.id,
    principal.name,
    expiresAt,
  );
  return { token, expiresAt };
}

const USABLE = "token_hash = ? AND used_at IS NULL AND expires_at > unixepoch()";

/** Whether a token could still be claimed. Does not consume it. */
export function isUploadUsable(db: Database, token: string): boolean {
  return db.query(`SELECT 1 FROM photo_uploads WHERE ${USABLE}`).get(hashToken(token)) != null;
}

/** Atomically consume a token, so two concurrent uploads can't both win. */
export function claimPhotoUpload(db: Database, token: string): PhotoUpload | null {
  const row = db
    .query<Row, [string]>(`UPDATE photo_uploads SET used_at = unixepoch() WHERE ${USABLE} RETURNING *`)
    .get(hashToken(token));
  if (!row) return null;
  return {
    tokenHash: row.token_hash,
    contactId: row.contact_id,
    setAvatar: row.set_avatar === 1,
    principal: { kind: row.actor_kind, id: row.actor_id, name: row.actor_name, userId: row.user_id },
  };
}

/** Give a claimed token back after a failure that stored nothing, so it can be retried. */
export function releasePhotoUpload(db: Database, tokenHash: string) {
  db.query("UPDATE photo_uploads SET used_at = NULL WHERE token_hash = ?").run(tokenHash);
}

export function sweepPhotoUploads(db: Database) {
  db.query("DELETE FROM photo_uploads WHERE expires_at < unixepoch()").run();
}

export interface PhotoType {
  mime: string;
  ext: string;
}

/** Identify an image from its leading bytes; the client's Content-Type is not trusted. */
export function sniffPhoto(bytes: Uint8Array): PhotoType | null {
  const ascii = (start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end));
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { mime: "image/jpeg", ext: "jpg" };
  if (bytes[0] === 0x89 && ascii(1, 8) === "PNG\r\n\x1a\n") return { mime: "image/png", ext: "png" };
  if (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a") return { mime: "image/gif", ext: "gif" };
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return { mime: "image/webp", ext: "webp" };
  return null;
}

/** Store a photo on a contact in Monica and return its id. */
export async function uploadPhoto(
  client: MonicaClient,
  contactId: number,
  bytes: Uint8Array<ArrayBuffer>,
  type: PhotoType,
): Promise<number> {
  const form = new FormData();
  form.set("contact_id", String(contactId));
  form.set("photo", new File([bytes], `photo.${type.ext}`, { type: type.mime }));
  const res = (await client.request("POST", "/photos", { body: form })) as { data?: { id?: unknown } } | undefined;
  const id = res?.data?.id;
  if (typeof id !== "number") throw new Error("Monica did not confirm that the photo was stored.");
  return id;
}

/** Make an already-stored photo the contact's avatar. */
export function setAvatar(client: MonicaClient, contactId: number, photoId: number): Promise<unknown> {
  return client.request("PUT", `/contacts/${contactId}/avatar`, { body: { source: "photo", photo_id: photoId } });
}
