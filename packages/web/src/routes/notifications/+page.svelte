<script lang="ts">
  import { api } from "#lib/api.ts";
  import { NOTIFY_CATEGORY } from "#lib/labels.ts";
  import { live } from "#lib/live.svelte.ts";
  import { resource } from "#lib/resource.svelte.ts";
  import { clock } from "#lib/ui.svelte.ts";
  import { markSeen } from "#lib/desk/seen.ts";

  markSeen();

  const list = resource(() => api.notifications(), () => live.tick.notifications);
  const TONE = { new_decision: "tone-wait", reminder: "tone-warn", failed: "tone-bad", completed: "tone-done" } as const;
</script>

<div class="page">
  <h1>通知</h1>
  {#if list.error}<p class="error small">{list.error}</p>{/if}
  {#if (list.data ?? []).length === 0}
    <div class="empty">{list.loading ? "読み込み中…" : "通知はありません"}</div>
  {:else}
    <ul class="card">
      {#each list.data ?? [] as n (n.id)}
        <li>
          <div class="spread">
            <span class="row">
              <span class="chip {TONE[n.category]}">{NOTIFY_CATEGORY[n.category]}</span>
              {#if n.ticket_id}<a href="/tickets/{n.ticket_id}"><strong>{n.title}</strong></a>{:else}<strong>{n.title}</strong>{/if}
            </span>
            <span class="small muted">{clock(n.created_at)}</span>
          </div>
          {#if n.body}<p class="small">{n.body}</p>{/if}
        </li>
      {/each}
    </ul>
  {/if}
</div>

<style>
  ul { list-style: none; margin: 0; padding: 0; }
  li { padding: 0.75rem 1rem; border-bottom: 1px solid var(--line); display: flex; flex-direction: column; gap: 0.25rem; }
  li:last-child { border-bottom: 0; }
</style>
