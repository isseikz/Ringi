// 決裁机の場面（three）。論理解像度 W×H で描き、canvas を CSS で拡大して粗いドットに見せる。
// 文字は上に重ねる DOM が受け持ち、ここは絵と動きだけ。持ったハンコと飛び散る粒は DOM より上の canvas に描く
import {
  Mesh, MeshBasicMaterial, OrthographicCamera, PlaneGeometry, Scene, WebGLRenderer, type Texture,
} from "three";
import * as art from "./art.ts";
import type { Mood } from "./art.ts";
import { H, L, W, WALL, inside, type Rect } from "./layout.ts";

export type Hit = "trayIn" | "trayOut" | "hanko" | "pad" | "pen" | "phone" | "tea" | "pm";
export type Hold = "none" | "dry" | "inked";

type Sprite = Mesh<PlaneGeometry, MeshBasicMaterial>;
type Particle = { s: Sprite; vx: number; vy: number; life: number; max: number };

const HITS: Hit[] = ["trayIn", "trayOut", "hanko", "pad", "pen", "phone", "tea", "pm"];

export class DeskScene {
  private renderer: WebGLRenderer;
  private topRenderer: WebGLRenderer;
  private scene = new Scene();
  private top = new Scene();
  private camera = new OrthographicCamera(0, W, 0, -H, -100, 100);
  private s: Record<string, Sprite> = {};
  private tex = new Map<string, Texture>();
  private parts: Particle[] = [];
  private raf = 0;
  private last = 0;
  private t = 0;
  private shake = 0;
  private stamping = false;
  private held: Hold = "none";
  private pos = { x: L.hanko.x, y: L.hanko.y };
  private mood: Mood | "none" = "none";
  private ringing = false;
  private counts = { in: -1, out: -1 };

  constructor(canvas: HTMLCanvasElement, topCanvas: HTMLCanvasElement) {
    this.renderer = new WebGLRenderer({ canvas, antialias: false, alpha: false });
    this.renderer.setPixelRatio(1);
    this.renderer.setSize(W, H, false);
    this.topRenderer = new WebGLRenderer({ canvas: topCanvas, antialias: false, alpha: true, premultipliedAlpha: false });
    this.topRenderer.setPixelRatio(1);
    this.topRenderer.setSize(W, H, false);
    this.topRenderer.setClearColor(0x000000, 0);
    this.camera.position.z = 50;

    this.add("room", { x: 0, y: 0, w: W, h: H }, art.room(W, H, WALL), 0);
    this.add("plate", L.title, art.plate(L.title.w, L.title.h), 1);
    this.add("trayIn", L.trayIn, art.tray(L.trayIn.w, L.trayIn.h, 0), 1);
    this.add("trayOut", L.trayOut, art.tray(L.trayOut.w, L.trayOut.h, 0), 1);
    this.add("binder", { x: L.binder.x, y: L.binder.y, w: L.binder.w, h: L.binder.h }, art.binder(L.binder.w, L.binder.h), 1);
    this.add("stand", L.stand, art.hankoStand(), 2);
    this.add("pad", L.pad, art.inkpad(), 2);
    this.add("pen", L.pen, art.penTray(), 2);
    this.add("tea", L.tea, art.teaCup(), 2);
    this.add("phone", L.phone, this.cached("phone0", () => art.phone(0)), 3);
    this.add("pm", L.pm, this.cached("pm-calm-0", () => art.pm("calm", 0)), 4);
    this.add("hanko", L.hanko, this.cached("hanko-dry", () => art.hanko(false)), 9, this.top);
    this.s.pm!.visible = false;

    this.loop = this.loop.bind(this);
    this.raf = requestAnimationFrame(this.loop);
  }

  /** 表示に関わる状態をまとめて受け取る。変わったものだけ描き直す */
  update(o: { inbox: number; outbox: number; ringing: boolean; mood: Mood | "none" }): void {
    if (o.inbox !== this.counts.in) {
      this.counts.in = o.inbox;
      this.retex("trayIn", art.tray(L.trayIn.w, L.trayIn.h, o.inbox));
    }
    if (o.outbox !== this.counts.out) {
      this.counts.out = o.outbox;
      this.retex("trayOut", art.tray(L.trayOut.w, L.trayOut.h, o.outbox));
    }
    this.ringing = o.ringing;
    this.mood = o.mood;
    this.s.pm!.visible = o.mood !== "none";
  }

  /** ハンコの持ち方。none で台に戻す */
  hold(h: Hold): void {
    if (h === "inked" && this.held === "dry") this.burst(L.pad.x + 15, L.pad.y + 12, art.C.red, 10);
    this.held = h;
    this.s.hanko!.material.map = this.cached(`hanko-${h === "inked" ? "inked" : "dry"}`, () => art.hanko(h === "inked"));
  }

  /** 持っているハンコの先を (x, y) に（論理ドット） */
  point(x: number, y: number): void {
    if (this.held === "none" || this.stamping) return;
    this.pos = { x: x - L.hanko.w / 2, y: y - L.hanko.h };
  }

  hitAt(x: number, y: number): Hit | undefined {
    for (let i = HITS.length - 1; i >= 0; i--) {
      const h = HITS[i]!;
      const r: Rect = h === "hanko" ? L.hanko : L[h];
      if (h === "pm" && this.mood === "none") continue;
      if (inside(r, x, y)) return h;
    }
    return undefined;
  }

  /** 決裁欄に押す。押した瞬間に解決し、ハンコは台に戻る */
  stamp(): Promise<void> {
    this.stamping = true;
    const tx = L.box.x + L.box.w / 2 - L.hanko.w / 2;
    const ty = L.box.y + L.box.h / 2 - L.hanko.h + 2;
    return new Promise((done) => {
      this.tween(160, (k) => {
        this.pos = { x: lerp(this.pos.x, tx, k), y: lerp(this.pos.y, ty - 14, k) };
      }, () => this.tween(70, (k) => {
        this.pos = { x: tx, y: lerp(ty - 14, ty, k * k) };
      }, () => {
        this.shake = 6;
        this.burst(tx + 7, ty + 34, art.C.red, 8);
        done();
        setTimeout(() => {
          this.stamping = false;
          this.hold("none");
        }, 260);
      }));
    });
  }

  /** 差戻のときのペンの走り書き */
  scribble(): void {
    this.burst(L.box.x + 19, L.box.y + 19, art.C.black, 12);
  }

  dispose(): void {
    cancelAnimationFrame(this.raf);
    for (const s of Object.values(this.s)) {
      s.geometry.dispose();
      s.material.dispose();
    }
    for (const p of this.parts) p.s.material.dispose();
    for (const t of this.tex.values()) t.dispose();
    this.renderer.dispose();
    this.topRenderer.dispose();
  }

  private tweens: { ms: number; t: number; f: (k: number) => void; end?: () => void }[] = [];
  private tween(ms: number, f: (k: number) => void, end?: () => void): void {
    this.tweens.push({ ms, t: 0, f, end });
  }

  private cached(key: string, make: () => Texture): Texture {
    let t = this.tex.get(key);
    if (!t) this.tex.set(key, (t = make()));
    return t;
  }

  private retex(name: string, t: Texture): void {
    const m = this.s[name]!.material;
    m.map?.dispose();
    m.map = t;
  }

  private add(name: string, r: Rect, t: Texture, z: number, layer = this.scene): Sprite {
    const m = new Mesh(new PlaneGeometry(r.w, r.h), new MeshBasicMaterial({ map: t, transparent: true }));
    place(m, r.x, r.y, r.w, r.h, z);
    layer.add(m);
    this.s[name] = m;
    return m;
  }

  private burst(x: number, y: number, color: string, n: number): void {
    const t = this.cached(`speck-${color}`, () => art.speck(color));
    for (let i = 0; i < n; i++) {
      const s = new Mesh(new PlaneGeometry(2, 2), new MeshBasicMaterial({ map: t, transparent: true }));
      const a = Math.random() * Math.PI * 2;
      const v = 20 + Math.random() * 30;
      place(s, x, y, 2, 2, 10);
      this.top.add(s);
      this.parts.push({ s, vx: Math.cos(a) * v, vy: Math.sin(a) * v - 20, life: 0, max: 0.35 + Math.random() * 0.2 });
    }
  }

  private puff(): void {
    const t = this.cached("steam", () => art.steam());
    const s = new Mesh(new PlaneGeometry(4, 4), new MeshBasicMaterial({ map: t, transparent: true }));
    place(s, L.tea.x + 7 + Math.random() * 6, L.tea.y, 4, 4, 5);
    this.scene.add(s);
    this.parts.push({ s, vx: (Math.random() - 0.5) * 4, vy: -9, life: 0, max: 1.6 });
  }

  private loop(now: number): void {
    this.raf = requestAnimationFrame(this.loop);
    const dt = Math.min(0.05, this.last ? (now - this.last) / 1000 : 0);
    this.last = now;
    this.t += dt;

    for (const tw of [...this.tweens]) {
      tw.t += dt * 1000;
      const k = Math.min(1, tw.t / tw.ms);
      tw.f(k);
      if (k >= 1) {
        this.tweens.splice(this.tweens.indexOf(tw), 1);
        tw.end?.();
      }
    }

    // 湯気
    if (Math.floor(this.t * 2.5) !== Math.floor((this.t - dt) * 2.5)) this.puff();
    for (const p of [...this.parts]) {
      p.life += dt;
      p.s.position.x += p.vx * dt;
      p.s.position.y -= p.vy * dt;
      p.vy += 60 * dt * (p.max > 1 ? 0 : 1);
      p.s.material.opacity = Math.max(0, 1 - p.life / p.max);
      if (p.life >= p.max) {
        p.s.removeFromParent();
        p.s.geometry.dispose();
        p.s.material.dispose();
        this.parts.splice(this.parts.indexOf(p), 1);
      }
    }

    // 電話：鳴っている間は 0.6 秒ごとに震える
    const ring = this.ringing && this.t % 1.2 < 0.6;
    const f = ring && Math.floor(this.t * 16) % 2 === 0 ? 1 : 0;
    this.s.phone!.material.map = this.cached(`phone${f}`, () => art.phone(f as 0 | 1));
    place(this.s.phone!, L.phone.x + (ring ? (f ? 1 : -1) : 0), L.phone.y, L.phone.w, L.phone.h, 3);

    // 部長：ゆっくり息をする
    if (this.mood !== "none") {
      const fr = (Math.floor(this.t * 1.6) % 2) as 0 | 1;
      const mood = this.mood;
      this.s.pm!.material.map = this.cached(`pm-${mood}-${fr}`, () => art.pm(mood, fr));
    }

    // ハンコ：持っている間は少し浮かせる
    const hk = this.s.hanko!;
    if (this.held === "none" && !this.stamping) this.pos = { x: L.hanko.x, y: L.hanko.y };
    const lift = this.held !== "none" && !this.stamping ? Math.round(Math.sin(this.t * 6)) : 0;
    place(hk, this.pos.x, this.pos.y + lift, L.hanko.w, L.hanko.h, 9);

    if (this.shake > 0) {
      this.shake = Math.max(0, this.shake - dt * 40);
      this.camera.position.x = Math.round((Math.random() - 0.5) * this.shake * 0.6);
      this.camera.position.y = Math.round((Math.random() - 0.5) * this.shake * 0.6);
    } else {
      this.camera.position.x = 0;
      this.camera.position.y = 0;
    }
    this.renderer.render(this.scene, this.camera);
    this.topRenderer.render(this.top, this.camera);
  }
}

const lerp = (a: number, b: number, k: number) => a + (b - a) * k;

/** 左上 (x, y) を基準に置く。ドットがずれないよう整数に丸める */
function place(m: Mesh, x: number, y: number, w: number, h: number, z: number): void {
  m.position.set(Math.round(x) + w / 2, -(Math.round(y) + h / 2), z);
}
