<script lang="ts">
  import type { ProjectSummary } from "./api.ts";

  let { items }: { items: ProjectSummary["milestones"] } = $props();
  const pct = (m: { done: number; total: number }) => (m.total ? Math.round((m.done / m.total) * 100) : 0);
  const late = (m: ProjectSummary["milestones"][number]) =>
    m.state === "open" && m.due_on !== undefined && Date.parse(m.due_on) < Date.now() && m.done < m.total;
</script>

{#if items.length === 0}
  <p class="small muted">工程表：未設定</p>
{:else}
  <div class="ms">
    {#each items as m (m.number)}
      <div>
        <div class="spread small">
          <span>#{m.number} {m.title}{#if m.state === "closed"} <span class="muted">（終了）</span>{/if}</span>
          <span class="muted">
            {m.done}/{m.total}{#if m.due_on} ・ <span class:late={late(m)}>期限 {m.due_on.slice(0, 10)}</span>{/if}
          </span>
        </div>
        <div class="bar"><span style="width: {pct(m)}%"></span></div>
      </div>
    {/each}
  </div>
{/if}

<style>
  .ms { display: flex; flex-direction: column; gap: 0.5rem; }
  .late { color: var(--tone-bad); font-weight: 600; }
</style>
