// CLI プロセスの起動・行配信・終了（DESIGN-D4.md §9.2）
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { CommandLine } from "./adapters/types.ts";

export interface Handle {
  pid: number;
  interrupt(): void;
  kill(): void;
  done: Promise<void>;
}

const STDERR_TAIL_MAX = 4096;

/** cl.files を書き出してから CLI を起動。stdout は行に分けて line に渡す */
export function spawnCli(
  cl: CommandLine,
  cwd: string,
  on: { line(l: string): void; exit(code: number | null, stderrTail: string): void },
): Handle {
  for (const f of cl.files) {
    mkdirSync(dirname(f.path), { recursive: true });
    writeFileSync(f.path, f.content);
  }

  const child = spawn(cl.cmd, cl.args, {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...cl.env },
  });

  let resolveDone!: () => void;
  const done = new Promise<void>((r) => {
    resolveDone = r;
  });
  let finished = false;
  let stderrTail = "";

  const finish = (code: number | null, stderr: string) => {
    if (finished) return;
    finished = true;
    on.exit(code, stderr);
    resolveDone();
  };

  const stripCr = (s: string): string => (s.endsWith("\r") ? s.slice(0, -1) : s);
  let pending = "";
  // 文字の途中でチャンクが切れても化けないよう、ストリーム側で UTF-8 にデコードする
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    pending += chunk;
    const parts = pending.split("\n");
    pending = parts.pop() ?? "";
    for (const p of parts) on.line(stripCr(p));
  });
  child.stderr.on("data", (chunk: string) => {
    stderrTail += chunk;
    if (stderrTail.length > STDERR_TAIL_MAX) stderrTail = stderrTail.slice(-STDERR_TAIL_MAX);
  });

  // 起動失敗（コマンドがない など）。close も来るが finish は1回だけ
  child.on("error", (e: Error) => finish(null, e.message));
  child.on("close", (code) => {
    if (pending !== "") {
      on.line(stripCr(pending));
      pending = "";
    }
    finish(code, stderrTail);
  });

  const signal = (s: NodeJS.Signals) => {
    if (finished) return;
    try {
      child.kill(s);
    } catch {
      // とっくに終わっていた
    }
  };
  return {
    pid: child.pid ?? -1,
    interrupt: () => signal("SIGINT"),
    kill: () => signal("SIGTERM"),
    done,
  };
}
