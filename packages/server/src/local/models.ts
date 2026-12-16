// ローカル CLI（agy models 等）から部長のモデル一覧を取得する（失敗時は既定カタログへフォールバック）。
import { execFileSync } from "node:child_process";
import { DEFAULT_PM_MODELS, type ModelCandidate, type ModelCatalog } from "@ringi/core";

const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]|\r/g;

/** `agy models` の標準出力からモデル ID と表示名を抽出する */
export function parseAgyModelsOutput(stdout: string): ModelCandidate[] {
  const seen = new Set<string>();
  const out: ModelCandidate[] = [];
  for (const rawLine of stdout.replace(ANSI_RE, "\n").split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("Fetching")) continue;
    const m = /^([a-z0-9][a-z0-9._:-]+)\s{2,}(.+)$/.exec(line);
    if (!m) continue;
    const id = m[1]!;
    const label = m[2]!.trim();
    if (!seen.has(id) && label) {
      seen.add(id);
      out.push({ id, label });
    }
  }
  return out;
}

const CACHE_TTL_MS = 5 * 60_000;
let cached: { at: number; catalog: ModelCatalog } | undefined;

export function discoverPmModels(opts?: { agyBin?: string; force?: boolean }): ModelCatalog {
  const now = Date.now();
  if (!opts?.force && cached && now - cached.at < CACHE_TTL_MS) {
    return cached.catalog;
  }
  const bin = opts?.agyBin ?? "agy";
  try {
    const stdout = execFileSync(bin, ["models"], {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const agyModels = parseAgyModelsOutput(stdout);
    if (agyModels.length > 0) {
      const catalog: ModelCatalog = {
        claude: [...DEFAULT_PM_MODELS.claude],
        agy: agyModels,
        source: "live",
      };
      cached = { at: now, catalog };
      return catalog;
    }
  } catch {
    // agy が未導入・未ログイン・タイムアウト時は既定カタログへフォールバック
  }
  return {
    claude: [...DEFAULT_PM_MODELS.claude],
    agy: [...DEFAULT_PM_MODELS.agy],
    source: "default",
  };
}
