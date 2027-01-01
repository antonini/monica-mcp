import type { Database } from "bun:sqlite";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AuthEnv } from "../../auth/middleware.ts";
import { recordMcpCall } from "../../audit.ts";
import type { AppRuntime } from "../../mcp/runtime.ts";
import type { Metrics } from "../../metrics.ts";
import { getAccount, openAccountToken, touchAccount, type TokenType } from "../../monica/account.ts";
import { MonicaClient } from "../../monica/client.ts";
import {
  claimPhotoUpload,
  isUploadUsable,
  MAX_PHOTO_BYTES,
  releasePhotoUpload,
  setAvatar,
  sniffPhoto,
  uploadPhoto,
} from "../../monica/uploads.ts";

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Sent when rejecting before the body is read: the leftover bytes make the connection unsafe to reuse. */
const CLOSE = { Connection: "close" };

/**
 * Receives the raw image bytes for a link minted by the `start_photo_upload` tool.
 * The unguessable, single-use token in the path is the credential: it resolves to
 * the user who requested it, and only that user's Monica account is ever used.
 */
export function uploadRouter(db: Database, runtime: AppRuntime, metrics: Metrics) {
  const app = new Hono<AuthEnv>();

  const invalidLink = (c: Context) =>
    c.json({ error: "invalid_link", message: "Link is invalid, expired or already used. Call start_photo_upload again." }, 404, CLOSE);

  app.on(
    ["PUT", "POST"],
    "/:token",
    // Reject bad links before reading a body from an unauthenticated caller.
    async (c, next) => (isUploadUsable(db, c.req.param("token")) ? next() : invalidLink(c)),
    bodyLimit({
      maxSize: MAX_PHOTO_BYTES,
      onError: (c) =>
        c.json({ error: "too_large", message: `Photo exceeds ${MAX_PHOTO_BYTES / 1024 / 1024} MB. Resize it and retry.` }, 413, CLOSE),
    }),
    async (c) => {
      const bytes = new Uint8Array(await c.req.arrayBuffer());
      const type = sniffPhoto(bytes);
      if (!type) {
        return c.json(
          {
            error: "unsupported_image",
            message: "Send the raw bytes of a JPEG, PNG, GIF or WebP file (curl -T, not a multipart form). Convert HEIC to JPEG first.",
          },
          415,
        );
      }

      const upload = claimPhotoUpload(db, c.req.param("token"));
      if (!upload) return invalidLink(c);
      const { principal, contactId } = upload;

      const started = Date.now();
      const record = (error?: string) => {
        recordMcpCall(db, principal, null, "upload_photo", { contact_id: contactId }, error ? "error" : "ok", error?.slice(0, 200));
        metrics.recordCall("upload_photo", Date.now() - started, !error);
      };

      let photoId: number;
      let client: MonicaClient;
      try {
        const account = getAccount(db, principal.userId);
        const token = openAccountToken(db, runtime.masterKey, principal.userId);
        if (!account || token == null) throw new Error("No Monica account connected.");
        client = new MonicaClient(account.base_url, token, account.token_type as TokenType);
        photoId = await uploadPhoto(client, contactId, bytes, type);
      } catch (err) {
        releasePhotoUpload(db, upload.tokenHash);
        record(messageOf(err));
        return c.json({ error: "upload_failed", message: messageOf(err) }, 502);
      }

      if (upload.setAvatar) {
        try {
          await setAvatar(client, contactId, photoId);
        } catch (err) {
          // The photo is stored, so the link stays consumed: a retry would duplicate it.
          record(`photo ${photoId} stored, avatar failed: ${messageOf(err)}`);
          return c.json(
            {
              error: "avatar_failed",
              message: `Photo stored, but not set as avatar: ${messageOf(err)}. Do not upload again; call set_contact_avatar.`,
              contact_id: contactId,
              photo_id: photoId,
            },
            502,
          );
        }
      }

      touchAccount(db, principal.userId);
      record();
      return c.json({ ok: true, contact_id: contactId, photo_id: photoId, avatar_set: upload.setAvatar }, 201);
    },
  );

  return app;
}
