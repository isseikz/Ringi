<script lang="ts">
  // ジョブ一覧。待ちジョブは緊急指定と付け替えができる
  import { api } from "./api.ts";
  import type { Job } from "./api.ts";
  import { JOB_STATUS, RESOLVED_BY } from "./labels.ts";
  import { act, when } from "./ui.svelte.ts";

  let { jobs, workers, showProject = true, onchange }:
    { jobs: Job[]; workers: string[]; showProject?: boolean; onchange?: () => void } = $props();

  const TONE: Record<Job["status"], string> = { queued: "tone-quiet", running: "tone-go", done: "tone-done", failed: "tone-bad", cancelled: "tone-quiet" };

  async function urgent(j: Job) {
    await act(() => api.urgent(j.id), "緊急指定しました");
    onchange?.();
  }
  async function reassign(j: Job, worker: string) {
    if (worker === j.worker) return;
    await act(() => api.reassign(j.id, worker), `${worker} に付け替えました`);
    onchange?.();
  }
</script>

{#if jobs.length === 0}
  <p class="empty small">ジョブはありません</p>
{:else}
  <div class="table-wrap">
    <table>
      <thead>
        <tr>
          <th>状態</th>{#if showProject}<th>部</th>{/if}<th>種類</th><th>ワーカー</th><th class="num">順番</th><th>受付</th><th></th>
        </tr>
      </thead>
      <tbody>
        {#each jobs as j (j.id)}
          <tr>
            <td>
              <span class="chip {TONE[j.status]}">{JOB_STATUS[j.status]}</span>
              {#if j.urgent}<span class="chip tone-wait">緊急</span>{/if}
              {#if j.attempt > 1}<span class="small muted">再{j.attempt - 1}</span>{/if}
            </td>
            {#if showProject}<td><a href="/projects/{j.project_id}">{j.project_id}</a></td>{/if}
            <td>{j.kind}</td>
            <td>
              {#if j.status === "queued"}
                <select value={j.worker} onchange={(e) => reassign(j, e.currentTarget.value)} aria-label="ワーカーの付け替え">
                  {#each workers as w}<option value={w}>{w}</option>{/each}
                </select>
              {:else}
                {j.worker}
              {/if}
              <span class="small muted">{RESOLVED_BY[j.resolved_by]}</span>
            </td>
            <td class="num">{j.queue_position ?? ""}</td>
            <td class="small muted">{when(j.enqueued_at)}</td>
            <td>{#if j.status === "queued" && !j.urgent}<button class="ghost" onclick={() => urgent(j)}>緊急</button>{/if}</td>
          </tr>
        {/each}
      </tbody>
    </table>
  </div>
{/if}

<style>
  select { width: auto; padding: 0.25em 0.4em; }
  td { white-space: nowrap; }
</style>
