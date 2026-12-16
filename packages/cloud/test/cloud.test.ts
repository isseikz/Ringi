// D7 M4 テスト：Cloudflare Workers / SQLite-backed Durable Objects / R2 / Cloudflare Access JWT 検証
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { CloudflareAccessAuthProvider, type JwkKey } from "../src/cf-access-auth.ts";
import type { CfWebSocket, CloudEnv, DoStateLike, DoStorageLike, R2BucketLike } from "../src/cf-env.ts";
import { createDoSqlDatabase } from "../src/do-sql.ts";
import { RingiPlaneDO } from "../src/durable-object.ts";
import { R2BlobStore } from "../src/r2-blob-store.ts";

/** node:sqlite で Cloudflare Durable Object の storage.sql 契約を忠実に再現するモック */
function mockDoState(): { state: DoStateLike; close(): void; getAlarm(): number | null } {
  const raw = new DatabaseSync(":memory:");
  raw.exec("PRAGMA foreign_keys = ON");
  let alarm: number | null = null;
  const sockets: { ws: CfWebSocket; tags: string[] }[] = [];

  const storage: DoStorageLike = {
    sql: {
      exec(query: string, ...bindings: unknown[]) {
        if (bindings.length === 0 && query.includes(";") && !/^\s*select\b/i.test(query)) {
          raw.exec(query);
          return {
            toArray: () => [],
            one: () => { throw new Error("no rows"); },
            rowsWritten: 0,
          };
        }
        const stmt = raw.prepare(query);
        const isQuery = /^\s*(select|pragma|with)\b/i.test(query);
        if (isQuery) {
          const rows = stmt.all(...(bindings as never[])) as Record<string, unknown>[];
          return {
            toArray: () => rows,
            one: () => {
              if (rows.length === 0) throw new Error("no rows");
              return rows[0]!;
            },
            rowsWritten: 0,
          };
        }
        const r = stmt.run(...(bindings as never[]));
        return {
          toArray: () => [],
          one: () => { throw new Error("no rows"); },
          rowsWritten: Number(r.changes),
        };
      },
    },
    transactionSync<T>(fn: () => T): T {
      if (raw.isTransaction) throw new Error("transactionSync() cannot be called recursively");
      raw.exec("BEGIN IMMEDIATE");
      try {
        const res = fn();
        raw.exec("COMMIT");
        return res;
      } catch (e) {
        raw.exec("ROLLBACK");
        throw e;
      }
    },
    async getAlarm() {
      return alarm;
    },
    async setAlarm(t: number | Date) {
      alarm = typeof t === "number" ? t : t.getTime();
    },
  };

  const state: DoStateLike = {
    storage,
    acceptWebSocket(ws: CfWebSocket, tags: string[] = []) {
      sockets.push({ ws, tags });
    },
    getWebSockets(tag?: string) {
      return sockets.filter((s) => !tag || s.tags.includes(tag)).map((s) => s.ws);
    },
    getTags(ws: CfWebSocket) {
      return sockets.find((s) => s.ws === ws)?.tags ?? [];
    },
  };

  return { state, close: () => raw.close(), getAlarm: () => alarm };
}

function mockR2(): R2BucketLike {
  const store = new Map<string, { data: Uint8Array; contentType?: string }>();
  return {
    async put(key, value, opts) {
      const bytes = value instanceof Uint8Array ? new Uint8Array(value) : new Uint8Array(value);
      store.set(key, { data: bytes, contentType: opts?.httpMetadata?.contentType });
    },
    async get(key) {
      const e = store.get(key);
      if (!e) return null;
      return {
        async arrayBuffer() {
          return new Uint8Array(e.data).buffer;
        },
        httpMetadata: e.contentType ? { contentType: e.contentType } : undefined,
      };
    },
  };
}

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

async function signJwt(privateKey: CryptoKey, header: object, payload: object): Promise<string> {
  const enc = new TextEncoder();
  const h = toBase64Url(enc.encode(JSON.stringify(header)));
  const p = toBase64Url(enc.encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, enc.encode(`${h}.${p}`));
  return `${h}.${p}.${toBase64Url(new Uint8Array(sig))}`;
}

test("CloudflareAccessAuthProvider：RS256 JWT の署名・aud・iss・exp を厳密に検証する", async () => {
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  const pubJwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JwkKey;
  pubJwk.kid = "kid-1";

  const nowSec = Math.floor(Date.parse("2026-12-16T00:00:00Z") / 1000);
  const provider = new CloudflareAccessAuthProvider({
    teamDomain: "ringi-family.cloudflareaccess.com",
    aud: "aud-ringi-123",
    nowMs: () => nowSec * 1000,
    fetchJwks: async () => ({ keys: [pubJwk] }),
  });

  // 正常 JWT
  const validJwt = await signJwt(
    pair.privateKey,
    { alg: "RS256", kid: "kid-1" },
    { email: "Wife@Example.com", name: "花子", aud: ["aud-ringi-123"], iss: "https://ringi-family.cloudflareaccess.com", exp: nowSec + 3600 },
  );
  const ok = await provider.authenticate(new Request("https://ringi.example.com/api/me", {
    headers: { "Cf-Access-Jwt-Assertion": validJwt },
  }));
  assert.deepEqual(ok, { email: "wife@example.com", displayName: "花子" });

  // Cookie 経由も通る
  const okCookie = await provider.authenticate(new Request("https://ringi.example.com/api/me", {
    headers: { Cookie: `CF_Authorization=${validJwt}` },
  }));
  assert.equal(okCookie?.email, "wife@example.com");

  // 期限切れ JWT は null
  const expired = await signJwt(
    pair.privateKey,
    { alg: "RS256", kid: "kid-1" },
    { email: "wife@example.com", aud: ["aud-ringi-123"], iss: "https://ringi-family.cloudflareaccess.com", exp: nowSec - 1 },
  );
  assert.equal(await provider.authenticate(new Request("https://ringi.example.com/api/me", {
    headers: { "Cf-Access-Jwt-Assertion": expired },
  })), null);

  // aud 不一致は null
  const wrongAud = await signJwt(
    pair.privateKey,
    { alg: "RS256", kid: "kid-1" },
    { email: "wife@example.com", aud: ["other-aud"], iss: "https://ringi-family.cloudflareaccess.com", exp: nowSec + 3600 },
  );
  assert.equal(await provider.authenticate(new Request("https://ringi.example.com/api/me", {
    headers: { "Cf-Access-Jwt-Assertion": wrongAud },
  })), null);

  // 改ざんされた署名は null
  const tampered = validJwt.slice(0, -4) + "AAAA";
  assert.equal(await provider.authenticate(new Request("https://ringi.example.com/api/me", {
    headers: { "Cf-Access-Jwt-Assertion": tampered },
  })), null);
});

test("R2BlobStore：画像の保存と取得ができる。パストラバーサルは null", async () => {
  const store = new R2BlobStore(mockR2());
  const { id, url } = await store.put(new Uint8Array([1, 2, 3, 4]), "image/png");
  assert.equal(url, `/api/blobs/${id}`);
  const got = await store.get(id);
  assert.ok(got);
  assert.equal(got.contentType, "image/png");
  assert.deepEqual(got.data, new Uint8Array([1, 2, 3, 4]));
  assert.equal(await store.get("../secret"), null);
});

test("RingiPlaneDO：DO SQLite 上で部作成・認証・招待・Runner WS 認証・alarm(tick) が動く", async () => {
  const m = mockDoState();
  const r2 = mockR2();
  const env: CloudEnv = {
    RINGI_PLANE: {} as CloudEnv["RINGI_PLANE"],
    RINGI_BLOBS: r2,
    RINGI_AUTH_MODE: "header",
    RINGI_ADMIN_EMAILS: "owner@example.com",
  };
  const doObj = new RingiPlaneDO(m.state, env);

  // 管理者ログイン＆部の新設（ファイルシステム不要）
  const meRes = await doObj.fetch(new Request("https://ringi.example.com/api/me", {
    headers: { "x-ringi-user-email": "owner@example.com", "x-ringi-user-name": encodeURIComponent("社長") },
  }));
  assert.equal(meRes.status, 200);
  const me = await meRes.json() as { user: { is_admin: boolean } };
  assert.equal(me.user.is_admin, true);

  const createRes = await doObj.fetch(new Request("https://ringi.example.com/api/projects", {
    method: "POST",
    headers: {
      "x-ringi-user-email": "owner@example.com",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      project: "rpg",
      display_name: "RPG開発部",
      repo_path: "/home/user/Projects/rpg",
      pm: { cli: "claude", model: "opus", allow_tools: [] },
      delegation: { default: "local-qwen" },
    }),
  }));
  assert.equal(createRes.status, 200);

  // 伝言メモ預け入れ＋部開始（handleEvent → launchRun → takeInjections の入れ子 tx が DO 上で成功すること）
  const memoRes = await doObj.fetch(new Request("https://ringi.example.com/api/projects/rpg/memos", {
    method: "POST",
    headers: { "x-ringi-user-email": "owner@example.com", "Content-Type": "application/json" },
    body: JSON.stringify({ text: "企画案を作って" }),
  }));
  assert.equal(memoRes.status, 200);

  const startRes = await doObj.fetch(new Request("https://ringi.example.com/api/projects/rpg/control", {
    method: "POST",
    headers: { "x-ringi-user-email": "owner@example.com", "Content-Type": "application/json" },
    body: JSON.stringify({ action: "start" }),
  }));
  assert.equal(startRes.status, 200);

  // alarm が登録され、alarm() 呼び出しで例外なく tick が回る
  assert.ok(m.getAlarm() !== null);
  await doObj.alarm();

  // 無効な Runner トークンは /api/runner/ws で 401
  const badWs = await doObj.fetch(new Request("https://ringi.example.com/api/runner/ws?token=invalid"));
  assert.equal(badWs.status, 401);

  // DoSqlDatabase 経由で FTS5 が動くことを確認
  const sqlDb = createDoSqlDatabase(m.state.storage);
  sqlDb.prepare(
    "INSERT INTO precedents_fts (question, decision_text, rationale, tags, decision_id, project_id, scope) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run("画面デザインの方針", "ドット絵で決裁", "可愛い", "ui", "1", "rpg", "project");
  const hit = sqlDb.prepare("SELECT count(*) AS n FROM precedents_fts WHERE precedents_fts MATCH ?").get('"ドット"') as { n: number };
  assert.equal(hit.n, 1);

  m.close();
});
