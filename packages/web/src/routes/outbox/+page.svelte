<script lang="ts">
  // 既決箱：決裁済み（伝達待ち）と伝達済み。新しい決裁が上
  import { api } from "#lib/api.ts";
  import { live } from "#lib/live.svelte.ts";
  import { resource } from "#lib/resource.svelte.ts";
  import { clock } from "#lib/ui.svelte.ts";

  const decided = resource(() => api.tickets({ status: "decided" }), () => live.tick.tickets);
  const applied = resource(() => api.tickets({ status: "applied" }), () => live.tick.tickets);
  const projects = resource(() => api.projects(), () => live.tick.projects);
  const nameOf = (p: string) => projects.data?.find((x) => x.id === p)?.display_name ?? p;

  const rows = $derived(
    [...(decided.data ?? []), ...(applied.data ?? [])].sort((a, b) =>
      (b.decision?.decided_at ?? "").localeCompare(a.decision?.decided_at ?? "")),
  );
  const label = (t: (typeof rows)[number]) =>
    t.decision?.verdict === "send_back" ? "差戻" : (t.body.options.find((o) => o.id === t.decision?.option_id)?.label ?? t.decision?.option_id ?? "");
</script>

<div class="page">
  <h1>既決箱</h1>
  {#if decided.error || applied.error}<p class="error small">{decided.error || applied.error}</p>{/if}
  {#if rows.length === 0}
    <div class="empty">{decided.loading ? "読み込み中…" : "既決の稟議はありません"}</div>
  {:else}
    <div class="card table-wrap">
      <table>
        <thead><tr><th>ID</th><th>部</th><th>問い</th><th>決裁</th><th>状態</th><th>日時</th></tr></thead>
        <tbody>
          {#each rows as t (t.meta.id)}
            <tr>
              <td class="mono"><a href="/tickets/{t.meta.id}">{t.meta.id}</a></td>
              <td>{nameOf(t.meta.project_id)}</td>
              <td>{t.body.question}</td>
              <td>
                <span class={t.decision?.verdict === "send_back" ? "tone-warn" : ""}>{label(t)}</span>
                {#if t.decision?.scope === "global"}<span class="chip tone-done">全体</span>{/if}
              </td>
              <td>{#if t.meta.status === "decided"}<span class="chip tone-wait">伝達待ち</span>{:else}<span class="chip tone-quiet">伝達済み</span>{/if}</td>
              <td class="small muted">{clock(t.decision?.decided_at)}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {/if}
</div>
