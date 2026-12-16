<script lang="ts">
  // 決裁机。絵は DeskScene（three）、文字は論理ドットの位置に重ねた DOM。
  // 押印：ハンコを持つ → 朱肉に触れる → 書類の「社長決裁」枠を押す。会話窓のボタンでも同じことができる
  import { goto } from "$app/navigation";
  import { onMount } from "svelte";
  import { api } from "../api.ts";
  import type { Ticket } from "../api.ts";
  import { live } from "../live.svelte.ts";
  import { me } from "../me.svelte.ts";
  import { resource } from "../resource.svelte.ts";
  import { act, clock, when } from "../ui.svelte.ts";
  import { CONFIDENCE, IMPACT } from "../labels.ts";
  import { DeskScene, type Hold } from "./scene.ts";
  import type { Mood } from "./art.ts";
  import { H, L, W, at } from "./layout.ts";
  import { markSeen, seenAt } from "./seen.ts";

  let {
    id, inbox, outbox, projectName = (p: string) => p, onTray,
  }: {
    id: string | undefined;
    inbox: number;
    outbox: number;
    projectName?: (p: string) => string;
    onTray: (which: "in" | "out") => void;
  } = $props();

  const t = resource(() => (id ? api.ticket(id) : Promise.resolve(undefined)), () => [id, live.tick.tickets]);
  const notes = resource(() => api.notifications(), () => live.tick.notifications);

  let stage: HTMLDivElement;
  let canvas: HTMLCanvasElement;
  let topCanvas: HTMLCanvasElement;
  let scene: DeskScene | undefined;
  let s = $state(2);

  let tab = $state<"basic" | "options" | "reason">("basic");
  let choice = $state("");
  let global = $state(false);
  let note = $state("");
  let hold = $state<Hold>("none");
  let mode = $state<"view" | "sendback" | "busy">("view");
  let after = $state<"" | "approved" | "sent_back">("");
  let line = $state("");
  let seen = $state(seenAt());
  let lightbox = $state<{ url: string; caption?: string } | null>(null);

  const tk = $derived(t.data as Ticket | undefined);
  const stamps = $derived(tk?.stamps ?? []);
  const approvers = $derived(tk?.approvers ?? []);
  const requiredApprovers = $derived(tk?.meta.required_approvers ?? 1);
  const isJoint = $derived(requiredApprovers > 1);
  const isSigning = $derived(tk?.meta.status === "signing");
  const isPending = $derived(tk?.meta.status === "pending");
  const myStamp = $derived(stamps.find((x) => x.user_id === me.user?.id));
  const lockedOption = $derived(isSigning ? stamps[0]?.option_id : undefined);
  const canStamp = $derived(isPending || (isSigning && !myStamp));
  const canPickOption = $derived(isPending);
  const recommended = $derived(tk?.body.recommendation.option_id);
  const activeOptionId = $derived(
    isPending ? choice : isSigning ? (lockedOption ?? choice) : tk?.decision?.option_id,
  );
  const chosen = $derived(tk?.body.options.find((o) => o.id === activeOptionId));
  const ringing = $derived((notes.data ?? []).some((n) => n.created_at > seen));
  const myStampText = $derived(me.user?.stamp_text || "決裁");
  const myBoxCaption = $derived(me.user?.role_title || (isJoint ? (me.user?.display_name || "決裁") : "社長決裁"));

  // 書類が変わったら推奨案（回覧中なら1人目の案）を選び直す
  let loadedFor = "";
  $effect(() => {
    const d = tk;
    if (!d) return;
    if (d.meta.status === "signing" && d.stamps?.[0]?.option_id) {
      choice = d.stamps[0].option_id;
    }
    if (d.meta.id === loadedFor) return;
    loadedFor = d.meta.id;
    choice = d.stamps?.[0]?.option_id ?? d.body.recommendation.option_id;
    global = false;
    note = "";
    tab = "basic";
    mode = "view";
    after = "";
    line = "";
    setHold("none");
  });

  const mood = $derived<Mood | "none">(
    after === "approved" ? "happy" : after === "sent_back" ? "sad" : !tk ? (id ? "none" : "calm") : !(isPending || isSigning) ? "calm" : tk.meta.blocking === "all" ? "plead" : "calm",
  );
  const bubble = $derived(
    after === "approved" ? "ははーっ！" : after === "sent_back" ? "や、やり直します…" :
    !id ? "本日の決裁は以上です" : !tk ? "" : !(isPending || isSigning) ? "決裁、承りました" :
    isSigning ? `連名押印 ${stamps.length}/${requiredApprovers}` :
    tk.meta.blocking === "all" ? "殿、ご決断を…！" : "お手すきの際に…",
  );
  const message = $derived(
    line || (
      t.error && !tk ? t.error :
      !id ? "未決の稟議はありません。部長たちは仕事に励んでおります。" :
      !tk ? "書類を取り寄せています…" :
      mode === "busy" ? "回覧中…" :
      mode === "sendback" ? "差戻の理由を書いてください。部長はこれを読んでやり直します。" :
      isSigning && myStamp ? `あなたは${lockedOption}案に押印済みです。他のメンバーの押印を待っています（取り消して選び直せます）。` :
      isSigning ? `${stamps[0]?.display_name ?? "先任者"}さんが${lockedOption}案に押印済みです。賛成ならハンコを押してください（差戻も可）。` :
      !isPending ? (tk.decision?.verdict === "send_back" ? "差し戻し済みです。" : "決裁済みです。") +
        (tk.meta.status === "decided" ? "部長への伝達待ちなので、まだ取り消せます。" : "部長に伝達済みです。") :
      hold === "dry" ? "朱肉に触れてください。（Esc で戻す）" :
      hold === "inked" ? `書類の「${myBoxCaption}」枠にハンコを押してください。` :
      `朱肉に触れてから、書類の「${myBoxCaption}」枠にハンコを押してください。`
    ),
  );

  // 会話窓の文字は1字ずつ出す（押すと全部出る）
  let typed = $state(0);
  $effect(() => {
    message;
    typed = 0;
    const iv = setInterval(() => {
      typed++;
      if (typed >= message.length) clearInterval(iv);
    }, 28);
    return () => clearInterval(iv);
  });

  function setHold(h: Hold) {
    hold = h;
    scene?.hold(h);
  }

  $effect(() => {
    const o = { inbox, outbox, ringing, mood };
    scene?.update(o);
  });

  onMount(() => {
    scene = new DeskScene(canvas, topCanvas);
    scene.update({ inbox, outbox, ringing, mood });
    const ro = new ResizeObserver(() => {
      const box = stage.parentElement!.getBoundingClientRect();
      const k = Math.min(box.width / W, box.height / H);
      s = k >= 2 ? Math.floor(k * 2) / 2 : Math.max(1, k);
    });
    ro.observe(stage.parentElement!);
    return () => {
      ro.disconnect();
      scene?.dispose();
      scene = undefined;
    };
  });

  const logical = (e: PointerEvent | MouseEvent) => {
    const r = stage.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * W, y: ((e.clientY - r.top) / r.height) * H };
  };

  function onMove(e: PointerEvent) {
    const p = logical(e);
    scene?.point(p.x, p.y);
  }

  function onCanvas(e: MouseEvent) {
    const p = logical(e);
    const hit = scene?.hitAt(p.x, p.y);
    line = "";
    switch (hit) {
      case "trayIn": return onTray("in");
      case "trayOut": return onTray("out");
      case "phone":
        markSeen();
        seen = seenAt();
        return goto("/notifications");
      case "tea":
        line = "ずずっ……（一服した）";
        return;
      case "pm":
        line = tk ? `${projectName(tk.meta.project_id)}の部長です。${canStamp ? "ご判断をお待ちしております。" : ""}` : "";
        return;
    }
    if (!canStamp || mode !== "view") return;
    if (hit === "hanko") return setHold(hold === "none" ? "dry" : "none");
    if (hit === "pad" && hold !== "none") return setHold("inked");
    if (hit === "pad") {
      line = "先にハンコを手に取ってください。";
      return;
    }
    if (hit === "pen") {
      setHold("none");
      mode = "sendback";
      return;
    }
    if (hold !== "none") setHold("none");
  }

  function onBox() {
    if (!canStamp || mode !== "view") return;
    if (hold === "none") {
      line = "ハンコを手に取って、朱肉に触れてください。";
      return;
    }
    if (hold === "dry") {
      line = "朱肉がついていません！";
      return;
    }
    approve();
  }

  async function approve() {
    if (!tk || !choice) return;
    const ticketId = tk.meta.id;
    if (hold !== "inked") setHold("inked");
    mode = "busy";
    line = "";
    await scene?.stamp();
    hold = "none";
    after = "approved";
    const ok = await act(
      () => api.decide(ticketId, { verdict: "approve", option_id: activeOptionId ?? choice, scope: global ? "global" : "project" }),
      isJoint && stamps.length + 1 < requiredApprovers
        ? `${ticketId} に押印しました（回覧中 ${stamps.length + 1}/${requiredApprovers}）`
        : `${ticketId} を決裁しました`,
    );
    if (!ok) after = "";
    mode = "view";
    await t.reload();
  }

  async function sendBack() {
    if (!tk || !note.trim()) return;
    const ticketId = tk.meta.id;
    mode = "busy";
    scene?.scribble();
    after = "sent_back";
    const ok = await act(
      () => api.decide(ticketId, { verdict: "send_back", note: note.trim(), scope: global ? "global" : "project" }),
      `${ticketId} を差し戻しました`,
    );
    if (!ok) after = "";
    mode = "view";
    await t.reload();
  }

  async function revoke() {
    if (!tk) return;
    mode = "busy";
    await act(() => api.revoke(tk.meta.id), `${tk.meta.id} の決裁を取り消しました`);
    after = "";
    loadedFor = "";
    mode = "view";
    await t.reload();
  }
</script>

<svelte:window onkeydown={(e) => {
  if (e.key === "Escape" && hold !== "none") setHold("none");
}} />

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="stage" bind:this={stage} style="--s:{s}" class:holding={hold !== "none"} onpointermove={onMove}>
  <canvas bind:this={canvas} onclick={onCanvas} aria-hidden="true"></canvas>

  <div class="ov title" style={at(L.title)}>稟議決裁</div>
  <button class="ov count" style={at({ x: L.trayIn.x, y: 34, w: L.trayIn.w, h: 10 })} onclick={() => onTray("in")}>未決：{inbox}</button>
  <button class="ov count" style={at({ x: L.trayOut.x, y: 34, w: L.trayOut.w, h: 10 })} onclick={() => onTray("out")}>既決</button>

  <div class="ov paper" style={at(L.paper)}>
    {#if tk}
      {@const m = tk.meta}
      {@const b = tk.body}
      <div class="tabs" role="tablist">
        <button role="tab" aria-selected={tab === "basic"} class:on={tab === "basic"} onclick={() => (tab = "basic")}>基本</button>
        <button role="tab" aria-selected={tab === "options"} class:on={tab === "options"} onclick={() => (tab = "options")}>選択肢</button>
        <button role="tab" aria-selected={tab === "reason"} class:on={tab === "reason"} onclick={() => (tab = "reason")}>根拠</button>
      </div>
      <div class="sheet">
        <div class="rule">－－－－ 稟議書 －－－－</div>
        {#if tab === "basic"}
          <dl>
            <dt>案件</dt><dd>{m.id}　{b.question}</dd>
            <dt>起案</dt><dd>{projectName(m.project_id)}　{when(m.created_at)}</dd>
          </dl>
          <div class="tags">
            {#if m.blocking === "all"}<span class="tag red">全面停止中</span>{:else}<span class="tag">一部待ち</span>{/if}
            {#if isJoint}<span class="tag red">連名押印 {stamps.length}/{requiredApprovers}</span>{/if}
            <span class="tag">影響 {IMPACT[m.impact]}</span>
            <span class="tag">確度 {CONFIDENCE[m.confidence]}</span>
            <span class="tag" class:red={!m.reversible}>{m.reversible ? "やり直し可" : "やり直し不可"}</span>
            {#if m.deadline}<span class="tag red">期限 {clock(m.deadline)}</span>{/if}
          </div>
          <div class="h">■目的と背景</div>
          <p class="pre">{b.context}</p>
          {#if b.attachments?.length}
            <div class="h">■添付資料・プレビュー</div>
            <div class="atts">
              {#each b.attachments as att, idx (idx)}
                {#if att.kind === "image"}
                  <button class="att-img" onclick={() => (lightbox = { url: att.url, caption: att.caption })}>
                    <img src={att.url} alt={att.caption ?? "添付画像"} loading="lazy" />
                    {#if att.caption}<span class="att-cap">{att.caption}</span>{/if}
                  </button>
                {:else}
                  <a class="att-link" href={att.url} target="_blank" rel="noopener noreferrer">
                    🔗 {att.caption ?? att.url}
                  </a>
                {/if}
              {/each}
            </div>
          {/if}
          {#if isJoint && (approvers.length > 0 || stamps.length > 0)}
            <div class="h">■連名押印欄（{stamps.length}/{requiredApprovers}）</div>
            <div class="stamp-strip">
              {#each approvers as ap (ap.user_id)}
                {@const st = stamps.find((x) => x.user_id === ap.user_id)}
                <div class="slot" class:done={!!st}>
                  <span class="slot-name">{ap.display_name}</span>
                  <div class="slot-box">
                    {#if st}
                      <span class="mini-inkan">{st.stamp_text}</span>
                    {:else}
                      <span class="slot-wait">未</span>
                    {/if}
                  </div>
                </div>
              {/each}
            </div>
          {/if}
        {:else if tab === "options"}
          {#if isSigning}
            <p class="sub lock-note">※ {stamps[0]?.display_name ?? "先任者"}さんが {lockedOption} 案に押印済みのため、案は固定されています。</p>
          {/if}
          {#each b.options as o (o.id)}
            <button class="opt" class:picked={chosen?.id === o.id} disabled={!canPickOption} onclick={() => (choice = o.id)}>
              <span class="cur">{chosen?.id === o.id ? "▶" : "　"}</span>
              <span class="body">
                <strong>{o.id}. {o.label}</strong>{#if o.id === recommended}<span class="tag red">推奨</span>{/if}
                {#each o.pros as x}<span class="pro">＋{x}</span>{/each}
                {#each o.cons as x}<span class="con">－{x}</span>{/each}
                {#if o.cost}<span class="sub">費用：{o.cost}</span>{/if}
                {#if o.risk}<span class="sub">リスク：{o.risk}</span>{/if}
              </span>
            </button>
          {/each}
          {#if canStamp}
            <label class="glob"><input type="checkbox" bind:checked={global} />全体に適用（他部の前例集にも載せる）</label>
          {/if}
        {:else}
          <div class="h">■推奨の根拠（{recommended}）</div>
          <p class="pre">{b.recommendation.rationale}</p>
          <div class="h">■確認した前例</div>
          {#if b.precedents_checked.length}
            <p>{b.precedents_checked.join("、")}</p>
          {:else}
            <p class="pre">なし：{b.no_precedent_reason}</p>
          {/if}
        {/if}
      </div>
      <div class="foot">
        <span class="small">決裁案</span>
        <span class="pick">{chosen ? `${chosen.id}. ${chosen.label}` : tk.decision?.verdict === "send_back" ? "差戻" : "—"}</span>
      </div>
    {:else}
      <div class="blank">{id ? "……" : "未決の稟議はありません"}</div>
    {/if}
  </div>

  <button class="ov box" style={at(L.box)} onclick={onBox} disabled={!canStamp} aria-label="{myBoxCaption}の枠に押印する">
    <span class="cap">{myBoxCaption}</span>
    {#if (tk && !canStamp && (tk.decision || myStamp)) || after}
      {@const back = after === "sent_back" || (!after && tk?.decision?.verdict === "send_back")}
      {@const sealLabel = back ? "差戻" : (myStamp?.stamp_text ?? myStampText)}
      <span class="seal" class:back>{sealLabel}</span>
    {/if}
  </button>
  <canvas class="top" bind:this={topCanvas} aria-hidden="true"></canvas>

  <span class="ov label" style={at({ x: L.stand.x - 2, y: 312, w: 26, h: 9 })}>承認</span>
  <span class="ov label" style={at({ x: L.pad.x, y: 312, w: L.pad.w, h: 9 })}>朱肉</span>
  <span class="ov label" style={at({ x: L.pen.x, y: 312, w: L.pen.w, h: 9 })}>差戻</span>

  {#if bubble && mood !== "none"}
    <div class="ov bubble" style={at(L.bubble)}>{bubble}</div>
  {/if}
  {#if tk}
    <div class="ov nametag" style={at(L.nameTag)}>{projectName(tk.meta.project_id)} 部長</div>
  {/if}

  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <div class="ov dialog" style={at(L.dialog)} onclick={() => (typed = message.length)}>
    {#if mode === "sendback"}
      <textarea rows="2" placeholder="差戻の理由（必須）" bind:value={note}></textarea>
      <div class="menu">
        <button disabled={!note.trim()} onclick={sendBack}>▶ 差し戻す</button>
        <button onclick={() => (mode = "view")}>▶ やめる</button>
      </div>
    {:else}
      <p class="msg" aria-live="polite">{message.slice(0, typed)}{#if typed >= message.length}<span class="next">▼</span>{/if}</p>
      {#if tk && mode === "view"}
        <div class="menu">
          {#if canStamp}
            <button onclick={approve} disabled={!activeOptionId}>▶ {activeOptionId}案{isSigning ? "に賛成印" : "で押印"}</button>
            <button onclick={() => { setHold("none"); mode = "sendback"; }}>▶ 差し戻す</button>
          {:else if isSigning && (myStamp || me.isAdmin)}
            <button onclick={revoke}>▶ 押印を取り消す</button>
          {:else if tk.meta.status === "decided"}
            <button onclick={revoke}>▶ 取り消す</button>
          {/if}
        </div>
      {/if}
    {/if}
  </div>
</div>

{#if lightbox}
  <button class="lb-scrim" aria-label="閉じる" onclick={() => (lightbox = null)}>
    <div class="lb-box">
      <img src={lightbox.url} alt={lightbox.caption ?? "添付画像"} />
      {#if lightbox.caption}<p class="lb-cap">{lightbox.caption}</p>{/if}
    </div>
  </button>
{/if}

<style>
  .stage {
    position: relative; width: calc(var(--s) * 216px); height: calc(var(--s) * 416px); margin: 0 auto;
    font-size: max(11px, calc(var(--s) * 5.4px)); line-height: 1.45; user-select: none; touch-action: manipulation;
  }
  .stage.holding, .stage.holding * { cursor: none; }
  canvas.top { pointer-events: none; z-index: 3; }
  canvas { position: absolute; inset: 0; width: 100%; height: 100%; image-rendering: pixelated; display: block; }
  .ov { position: absolute; margin: 0; padding: 0; min-height: 0; border-radius: 0; }
  .title { display: grid; place-items: center; color: #fff; font-size: 1.5em; letter-spacing: 0.15em; text-shadow: 2px 2px 0 #5a120c; pointer-events: none; }
  .count { background: #fbf5e1; color: #2a1c14; border: 2px solid #2a1c14; font-size: 0.85em; line-height: 1; box-shadow: none; }

  .paper { background: #fbf5e1; color: #2a1c14; display: flex; flex-direction: column; overflow: hidden; box-shadow: inset 0 0 0 1px #cdbf98; }
  .tabs { display: flex; gap: 2px; padding: 3px 4px 0; background: #e6dcbd; }
  .tabs button { flex: 1; min-height: 0; padding: 0.15em 0; font-size: 0.85em; background: #d8cba6; color: #5a4a35; border: 1px solid #a8987a; border-bottom: 0; border-radius: 4px 4px 0 0; box-shadow: none; }
  .tabs button.on { background: #fbf5e1; color: #2a1c14; font-weight: 700; position: relative; top: 1px; }
  .sheet { flex: 1; overflow: auto; padding: 0.4em 0.7em 0.6em; user-select: text; }
  .rule { text-align: center; letter-spacing: 0.05em; margin-bottom: 0.3em; }
  dl { display: grid; grid-template-columns: auto 1fr; gap: 0.1em 0.6em; margin: 0 0 0.4em; }
  dt { color: #7a6a52; }
  dd { margin: 0; overflow-wrap: anywhere; }
  .h { margin: 0.5em 0 0.15em; font-weight: 700; }
  .pre { white-space: pre-wrap; overflow-wrap: anywhere; }
  .tags { display: flex; flex-wrap: wrap; gap: 0.25em; }
  .tag { display: inline-block; border: 1px solid #7a6a52; color: #5a4a35; padding: 0 0.3em; font-size: 0.85em; line-height: 1.4; margin-left: 0.3em; }
  .tags .tag { margin-left: 0; }
  .tag.red { border-color: #c4372b; color: #c4372b; }
  .opt { display: flex; width: 100%; text-align: left; align-items: flex-start; gap: 0.2em; background: transparent; border: 1px dashed transparent; color: inherit; padding: 0.25em; min-height: 0; box-shadow: none; white-space: normal; font-size: 1em; }
  .opt:disabled { opacity: 1; }
  .opt.picked { border-color: #c4372b; background: #fff3d6; }
  .opt .cur { color: #c4372b; flex: none; }
  .opt .body { display: flex; flex-direction: column; min-width: 0; overflow-wrap: anywhere; }
  .pro { color: #2f6e48; } .con { color: #a3332a; } .sub { color: #7a6a52; font-size: 0.9em; }
  .glob { display: flex; gap: 0.3em; align-items: center; margin-top: 0.4em; font-size: 0.9em; }
  .glob input { width: auto; }
  .foot { display: flex; align-items: center; gap: 0.5em; padding: 0.3em 0.7em; border-top: 1px dashed #cdbf98; height: calc(var(--s) * 44px); padding-right: calc(var(--s) * 46px); }
  .foot .pick { font-weight: 700; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .small { font-size: 0.85em; color: #7a6a52; }
  .blank { flex: 1; display: grid; place-items: center; color: #7a6a52; }

  .box { background: #fbf5e1; border: 1px solid #2a1c14; display: block; box-shadow: none; padding: 0; }
  .box:disabled { opacity: 1; cursor: default; }
  .box:hover:not(:disabled) { background: #fff3d6; }
  .box .cap { position: absolute; top: 0; left: 0; right: 0; font-size: 0.7em; border-bottom: 1px solid #2a1c14; line-height: 1.5; color: #2a1c14; text-align: center; }
  .seal {
    position: absolute; left: 50%; top: 58%; width: 68%; aspect-ratio: 1; translate: -50% -50%; rotate: -10deg;
    border: calc(var(--s) * 1.5px) solid #c4372b; border-radius: 50%; color: #c4372b; display: grid; place-items: center;
    font-size: 0.95em; font-weight: 700; animation: press 0.25s steps(3);
  }
  .seal.back { border-color: #2c3554; color: #2c3554; border-radius: 2px; }
  @keyframes press { from { scale: 1.4; opacity: 0; } to { scale: 1; opacity: 1; } }

  .label { color: #fff; text-align: center; font-size: 0.8em; line-height: 1.1; text-shadow: 1px 1px 0 #2a1c14, -1px 1px 0 #2a1c14, 1px -1px 0 #2a1c14, -1px -1px 0 #2a1c14; pointer-events: none; }
  .bubble {
    display: grid; place-items: center; background: #fff; color: #2a1c14; border: 2px solid #2a1c14; border-radius: calc(var(--s) * 6px);
    font-size: 0.9em; white-space: nowrap; pointer-events: none; animation: pop 0.2s steps(2);
  }
  .bubble::after { content: ""; position: absolute; right: -8px; top: 30%; border: 5px solid transparent; border-left: 7px solid #2a1c14; }
  @keyframes pop { from { scale: 0.6; } to { scale: 1; } }
  .nametag { background: #2c3554; color: #fff; border: 2px solid #fff; outline: 2px solid #1e2540; display: grid; place-items: center; font-size: 0.85em; line-height: 1; white-space: nowrap; overflow: hidden; z-index: 2; }
  .dialog {
    background: #1e2a5c; color: #fff; border: 2px solid #fff; outline: 2px solid #121a3a; padding: 0.35em 0.6em;
    display: flex; flex-direction: column; justify-content: space-between; gap: 0.2em; z-index: 1;
  }
  .msg { font-size: 1em; overflow-wrap: anywhere; overflow: hidden; }
  .next { margin-left: 0.3em; animation: blink 0.8s steps(2) infinite; }
  @keyframes blink { 50% { opacity: 0; } }
  .menu { display: flex; gap: 0.6em; justify-content: flex-end; }
  .menu button { background: transparent; color: #ffe27a; border: 0; padding: 0; min-height: 0; font-size: 0.95em; box-shadow: none; }
  .menu button:hover:not(:disabled) { background: transparent; color: #fff; }
  .menu button:disabled { color: #8890b0; }
  .dialog textarea { background: #fbf5e1; color: #2a1c14; border: 1px solid #fff; border-radius: 0; padding: 0.2em 0.4em; font-size: 0.95em; resize: none; flex: 1; }
  .atts { display: flex; flex-wrap: wrap; gap: 0.4em; margin-top: 0.25em; }
  .att-img { display: flex; flex-direction: column; align-items: center; gap: 2px; padding: 3px; background: #fff; border: 1px solid #a8987a; min-height: 0; box-shadow: none; max-width: 48%; }
  .att-img img { max-width: 100%; max-height: 76px; object-fit: contain; display: block; }
  .att-cap { font-size: 0.75em; color: #5a4a35; overflow-wrap: anywhere; }
  .att-link { display: inline-flex; align-items: center; gap: 0.25em; padding: 0.2em 0.5em; background: #1e2a5c; color: #ffe27a; border: 1px solid #2a1c14; font-size: 0.85em; text-decoration: none; }
  .att-link:hover { color: #fff; }
  .stamp-strip { display: flex; flex-wrap: wrap; gap: 0.35em; margin-top: 0.25em; }
  .slot { border: 1px solid #2a1c14; background: #fff; min-width: 42px; text-align: center; }
  .slot-name { display: block; font-size: 0.7em; border-bottom: 1px solid #2a1c14; padding: 0 3px; background: #f2e8cc; color: #2a1c14; white-space: nowrap; }
  .slot-box { height: 28px; display: grid; place-items: center; }
  .mini-inkan { width: 22px; height: 22px; border: 1.5px solid #c4372b; border-radius: 50%; color: #c4372b; font-size: 0.65em; font-weight: 700; display: grid; place-items: center; rotate: -8deg; line-height: 1; }
  .slot-wait { font-size: 0.7em; color: #a8987a; }
  .lock-note { margin-bottom: 0.3em; color: #a3332a; }
  .lb-scrim { position: fixed; inset: 0; background: rgb(0 0 0 / 78%); z-index: 60; border: 0; border-radius: 0; box-shadow: none; display: grid; place-items: center; padding: 16px; }
  .lb-box { max-width: 92vw; max-height: 88dvh; display: flex; flex-direction: column; align-items: center; gap: 8px; }
  .lb-box img { max-width: 100%; max-height: 80dvh; border: 3px solid #fbf5e1; background: #111; }
  .lb-cap { color: #fbf5e1; font-size: 0.95rem; }
</style>
