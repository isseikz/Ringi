<script lang="ts">
  import "@fontsource/dotgothic16/400.css";
  import "../app.css";
  import { onMount } from "svelte";
  import { goto } from "$app/navigation";
  import { page } from "$app/state";
  import { api } from "#lib/api.ts";
  import { connect, live } from "#lib/live.svelte.ts";
  import { me } from "#lib/me.svelte.ts";
  import { resource } from "#lib/resource.svelte.ts";
  import { act, toast } from "#lib/ui.svelte.ts";

  let { children } = $props();

  onMount(() => {
    void me.load();
    const inv = page.url.searchParams.get("invite");
    if (inv && !page.url.pathname.startsWith("/invite/")) {
      void goto(`/invite/${encodeURIComponent(inv)}`, { replaceState: true });
    }
  });

  connect();
  const pending = resource(() => api.tickets({ status: "inbox" }), () => live.tick.tickets);
  const count = $derived(pending.data?.length ?? 0);

  const ALL_NAV = [
    { href: "/", label: "未決箱", icon: "inbox", adminOnly: false },
    { href: "/outbox", label: "既決箱", icon: "outbox", adminOnly: false },
    { href: "/projects", label: "部", icon: "projects", adminOnly: false },
    { href: "/resources", label: "資源", icon: "resources", adminOnly: true },
    { href: "/metrics", label: "指標", icon: "metrics", adminOnly: true },
    { href: "/log", label: "業務日誌", icon: "log", adminOnly: true },
    { href: "/notifications", label: "通知", icon: "bell", adminOnly: false },
  ] as const;
  const NAV = $derived(ALL_NAV.filter((n) => !n.adminOnly || me.isAdmin));
  const TABS = ["/", "/projects", "/notifications"];
  let more = $state(false);

  // プロフィール・ハンコ文字編集モーダル
  let profileOpen = $state(false);
  let editName = $state("");
  let editStamp = $state("");
  let editTitle = $state("");
  let savingProfile = $state(false);

  function openProfile() {
    editName = me.user?.display_name ?? "";
    editStamp = me.user?.stamp_text ?? "社長";
    editTitle = me.user?.role_title ?? "";
    profileOpen = true;
    more = false;
  }

  async function saveProfile() {
    if (!editName.trim() || !editStamp.trim()) return;
    savingProfile = true;
    const ok = await act(
      () => me.update({ display_name: editName.trim(), stamp_text: editStamp.trim(), role_title: editTitle.trim() }),
      "ハンコと名前を更新しました",
    );
    savingProfile = false;
    if (ok) profileOpen = false;
  }

  const active = (href: string) =>
    href === "/" ? page.url.pathname === "/" || page.url.pathname.startsWith("/tickets") : page.url.pathname.startsWith(href);

  // お知らせは数秒で消す
  let shown = $state(false);
  $effect(() => {
    if (toast.n === 0) return;
    shown = true;
    const t = setTimeout(() => (shown = false), toast.kind === "error" ? 6000 : 2500);
    return () => clearTimeout(t);
  });

  $effect(() => {
    document.title = count > 0 ? `(${count}) Ringi` : "Ringi";
  });
</script>

{#snippet icon(name: string)}
  <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    {#if name === "inbox"}<path d="M3 13h5l1.5 2.5h5L16 13h5" /><path d="M5 5h14l2 8v6H3v-6z" />
    {:else if name === "outbox"}<path d="M4 7h16v13H4z" /><path d="M9 12l2 2 4-4" /><path d="M8 3h8v4H8z" />
    {:else if name === "projects"}<path d="M3 21V8l9-5 9 5v13" /><path d="M9 21v-6h6v6" />
    {:else if name === "resources"}<path d="M4 20V10M10 20V4M16 20v-7M22 20H2" />
    {:else if name === "metrics"}<path d="M3 17l6-6 4 4 8-8" /><path d="M15 7h6v6" />
    {:else if name === "log"}<path d="M6 3h9l4 4v14H6z" /><path d="M9 11h7M9 15h7M9 7h3" />
    {:else if name === "bell"}<path d="M6 16V11a6 6 0 0112 0v5l2 2H4z" /><path d="M10 20a2 2 0 004 0" />
    {:else if name === "more"}<circle cx="5" cy="12" r="1.3" /><circle cx="12" cy="12" r="1.3" /><circle cx="19" cy="12" r="1.3" />
    {/if}
  </svg>
{/snippet}

<div class="shell">
  <nav class="side" aria-label="メニュー">
    <a class="brand" href="/">
      <span class="seal">稟</span>
      <span>Ringi</span>
    </a>
    {#each NAV as n (n.href)}
      <a class="nav" class:on={active(n.href)} href={n.href}>
        <span class="cur">{active(n.href) ? "▶" : ""}</span>{@render icon(n.icon)}<span>{n.label}</span>
        {#if n.href === "/" && count > 0}<span class="badge">{count}</span>{/if}
      </a>
    {/each}
    <div class="foot-menu">
      {#if me.user}
        <button class="me-btn" onclick={openProfile} title="ハンコと名前を変更">
          <span class="mini-seal">{me.user.stamp_text}</span>
          <span class="me-name">{me.user.display_name}</span>
        </button>
      {/if}
      <div class="conn small" class:off={!live.connected}>
        <span class="dot"></span>{live.connected ? "接続中" : "再接続中…"}
      </div>
    </div>
  </nav>

  <main>
    {@render children()}
  </main>

  <nav class="tabs" aria-label="タブ">
    {#each NAV.filter((n) => TABS.includes(n.href)) as n (n.href)}
      <a class="tab" class:on={active(n.href)} href={n.href} onclick={() => (more = false)}>
        <span class="ic">{@render icon(n.icon)}{#if n.href === "/" && count > 0}<span class="badge">{count}</span>{/if}</span>
        <span>{n.label}</span>
      </a>
    {/each}
    <button class="tab" class:on={more} onclick={() => (more = !more)} aria-expanded={more}>
      <span class="ic">{@render icon("more")}</span><span>その他</span>
    </button>
  </nav>

  {#if more}
    <button class="scrim" aria-label="閉じる" onclick={() => (more = false)}></button>
    <div class="sheet">
      {#each NAV.filter((n) => !TABS.includes(n.href)) as n (n.href)}
        <a class="nav" class:on={active(n.href)} href={n.href} onclick={() => (more = false)}>
          {@render icon(n.icon)}<span>{n.label}</span>
        </a>
      {/each}
      {#if me.user}
        <button class="me-btn" onclick={openProfile}>
          <span class="mini-seal">{me.user.stamp_text}</span>
          <span>{me.user.display_name}（ハンコ変更）</span>
        </button>
      {/if}
      <div class="conn small" class:off={!live.connected}><span class="dot"></span>{live.connected ? "接続中" : "再接続中…"}</div>
    </div>
  {/if}

  {#if profileOpen}
    <button class="scrim" aria-label="閉じる" onclick={() => (profileOpen = false)}></button>
    <div class="modal window" role="dialog" aria-label="ハンコと名前の設定">
      <h2>ハンコと名前の設定</h2>
      <div class="preview-row">
        <div class="big-seal">{editStamp.trim() || "印"}</div>
        <p class="small muted">決裁机で押印すると、この文字のハンコが稟議書に押されます。</p>
      </div>
      <label class="field">
        <span class="small">表示名</span>
        <input type="text" maxlength="40" bind:value={editName} placeholder="例：花子" />
      </label>
      <label class="field">
        <span class="small">ハンコの文字（1〜4文字）</span>
        <input type="text" maxlength="4" bind:value={editStamp} placeholder="例：花 / 社長" />
      </label>
      <label class="field">
        <span class="small">役職（任意）</span>
        <input type="text" maxlength="20" bind:value={editTitle} placeholder="例：副社長 / ディレクター" />
      </label>
      <div class="row right">
        <button class="ghost" onclick={() => (profileOpen = false)}>閉じる</button>
        <button class="primary" disabled={savingProfile || !editName.trim() || !editStamp.trim()} onclick={saveProfile}>保存</button>
      </div>
    </div>
  {/if}

  {#if shown}
    <div class="toast" class:err={toast.kind === "error"} role="status">{toast.text}</div>
  {/if}
</div>

<style>
  .shell { min-height: 100dvh; }
  main { padding-bottom: calc(72px + env(safe-area-inset-bottom)); }

  /* メニューは紺の窓（ゲームのコマンド窓） */
  .side { display: none; }
  .brand { display: flex; align-items: center; gap: 0.6rem; font-size: 1.2rem; color: var(--menu-ink); padding: 0.3rem 0.4rem 0.9rem; text-decoration: none; letter-spacing: 0.1em; }
  .brand:hover { text-decoration: none; }
  .seal { width: 32px; height: 32px; background: var(--stamp); border: 2px solid var(--menu-ink); color: #fff; display: grid; place-items: center; font-size: 1rem; text-shadow: 1px 1px 0 var(--stamp-dark); }
  .nav { display: flex; align-items: center; gap: 0.5rem; padding: 0.45rem 0.4rem; color: var(--menu-ink); text-decoration: none; }
  .nav:hover { color: var(--menu-hot); text-decoration: none; }
  .nav.on { color: var(--menu-hot); }
  .cur { width: 1em; flex: none; color: var(--menu-hot); animation: nudge 0.8s steps(2) infinite; }
  @keyframes nudge { 50% { translate: 2px 0; } }
  .badge { margin-left: auto; background: var(--stamp); color: #fff; border: 1px solid var(--menu-ink); font-size: 0.72rem; min-width: 20px; height: 20px; padding: 0 5px; display: inline-grid; place-items: center; animation: blink 1s steps(2) infinite; }
  @keyframes blink { 50% { filter: brightness(1.4); } }
  .foot-menu { margin-top: auto; display: flex; flex-direction: column; gap: 0.35rem; }
  .me-btn { display: flex; align-items: center; gap: 0.45rem; background: rgb(255 255 255 / 8%); border: 1px solid rgb(255 255 255 / 25%); color: var(--menu-ink); padding: 0.4rem 0.5rem; min-height: 0; box-shadow: none; text-align: left; }
  .me-btn:hover { background: rgb(255 255 255 / 16%); }
  .mini-seal { width: 26px; height: 26px; border: 2px solid #ff8c80; border-radius: 50%; color: #ff8c80; display: grid; place-items: center; font-size: 0.7rem; flex: none; }
  .me-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 0.85rem; }
  .conn { display: flex; align-items: center; gap: 0.45rem; color: #a9b0d0; padding: 0.4rem; }
  .dot { width: 8px; height: 8px; background: #5cd68a; }
  .conn.off .dot { background: var(--menu-hot); }

  .tabs { position: fixed; inset: auto 0 0 0; display: grid; grid-template-columns: repeat(4, 1fr); background: var(--menu); border-top: 3px solid var(--menu-ink); box-shadow: 0 -3px 0 var(--menu-dark); padding-bottom: env(safe-area-inset-bottom); z-index: 20; }
  .tab { display: flex; flex-direction: column; align-items: center; gap: 2px; padding: 8px 0 6px; font-size: 0.72rem; color: #c9cee6; background: none; border: 0; border-radius: 0; box-shadow: none; min-height: 56px; text-decoration: none; }
  .tab:hover:not(:disabled) { background: none; text-decoration: none; }
  .tab:active:not(:disabled) { translate: none; box-shadow: none; }
  .tab.on { color: var(--menu-hot); }
  .ic { position: relative; display: inline-flex; }
  .ic .badge { position: absolute; top: -6px; right: -14px; }

  .scrim { position: fixed; inset: 0; background: rgb(0 0 0 / 45%); border: 0; border-radius: 0; box-shadow: none; z-index: 25; }
  .sheet { position: fixed; left: 12px; right: 12px; bottom: calc(72px + env(safe-area-inset-bottom)); padding: 8px; z-index: 30; display: flex; flex-direction: column; gap: 0.3rem; background: var(--menu); border: 3px solid var(--menu-ink); outline: 3px solid var(--menu-dark); }

  .modal { position: fixed; left: 50%; top: 50%; transform: translate(-50%, -50%); width: min(380px, calc(100vw - 24px)); z-index: 35; display: flex; flex-direction: column; gap: 0.7rem; padding: 16px; }
  .preview-row { display: flex; align-items: center; gap: 0.9rem; }
  .big-seal { width: 52px; height: 52px; flex: none; border: 3px solid var(--stamp); border-radius: 50%; color: var(--stamp); display: grid; place-items: center; font-weight: 700; font-size: 1rem; rotate: -8deg; }
  .field { display: flex; flex-direction: column; gap: 0.25rem; }
  .right { justify-content: flex-end; }

  .toast { position: fixed; left: 50%; transform: translateX(-50%); bottom: calc(80px + env(safe-area-inset-bottom)); background: var(--menu); color: var(--menu-ink); padding: 0.5rem 1rem; border: 2px solid var(--menu-ink); outline: 2px solid var(--menu-dark); z-index: 40; max-width: calc(100vw - 32px); }
  .toast.err { background: var(--tone-bad); }

  @media (min-width: 720px) {
    .shell { display: grid; grid-template-columns: 190px 1fr; }
    .side { display: flex; flex-direction: column; gap: 0; position: sticky; top: 0; height: calc(100dvh - 20px); margin: 10px 0 10px 10px; padding: 12px 10px; background: var(--menu); border: 3px solid var(--menu-ink); outline: 3px solid var(--menu-dark); }
    main { padding-bottom: 0; min-width: 0; }
    .tabs, .sheet { display: none; }
    .toast { bottom: 24px; }
  }
</style>
