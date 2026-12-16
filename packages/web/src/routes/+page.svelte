<script lang="ts">
  // 未決箱：決裁机。blocking=all を最上位、次に起案の古い順に1枚ずつ机に出す。
  // 一覧は広い画面では左の窓、狭い画面では未決箱を押すと開く
  import { goto } from "$app/navigation";
  import { untrack } from "svelte";
  import { api } from "#lib/api.ts";
  import type { Ticket } from "#lib/api.ts";
  import { live } from "#lib/live.svelte.ts";
  import { resource } from "#lib/resource.svelte.ts";
  import Desk from "#lib/desk/Desk.svelte";
  import { clock, errorText, say, when } from "#lib/ui.svelte.ts";
  import { CONFIDENCE } from "#lib/labels.ts";

  const tickets = resource(() => api.tickets({ status: "inbox" }), () => live.tick.tickets);
  const done = resource(() => api.tickets({ status: "decided" }), () => live.tick.tickets);
  const projects = resource(() => api.projects(), () => live.tick.projects);
  const nameOf = (p: string) => projects.data?.find((x) => x.id === p)?.display_name ?? p;

  const sorted = $derived(
    [...(tickets.data ?? [])].sort((a, b) =>
      (a.meta.blocking === "all" ? 0 : 1) - (b.meta.blocking === "all" ? 0 : 1) ||
      a.meta.created_at.localeCompare(b.meta.created_at) || a.meta.id.localeCompare(b.meta.id)),
  );
  const bulkable = (t: Ticket) =>
    t.meta.status === "pending" && t.meta.reversible && t.meta.confidence === "high" && (t.meta.required_approvers ?? 1) <= 1;

  let picked = $state<string[]>([]);
  let selected = $state<string | undefined>();
  let busy = $state(false);
  let listOpen = $state(false);

  // 一覧から消えたものは選択から外す。机の書類は、押印の余韻を見せてから次に替える
  let swap: ReturnType<typeof setTimeout> | undefined;
  $effect(() => {
    const ids = new Set(sorted.map((t) => t.meta.id));
    untrack(() => {
      if (picked.some((id) => !ids.has(id))) picked = picked.filter((id) => ids.has(id));
      if (selected && ids.has(selected)) return;
      clearTimeout(swap);
      if (!selected || !tickets.data) selected = sorted[0]?.meta.id;
      else swap = setTimeout(() => (selected = sorted[0]?.meta.id), 1400);
    });
  });

  function open(id: string) {
    clearTimeout(swap);
    selected = id;
    listOpen = false;
  }

  async function bulk() {
    busy = true;
    try {
      const r = await api.bulkApprove(picked);
      picked = [];
      if (r.rejected.length) say(`${r.approved.length}件決裁。対象外：${r.rejected.join(", ")}`, "error");
      else say(`${r.approved.length}件を推奨案で決裁しました`);
    } catch (e) {
      say(errorText(e), "error");
    }
    busy = false;
    await tickets.reload();
  }
</script>

<div class="room">
  <section class="list window" class:open={listOpen}>
    <div class="spread top">
      <h1>未決一覧 <span class="small muted">{sorted.length}件</span></h1>
      <button class="close" onclick={() => (listOpen = false)} aria-label="閉じる">×</button>
    </div>
    {#if tickets.error}<p class="error small">{tickets.error}</p>{/if}
    {#if sorted.length === 0}
      <div class="empty">{!tickets.data && tickets.loading ? "読み込み中…" : "未決の稟議はありません"}</div>
    {:else}
      <ul>
        {#each sorted as t (t.meta.id)}
          <li class="item" class:sel={selected === t.meta.id} class:blk={t.meta.blocking === "all"}>
            {#if bulkable(t)}
              <input type="checkbox" class="pick" aria-label="{t.meta.id} を一括決裁に含める" bind:group={picked} value={t.meta.id} />
            {/if}
            <button class="open" onclick={() => open(t.meta.id)}>
              <span class="spread small muted"><span>{nameOf(t.meta.project_id)}</span><span>{when(t.meta.created_at)}</span></span>
              <span class="q">{selected === t.meta.id ? "▶ " : ""}{t.body.question}</span>
              <span class="row small">
                {#if t.meta.blocking === "all"}<span class="chip tone-wait">全面停止中</span>{/if}
                {#if t.meta.status === "signing"}<span class="chip tone-warn">回覧中 {t.stamps?.length ?? 0}/{t.meta.required_approvers ?? 2}</span>
                {:else if (t.meta.required_approvers ?? 1) > 1}<span class="chip">連名 {t.meta.required_approvers}名</span>{/if}
                <span class="muted">推奨 {t.body.recommendation.option_id}・確度{CONFIDENCE[t.meta.confidence]}</span>
                {#if t.meta.deadline}<span class="chip tone-warn">期限 {clock(t.meta.deadline)}</span>{/if}
              </span>
            </button>
          </li>
        {/each}
      </ul>
      {#if picked.length}
        <button class="primary" disabled={busy} onclick={bulk}>推奨案で{picked.length}件決裁</button>
      {:else if sorted.some(bulkable)}
        <p class="small muted">チェックできるのは「やり直し可・確度高」の稟議だけです。</p>
      {/if}
    {/if}
  </section>
  {#if listOpen}<button class="scrim" aria-label="閉じる" onclick={() => (listOpen = false)}></button>{/if}

  <section class="desk">
    <Desk
      id={selected}
      inbox={sorted.length}
      outbox={done.data?.length ?? 0}
      projectName={nameOf}
      onTray={(w) => (w === "in" ? (listOpen = !listOpen) : goto("/outbox"))}
    />
  </section>
</div>

<svelte:window onkeydown={(e) => {
  if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
  const i = sorted.findIndex((t) => t.meta.id === selected);
  if (e.key === "j" && i < sorted.length - 1) open(sorted[i + 1]!.meta.id);
  if (e.key === "k" && i > 0) open(sorted[i - 1]!.meta.id);
}} />

<style>
  .room { display: flex; gap: 16px; height: calc(100dvh - 64px - env(safe-area-inset-bottom)); padding: 8px; }
  .desk { flex: 1; min-width: 0; min-height: 0; display: flex; align-items: center; justify-content: center; }
  .list { display: none; flex-direction: column; gap: 0.6rem; overflow: auto; }
  .list.open { display: flex; position: fixed; inset: 12px 12px calc(76px + env(safe-area-inset-bottom)); z-index: 30; }
  .scrim { position: fixed; inset: 0; background: rgb(0 0 0 / 40%); border: 0; border-radius: 0; z-index: 25; box-shadow: none; }
  .top { min-height: 36px; }
  ul { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 0.4rem; }
  .item { display: flex; gap: 0.4rem; align-items: flex-start; padding: 0.4rem 0.5rem; border: 2px solid transparent; }
  .item.blk { border-left-color: var(--stamp); }
  .item.sel { border-color: var(--stamp); background: var(--surface-2); }
  .open { flex: 1; display: flex; flex-direction: column; align-items: stretch; gap: 0.2rem; text-align: left; background: none; border: 0; padding: 0; min-height: 0; white-space: normal; box-shadow: none; color: inherit; }
  .open:hover:not(:disabled) { background: none; }
  .pick { margin-top: 0.3rem; width: 20px; height: 20px; }
  .q { font-weight: 700; overflow-wrap: anywhere; }
  .close { min-height: 0; padding: 0 0.6em; }
  @media (min-width: 720px) {
    .room { height: 100dvh; padding: 16px; }
  }
  @media (min-width: 1100px) {
    .list { display: flex; width: 340px; flex: none; }
    .list.open { position: static; inset: auto; z-index: auto; }
    .close, .scrim { display: none; }
  }
</style>
