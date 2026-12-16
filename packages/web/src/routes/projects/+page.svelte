<script lang="ts">
  // 部の一覧（俯瞰）。状態・未決・工程表と操作
  import { api } from "#lib/api.ts";
  import { live } from "#lib/live.svelte.ts";
  import { me } from "#lib/me.svelte.ts";
  import Milestones from "#lib/Milestones.svelte";
  import ProjectControls from "#lib/ProjectControls.svelte";
  import { resource } from "#lib/resource.svelte.ts";
  import StateChip from "#lib/StateChip.svelte";
  import { when } from "#lib/ui.svelte.ts";

  const projects = resource(() => api.projects(), () => live.tick.projects);
</script>

<div class="page">
  <div class="spread">
    <h1>部</h1>
    {#if me.isAdmin}<a class="btn primary" href="/projects/new">＋ 部を新設</a>{/if}
  </div>
  {#if projects.error}<p class="error small">{projects.error}</p>{/if}
  {#if !projects.data}
    <div class="empty">{projects.loading ? "読み込み中…" : ""}</div>
  {:else if projects.data.length === 0}
    <div class="empty">{me.isAdmin ? "部がありません。「部を新設」から作ってください。" : "参加している部がありません。招待リンクから参加してください。"}</div>
  {:else}
    <div class="grid">
      {#each projects.data as p (p.id)}
        <article class="card proj">
          <div class="spread">
            <a href="/projects/{p.id}"><h2>{p.display_name}</h2></a>
            <StateChip state={p.state} />
          </div>
          <div class="row small muted">
            <span>{when(p.state_changed_at)}から</span>
            {#if p.last_report_at}<span>・ 最終報告 {when(p.last_report_at)}</span>{/if}
          </div>
          {#if p.pending_tickets > 0}
            <a class="pending small" href="/">未決 {p.pending_tickets}件{#if p.blocking_tickets} （全面停止 {p.blocking_tickets}）{/if}</a>
          {/if}
          <Milestones items={p.milestones} />
          {#if me.isAdmin}
            <ProjectControls id={p.id} name={p.display_name} status={p.state} onchange={projects.reload} />
          {/if}
        </article>
      {/each}
    </div>
  {/if}
</div>

<style>
  .grid { display: grid; gap: 12px; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); }
  .proj { padding: 14px 16px; display: flex; flex-direction: column; gap: 0.6rem; }
  .proj h2 { color: var(--ink); }
  .pending { color: var(--stamp); font-weight: 600; }
</style>
