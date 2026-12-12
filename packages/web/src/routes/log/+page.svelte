<script lang="ts">
  // 業務日誌（最小限のイベントビューア）：SSE で届いた共通イベントを時系列で出す
  import EventLine from "#lib/EventLine.svelte";
  import { live } from "#lib/live.svelte.ts";

  let project = $state("");
  let hideUsage = $state(true);
  let follow = $state(true);
  let el = $state<HTMLDivElement>();

  const projects = $derived([...new Set(live.log.map((e) => e.project_id))].sort());
  const rows = $derived(
    live.log.filter((e) => (!project || e.project_id === project) && !(hideUsage && e.type === "usage")).slice(-1000),
  );
  $effect(() => {
    void rows.length;
    if (follow && el) el.scrollTop = el.scrollHeight;
  });
</script>

<div class="page">
  <div class="spread">
    <h1>業務日誌</h1>
    <div class="row small">
      <select bind:value={project} aria-label="部で絞り込む">
        <option value="">すべての部</option>
        {#each projects as p}<option value={p}>{p}</option>{/each}
      </select>
      <label class="row"><input type="checkbox" bind:checked={hideUsage} />使用量を隠す</label>
      <label class="row"><input type="checkbox" bind:checked={follow} />最新に追従</label>
    </div>
  </div>
  <p class="small muted">接続してから届いたイベント（サーバが保持している直近分を含む）を表示します。部ごとの過去のランは部の画面から。</p>
  <div class="card log" bind:this={el}>
    {#each rows as e, i (`${e.run_id ?? e.job_id}:${e.seq}:${i}`)}
      <EventLine ev={e} showSource />
    {:else}
      <p class="empty small">まだイベントはありません</p>
    {/each}
  </div>
</div>

<style>
  select { width: auto; }
  .log { padding: 6px 14px; height: calc(100dvh - 220px); min-height: 300px; overflow: auto; }
</style>
