// 画面の配信（http/web.ts）
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { mountWeb } from "../src/http/web.ts";

function site(): string {
  const root = mkdtempSync(join(tmpdir(), "ringi-web-"));
  writeFileSync(join(root, "index.html"), "<!doctype html><title>Ringi</title>");
  mkdirSync(join(root, "_app"));
  writeFileSync(join(root, "_app", "a.js"), "console.log(1)");
  return root;
}

test("ファイルはそのまま、それ以外の GET は index.html。API と /mcp の未定義パスは 404 のまま", async () => {
  const app = new Hono();
  app.get("/api/projects", (c) => c.json([]));
  assert.equal(mountWeb(app, site()), true);

  const js = await app.request("/_app/a.js");
  assert.equal(js.status, 200);
  assert.equal(await js.text(), "console.log(1)");

  for (const p of ["/", "/tickets/T-0001", "/projects/stepfret"]) {
    const r = await app.request(p);
    assert.equal(r.status, 200, p);
    assert.match(await r.text(), /<title>Ringi<\/title>/, p);
  }

  assert.deepEqual(await (await app.request("/api/projects")).json(), []);
  assert.equal((await app.request("/api/nope")).status, 404);
  assert.equal((await app.request("/mcp")).status, 404);
});

test("index.html がなければ何もしない", async () => {
  const app = new Hono();
  assert.equal(mountWeb(app, mkdtempSync(join(tmpdir(), "ringi-web-empty-"))), false);
  assert.equal((await app.request("/")).status, 404);
});
