<script lang="ts">
  // 招待承諾画面（D7）：招待リンクから開いて表示名とハンコ文字を決め、部へ参加する
  import { goto } from "$app/navigation";
  import { page } from "$app/state";
  import { api } from "#lib/api.ts";
  import { me } from "#lib/me.svelte.ts";
  import { resource } from "#lib/resource.svelte.ts";
  import { act, when } from "#lib/ui.svelte.ts";

  const token = $derived(page.params.token ?? "");
  const inv = resource(() => (token ? api.invitation(token) : Promise.reject(new Error("invalid token"))), () => token);

  let displayName = $state("");
  let stampText = $state("");
  let roleTitle = $state("");
  let busy = $state(false);

  $effect(() => {
    if (me.user && !displayName) {
      displayName = me.user.display_name;
      stampText = me.user.stamp_text;
      roleTitle = me.user.role_title;
    }
  });

  async function accept() {
    if (!token) return;
    busy = true;
    const ok = await act(async () => {
      await api.acceptInvitation(token, {
        ...(displayName.trim() ? { display_name: displayName.trim() } : {}),
        ...(stampText.trim() ? { stamp_text: stampText.trim() } : {}),
        ...(roleTitle.trim() ? { role_title: roleTitle.trim() } : {}),
      });
      await me.load();
    }, "部へ参加しました！決裁机へ移動します");
    busy = false;
    if (ok) void goto("/");
  }
</script>

<div class="page wrap">
  <section class="card box">
    <h1>部への招待</h1>
    {#if inv.error}
      <p class="error">{inv.error}</p>
      <a class="btn" href="/">未決箱へ戻る</a>
    {:else if inv.data}
      {@const d = inv.data}
      <p>
        <strong>{d.project_name ?? d.project_id}</strong> への招待が届いています。
        （権限：{d.role === "owner" ? "部長管理可" : "決裁メンバー"}）
      </p>
      {#if d.used_at}
        <p class="error">この招待リンクはすでに使用済みです。</p>
        <a class="btn primary" href="/">決裁机へ</a>
      {:else}
        <div class="preview">
          <div class="seal">{stampText.trim() || "印"}</div>
          <p class="small muted">あなたの名前と、決裁机で使うハンコの文字（1〜4文字）を決めてください。</p>
        </div>
        <label class="field">
          <span class="small">表示名</span>
          <input type="text" maxlength="40" bind:value={displayName} placeholder="例：花子" />
        </label>
        <label class="field">
          <span class="small">ハンコの文字（1〜4文字）</span>
          <input type="text" maxlength="4" bind:value={stampText} placeholder="例：花" />
        </label>
        <label class="field">
          <span class="small">役職（任意）</span>
          <input type="text" maxlength="20" bind:value={roleTitle} placeholder="例：副社長 / ゲーム企画" />
        </label>
        <p class="small muted">有効期限：{when(d.expires_at)}</p>
        <div class="row">
          <button class="primary" disabled={busy || !displayName.trim() || !stampText.trim()} onclick={accept}>
            参加して決裁机へ
          </button>
        </div>
      {/if}
    {:else}
      <p class="muted">招待を確認しています…</p>
    {/if}
  </section>
</div>

<style>
  .wrap { max-width: 480px; margin: 2rem auto; }
  .box { padding: 18px 20px; display: flex; flex-direction: column; gap: 0.8rem; }
  .preview { display: flex; align-items: center; gap: 1rem; }
  .seal { width: 56px; height: 56px; flex: none; border: 3px solid var(--stamp); border-radius: 50%; color: var(--stamp); display: grid; place-items: center; font-weight: 700; font-size: 1.05rem; rotate: -8deg; }
  .field { display: flex; flex-direction: column; gap: 0.25rem; }
</style>
