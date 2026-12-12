// 完了条件コマンド（sh -c）の実行（DESIGN-D4.md §9.3）
import { spawn } from "node:child_process";

const OUTPUT_TAIL_MAX = 2000;

/** sh -c で cmd を実行。終了コード 0 で passed。stdout+stderr の末尾 2000 字を返す。env を渡すと process.env に重ねる */
export function runAcceptance(
  cmd: string,
  cwd: string,
  timeoutMs: number,
  env?: Record<string, string>,
): Promise<{ passed: boolean; output_tail: string }> {
  return new Promise((resolve) => {
    // detached: 子（sleep など）をプロセスグループごと止めるため（パイプを持ったまま残ると close が遅れる）
    const child = spawn("sh", ["-c", cmd], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
      ...(env !== undefined ? { env: { ...process.env, ...env } } : {}),
    });
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    const onData = (chunk: string) => {
      out += chunk;
      if (out.length > OUTPUT_TAIL_MAX) out = out.slice(-OUTPUT_TAIL_MAX);
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);

    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGTERM");
        } catch {
          // とっくに終わっていた
        }
      }
      // 打ち切った時点ですぐ返す
      resolve({ passed: false, output_tail: `${out.slice(-OUTPUT_TAIL_MAX)}\n(timeout)` });
    }, timeoutMs);

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ passed: code === 0, output_tail: out.slice(-OUTPUT_TAIL_MAX) });
    });
  });
}
