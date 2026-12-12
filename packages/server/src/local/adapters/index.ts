// ランナー名 → アダプタ。スーパーバイザはここから引く
import type { Runner } from "@ringi/core";
import type { CliAdapter } from "./types.ts";
import { agyAdapter } from "./agy.ts";
import { claudeAdapter } from "./claude.ts";
import { opencodeAdapter } from "./opencode.ts";

export const ADAPTERS: Record<Runner, CliAdapter> = {
  claude: claudeAdapter,
  agy: agyAdapter,
  opencode: opencodeAdapter,
};
