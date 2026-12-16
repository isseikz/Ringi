<script lang="ts">
  // 資源：ワーカー別のキューと、待ち・実行中のジョブ。ワーカー定義の編集
  import { api } from "#lib/api.ts";
  import JobsTable from "#lib/JobsTable.svelte";
  import { live } from "#lib/live.svelte.ts";
  import { resource } from "#lib/resource.svelte.ts";
  import { act, duration, say, when } from "#lib/ui.svelte.ts";
  import YamlEditor from "#lib/YamlEditor.svelte";

  const workers = resource(() => api.workers(), () => live.tick.workers);
  const jobs = resource(() => api.jobs(), () => live.tick.jobs);
  const runners = resource(() => api.runners());
  let all = $state(false);
  const shown = $derived((jobs.data ?? []).filter((j) => all || j.status === "queued" || j.status === "running"));
  let editing = $state(false);
  let runnerName = $state("");
  let issuedToken = $state("");
  let issuing = $state(false);

  async function addRunner() {
    if (!runnerName.trim()) return;
    issuing = true;
    await act(async () => {
      const r = await api.createRunner(runnerName.trim());
      issuedToken = r.token;
      runnerName = "";
      await runners.reload();
    }, "ランナートークンを発行しました");
    issuing = false;
  }

  async function copyToken() {
    if (!issuedToken) return;
    await navigator.clipboard?.writeText(issuedToken).catch(() => {});
    say("トークンをコピーしました");
  }
</script>

<div class="page">
  <h1>資源</h1>
  {#if workers.error}<p class="error small">{workers.error}</p>{/if}
  <div class="grid">
    {#each workers.data ?? [] as w (w.id)}
      <article class="card wk">
        <div class="spread">
          <h2 class="mono">{w.id}</h2>
          <span class="chip {w.billing === 'internal' ? 'tone-go' : 'tone-done'}">{w.billing === "internal" ? "社員" : "協力会社"}</span>
        </div>
        <p class="small muted">{w.runner} / {w.model}</p>
        <div class="nums">
          <div><span class="n">{w.running}<small>/{w.max_parallel}</small></span><span class="small muted">実行中</span></div>
          <div><span class="n">{w.queued}</span><span class="small muted">待ち</span></div>
          <div><span class="n">{duration(w.eta_s)}</span><span class="small muted">待ち時間</span></div>
        </div>
        <div class="slots">
          {#each Array(w.max_parallel) as _, i}<span class:busy={i < w.running}></span>{/each}
        </div>
      </article>
    {/each}
  </div>

  <section class="card box">
    <div class="spread">
      <h2>ジョブ</h2>
      <label class="row small"><input type="checkbox" bind:checked={all} />終わったものも表示</label>
    </div>
    <JobsTable jobs={shown} workers={(workers.data ?? []).map((w) => w.id)} onchange={jobs.reload} />
  </section>

  <section class="card box">
    <div class="spread">
      <h2>ワーカー定義</h2>
      <button class="ghost" onclick={() => (editing = !editing)}>{editing ? "閉じる" : "編集"}</button>
    </div>
    {#if editing}
      <YamlEditor load={api.workersConfig} save={api.putWorkersConfig}
        note="全部署共通のワーカー定義。部の設定から参照されているワーカーは消せません。" />
    {/if}
  </section>

  <section class="card box">
    <h2>ローカルランナー（自宅PC接続）</h2>
    <div class="row">
      <input type="text" placeholder="ランナー名（例：home-linux）" bind:value={runnerName} />
      <button class="primary" disabled={issuing || !runnerName.trim()} onclick={addRunner}>トークン発行</button>
    </div>
    {#if issuedToken}
      <div class="tok-box">
        <p class="small">このトークンは一度しか表示されません。自宅PCの `RINGI_RUNNER_TOKEN` または `local.yaml` に設定してください。</p>
        <div class="row">
          <input type="text" readonly value={issuedToken} class="mono small" />
          <button onclick={copyToken}>コピー</button>
        </div>
      </div>
    {/if}
    {#each runners.data ?? [] as r (r.id)}
      <div class="spread small">
        <span class="mono">{r.name} ({r.id})</span>
        <span class="row">
          <span class="chip {r.status === 'online' ? 'tone-go' : ''}">{r.status === "online" ? "接続中" : "オフライン"}</span>
          {#if r.last_seen_at}<span class="muted">最終 {when(r.last_seen_at)}</span>{/if}
        </span>
      </div>
    {:else}
      <p class="small muted">登録済みのランナーはありません（ローカル単一プロセス運用では不要です）。</p>
    {/each}
  </section>
</div>

<style>
  .grid { display: grid; gap: 12px; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); }
  .wk { padding: 14px 16px; display: flex; flex-direction: column; gap: 0.5rem; }
  .nums { display: grid; grid-template-columns: repeat(3, 1fr); gap: 0.5rem; }
  .nums div { display: flex; flex-direction: column; }
  .n { font-size: 1.3rem; font-weight: 700; font-variant-numeric: tabular-nums; }
  .n small { font-size: 0.8rem; color: var(--muted); font-weight: 400; }
  .slots { display: flex; gap: 4px; }
  .slots span { flex: 1; height: 6px; border-radius: 3px; background: var(--surface-2); }
  .slots span.busy { background: var(--tone-go); }
  .box { padding: 14px 16px; display: flex; flex-direction: column; gap: 0.6rem; }
  .tok-box { padding: 8px; background: var(--surface-2); border: 1px dashed var(--line); display: flex; flex-direction: column; gap: 0.4rem; }
</style>
