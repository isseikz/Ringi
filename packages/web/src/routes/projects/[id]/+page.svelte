<script lang="ts">
  // 部の詳細：状態と操作、伝言メモ、未決、ジョブ、直近ランの業務日誌、設定
  import { page } from "$app/state";
  import { api } from "#lib/api.ts";
  import type { RunEvent } from "#lib/api.ts";
  import EventLine from "#lib/EventLine.svelte";
  import JobsTable from "#lib/JobsTable.svelte";
  import { live } from "#lib/live.svelte.ts";
  import Milestones from "#lib/Milestones.svelte";
  import ProjectControls from "#lib/ProjectControls.svelte";
  import { resource } from "#lib/resource.svelte.ts";
  import StateChip from "#lib/StateChip.svelte";
  import { act, when } from "#lib/ui.svelte.ts";
  import YamlEditor from "#lib/YamlEditor.svelte";

  const id = $derived(page.params.id ?? "");
  const p = resource(() => api.project(id), () => [id, live.tick.projects]);
  const tickets = resource(() => api.tickets({ status: "pending", project_id: id }), () => [id, live.tick.tickets]);
  const jobs = resource(() => api.jobs(), () => live.tick.jobs);
  const workers = resource(() => api.workers(), () => live.tick.workers);
  const myJobs = $derived((jobs.data ?? []).filter((j) => j.project_id === id));

  // 直近ランの日誌：取得したものに、SSE で届いた同じランのものを seq で重ねる
  const runId = $derived(p.data?.last_run_id);
  const history = resource(() => (runId ? api.runEvents(runId) : Promise.resolve([] as RunEvent[])), () => runId);
  const log = $derived.by(() => {
    const m = new Map<number, RunEvent>();
    for (const e of history.data ?? []) m.set(e.seq, e);
    for (const e of live.log) if (e.run_id === runId) m.set(e.seq, e);
    return [...m.values()].sort((a, b) => a.seq - b.seq);
  });
  let follow = $state(true);
  let logEl = $state<HTMLDivElement>();
  $effect(() => {
    void log.length;
    if (follow && logEl) logEl.scrollTop = logEl.scrollHeight;
  });

  let memo = $state("");
  let sending = $state(false);
  async function sendMemo() {
    sending = true;
    if (await act(() => api.memo(id, memo.trim()), "伝言メモを預けました（次のランの冒頭で伝えます）")) memo = "";
    sending = false;
  }
  let tab = $state<"log" | "jobs" | "config">("log");
</script>

<div class="page">
  <a href="/projects" class="small">← 部</a>
  {#if p.error && !p.data}
    <div class="empty error">{p.error}</div>
  {:else if p.data}
    {@const d = p.data}
    <div class="cols">
      <div class="stack">
        <section class="card box">
          <div class="spread">
            <h1>{d.display_name}</h1>
            <StateChip state={d.state} />
          </div>
          <p class="small muted">
            {when(d.state_changed_at)}から{#if d.last_report_at} ・ 最終報告 {when(d.last_report_at)}{/if}
          </p>
          <ProjectControls id={d.id} name={d.display_name} status={d.state} onchange={p.reload} />
        </section>

        <section class="card box">
          <h2>工程表</h2>
          <Milestones items={d.milestones} />
        </section>

        <section class="card box">
          <h2>伝言メモ</h2>
          <textarea rows="3" maxlength="4000" placeholder="部長への指示。次のランの冒頭で伝えます" bind:value={memo}></textarea>
          <div><button class="primary" disabled={sending || !memo.trim()} onclick={sendMemo}>預ける</button></div>
        </section>

        <section class="card box">
          <h2>未決 <span class="muted small">{tickets.data?.length ?? 0}件</span></h2>
          {#each tickets.data ?? [] as t (t.meta.id)}
            <a href="/tickets/{t.meta.id}" class="tk">
              <span class="mono small muted">{t.meta.id}</span>
              <span>{t.body.question}</span>
              {#if t.meta.blocking === "all"}<span class="chip tone-wait">全面停止中</span>{/if}
            </a>
          {:else}
            <p class="small muted">なし</p>
          {/each}
        </section>
      </div>

      <section class="card box main">
        <div class="tabs row" role="tablist">
          <button role="tab" class:on={tab === "log"} aria-selected={tab === "log"} onclick={() => (tab = "log")}>業務日誌</button>
          <button role="tab" class:on={tab === "jobs"} aria-selected={tab === "jobs"} onclick={() => (tab = "jobs")}>ジョブ {myJobs.length}</button>
          <button role="tab" class:on={tab === "config"} aria-selected={tab === "config"} onclick={() => (tab = "config")}>設定</button>
        </div>
        {#if tab === "log"}
          <div class="spread small muted">
            <span class="mono">{runId ?? "ランはまだありません"}</span>
            <label class="row"><input type="checkbox" bind:checked={follow} />最新に追従</label>
          </div>
          <div class="log" bind:this={logEl}>
            {#each log as e (e.seq)}<EventLine ev={e} />{:else}<p class="small muted">記録はありません</p>{/each}
          </div>
        {:else if tab === "jobs"}
          <JobsTable jobs={myJobs} workers={(workers.data ?? []).map((w) => w.id)} showProject={false} onchange={jobs.reload} />
        {:else}
          {#key id}
            <YamlEditor load={() => api.config(id)} save={(v) => api.putConfig(id, v)}
              note="委譲・マイルストーン・PR 作成などの設定。保存すると次の委譲から適用されます。" />
          {/key}
        {/if}
      </section>
    </div>
  {:else}
    <div class="empty">読み込み中…</div>
  {/if}
</div>

<style>
  .cols { display: grid; gap: 16px; }
  .box { padding: 14px 16px; display: flex; flex-direction: column; gap: 0.6rem; }
  .main { min-width: 0; }
  .tk { display: flex; gap: 0.5rem; align-items: baseline; color: inherit; padding: 0.3rem 0; border-bottom: 1px solid var(--line); flex-wrap: wrap; }
  .tabs { border-bottom: 1px solid var(--line); gap: 0; }
  .tabs button { border: 0; border-radius: 0; background: none; border-bottom: 2px solid transparent; margin-bottom: -1px; color: var(--muted); }
  .tabs button.on { color: var(--ink); border-bottom-color: var(--stamp); font-weight: 600; }
  .log { max-height: 60dvh; overflow: auto; }
  @media (min-width: 1200px) {
    .cols { grid-template-columns: 360px 1fr; align-items: start; }
    .log { max-height: calc(100dvh - 220px); }
  }
</style>
