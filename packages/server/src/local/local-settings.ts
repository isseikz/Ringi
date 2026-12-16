// local.yaml（~/.ringi/local.yaml）: ローカルマシン固有の設定（DESIGN-D4.md §4）
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { ConfigError } from "../control/config-store.ts";

export const LocalSettings = z.object({
  cli: z
    .object({ claude: z.string().optional(), agy: z.string().optional(), opencode: z.string().optional() })
    .default({}),
  inference_base_url: z.string().optional(),
  port: z.number().int().min(1).max(65535).default(8737),
  hosts: z.array(z.string().min(1)).min(1).default(["127.0.0.1"]),
  mcp_url: z.string().optional(),
  acceptance_timeout_s: z.number().int().positive().default(1800),
  repo_roots: z.array(z.string().min(1)).default(["~/Projects"]),
  /** クラウド ControlPlane の URL（例：https://ringi.example.com）。Local Runner モードで使用 */
  cloud_url: z.string().optional(),
  /** クラウド ControlPlane へ接続する Runner トークン */
  runner_token: z.string().optional(),
});
export type LocalSettings = Omit<z.infer<typeof LocalSettings>, "repo_roots"> & { mcp_url: string } & {
  // loadLocalSettings の戻り値には必ず入る。手で組み立てる側（executor.test.ts）のため型上は optional
  repo_roots?: string[];
};

/** ~ と ~/ で始まるパスを homedir() に読み替える */
export function expandTilde(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return p;
}

type Loaded = Omit<z.infer<typeof LocalSettings>, "mcp_url"> & { mcp_url: string };

/** <home>/local.yaml を読む（なければ {}）。mcp_url がなければ hosts と port から組み立てる */
export function loadLocalSettings(home: string): Loaded {
  const file = join(home, "local.yaml");
  let raw: unknown = {};
  if (existsSync(file)) {
    try {
      raw = parse(readFileSync(file, "utf8")) ?? {};
    } catch (e) {
      throw new ConfigError([{ file: "local.yaml", path: [], message: e instanceof Error ? e.message : String(e) }]);
    }
  }
  const p = LocalSettings.safeParse(raw);
  if (!p.success) {
    throw new ConfigError(
      p.error.issues.map((i) => ({ file: "local.yaml", path: i.path.map((x) => String(x)), message: i.message })),
    );
  }
  const s = p.data;
  // MCP は同じマシンの CLI から繋ぐので、待ち受けていればループバックを使う
  const loopback = s.hosts.some((h) => h === "127.0.0.1" || h === "0.0.0.0");
  const host = loopback ? "127.0.0.1" : s.hosts[0];
  return { ...s, repo_roots: s.repo_roots.map(expandTilde), mcp_url: s.mcp_url ?? `http://${host}:${s.port}/mcp` };
}
