import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { resetRateLimits } from "../src/auth/middleware.ts";
import { createApiToken } from "../src/auth/tokens.ts";
import { MAX_PHOTO_BYTES, sniffPhoto, sweepPhotoUploads } from "../src/monica/uploads.ts";
import { bootTestApp, createMonicaAccount, createTestUser, type TestApp } from "./helpers.ts";

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);

interface Seen {
  method: string;
  path: string;
  auth: string | null;
  contactId?: string;
  photo?: File;
  json?: unknown;
}

let app: TestApp;
let monica: ReturnType<typeof Bun.serve>;
let seen: Seen[] = [];
let failPath: string | null = null;
let alice: Client;
let bob: Client;
let aliceId: number;

async function connect(userId: number): Promise<Client> {
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${app.baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${createApiToken(app.db, userId, "cli").token}` } },
    }),
  );
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
  const block = res.content[0]!;
  return { isError: !!res.isError, text: block.type === "text" ? block.text : "" };
}

/** Request a link and point it at the test server's real port. */
async function link(client: Client, args: Record<string, unknown> = { contact_id: 7 }): Promise<string> {
  const { text } = await call(client, "start_photo_upload", args);
  const url = new URL(JSON.parse(text).upload_url);
  expect(url.origin).toBe("http://localhost:3000"); // PUBLIC_URL in testConfig
  seen = [];
  return `${app.baseUrl}${url.pathname}`;
}

// One connection per upload, like separate curl runs. Bun's fetch otherwise hangs when it
// reuses a connection whose previous body was refused early (curl and Node don't).
const put = (url: string, body: BodyInit = JPEG) => fetch(url, { method: "PUT", body, keepalive: false });

beforeAll(async () => {
  app = await bootTestApp();
  monica = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const entry: Seen = { method: req.method, path, auth: req.headers.get("authorization") };
      if (req.headers.get("content-type")?.startsWith("multipart/form-data")) {
        const form = await req.formData();
        entry.contactId = String(form.get("contact_id"));
        entry.photo = form.get("photo") as unknown as File;
      } else if (req.method === "PUT") {
        entry.json = await req.json();
      }
      seen.push(entry);
      if (path === failPath) return Response.json({ error: { message: "boom" } }, { status: 500 });
      return Response.json({ data: { id: 42 } });
    },
  });
  const url = `http://localhost:${monica.port}`;
  aliceId = createTestUser(app.db, "Alice");
  const bobId = createTestUser(app.db, "Bob");
  createMonicaAccount(app.db, app.config.masterKey, aliceId, url, "TOK-ALICE");
  createMonicaAccount(app.db, app.config.masterKey, bobId, url, "TOK-BOB");
  alice = await connect(aliceId);
  bob = await connect(bobId);
});

beforeEach(() => {
  resetRateLimits();
  failPath = null;
  seen = [];
});

afterAll(async () => {
  await alice?.close();
  await bob?.close();
  monica?.stop(true);
  await app?.close();
});

describe("photo upload", () => {
  test("stores the exact bytes on the contact and sets the avatar", async () => {
    const res = await put(await link(alice));
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ ok: true, contact_id: 7, photo_id: 42, avatar_set: true });
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual(["POST /api/photos", "PUT /api/contacts/7/avatar"]);
    expect(seen[0]!.contactId).toBe("7");
    expect(seen[0]!.photo!.type).toBe("image/jpeg");
    expect(new Uint8Array(await seen[0]!.photo!.arrayBuffer())).toEqual(JPEG);
    expect(seen[1]!.json).toEqual({ source: "photo", photo_id: 42 });
  });

  test("set_as_avatar: false only stores the photo", async () => {
    const res = await put(await link(alice, { contact_id: 7, set_as_avatar: false }));
    expect(((await res.json()) as any).avatar_set).toBe(false);
    expect(seen.map((s) => s.path)).toEqual(["/api/photos"]);
  });

  test("each link uses only its own user's Monica token", async () => {
    const [a, b] = [await link(alice), await link(bob)];
    await put(b);
    expect(new Set(seen.map((s) => s.auth))).toEqual(new Set(["Bearer TOK-BOB"]));
    seen = [];
    await put(a);
    expect(new Set(seen.map((s) => s.auth))).toEqual(new Set(["Bearer TOK-ALICE"]));
  });

  test("a link works once, even under concurrent uploads", async () => {
    const url = await link(alice);
    const statuses = (await Promise.all([put(url), put(url), put(url)])).map((r) => r.status).sort();
    expect(statuses).toEqual([201, 404, 404]);
    expect(seen.filter((s) => s.path === "/api/photos")).toHaveLength(1);
  });

  test("expired and unknown links are rejected and swept", async () => {
    const url = await link(alice);
    app.db.query("UPDATE photo_uploads SET expires_at = unixepoch() - 1 WHERE used_at IS NULL").run();
    expect((await put(url)).status).toBe(404);
    expect((await put(`${app.baseUrl}/upload/nope`)).status).toBe(404);
    expect(seen).toEqual([]);
    const count = () =>
      app.db.query<{ n: number }, []>("SELECT COUNT(*) n FROM photo_uploads WHERE expires_at < unixepoch()").get()!.n;
    expect(count()).toBeGreaterThan(0);
    sweepPhotoUploads(app.db);
    expect(count()).toBe(0);
  });

  test("bad files are refused without consuming the link", async () => {
    const url = await link(alice);
    expect((await put(url, "<svg onload=alert(1)>")).status).toBe(415);
    expect((await put(url, new Uint8Array(MAX_PHOTO_BYTES + 1))).status).toBe(413);
    expect(seen).toEqual([]);
    expect((await put(url)).status).toBe(201);
  });

  test("a failed store can be retried with the same link", async () => {
    const url = await link(alice);
    failPath = "/api/photos";
    expect((await put(url)).status).toBe(502);
    failPath = null;
    expect((await put(url)).status).toBe(201);
  });

  test("a failed avatar reports the photo id and does not allow a duplicate", async () => {
    const url = await link(alice);
    failPath = "/api/contacts/7/avatar";
    const res = await put(url);
    expect(res.status).toBe(502);
    expect(((await res.json()) as any).photo_id).toBe(42);
    failPath = null;
    expect((await put(url)).status).toBe(404);
    expect((await call(alice, "set_contact_avatar", { contact_id: 7, photo_id: 42 })).isError).toBe(false);
  });

  test("no link is minted for a contact Monica rejects", async () => {
    failPath = "/api/contacts/999";
    expect((await call(alice, "start_photo_upload", { contact_id: 999 })).isError).toBe(true);
    expect((await call(alice, "start_photo_upload", { contact_id: "7/../8" })).isError).toBe(true);
  });

  test("uploads are audited under the requesting user, without the token", async () => {
    const url = await link(alice);
    await put(url);
    const row = app.db
      .query<Record<string, unknown>, []>("SELECT * FROM audit_log WHERE event = 'upload_photo' ORDER BY id DESC LIMIT 1")
      .get()!;
    expect(row).toMatchObject({ user_id: aliceId, target: "7", status: "ok" });
    expect(JSON.stringify(row)).not.toContain(url.split("/").pop()!);
  });

  test("sniffs image types from content", () => {
    const bytes = (s: string) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));
    expect(sniffPhoto(bytes("\x89PNG\r\n\x1a\n"))?.ext).toBe("png");
    expect(sniffPhoto(bytes("GIF89a"))?.ext).toBe("gif");
    expect(sniffPhoto(bytes("RIFF0000WEBP"))?.ext).toBe("webp");
    expect(sniffPhoto(new Uint8Array())).toBeNull();
  });
});
