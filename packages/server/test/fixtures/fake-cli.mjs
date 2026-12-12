#!/usr/bin/env node
// T9 テスト用の偽 CLI。環境変数 RINGI_FAKE（JSON）で振る舞いを決める。
// stdout はこのファイルからの相対パス（絶対パスも可）。
// lines の要素が "$" で始まる場合、残りを環境変数名としてその値を出力する（cl.env の伝達を確かめるため）。
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

// SIGINT を受けたら 130 で終わる（出力より前に登録し、ready を見た親の SIGINT と競合しないようにする）。
// SIGTERM は既定動作（シグナルで終了）に任せる
process.on("SIGINT", () => process.exit(130));

const cfg = JSON.parse(process.env.RINGI_FAKE ?? "{}");

if (cfg.argsFile) writeFileSync(cfg.argsFile, JSON.stringify(process.argv.slice(2)));

if (cfg.stdout) process.stdout.write(readFileSync(new URL(cfg.stdout, import.meta.url), "utf8"));
if (cfg.lines) {
  for (const l of cfg.lines) {
    const v = l.startsWith("$") ? (process.env[l.slice(1)] ?? "") : l;
    process.stdout.write(`${v}\n`);
  }
}
if (cfg.stderr) process.stderr.write(cfg.stderr);
if (cfg.write) {
  for (const w of cfg.write) {
    const p = join(process.cwd(), w.path);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, w.content);
  }
}

if (cfg.sleepMs) await new Promise((r) => setTimeout(r, cfg.sleepMs));
process.exit(cfg.exit ?? 0);
