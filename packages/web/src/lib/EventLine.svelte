<script lang="ts">
  // 業務日誌の1行（共通イベント）
  import type { RunEvent } from "./api.ts";
  import { clock } from "./ui.svelte.ts";

  let { ev, showSource = false }: { ev: RunEvent; showSource?: boolean } = $props();

  const kind = $derived(
    ev.type === "assistant_text" ? "発言" : ev.type === "tool_call" ? "道具" : ev.type === "tool_result" ? "結果"
      : ev.type === "usage" ? "使用量" : ev.type === "run_started" ? "開始" : ev.type === "run_finished" ? "終了" : "異常",
  );
</script>

<div class="ev ev-{ev.type}">
  <span class="t mono">{clock(ev.at)}</span>
  <span class="k">{kind}</span>
  <div class="body">
    {#if showSource}<span class="src mono">{ev.project_id}{ev.job_id ? ` / ${ev.job_id.slice(-6)}` : ""}</span>{/if}
    {#if ev.type === "assistant_text"}
      <span class="pre">{ev.text}{ev.truncated ? "…" : ""}</span>
    {:else if ev.type === "tool_call"}
      <strong class="mono">{ev.tool}</strong> <span class="mono muted">{ev.input_summary}</span>
    {:else if ev.type === "tool_result"}
      <strong class="mono" class:ng={!ev.ok}>{ev.tool} {ev.ok ? "✓" : "✗"}</strong> <span class="mono muted">{ev.output_summary}</span>
    {:else if ev.type === "usage"}
      <span class="mono muted">入力 {ev.usage.input_tokens} ・ 出力 {ev.usage.output_tokens}{ev.usage.cost_usd !== undefined ? ` ・ $${ev.usage.cost_usd.toFixed(4)}` : ""}</span>
    {:else if ev.type === "run_started"}
      <span>{ev.runner} / {ev.model} <span class="mono muted">{ev.session_id}</span></span>
    {:else if ev.type === "run_finished"}
      <span>終了コード {ev.exit_code ?? "—"} ・ finish_run {ev.finish_called ? "あり" : "なし"}</span>
    {:else if ev.type === "error"}
      <span class="ng">{ev.class}：{ev.message}</span>
    {/if}
  </div>
</div>

<style>
  .ev { display: grid; grid-template-columns: auto 3.2em 1fr; gap: 0.6rem; padding: 0.3rem 0; border-bottom: 1px solid var(--line); font-size: 0.86rem; align-items: baseline; }
  .t { color: var(--muted); font-size: 0.76rem; white-space: nowrap; }
  .k { font-size: 0.74rem; color: var(--muted); }
  .body { min-width: 0; overflow-wrap: anywhere; }
  .src { display: block; font-size: 0.72rem; color: var(--muted); }
  .pre { white-space: pre-wrap; }
  .ng { color: var(--tone-bad); }
  .ev-run_started .k, .ev-run_finished .k { color: var(--tone-done); font-weight: 600; }
  .ev-error .k { color: var(--tone-bad); font-weight: 600; }
  @media (max-width: 719px) { .ev { grid-template-columns: 1fr; gap: 0.1rem; } .t, .k { display: inline; } }
</style>
