// T9: local/local-settings.ts・process.ts・worktree.ts・acceptance.ts のテスト
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { ConfigError } from "../src/control/config-store.ts";
import { loadLocalSettings } from "../src/local/local-settings.ts";
import { spawnCli } from "../src/local/process.ts";
import {
  addWorktree,
  changedFiles,
  commitAll,
  diffStat,
  ensureExcluded,
  headCommit,
  outOfScope,
  removeWorktree,
} from "../src/local/worktree.ts";
import { runAcceptance } from "../src/local/acceptance.ts";
import type { CommandLine } from "../src/local/adapters/types.ts";

const dirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "ringi-t9-"));
  dirs.push(d);
  return d;
}
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

// 偽 CLI（shebang 付き。実行権限を付ける）
const FAKE_CLI = fileURLToPath(new URL("fixtures/fake-cli.mjs", import.meta.url));
chmodSync(FAKE_CLI, 0o755);

/** RINGI_FAKE で振る舞いを決めた偽 CLI の CommandLine。extraEnv は cl.env に重ねる */
function fakeCommandLine(fake: Record<string, unknown>, extraEnv?: Record<string, string>): CommandLine {
  return {
    cmd: FAKE_CLI,
    args: [],
    env: { RINGI_FAKE: JSON.stringify(fake), ...extraEnv },
    files: [],
  };
}

interface ExitInfo {
  code: number | null;
  stderrTail: string;
}

/** spawnCli して line を集め、done を待って exit の引数を返す */
async function runSpawn(
  cl: CommandLine,
  cwd: string,
  opts?: { onLine?: (l: string) => void },
): Promise<{ lines: string[]; exit: ExitInfo | undefined; interrupt: () => void; kill: () => void; waitDone: () => Promise<void> }> {
  const lines: string[] = [];
  let exit: ExitInfo | undefined;
  const h = spawnCli(cl, cwd, {
    line: (l: string) => {
      lines.push(l);
      opts?.onLine?.(l);
    },
    exit: (code: number | null, stderrTail: string) => {
      exit = { code, stderrTail };
    },
  });
  return { lines, get exit() { return exit; }, interrupt: h.interrupt, kill: h.kill, waitDone: () => h.done };
}

// ---- 1. loadLocalSettings ----

test("loadLocalSettings: local.yaml なければ port 8737 と mcp_url http://127.0.0.1:8737/mcp。port 9000 なら mcp_url も 9000", () => {
  const home = tempDir();
  const s = loadLocalSettings(home);
  assert.equal(s.port, 8737);
  assert.equal(s.mcp_url, "http://127.0.0.1:8737/mcp");

  writeFileSync(join(home, "local.yaml"), "port: 9000\n");
  const s2 = loadLocalSettings(home);
  assert.equal(s2.port, 9000);
  assert.equal(s2.mcp_url, "http://127.0.0.1:9000/mcp");
});

test("loadLocalSettings: hosts の既定は 127.0.0.1。外部アドレスを足しても mcp_url はループバック、外部アドレスだけなら mcp_url もそのアドレス", () => {
  const home = tempDir();
  assert.deepEqual(loadLocalSettings(home).hosts, ["127.0.0.1"]);

  writeFileSync(join(home, "local.yaml"), "hosts: [127.0.0.1, 100.64.0.1]\n");
  const s = loadLocalSettings(home);
  assert.deepEqual(s.hosts, ["127.0.0.1", "100.64.0.1"]);
  assert.equal(s.mcp_url, "http://127.0.0.1:8737/mcp");

  writeFileSync(join(home, "local.yaml"), "hosts: [100.64.0.1]\n");
  assert.equal(loadLocalSettings(home).mcp_url, "http://100.64.0.1:8737/mcp");

  writeFileSync(join(home, "local.yaml"), "hosts: []\n");
  assert.throws(() => loadLocalSettings(home), ConfigError);
});

test("loadLocalSettings: port が文字列なら ConfigError。issues の file は local.yaml", () => {
  const home = tempDir();
  writeFileSync(join(home, "local.yaml"), 'port: "9000"\n');
  let err: unknown;
  try {
    loadLocalSettings(home);
  } catch (e) {
    err = e;
  }
  assert.ok(err instanceof ConfigError);
  assert.ok(
    err.issues.some((i) => i.file === "local.yaml"),
    `issues に local.yaml がない: ${JSON.stringify(err.issues)}`,
  );
});

// ---- 2〜6. spawnCli ----

test("spawnCli: fake-cli で claude/new-read.ndjson を出すと、line が行数分呼ばれ exit(0, \"\")", async () => {
  const content = readFileSync(new URL("fixtures/claude/new-read.ndjson", import.meta.url), "utf8");
  const expected = content.endsWith("\n") ? content.slice(0, -1).split("\n") : content.split("\n");
  assert.ok(expected.length > 0);

  const r = await runSpawn(fakeCommandLine({ stdout: "claude/new-read.ndjson" }), tempDir());
  await r.waitDone();
  assert.deepEqual(r.lines, expected);
  assert.deepEqual(r.exit, { code: 0, stderrTail: "" });
});

test("spawnCli: stderr 出力と exit 3 で exit(3, stderr の中身)。cl.files は書き出され、cl.env は子に渡る", async () => {
  const dir = tempDir();
  const cl = fakeCommandLine({ stderr: "boom\n", exit: 3, lines: ["$RINGI_TEST_ENV"] });
  cl.env["RINGI_TEST_ENV"] = "env-ok";
  cl.files = [{ path: join(dir, "sub", "mcp.json"), content: "{}" }];

  const r = await runSpawn(cl, dir);
  await r.waitDone();
  assert.deepEqual(r.lines, ["env-ok"]);
  assert.equal(r.exit?.code, 3);
  assert.match(r.exit?.stderrTail ?? "", /boom/);
  assert.equal(readFileSync(join(dir, "sub", "mcp.json"), "utf8"), "{}");
});

test("spawnCli: sleepMs 中に interrupt すると exit コード 130。kill すると code は null（シグナル）", async () => {
  // interrupt: 偽 CLI は SIGINT を受けて 130 で終わる
  {
    let onReady: () => void;
    const ready = new Promise<void>((res) => {
      onReady = res;
    });
    let exit: ExitInfo | undefined;
    const h = spawnCli(fakeCommandLine({ lines: ["ready"], sleepMs: 5000 }), tempDir(), {
      line: (l: string) => {
        if (l === "ready") onReady();
      },
      exit: (code: number | null, stderrTail: string) => {
        exit = { code, stderrTail };
      },
    });
    await ready;
    h.interrupt();
    await h.done;
    assert.equal(exit?.code, 130);
  }

  // kill: SIGTERM で止まり code は null
  {
    let onReady: () => void;
    const ready = new Promise<void>((res) => {
      onReady = res;
    });
    let exit: ExitInfo | undefined;
    const h = spawnCli(fakeCommandLine({ lines: ["ready"], sleepMs: 5000 }), tempDir(), {
      line: (l: string) => {
        if (l === "ready") onReady();
      },
      exit: (code: number | null, stderrTail: string) => {
        exit = { code, stderrTail };
      },
    });
    await ready;
    h.kill();
    await h.done;
    assert.equal(exit?.code, null);
  }
});

test("spawnCli: 存在しないコマンドだと exit(null, エラーメッセージ) で done が解決する", async () => {
  const cl: CommandLine = { cmd: "ringi-no-such-command-xyz", args: [], env: {}, files: [] };
  const r = await runSpawn(cl, tempDir());
  await r.waitDone();
  assert.equal(r.exit?.code, null);
  assert.match(r.exit?.stderrTail ?? "", /ENOENT|no such file|not found/i);
});

test("spawnCli: 改行のない最後の行も line で渡る", async () => {
  const dir = tempDir();
  writeFileSync(join(dir, "no-final-newline.txt"), "one\ntwo");
  const r = await runSpawn(fakeCommandLine({ stdout: join(dir, "no-final-newline.txt") }), dir);
  await r.waitDone();
  assert.deepEqual(r.lines, ["one", "two"]);
  assert.equal(r.exit?.code, 0);
});

// ---- 7〜12. worktree ----

function git(args: string[]): string {
  return execFileSync("git", args, { encoding: "utf8" });
}

/** git init -q -b main して README.md と src/a.ts で最初のコミットを作ったリポジトリ */
function initRepo(): string {
  const dir = tempDir();
  git(["init", "-q", "-b", "main", dir]);
  writeFileSync(join(dir, "README.md"), "hello\n");
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "a.ts"), "export const a = 1;\n");
  git(["-C", dir, "add", "-A"]);
  git(["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"]);
  return dir;
}

test("addWorktree: branch ありなら worktree とブランチ ringi/x ができる。なしなら detach になる", async () => {
  const repo = initRepo();
  const wt = join(tempDir(), "wt", "x"); // 親ディレクトリ（wt）は存在しない
  await addWorktree(repo, wt, "main", "ringi/x");
  assert.ok(existsSync(join(wt, "README.md")));
  assert.match(git(["-C", repo, "branch", "--list", "ringi/x"]), /ringi\/x/);

  const wt2 = join(tempDir(), "wt2");
  await addWorktree(repo, wt2, "main");
  assert.equal(git(["-C", wt2, "rev-parse", "--abbrev-ref", "HEAD"]).trim(), "HEAD");
});

test("changedFiles: 変更・追加・未追跡（サブディレクトリ内も）がソートされて並ぶ。変更なしなら空", async () => {
  const repo = initRepo();
  writeFileSync(join(repo, "README.md"), "changed\n");
  writeFileSync(join(repo, "new.ts"), "n\n");
  mkdirSync(join(repo, "sub", "deep"), { recursive: true });
  writeFileSync(join(repo, "sub", "deep", "u.txt"), "u\n");
  assert.deepEqual(await changedFiles(repo), ["README.md", "new.ts", "sub/deep/u.txt"]);

  git(["-C", repo, "add", "-A"]);
  git(["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "c"]);
  assert.deepEqual(await changedFiles(repo), []);
});

test("commitAll: 変更ありなら true でコミットが増える。続けて呼ぶと false。diffStat にファイル名が出る", async () => {
  const repo = initRepo();
  const base = await headCommit(repo);
  writeFileSync(join(repo, "src", "a.ts"), "export const a = 2;\n");
  assert.equal(await commitAll(repo, "msg"), true);
  assert.equal(git(["-C", repo, "rev-list", "--count", "HEAD"]).trim(), "2");
  assert.equal(await commitAll(repo, "msg2"), false);
  assert.match(await diffStat(repo, base), /src\/a\.ts/);
});

test("removeWorktree: ディレクトリが消え、ブランチは残る。存在しないパスでも例外にならない", async () => {
  const repo = initRepo();
  const wt = join(tempDir(), "wt");
  await addWorktree(repo, wt, "main", "ringi/x");
  await removeWorktree(repo, wt);
  assert.ok(!existsSync(wt));
  assert.match(git(["-C", repo, "branch", "--list", "ringi/x"]), /ringi\/x/);

  await removeWorktree(repo, join(repo, "no-such-wt")); // 例外にならない
});

test("outOfScope: [\"src/\"] に対し src/a.ts は範囲内、srcx/a.ts と test/b.ts は範囲外。scope が空なら全部範囲外", () => {
  assert.deepEqual(outOfScope(["src/a.ts", "srcx/a.ts", "test/b.ts"], ["src/"]), ["srcx/a.ts", "test/b.ts"]);
  // 末尾の / なしでも同じ。ファイルそのものの一致も範囲内
  assert.deepEqual(outOfScope(["src/a.ts", "srcx/a.ts"], ["src"]), ["srcx/a.ts"]);
  assert.deepEqual(outOfScope(["README.md", "src/a.ts"], ["README.md", "src/"]), []);
  assert.deepEqual(outOfScope(["a.ts", "src/a.ts"], []), ["a.ts", "src/a.ts"]);
});

test("ensureExcluded: .git/info/exclude に pattern の行がなければ追記。2回呼んでも 1 行だけ", async () => {
  const repo = initRepo();
  await ensureExcluded(repo, "node_modules/");
  await ensureExcluded(repo, "node_modules/");
  const content = readFileSync(join(repo, ".git", "info", "exclude"), "utf8");
  assert.equal(content.split("\n").filter((l) => l === "node_modules/").length, 1);
});

// ---- 13. runAcceptance ----

test("runAcceptance: exit 0 で passed。echo ng; exit 1 で passed false と output_tail に ng。sleep 5 を 200ms で打ち切ると passed false と (timeout)", async () => {
  const ok = await runAcceptance("exit 0", tempDir(), 5000);
  assert.equal(ok.passed, true);

  const ng = await runAcceptance("echo ng; exit 1", tempDir(), 5000);
  assert.equal(ng.passed, false);
  assert.match(ng.output_tail, /ng/);

  const to = await runAcceptance("sleep 5", tempDir(), 200);
  assert.equal(to.passed, false);
  assert.ok(
    to.output_tail.endsWith("(timeout)"),
    `output_tail の末尾が (timeout) ではない: ${JSON.stringify(to.output_tail)}`,
  );
});

// ---- T13: local.yaml の repo_roots ----

test("T13-5: loadLocalSettings の repo_roots。local.yaml なしの既定は [~/Projects] を homedir に読み替えたもの。~ と ~/x も homedir に読み替え、絶対パスはそのまま", () => {
  const home = tempDir();
  assert.deepEqual(loadLocalSettings(home).repo_roots, [join(homedir(), "Projects")]);

  writeFileSync(join(home, "local.yaml"), 'repo_roots: ["~/src", "/opt/repos", "~"]\n');
  assert.deepEqual(loadLocalSettings(home).repo_roots, [join(homedir(), "src"), "/opt/repos", homedir()]);
});

// ---- T15: runAcceptance の env と、addWorktree 前の prune（ADR-052） ----

test("T15-2: runAcceptance に env を渡すと子に届く（RINGI_T15=bar で output_tail は bar）。env なしでは RINGI_T15 は空で output_tail は空", async () => {
  const withEnv = await runAcceptance('printf %s "$RINGI_T15"', tempDir(), 5000, { RINGI_T15: "bar" });
  assert.equal(withEnv.passed, true);
  assert.equal(withEnv.output_tail, "bar");

  const noEnv = await runAcceptance('printf %s "$RINGI_T15"', tempDir(), 5000);
  assert.equal(noEnv.passed, true);
  assert.equal(noEnv.output_tail, "");
});

test("T15-3: worktree のディレクトリを rmSync で消しても、addWorktree は同じブランチ ringi/x で例外にならず、新しい worktree にファイルがある（先に prune する）", async () => {
  const repo = initRepo();
  const wt1 = join(tempDir(), "wt1");
  await addWorktree(repo, wt1, "main", "ringi/x");
  rmSync(wt1, { recursive: true, force: true }); // git worktree remove は使わない

  const wt2 = join(tempDir(), "wt2");
  await addWorktree(repo, wt2, "main", "ringi/x");
  assert.ok(existsSync(join(wt2, "README.md")), "wt2 に README.md がない");
});

// ---- T17: 同じパスが残っていれば消してから作る ----

// T17 ケース4
test("T17-4: addWorktree で作った worktree と同じパス・同じブランチでもう一度 addWorktree すると成功する。前の登録は消え、git worktree list にそのパスは1つだけ", async () => {
  const repo = initRepo();
  const wt = join(tempDir(), "wt");
  await addWorktree(repo, wt, "main", "ringi/x");
  await addWorktree(repo, wt, "main", "ringi/x"); // 残った worktree を消してから作り直す

  assert.ok(existsSync(join(wt, "README.md")), "wt に README.md がない");
  const list = git(["-C", repo, "worktree", "list", "--porcelain"]);
  assert.equal(
    list.split("\n").filter((l) => l === `worktree ${wt}`).length,
    1,
    `worktree list の ${wt} の数が1つでない:\n${list}`,
  );
});

