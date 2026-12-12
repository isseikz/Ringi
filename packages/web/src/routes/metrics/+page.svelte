<script lang="ts">
  // 指標：決裁件数／日 と 並列稼働部署数 の推移（成功指標）、種類×ワーカー表
  import { api } from "#lib/api.ts";
  import { live } from "#lib/live.svelte.ts";
  import { resource } from "#lib/resource.svelte.ts";
  import { duration } from "#lib/ui.svelte.ts";

  const m = resource(() => api.metrics(), () => live.tick.tickets);
  const daily = $derived(m.data?.daily ?? []);

  const W = 640, H = 220, P = { l: 32, r: 32, t: 12, b: 28 };
  const maxD = $derived(Math.max(1, ...daily.map((d) => d.decisions)));
  const maxA = $derived(Math.max(1, ...daily.map((d) => d.active_projects)));
  const x = (i: number) => P.l + (daily.length <= 1 ? (W - P.l - P.r) / 2 : (i * (W - P.l - P.r)) / (daily.length - 1));
  const yD = (v: number) => H - P.b - (v / maxD) * (H - P.t - P.b);
  const yA = (v: number) => H - P.b - (v / maxA) * (H - P.t - P.b);
  const line = (f: (v: number) => number, k: "decisions" | "active_projects") =>
    daily.map((d, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${f(d[k]).toFixed(1)}`).join(" ");
  const step = $derived(Math.max(1, Math.ceil(daily.length / 8)));
  const perProject = $derived(
    daily.length ? daily.map((d) => (d.active_projects ? d.decisions / d.active_projects : 0)) : [],
  );
</script>

<div class="page">
  <h1>指標</h1>
  {#if m.error}<p class="error small">{m.error}</p>{/if}

  <section class="card box">
    <div class="spread">
      <h2>決裁件数と並列稼働部署数</h2>
      <div class="row small">
        <span class="key d">決裁件数／日</span><span class="key a">稼働部署数</span>
      </div>
    </div>
    {#if daily.length === 0}
      <p class="empty small">まだ記録がありません</p>
    {:else}
      <svg viewBox="0 0 {W} {H}" role="img" aria-label="決裁件数と稼働部署数の推移">
        {#each [0, 0.5, 1] as g}
          <line x1={P.l} x2={W - P.r} y1={yD(maxD * g)} y2={yD(maxD * g)} class="grid" />
          <text x={P.l - 6} y={yD(maxD * g) + 4} text-anchor="end" class="ax d">{Math.round(maxD * g)}</text>
          <text x={W - P.r + 6} y={yA(maxA * g) + 4} class="ax a">{Math.round(maxA * g)}</text>
        {/each}
        {#each daily as d, i}
          {#if i % step === 0}<text x={x(i)} y={H - 8} text-anchor="middle" class="ax">{d.date.slice(5)}</text>{/if}
        {/each}
        <path d={line(yD, "decisions")} class="ln d" />
        <path d={line(yA, "active_projects")} class="ln a" />
        {#each daily as d, i}
          <circle cx={x(i)} cy={yD(d.decisions)} r="3" class="pt d"><title>{d.date}：決裁 {d.decisions}件</title></circle>
          <circle cx={x(i)} cy={yA(d.active_projects)} r="3" class="pt a"><title>{d.date}：稼働 {d.active_projects}部</title></circle>
        {/each}
      </svg>
      <p class="small muted">
        部署あたりの決裁件数：{perProject.length ? perProject[perProject.length - 1]!.toFixed(1) : "—"}件／日（最新）。
        下がっていれば前例の還流が効いています。
      </p>
    {/if}
  </section>

  <section class="card box">
    <h2>種類×ワーカー</h2>
    {#if (m.data?.kind_worker ?? []).length === 0}
      <p class="empty small">まだ記録がありません</p>
    {:else}
      <div class="table-wrap">
        <table>
          <thead><tr><th>部</th><th>種類</th><th>ワーカー</th><th class="num">件数</th><th class="num">合格率</th><th class="num">平均待ち</th><th class="num">費用</th></tr></thead>
          <tbody>
            {#each m.data?.kind_worker ?? [] as r}
              <tr>
                <td>{r.project_id}</td><td>{r.kind}</td><td class="mono">{r.worker}</td>
                <td class="num">{r.jobs}</td>
                <td class="num">{Math.round(r.pass_rate * 100)}%</td>
                <td class="num">{duration(r.avg_wait_s)}</td>
                <td class="num">${r.cost_usd.toFixed(2)}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}
  </section>
</div>

<style>
  .box { padding: 14px 16px; display: flex; flex-direction: column; gap: 0.6rem; }
  svg { width: 100%; height: auto; }
  .grid { stroke: var(--line); stroke-dasharray: 3 3; }
  .ax { font-size: 11px; fill: var(--muted); }
  .ax.d { fill: var(--stamp); } .ax.a { fill: var(--tone-done); }
  .ln { fill: none; stroke-width: 2; } .ln.d { stroke: var(--stamp); } .ln.a { stroke: var(--tone-done); stroke-dasharray: 5 4; }
  .pt.d { fill: var(--stamp); } .pt.a { fill: var(--tone-done); }
  .key::before { content: ""; display: inline-block; width: 14px; height: 3px; margin-right: 6px; vertical-align: middle; }
  .key.d::before { background: var(--stamp); } .key.a::before { background: var(--tone-done); }
</style>
