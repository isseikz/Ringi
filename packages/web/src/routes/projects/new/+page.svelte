<script lang="ts">
  // 部の新設（ADR-049）。よく変えるものだけを入れてもらい、残りは既定値で作る。細かい設定は作った後に YAML で直す
  import { goto } from "$app/navigation";
  import { DEFAULT_PM_MODELS } from "@ringi/core";
  import { api } from "#lib/api.ts";
  import { resource } from "#lib/resource.svelte.ts";
  import { act, when } from "#lib/ui.svelte.ts";

  const workers = resource(() => api.workersConfig());
  const repos = resource(() => api.repos());
  const models = resource(() => api.models());
  const projects = resource(() => api.projects());
  const nameOf = (p: string) => projects.data?.find((x) => x.id === p)?.display_name ?? p;
  const workerIds = $derived(Object.keys(workers.data?.workers ?? {}).sort());

  // Ringi の共通の流れ（ADR-043・044）で部長が使うもの
  const CLAUDE_BASE_TOOLS = ["Edit", "Write", "Bash(git add:*)", "Bash(git commit:*)", "Bash(git merge:*)"];
  const AGY_BASE_TOOLS = ["write_file(*)", "command(git add)", "command(git commit)", "command(git merge)"];

  let repo = $state("");
  let id = $state("");
  let name = $state("");
  let cli = $state<"claude" | "agy">("claude");
  let model = $state("opus");
  let worker = $state("");
  let base = $state("main");
  let mergeApproval = $state(true);
  let approvalPolicy = $state<"any" | "all" | "important_all">("important_all");
  let setup = $state("");
  let push = $state(false);
  let commands = $state("");
  let busy = $state(false);
  let filter = $state("");
  let manual = $state(false);

  const shown = $derived(
    (repos.data ?? []).filter((r) => !filter.trim() || r.name.toLowerCase().includes(filter.trim().toLowerCase())),
  );
  const usedBy = $derived(repos.data?.find((r) => r.path === repo.replace(/\/+$/, ""))?.used_by);
  let idTouched = false;
  let nameTouched = false;

  const modelOptions = $derived((models.data ?? DEFAULT_PM_MODELS)[cli]);

  $effect(() => {
    if (!worker && workerIds.length) worker = workerIds[0]!;
  });

  // CLI を切り替えたら、その CLI で選べる先頭のモデルに自動で合わせる
  $effect(() => {
    if (modelOptions.length > 0 && !modelOptions.some((m) => m.id === model)) {
      model = modelOptions[0]!.id;
    }
  });

  // リポジトリの場所から id と名前を思いつく（手で変えたら追わない）
  const folder = $derived(repo.replace(/\/+$/, "").split("/").pop() ?? "");
  $effect(() => {
    const f = folder;
    if (!idTouched) id = f.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 63);
    if (!nameTouched) name = f ? `${f}部` : "";
  });

  // ワーカーに許すコマンド（ADR-051）：1行に1つ、前方一致。* は書かない
  const commandList = $derived(commands.split("\n").map((l) => l.trim()).filter((l) => l !== ""));
  const badCommand = $derived(commandList.find((c) => c.includes("*")));
  const idOk = $derived(/^[a-z0-9][a-z0-9-]{0,62}$/.test(id));
  const ready = $derived(!usedBy && !badCommand && idOk && name.trim() !== "" && repo.startsWith("/") && model.trim() !== "" && worker !== "" && base.trim() !== "");

  async function submit(e: SubmitEvent) {
    e.preventDefault();
    if (!ready) return;
    busy = true;
    const baseTools = cli === "agy" ? AGY_BASE_TOOLS : CLAUDE_BASE_TOOLS;
    const pushTool = cli === "agy" ? "command(git push)" : "Bash(git push:*)";
    const cfg = {
      project: id,
      display_name: name.trim(),
      repo_path: repo.trim().replace(/\/+$/, ""),
      pm: { cli, model: model.trim(), allow_tools: push ? [...baseTools, pushTool] : baseTools },
      git: { base_branch: base.trim(), pull_request: false, merge_approval: mergeApproval },
      approval_policy: approvalPolicy,
      ...(setup.trim() ? { worktree_setup: setup.trim() } : {}),
      delegation: { default: worker },
      ...(commandList.length ? { workers: { allow_commands: commandList } } : {}),
    };
    const ok = await act(() => api.createProject(cfg), `${cfg.display_name}を新設しました`);
    busy = false;
    if (ok) await goto(`/projects/${id}`);
  }
</script>

<div class="page">
  <a href="/projects" class="small">← 部</a>
  <h1>部の新設</h1>

  <form class="stack" onsubmit={submit}>
    <section class="card form">
      <h2>どこで働くか</h2>
      <div class="field">
        <div class="spread">
          <span>リポジトリ <em>必須</em></span>
          {#if (repos.data ?? []).length > 5}<input class="filter" bind:value={filter} placeholder="名前で絞り込み" />{/if}
        </div>
        {#if repos.error}
          <small class="error">{repos.error}</small>
        {:else if !repos.data}
          <small class="muted">リポジトリを探しています…</small>
        {:else if repos.data.length === 0}
          <small class="muted">候補がありません。local.yaml の repo_roots（既定 ~/Projects）の直下を探します</small>
        {:else}
          <ul class="repos" role="listbox" aria-label="リポジトリ">
            {#each shown as r (r.path)}
              <li>
                <button type="button" role="option" aria-selected={repo === r.path} class:on={repo === r.path}
                  disabled={!!r.used_by} onclick={() => { repo = r.path; manual = false; }}>
                  <span class="cur">{repo === r.path ? "▶" : ""}</span>
                  <span class="nm">{r.name}</span>
                  {#if r.branch}<span class="chip tone-quiet mono">{r.branch}</span>{/if}
                  <span class="when small muted">{r.used_by ? `${nameOf(r.used_by)}が使用中` : when(r.updated_at)}</span>
                </button>
              </li>
            {/each}
            {#if shown.length === 0}<li class="small muted none">「{filter}」に合うものはありません</li>{/if}
          </ul>
        {/if}
        {#if manual}
          <input bind:value={repo} placeholder="/home/you/Projects/Foo" autocomplete="off" spellcheck="false" />
        {:else}
          <button type="button" class="ghost other" onclick={() => (manual = true)}>一覧にない場所を入れる</button>
        {/if}
        {#if repo}<small class="mono muted">{repo}</small>{/if}
        {#if usedBy}<small class="error">このリポジトリは{nameOf(usedBy)}が使っています</small>{/if}
        <small class="muted">部長はこのリポジトリで働き、ワーカーは worktree で働きます</small>
      </div>
      <div class="two">
        <label>
          <span>部の名前 <em>必須</em></span>
          <input bind:value={name} oninput={() => (nameTouched = true)} placeholder="Foo部" />
        </label>
        <label>
          <span>部の ID <em>必須</em></span>
          <input bind:value={id} oninput={() => (idTouched = true)} class="mono" spellcheck="false" />
          {#if id && !idOk}<small class="error">英小文字・数字・ハイフン（先頭は英数字、63字まで）</small>{/if}
        </label>
      </div>
    </section>

    <section class="card form">
      <h2>部長と部下</h2>
      <div class="two">
        <label>
          <span>部長の CLI</span>
          <select bind:value={cli}>
            <option value="claude">claude</option>
            <option value="agy">agy</option>
          </select>
        </label>
        <label>
          <span>部長のモデル</span>
          <select bind:value={model}>
            {#each modelOptions as m (m.id)}
              <option value={m.id}>{m.label}（{m.id}）</option>
            {/each}
          </select>
        </label>
      </div>
      <label>
        <span>仕事の委譲先（既定のワーカー）</span>
        <select bind:value={worker} disabled={!workerIds.length}>
          {#each workerIds as w (w)}
            <option value={w}>{w}（{workers.data?.workers[w]?.runner} ・ {workers.data?.workers[w]?.model}）</option>
          {/each}
        </select>
        {#if workers.error}<small class="error">{workers.error}</small>{/if}
        <small class="muted">種類ごとの委譲先は、作った後に設定の YAML で変えられます</small>
      </label>
      <label>
        <span>部下に許すコマンド（任意、1行に1つ）</span>
        <textarea bind:value={commands} class="mono" rows="4" spellcheck="false" placeholder={"npm\ncmake\ngit add\ngit commit"}></textarea>
        {#if badCommand}<small class="error">「{badCommand}」：* は書かず、先頭の部分だけを書いてください</small>{/if}
        <small class="muted">書いたもので始まるコマンドを、ファイルを変える仕事のときに許します。git status・ls などの読むだけのものは最初から許し、git push・sudo・curl は常に禁じます。<code>/</code> で終えるとその下のファイルを実行できます（例 <code>core/build/</code>）</small>
      </label>
    </section>

    <section class="card form">
      <h2>取り込み</h2>
      <div class="two">
        <label>
          <span>基準ブランチ</span>
          <input bind:value={base} class="mono" spellcheck="false" />
        </label>
        <label>
          <span>worktree の準備コマンド（任意）</span>
          <input bind:value={setup} class="mono" placeholder="npm ci --silent" spellcheck="false" />
        </label>
      </div>
      <label>
        <span>複数人での決裁ルール（メンバーを招待した場合）</span>
        <select bind:value={approvalPolicy}>
          <option value="important_all">重要な判断だけ連名押印（やり直し不可・影響大は全員合意、軽微は1人でGO）</option>
          <option value="all">常に連名押印（メンバー全員のハンコで決裁）</option>
          <option value="any">常に単独決裁（誰か1人のハンコで即GO）</option>
        </select>
      </label>
      <label class="check"><input type="checkbox" bind:checked={mergeApproval} />取り込みの前に稟議で承認を取る</label>
      <label class="check"><input type="checkbox" bind:checked={push} />部長に git push を許す（強制プッシュはリポジトリの設定で禁じてください）</label>
    </section>

    <div class="spread">
      <p class="small muted">作った部は「未着手」で始まります。部の画面で「開始」を押すと部長が動き出します。</p>
      <button class="primary" type="submit" disabled={!ready || busy}>{busy ? "設立中…" : "部を新設する"}</button>
    </div>
  </form>
</div>

<style>
  .form { padding: 14px 16px; display: flex; flex-direction: column; gap: 0.8rem; }
  label { display: flex; flex-direction: column; gap: 0.25rem; }
  label > span, .field > .spread > span { font-size: 0.9rem; }
  .field { display: flex; flex-direction: column; gap: 0.35rem; }
  .filter { width: 14em; padding: 0.2em 0.5em; }
  .repos { list-style: none; margin: 0; padding: 4px; max-height: 300px; overflow: auto; border: 2px solid var(--frame); background: #fffdf3; }
  .repos button { width: 100%; display: flex; align-items: center; gap: 0.5rem; background: none; border: 0; box-shadow: none; min-height: 34px; padding: 0.2em 0.4em; text-align: left; }
  .repos button:hover:not(:disabled) { background: var(--surface-2); }
  .repos button:active:not(:disabled) { translate: none; box-shadow: none; }
  .repos button.on { background: var(--surface-2); outline: 2px solid var(--stamp); outline-offset: -2px; }
  .repos .cur { width: 1em; color: var(--stamp); }
  .repos .nm { flex-shrink: 0; max-width: 60%; overflow: hidden; text-overflow: ellipsis; }
  .repos .chip { display: block; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
  .repos .when { margin-left: auto; flex-shrink: 0; }
  .none { padding: 0.4em; }
  .other { align-self: flex-start; min-height: 0; padding: 0; }
  em { font-style: normal; color: var(--stamp); font-size: 0.8em; margin-left: 0.3em; }
  .two { display: grid; gap: 0.8rem; }
  @media (min-width: 720px) { .two { grid-template-columns: 1fr 1fr; } }
  .check { flex-direction: row; align-items: center; gap: 0.5rem; }
  form { max-width: 820px; }
</style>
