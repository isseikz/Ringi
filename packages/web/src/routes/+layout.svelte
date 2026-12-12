<script lang="ts">
  import "@fontsource/dotgothic16/400.css";
  import "../app.css";
  import { page } from "$app/state";
  import { api } from "#lib/api.ts";
  import { connect, live } from "#lib/live.svelte.ts";
  import { resource } from "#lib/resource.svelte.ts";
  import { toast } from "#lib/ui.svelte.ts";

  let { children } = $props();

  connect();
  const pending = resource(() => api.tickets({ status: "pending" }), () => live.tick.tickets);
  const count = $derived(pending.data?.length ?? 0);

  const NAV = [
    { href: "/", label: "未決箱", icon: "inbox" },
    { href: "/outbox", label: "既決箱", icon: "outbox" },
    { href: "/projects", label: "部", icon: "projects" },
    { href: "/resources", label: "資源", icon: "resources" },
    { href: "/metrics", label: "指標", icon: "metrics" },
    { href: "/log", label: "業務日誌", icon: "log" },
    { href: "/notifications", label: "通知", icon: "bell" },
  ] as const;
  const TABS = ["/", "/projects", "/notifications"];
  let more = $state(false);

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
    <div class="conn small" class:off={!live.connected}>
      <span class="dot"></span>{live.connected ? "接続中" : "再接続中…"}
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
      <div class="conn small" class:off={!live.connected}><span class="dot"></span>{live.connected ? "接続中" : "再接続中…"}</div>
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
  .conn { display: flex; align-items: center; gap: 0.45rem; color: #a9b0d0; padding: 0.6rem 0.4rem; margin-top: auto; }
  .dot { width: 8px; height: 8px; background: #5cd68a; }
  .conn.off .dot { background: var(--menu-hot); }

  .tabs { position: fixed; inset: auto 0 0 0; display: grid; grid-template-columns: repeat(4, 1fr); background: var(--menu); border-top: 3px solid var(--menu-ink); box-shadow: 0 -3px 0 var(--menu-dark); padding-bottom: env(safe-area-inset-bottom); z-index: 20; }
  .tab { display: flex; flex-direction: column; align-items: center; gap: 2px; padding: 8px 0 6px; font-size: 0.72rem; color: #c9cee6; background: none; border: 0; border-radius: 0; box-shadow: none; min-height: 56px; text-decoration: none; }
  .tab:hover:not(:disabled) { background: none; text-decoration: none; }
  .tab:active:not(:disabled) { translate: none; box-shadow: none; }
  .tab.on { color: var(--menu-hot); }
  .ic { position: relative; display: inline-flex; }
  .ic .badge { position: absolute; top: -6px; right: -14px; }

  .scrim { position: fixed; inset: 0; background: rgb(0 0 0 / 40%); border: 0; border-radius: 0; box-shadow: none; z-index: 25; }
  .sheet { position: fixed; left: 12px; right: 12px; bottom: calc(72px + env(safe-area-inset-bottom)); padding: 8px; z-index: 30; display: flex; flex-direction: column; background: var(--menu); border: 3px solid var(--menu-ink); outline: 3px solid var(--menu-dark); }

  .toast { position: fixed; left: 50%; transform: translateX(-50%); bottom: calc(80px + env(safe-area-inset-bottom)); background: var(--menu); color: var(--menu-ink); padding: 0.5rem 1rem; border: 2px solid var(--menu-ink); outline: 2px solid var(--menu-dark); z-index: 40; max-width: calc(100vw - 32px); }
  .toast.err { background: var(--tone-bad); }

  @media (min-width: 720px) {
    .shell { display: grid; grid-template-columns: 190px 1fr; }
    .side { display: flex; flex-direction: column; gap: 0; position: sticky; top: 0; height: calc(100dvh - 20px); margin: 10px 0 10px 10px; padding: 12px 10px; background: var(--menu); border: 3px solid var(--menu-ink); outline: 3px solid var(--menu-dark); }
    main { padding-bottom: 0; min-width: 0; }
    .tabs, .sheet, .scrim { display: none; }
    .toast { bottom: 24px; }
  }
</style>
