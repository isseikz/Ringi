<script lang="ts">
  // 部の詳細：状態と操作、伝言メモ、メンバー・招待、未決、ジョブ、直近ランの業務日誌、設定
  import { page } from "$app/state";
  import { DEFAULT_PM_MODELS } from "@ringi/core";
  import { api } from "#lib/api.ts";
  import type { RunEvent } from "#lib/api.ts";
  import EventLine from "#lib/EventLine.svelte";
  import JobsTable from "#lib/JobsTable.svelte";
  import { live } from "#lib/live.svelte.ts";
  import { me } from "#lib/me.svelte.ts";
  import Milestones from "#lib/Milestones.svelte";
  import ProjectControls from "#lib/ProjectControls.svelte";
  import { resource } from "#lib/resource.svelte.ts";
  import StateChip from "#lib/StateChip.svelte";
  import { act, say, when } from "#lib/ui.svelte.ts";
  import YamlEditor from "#lib/YamlEditor.svelte";

  const id = $derived(page.params.id ?? "");
  const p = resource(() => api.project(id), () => [id, live.tick.projects]);
  const tickets = resource(() => api.tickets({ status: "inbox", project_id: id }), () => [id, live.tick.tickets]);
  const members = resource(() => api.projectMembers(id), () => id);
  const canManage = $derived(
    me.isAdmin || (members.data ?? []).some((m) => m.user_id === me.user?.id && m.role === "owner"),
  );
  const cfgRes = resource(() => (canManage ? api.config(id) : Promise.resolve(undefined)), () => [id, canManage]);
  const modelsRes = resource(() => api.models());
  const jobs = resource(() => (me.isAdmin ? api.jobs() : Promise.resolve([])), () => [me.isAdmin, live.tick.jobs]);
  const workers = resource(() => (me.isAdmin ? api.workers() : Promise.resolve([])), () => [me.isAdmin, live.tick.workers]);
  const myJobs = $derived((jobs.data ?? []).filter((j) => j.project_id === id));

  // 部長の CLI・モデル・決裁ポリシーのクイック編集
  let pmCli = $state<"claude" | "agy">("claude");
  let pmModel = $state("opus");
  let approvalPolicy = $state<"any" | "all" | "important_all">("important_all");
  let savingPm = $state(false);
  let yamlKey = $state(0);

  const pmModelOptions = $derived((modelsRes.data ?? DEFAULT_PM_MODELS)[pmCli]);

  let syncedCfgFor = "";
  $effect(() => {
    const c = cfgRes.data;
    if (!c) return;
    const tag = `${c.project}:${c.pm.cli}:${c.pm.model}:${c.approval_policy}:${yamlKey}`;
    if (tag === syncedCfgFor) return;
    syncedCfgFor = tag;
    pmCli = c.pm.cli;
    pmModel = c.pm.model;
    approvalPolicy = c.approval_policy ?? "important_all";
  });

  // CLI を切り替えて今のモデルが候補になければ先頭候補へ合わせる
  $effect(() => {
    if (pmModelOptions.length > 0 && !pmModelOptions.some((m) => m.id === pmModel)) {
      pmModel = pmModelOptions[0]!.id;
    }
  });

  const pmDirty = $derived(
    !!cfgRes.data && (
      pmCli !== cfgRes.data.pm.cli ||
      pmModel !== cfgRes.data.pm.model ||
      approvalPolicy !== (cfgRes.data.approval_policy ?? "important_all")
    ),
  );

  async function savePmSettings() {
    const cur = cfgRes.data;
    if (!cur) return;
    savingPm = true;
    const cliChanged = cur.pm.cli !== pmCli;
    const next = {
      ...cur,
      pm: { ...cur.pm, cli: pmCli, model: pmModel },
      approval_policy: approvalPolicy,
    };
    const ok = await act(
      () => api.putConfig(id, next),
      cliChanged
        ? "部長の CLI・モデルを変更しました（次回は新規セッションで起動します）"
        : "部長のモデル・決裁ルールを変更しました（次のランから適用されます）",
    );
    savingPm = false;
    if (ok) {
      yamlKey++;
      await cfgRes.reload();
    }
  }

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

  let inviteUrl = $state("");
  let inviting = $state(false);
  async function issueInvite() {
    inviting = true;
    await act(async () => {
      const inv = await api.createInvitation(id, { role: "approver", expires_in_hours: 168 });
      inviteUrl = `${location.origin}/invite/${inv.token}`;
      if (navigator.clipboard) {
        await navigator.clipboard.writeText(inviteUrl).catch(() => {});
      }
    }, "招待リンクを発行しました（コピー済み）");
    inviting = false;
  }

  async function copyInvite() {
    if (!inviteUrl) return;
    await navigator.clipboard?.writeText(inviteUrl).catch(() => {});
    say("招待リンクをコピーしました");
  }

  async function removeMember(userId: string, name: string) {
    if (await act(() => api.removeProjectMember(id, userId), `${name}さんをメンバーから外しました`)) {
      await members.reload();
    }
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
            {#if cfgRes.data} ・ 部長 <span class="mono">{cfgRes.data.pm.cli} / {cfgRes.data.pm.model}</span>{/if}
          </p>
          {#if canManage}
            <ProjectControls id={d.id} name={d.display_name} status={d.state} onchange={p.reload} />
          {/if}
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
          <div class="spread">
            <h2>メンバー <span class="muted small">{members.data?.length ?? 0}名</span></h2>
            {#if canManage}
              <button class="ghost small" disabled={inviting} onclick={issueInvite}>＋ 招待リンク発行</button>
            {/if}
          </div>
          {#if inviteUrl}
            <div class="inv-box">
              <p class="small">このリンクを相手に送ってください（1回限り・7日間有効）：</p>
              <div class="row">
                <input type="text" readonly value={inviteUrl} class="mono small" />
                <button onclick={copyInvite}>コピー</button>
              </div>
            </div>
          {/if}
          {#each members.data ?? [] as m (m.user_id)}
            <div class="spread member-row">
              <div class="row">
                <span class="m-seal">{m.stamp_text}</span>
                <span>{m.display_name}</span>
                <span class="chip small">{m.role === "owner" ? "管理者" : "決裁者"}</span>
              </div>
              {#if canManage && m.user_id !== me.user?.id}
                <button class="ghost small" onclick={() => removeMember(m.user_id, m.display_name)}>外す</button>
              {/if}
            </div>
          {:else}
            <p class="small muted">単独運用中（招待すると連名押印が使えます）</p>
          {/each}
        </section>

        <section class="card box">
          <h2>未決 <span class="muted small">{tickets.data?.length ?? 0}件</span></h2>
          {#each tickets.data ?? [] as t (t.meta.id)}
            <a href="/tickets/{t.meta.id}" class="tk">
              <span class="mono small muted">{t.meta.id}</span>
              <span>{t.body.question}</span>
              {#if t.meta.blocking === "all"}<span class="chip tone-wait">全面停止中</span>{/if}
              {#if t.meta.status === "signing"}<span class="chip tone-warn">回覧中 {t.stamps?.length ?? 0}/{t.meta.required_approvers ?? 2}</span>{/if}
            </a>
          {:else}
            <p class="small muted">なし</p>
          {/each}
        </section>
      </div>

      <section class="card box main">
        <div class="tabs row" role="tablist">
          <button role="tab" class:on={tab === "log"} aria-selected={tab === "log"} onclick={() => (tab = "log")}>業務日誌</button>
          {#if me.isAdmin}
            <button role="tab" class:on={tab === "jobs"} aria-selected={tab === "jobs"} onclick={() => (tab = "jobs")}>ジョブ {myJobs.length}</button>
          {/if}
          {#if canManage}
            <button role="tab" class:on={tab === "config"} aria-selected={tab === "config"} onclick={() => (tab = "config")}>設定</button>
          {/if}
        </div>
        {#if tab === "log"}
          <div class="spread small muted">
            <span class="mono">{runId ?? "ランはまだありません"}</span>
            <label class="row"><input type="checkbox" bind:checked={follow} />最新に追従</label>
          </div>
          <div class="log" bind:this={logEl}>
            {#each log as e (e.seq)}<EventLine ev={e} />{:else}<p class="small muted">記録はありません</p>{/each}
          </div>
        {:else if tab === "jobs" && me.isAdmin}
          <JobsTable jobs={myJobs} workers={(workers.data ?? []).map((w) => w.id)} showProject={false} onchange={jobs.reload} />
        {:else if canManage}
          <div class="pm-edit">
            <h3>部長（PM）・決裁ルール</h3>
            <div class="pm-grid">
              <label class="field">
                <span class="small">部長の CLI</span>
                <select bind:value={pmCli}>
                  <option value="claude">claude</option>
                  <option value="agy">agy</option>
                </select>
              </label>
              <label class="field">
                <span class="small">部長のモデル</span>
                <select bind:value={pmModel}>
                  {#each pmModelOptions as m (m.id)}
                    <option value={m.id}>{m.label}（{m.id}）</option>
                  {/each}
                </select>
              </label>
            </div>
            <label class="field">
              <span class="small">複数人での決裁ルール</span>
              <select bind:value={approvalPolicy}>
                <option value="important_all">重要な判断だけ連名押印（やり直し不可・影響大は全員合意）</option>
                <option value="all">常に連名押印（メンバー全員のハンコで決裁）</option>
                <option value="any">常に単独決裁（誰か1人のハンコで即GO）</option>
              </select>
            </label>
            <div class="spread">
              <span class="small muted">
                {#if cfgRes.data && pmCli !== cfgRes.data.pm.cli}
                  CLI を切り替えると次回は新規セッションで起動します
                {:else}
                  変更は次のランから適用されます
                {/if}
              </span>
              <button class="primary" disabled={savingPm || !pmDirty} onclick={savePmSettings}>
                {savingPm ? "保存中…" : "変更を保存"}
              </button>
            </div>
          </div>
          {#key `${id}:${yamlKey}`}
            <YamlEditor load={() => api.config(id)} save={async (v) => { await api.putConfig(id, v); await cfgRes.reload(); }}
              note="委譲・マイルストーン・許可ツールなどの詳細設定（YAML）。保存すると次の委譲から適用されます。" />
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
  .member-row { padding: 0.25rem 0; border-bottom: 1px solid var(--line); }
  .m-seal { width: 26px; height: 26px; border: 2px solid var(--stamp); border-radius: 50%; color: var(--stamp); display: grid; place-items: center; font-size: 0.72rem; font-weight: 700; flex: none; }
  .inv-box { padding: 8px; background: var(--surface-2); border: 1px dashed var(--line); display: flex; flex-direction: column; gap: 0.4rem; }
  .pm-edit { padding: 12px; background: var(--surface-2); border: 1px solid var(--line); display: flex; flex-direction: column; gap: 0.65rem; }
  .pm-grid { display: grid; gap: 0.65rem; }
  .field { display: flex; flex-direction: column; gap: 0.25rem; }
  @media (min-width: 720px) { .pm-grid { grid-template-columns: 160px 1fr; } }
  .tabs { border-bottom: 1px solid var(--line); gap: 0; }
  .tabs button { border: 0; border-radius: 0; background: none; border-bottom: 2px solid transparent; margin-bottom: -1px; color: var(--muted); }
  .tabs button.on { color: var(--ink); border-bottom-color: var(--stamp); font-weight: 600; }
  .log { max-height: 60dvh; overflow: auto; }
  @media (min-width: 1200px) {
    .cols { grid-template-columns: 360px 1fr; align-items: start; }
    .log { max-height: calc(100dvh - 220px); }
  }
</style>
