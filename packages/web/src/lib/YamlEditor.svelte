<script lang="ts">
  // 設定を YAML で編集して保存する。検証はサーバに任せ、エラーはそのまま見せる
  import { parse, stringify } from "yaml";
  import { act, errorText } from "./ui.svelte.ts";

  let { load, save, note = "" }: { load: () => Promise<unknown>; save: (v: unknown) => Promise<unknown>; note?: string } = $props();

  let text = $state("");
  let original = $state("");
  let error = $state("");
  let busy = $state(false);

  async function reload() {
    error = "";
    try {
      original = stringify(await load());
      text = original;
    } catch (e) {
      error = errorText(e);
    }
  }
  $effect(() => { void reload(); });

  async function submit() {
    let v: unknown;
    try {
      v = parse(text);
    } catch (e) {
      error = `YAML の書式エラー：${errorText(e)}`;
      return;
    }
    busy = true;
    error = "";
    const ok = await act(() => save(v).catch((e) => { error = errorText(e); throw e; }), "保存しました（次の委譲から適用）");
    busy = false;
    if (ok) await reload();
  }
</script>

<div class="stack">
  {#if note}<p class="small muted">{note}</p>{/if}
  <textarea class="mono" rows="18" spellcheck="false" bind:value={text}></textarea>
  {#if error}<p class="error small pre">{error}</p>{/if}
  <div class="row">
    <button class="primary" disabled={busy || text === original} onclick={submit}>保存</button>
    <button disabled={busy || text === original} onclick={() => (text = original)}>元に戻す</button>
  </div>
</div>

<style>
  textarea { font-size: 0.84rem; line-height: 1.5; tab-size: 2; }
  .pre { white-space: pre-wrap; }
</style>
