<script lang="ts">
  // 稟議書を1枚だけ机に出す（既決箱や通知から開く）
  import { goto } from "$app/navigation";
  import { page } from "$app/state";
  import { api } from "#lib/api.ts";
  import { live } from "#lib/live.svelte.ts";
  import { resource } from "#lib/resource.svelte.ts";
  import Desk from "#lib/desk/Desk.svelte";

  const projects = resource(() => api.projects(), () => live.tick.projects);
  const pending = resource(() => api.tickets({ status: "pending" }), () => live.tick.tickets);
  const done = resource(() => api.tickets({ status: "decided" }), () => live.tick.tickets);
  const nameOf = (p: string) => projects.data?.find((x) => x.id === p)?.display_name ?? p;
  const id = $derived(page.params.id ?? "");
</script>

<div class="room">
  <Desk
    {id}
    inbox={pending.data?.length ?? 0}
    outbox={done.data?.length ?? 0}
    projectName={nameOf}
    onTray={(w) => goto(w === "in" ? "/" : "/outbox")}
  />
</div>

<style>
  .room { height: calc(100dvh - 64px - env(safe-area-inset-bottom)); padding: 8px; display: flex; align-items: center; justify-content: center; }
  @media (min-width: 720px) { .room { height: 100dvh; padding: 16px; } }
</style>
