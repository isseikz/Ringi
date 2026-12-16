// 部長（PM）の CLI ごとに選択できるモデル候補（D7）。
// ローカル実行系 / Local Runner が `agy models` 等で実一覧を取れるときはそちらを優先し、
// 未接続時・フォールバック時はこの既定カタログを使う。
import { z } from "zod";

export const ModelCandidate = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
});
export type ModelCandidate = z.infer<typeof ModelCandidate>;

export const ModelCatalog = z.object({
  claude: z.array(ModelCandidate).min(1),
  agy: z.array(ModelCandidate).min(1),
  source: z.enum(["live", "default"]),
});
export type ModelCatalog = z.infer<typeof ModelCatalog>;

export const DEFAULT_PM_MODELS: Omit<ModelCatalog, "source"> = {
  claude: [
    { id: "opus", label: "Claude Opus（最新）" },
    { id: "sonnet", label: "Claude Sonnet（最新）" },
    { id: "haiku", label: "Claude Haiku（最新）" },
  ],
  agy: [
    { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
    { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)" },
    { id: "gemini-4-neon-medium", label: "Gemini 4 Neon (Medium)" },
    { id: "gemini-4-neon-low", label: "Gemini 4 Neon (Low)" },
    { id: "gemini-4-carbon-high", label: "Gemini 4 Carbon (High)" },
    { id: "gemini-4-carbon-medium", label: "Gemini 4 Carbon (Medium)" },
    { id: "gemini-4-carbon-low", label: "Gemini 4 Carbon (Low)" },
    { id: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen (High)" },
    { id: "gemini-4-hydrogen-xhigh", label: "Gemini 4 Hydrogen (XHigh)" },
    { id: "gemini-4-hydrogen-medium", label: "Gemini 4 Hydrogen (Medium)" },
    { id: "gemini-4-hydrogen-low", label: "Gemini 4 Hydrogen (Low)" },
    { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)" },
    { id: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)" },
    { id: "gemini-pro-orchestrator-argon", label: "Orchestrator (Argon)" },
    { id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (High)" },
    { id: "claude-opus-5-5-medium", label: "Claude Opus 5.5 (Medium)" },
    { id: "claude-opus-5-5-low", label: "Claude Opus 5.5 (Low)" },
    { id: "claude-sonnet-5-5-high", label: "Claude Sonnet 5.5 (High)" },
    { id: "claude-sonnet-5-5-medium", label: "Claude Sonnet 5.5 (Medium)" },
    { id: "claude-sonnet-5-5-low", label: "Claude Sonnet 5.5 (Low)" },
  ],
};
