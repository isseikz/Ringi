// D7 M1/M2 テスト：マルチユーザー権限・招待・連名押印・添付画像・DB設定・v1→v2移行
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import type { EscalateInput, ProjectConfig } from "@ringi/core";
import { HeaderAuthProvider } from "../src/control/auth.ts";
import { MemoryBlobStore } from "../src/control/blob-store.ts";
import { EventBus } from "../src/control/bus.ts";
import { ConfigCore } from "../src/control/config-core.ts";
import { initSchema, openDb } from "../src/control/db.ts";
import { ControlPlane } from "../src/control/plane.ts";
import { syncProjectsDb } from "../src/control/projects-db.ts";
import { createApp } from "../src/http/app.ts";
import { resolveEscalateAttachments } from "../src/local/attachments.ts";
import { parseAgyModelsOutput } from "../src/local/models.ts";
import { FakeClock, FakeExecutor, makePlane, START, startRunFor } from "./helpers.ts";

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "ringi-mu-"));
  dirs.push(d);
  return d;
}

function sampleEscalate(over?: Partial<EscalateInput>): EscalateInput {
  return {
    question: "タイトル画面の配色はどうする？",
    context: "ゲームの第一印象に関わる",
    options: [
      { id: "A", label: "明るいパステル調", pros: ["親しみやすい"], cons: [] },
      { id: "B", label: "ダークファンタジー調", pros: ["重厚"], cons: [] },
    ],
    recommendation: { option_id: "A", rationale: "ターゲット層に合う", confidence: "high" },
    impact: "project",
    reversible: false,
    blocking: "all",
    precedents_checked: [],
    no_precedent_reason: "初回判断",
    ...over,
  };
}

function projectDef(id: string, displayName: string, policy: ProjectConfig["approval_policy"] = "important_all"): ProjectConfig {
  return {
    project: id,
    display_name: displayName,
    repo_path: `/tmp/ringi-mu/${id}`,
    pm: { cli: "claude", model: "opus", allow_tools: [] },
    git: { base_branch: "main", pull_request: false, merge_approval: true },
    workers: { allow_commands: [], path: [] },
    delegation: { default: "local-qwen", by_kind: {}, fallback: [] },
    kinds_override: {},
    stall_timeout_min: 30,
    approval_policy: policy,
    milestones: [],
    work_items: [],
  };
}

function reqAs(
  app: ReturnType<typeof createApp>,
  email: string | null,
  path: string,
  init?: RequestInit & { name?: string },
): Promise<Response> {
  const headers = new Headers(init?.headers);
  if (email !== null) headers.set("x-ringi-user-email", email);
  if (init?.name) headers.set("x-ringi-user-name", encodeURIComponent(init.name));
  return Promise.resolve(app.request(path, { ...init, headers }));
}

test("v1 スキーマの DB を initSchema すると既存データを保ったまま v2 へ移行する", () => {
  const db = new DatabaseSync(":memory:");
  const v1Sql = readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8");
  db.exec(v1Sql);
  db.prepare(
    "INSERT INTO projects (id, display_name, state, state_changed_at, mcp_token_hash, created_at) VALUES (?, ?, 'idle', ?, ?, ?)",
  ).run("p1", "一部", START, "hash1", START);
  initSchema(db);
  const v = db.prepare("SELECT version FROM schema_version").get() as { version: number };
  assert.equal(v.version, 2);
  const p = db.prepare("SELECT display_name FROM projects WHERE id = 'p1'").get() as { display_name: string };
  assert.equal(p.display_name, "一部");
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name);
  assert.ok(tables.includes("users"));
  assert.ok(tables.includes("ticket_stamps"));
  assert.ok(tables.includes("configs"));
  assert.ok(tables.includes("runners"));
  db.close();
});

test("ConfigCore.fromDb はファイルシステムなしで DB の configs 表に読み書きできる", () => {
  const db = openDb(":memory:");
  const clock = new FakeClock(START);
  const cfg1 = ConfigCore.fromDb(db, clock);
  assert.ok("other" in cfg1.kinds());
  assert.ok("local-qwen" in cfg1.workers());
  cfg1.putProject(projectDef("game", "ゲーム開発部"));
  syncProjectsDb(db, cfg1, clock);

  const cfg2 = ConfigCore.fromDb(db, clock);
  assert.deepEqual(cfg2.projectIds(), ["game"]);
  assert.equal(cfg2.project("game")?.display_name, "ゲーム開発部");
  db.close();
});

test("マルチユーザー権限・招待・部ごとの分離：奥さんは招待された部だけ見え、決裁とメモのみ操作できる", async () => {
  const f = makePlane({ projects: [projectDef("game", "ゲーム部"), projectDef("secret", "個人実験部")] });
  const blobs = new MemoryBlobStore();
  const app = createApp(f.plane, f.bus, {
    auth: new HeaderAuthProvider(),
    adminEmails: ["husband@example.com"],
    blobs,
  });

  // 未認証は 401
  assert.equal((await reqAs(app, null, "/api/me")).status, 401);

  // 管理者ログイン＆プロフィール確認
  const meAdmin = await (await reqAs(app, "husband@example.com", "/api/me", { name: "太郎" })).json() as {
    user: { id: string; is_admin: boolean; stamp_text: string };
    auth_mode: string;
  };
  assert.equal(meAdmin.auth_mode, "external");
  assert.equal(meAdmin.user.is_admin, true);

  // 招待前の奥さん：どの部も見えない
  const projectsBefore = await (await reqAs(app, "wife@example.com", "/api/projects", { name: "花子" })).json() as unknown[];
  assert.deepEqual(projectsBefore, []);
  assert.equal((await reqAs(app, "wife@example.com", "/api/projects/game")).status, 403);

  // 管理者がゲーム部の招待リンクを発行
  const invRes = await reqAs(app, "husband@example.com", "/api/projects/game/invitations", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ role: "approver", expires_in_hours: 48 }),
  });
  assert.equal(invRes.status, 200);
  const inv = await invRes.json() as { token: string; project_id: string };
  assert.equal(inv.project_id, "game");

  // 奥さんが招待を承諾（ハンコ文字を「花」に設定）
  const accRes = await reqAs(app, "wife@example.com", `/api/invitations/${inv.token}/accept`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ display_name: "花子", stamp_text: "花" }),
  });
  assert.equal(accRes.status, 200);

  // 同じ招待リンクの再利用は 409
  const reuseRes = await reqAs(app, "wife@example.com", `/api/invitations/${inv.token}/accept`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(reuseRes.status, 409);

  // 承諾後：奥さんはゲーム部だけ見え、個人実験部は見えない
  const projectsAfter = await (await reqAs(app, "wife@example.com", "/api/projects")).json() as { id: string }[];
  assert.deepEqual(projectsAfter.map((p) => p.id), ["game"]);
  assert.equal((await reqAs(app, "wife@example.com", "/api/projects/secret")).status, 403);

  // 奥さんは部の制御・設定・ワーカー・ジョブ・ランナー管理は 403
  assert.equal((await reqAs(app, "wife@example.com", "/api/projects/game/control", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "start" }),
  })).status, 403);
  assert.equal((await reqAs(app, "wife@example.com", "/api/projects/game/config")).status, 403);
  assert.equal((await reqAs(app, "wife@example.com", "/api/workers")).status, 403);
  assert.equal((await reqAs(app, "wife@example.com", "/api/runners")).status, 403);

  // 奥さんはゲーム部へ伝言メモを投稿できる
  const memoRes = await reqAs(app, "wife@example.com", "/api/projects/game/memos", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: "主人公をもっと可愛くして" }),
  });
  assert.equal(memoRes.status, 200);

  // メンバーは夫（自動owner）と妻（approver）の2名
  const members = await (await reqAs(app, "wife@example.com", "/api/projects/game/members")).json() as {
    display_name: string; stamp_text: string; role: string;
  }[];
  assert.equal(members.length, 2);
  assert.equal(members[0]?.role, "owner");
  assert.equal(members[1]?.display_name, "花子");
  assert.equal(members[1]?.stamp_text, "花");
});

test("連名押印（回覧方式）：重要稟議は2人揃って確定、別案は409、1人目の取消で選び直し可、差戻は即確定", async () => {
  const f = makePlane({ projects: [projectDef("game", "ゲーム部", "important_all")] });
  const app = createApp(f.plane, f.bus, {
    auth: new HeaderAuthProvider(),
    adminEmails: ["husband@example.com"],
  });

  // 2人参加させる
  await reqAs(app, "husband@example.com", "/api/me", { name: "太郎" });
  const inv = await (await reqAs(app, "husband@example.com", "/api/projects/game/invitations", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ role: "approver" }),
  })).json() as { token: string };
  await reqAs(app, "wife@example.com", `/api/invitations/${inv.token}/accept`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ display_name: "花子", stamp_text: "花" }),
  });

  // PM 起動して2件起案：T-0001 は重要（不可逆→連名2名）、T-0002 は軽微（可逆+local→単独1名）
  const runId = startRunFor(f, "game");
  f.plane.getPrecedents("game", { topic: "配色", tags: [], limit: 5 });
  const t1 = f.plane.escalate("game", sampleEscalate({ reversible: false, impact: "project" })).ticket_id;
  const t2 = f.plane.escalate("game", sampleEscalate({ reversible: true, impact: "local", blocking: "partial" })).ticket_id;
  f.plane.finishRun("game", { status: "blocked", summary: "判断待ち", ticket_ids: [t1] });
  f.plane.runExited(runId, 0, { kind: "ok" });
  assert.equal(f.plane.getProject("game").state, "awaiting_decision");

  // 一括承認は単独決裁の T-0002 のみ通り、連名対象の T-0001 は rejected
  const bulkRes = await (await reqAs(app, "husband@example.com", "/api/tickets/bulk-approve", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ticket_ids: [t1, t2] }),
  })).json() as { approved: string[]; rejected: string[] };
  assert.deepEqual(bulkRes.approved, [t2]);
  assert.deepEqual(bulkRes.rejected, [t1]);

  // 1人目（夫）が A案で押印 → status=signing、PMはまだ再開しない
  const s1 = await reqAs(app, "husband@example.com", `/api/tickets/${t1}/decision`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ verdict: "approve", option_id: "A", note: "パステル良いね" }),
  });
  assert.equal(s1.status, 200);
  const mid = await (await reqAs(app, "wife@example.com", `/api/tickets/${t1}`)).json() as {
    meta: { status: string; required_approvers: number };
    stamps: { option_id: string; display_name: string }[];
  };
  assert.equal(mid.meta.status, "signing");
  assert.equal(mid.meta.required_approvers, 2);
  assert.equal(mid.stamps.length, 1);
  assert.equal(f.plane.getProject("game").state, "awaiting_decision");

  // status=inbox は signing 中の稟議も含める
  const inbox = await (await reqAs(app, "wife@example.com", "/api/tickets?status=inbox")).json() as { meta: { id: string } }[];
  assert.deepEqual(inbox.map((x) => x.meta.id), [t1]);

  // 2人目（妻）が別案 B を選ぶと 409 conflict
  const conflictRes = await reqAs(app, "wife@example.com", `/api/tickets/${t1}/decision`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ verdict: "approve", option_id: "B" }),
  });
  assert.equal(conflictRes.status, 409);

  // 1人目（夫）が自分の押印を取り消す → pending に戻る
  assert.equal((await reqAs(app, "husband@example.com", `/api/tickets/${t1}/decision`, { method: "DELETE" })).status, 200);
  const back = await (await reqAs(app, "husband@example.com", `/api/tickets/${t1}`)).json() as { meta: { status: string } };
  assert.equal(back.meta.status, "pending");

  // 今度は B案で 2人とも押印 → decided → PM 再開
  assert.equal((await reqAs(app, "husband@example.com", `/api/tickets/${t1}/decision`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ verdict: "approve", option_id: "B", note: "やっぱりダーク" }),
  })).status, 200);
  assert.equal((await reqAs(app, "wife@example.com", `/api/tickets/${t1}/decision`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ verdict: "approve", option_id: "B", note: "賛成！" }),
  })).status, 200);

  // PM が再開し、両者の補足が注入される
  assert.equal(f.plane.getProject("game").state, "running");
  const resumeCmd = f.exec.commands.find((c) => c.type === "resume_with_decision");
  assert.ok(resumeCmd && resumeCmd.type === "resume_with_decision");
  assert.match(resumeCmd.prompt, /やっぱりダーク/);
  assert.match(resumeCmd.prompt, /賛成！/);
});

test("連名押印の signing 中に2人目が差戻すと即 decided(send_back) で確定する", async () => {
  const f = makePlane({ projects: [projectDef("game", "ゲーム部", "all")] });
  const app = createApp(f.plane, f.bus, {
    auth: new HeaderAuthProvider(),
    adminEmails: ["husband@example.com"],
  });
  await reqAs(app, "husband@example.com", "/api/me", { name: "太郎" });
  const inv = await (await reqAs(app, "husband@example.com", "/api/projects/game/invitations", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ role: "approver" }),
  })).json() as { token: string };
  await reqAs(app, "wife@example.com", `/api/invitations/${inv.token}/accept`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ display_name: "花子", stamp_text: "花" }),
  });

  const runId = startRunFor(f, "game");
  f.plane.getPrecedents("game", { topic: "配色", tags: [], limit: 5 });
  const t1 = f.plane.escalate("game", sampleEscalate()).ticket_id;
  f.plane.finishRun("game", { status: "blocked", summary: "判断待ち", ticket_ids: [t1] });
  f.plane.runExited(runId, 0, { kind: "ok" });

  // 1人目押印 → signing
  await reqAs(app, "husband@example.com", `/api/tickets/${t1}/decision`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ verdict: "approve", option_id: "A" }),
  });
  // 2人目差戻 → 即確定して PM 再開
  const sb = await reqAs(app, "wife@example.com", `/api/tickets/${t1}/decision`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ verdict: "send_back", note: "C案も作ってほしい" }),
  });
  assert.equal(sb.status, 200);
  assert.equal(f.plane.getProject("game").state, "running");
});

test("稟議書の添付（ローカル画像アップロード＋preview_url）とパストラバーサル拒否、Blob配信", async () => {
  const repo = tempDir();
  writeFileSync(join(repo, "shot.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47]));

  const blobs = new MemoryBlobStore();
  const f = makePlane({ projects: [projectDef("game", "ゲーム部")] });
  const app = createApp(f.plane, f.bus, { blobs });

  // パストラバーサルは拒否
  await assert.rejects(
    () => resolveEscalateAttachments(repo, { attachments: [{ kind: "image", path: "../etc/passwd" }] }, (d, c) => blobs.put(d, c)),
    /escapes repo root/,
  );

  // 正常解決
  const resolved = await resolveEscalateAttachments(
    repo,
    sampleEscalate({
      attachments: [
        { kind: "image", path: "shot.png", caption: "タイトル画面案A" },
        { kind: "preview_url", url: "https://preview.example.com/game", caption: "遊べるビルド" },
      ],
    }),
    (d, c) => blobs.put(d, c),
  ) as EscalateInput;

  startRunFor(f, "game");
  f.plane.getPrecedents("game", { topic: "画面", tags: [], limit: 5 });
  const { ticket_id } = f.plane.escalate("game", resolved);
  const ticket = f.plane.getTicket(ticket_id);
  assert.equal(ticket.body.attachments?.length, 2);
  const img = ticket.body.attachments?.[0];
  assert.ok(img && img.kind === "image" && img.url.startsWith("/api/blobs/"));

  // HTTP 経由で画像が取れる
  const blobRes = await app.request(img.url);
  assert.equal(blobRes.status, 200);
  assert.equal(blobRes.headers.get("content-type"), "image/png");
  assert.deepEqual(new Uint8Array(await blobRes.arrayBuffer()), new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
});

test("モデル一覧（GET /api/models）・存在しないモデルの拒否・CLI切替時のセッションリセット", async () => {
  // parseAgyModelsOutput の検証
  const parsed = parseAgyModelsOutput(
    "\r⠋ Fetching available models...\rgemini-4-neon-high             Gemini 4 Neon (High)\nclaude-opus-5-5-medium         Claude Opus 5.5 (Medium)\n",
  );
  assert.deepEqual(parsed, [
    { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
    { id: "claude-opus-5-5-medium", label: "Claude Opus 5.5 (Medium)" },
  ]);

  const f = makePlane({ projects: [projectDef("game", "ゲーム部")] });
  const app = createApp(f.plane, f.bus);

  // GET /api/models が claude / agy の候補を返す
  const mRes = await app.request("/api/models");
  assert.equal(mRes.status, 200);
  const catalog = await mRes.json() as { claude: { id: string }[]; agy: { id: string }[] };
  assert.ok(catalog.claude.some((m) => m.id === "opus"));
  assert.ok(catalog.agy.some((m) => m.id === "gemini-4-neon-high"));

  // セッションを持たせておく
  startRunFor(f, "game");
  const beforeSess = f.db.prepare("SELECT session_id FROM projects WHERE id = 'game'").get() as { session_id: string | null };
  assert.equal(beforeSess.session_id, "sess-1");

  // 存在しないモデルへの変更は 400 invalid で拒否される
  const curCfg = f.plane.getConfig("game");
  const badRes = await app.request("/api/projects/game/config", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...curCfg, pm: { ...curCfg.pm, cli: "agy", model: "non-existent-model" } }),
  });
  assert.equal(badRes.status, 400);

  // 同じ CLI（claude）内で有効なモデル（sonnet）へ変更 → 成功し session_id は維持される
  const sameCliRes = await app.request("/api/projects/game/config", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...curCfg, pm: { ...curCfg.pm, cli: "claude", model: "sonnet" } }),
  });
  assert.equal(sameCliRes.status, 200);
  assert.equal(f.plane.getConfig("game").pm.model, "sonnet");
  const sameSess = f.db.prepare("SELECT session_id FROM projects WHERE id = 'game'").get() as { session_id: string | null };
  assert.equal(sameSess.session_id, "sess-1");

  // 別 CLI（agy）＋有効なモデル（gemini-4-neon-high）へ変更 → 成功し session_id がリセットされる
  const switchCliRes = await app.request("/api/projects/game/config", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...curCfg, pm: { ...curCfg.pm, cli: "agy", model: "gemini-4-neon-high" } }),
  });
  assert.equal(switchCliRes.status, 200);
  assert.equal(f.plane.getConfig("game").pm.cli, "agy");
  assert.equal(f.plane.getConfig("game").pm.model, "gemini-4-neon-high");
  const clearedSess = f.db.prepare("SELECT session_id FROM projects WHERE id = 'game'").get() as { session_id: string | null };
  assert.equal(clearedSess.session_id, null);
});
