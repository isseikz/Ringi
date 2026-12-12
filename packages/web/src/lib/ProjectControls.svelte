<script lang="ts">
  // 部の操作ボタン（開始・業務停止・再開・停止）。停止はセッションを捨てるので確認する
  import type { ProjectState } from "@ringi/core";
  import { api } from "./api.ts";
  import { actionsFor } from "./labels.ts";
  import { act } from "./ui.svelte.ts";

  let { id, name, status, onchange }: { id: string; name: string; status: ProjectState; onchange?: () => void } = $props();
  let busy = $state(false);

  async function run(action: "start" | "pause" | "resume" | "stop", label: string) {
    if (action === "stop" && !confirm(`${name}を停止しますか？\nセッションを破棄し、待ち・実行中のジョブも取り消します。`)) return;
    if (action === "start" && !confirm(`${name}の業務を開始しますか？\n部長（PM）の CLI が起動します。`)) return;
    busy = true;
    await act(() => api.control(id, action), `${name}：${label}`);
    busy = false;
    onchange?.();
  }
</script>

<div class="row">
  {#each actionsFor(status) as a (a.action)}
    <button class:primary={a.action === "start" || a.action === "resume"} class:danger={a.action === "stop"} disabled={busy}
      onclick={() => run(a.action, a.label)}>{a.label}</button>
  {/each}
</div>
