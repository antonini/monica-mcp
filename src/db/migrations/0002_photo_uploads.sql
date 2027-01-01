-- Short-lived, single-use links that let an agent upload a photo file straight to
-- the server (image bytes can't travel through MCP tool arguments). Each link is
-- bound to the user, contact and credential that requested it.
CREATE TABLE photo_uploads (
  token_hash  TEXT PRIMARY KEY,               -- SHA-256 of the token in the URL
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  contact_id  INTEGER NOT NULL,               -- Monica contact id
  set_avatar  INTEGER NOT NULL DEFAULT 1,
  actor_kind  TEXT NOT NULL,                  -- static | oauth (for the audit log)
  actor_id    TEXT NOT NULL,
  actor_name  TEXT NOT NULL,
  expires_at  INTEGER NOT NULL,
  used_at     INTEGER
);

CREATE INDEX idx_photo_uploads_expiry ON photo_uploads(expires_at);
