// 決裁机のドット絵。画像ファイルは持たず、canvas に1ドットずつ描いてテクスチャにする
import { CanvasTexture, NearestFilter, SRGBColorSpace } from "three";

export const C = {
  out: "#2a1c14",
  wall: "#56706a", wallDark: "#465d58", wallLine: "#3d524d",
  wood: "#b0703c", woodLight: "#c98a4e", woodDark: "#8a5129", woodLine: "#6b3c1d",
  paper: "#fbf5e1", paperShade: "#e6dcbd", paperLine: "#cdbf98",
  leather: "#6e4527", leatherLight: "#8b5a33", leatherDark: "#4f301a",
  metal: "#c9c9c0", metalDark: "#8d8d86",
  red: "#c4372b", redDark: "#8f2219", redLight: "#e25a46",
  black: "#26221f", gray: "#4a4642",
  green: "#3e7a58", greenDark: "#2a5640", greenLight: "#5c9c76",
  navy: "#2c3554", navyDark: "#1e2540", navyLight: "#3f4b73",
  skin: "#f3c9a1", skinDark: "#d9a47b", hair: "#2b2523",
  white: "#ffffff", gold: "#d8b04a", goldDark: "#a6812c",
  tea: "#7fa04a", teaDark: "#5c7a32", cup: "#e8e1cf", cupDark: "#b9b09a",
  sweat: "#8fd0f0", blue: "#5b7fd6",
} as const;

export type Painter = {
  r(x: number, y: number, w: number, h: number, c: string): void;
  p(x: number, y: number, c: string): void;
  /** 縁取りつきの四角 */
  box(x: number, y: number, w: number, h: number, fill: string, edge?: string): void;
};

export function paint(w: number, h: number, draw: (g: Painter) => void): CanvasTexture {
  const cv = document.createElement("canvas");
  cv.width = w;
  cv.height = h;
  const ctx = cv.getContext("2d")!;
  const g: Painter = {
    r(x, y, rw, rh, c) { ctx.fillStyle = c; ctx.fillRect(x, y, rw, rh); },
    p(x, y, c) { ctx.fillStyle = c; ctx.fillRect(x, y, 1, 1); },
    box(x, y, rw, rh, fill, edge = C.out) {
      ctx.fillStyle = edge; ctx.fillRect(x, y, rw, rh);
      ctx.fillStyle = fill; ctx.fillRect(x + 1, y + 1, rw - 2, rh - 2);
    },
  };
  draw(g);
  const t = new CanvasTexture(cv);
  t.magFilter = NearestFilter;
  t.minFilter = NearestFilter;
  t.generateMipmaps = false;
  t.colorSpace = SRGBColorSpace;
  return t;
}

/** 壁と机。机の天板は wallH から下 */
export function room(w: number, h: number, wallH: number): CanvasTexture {
  return paint(w, h, (g) => {
    g.r(0, 0, w, wallH, C.wall);
    for (let x = 0; x < w; x += 12) g.r(x, 0, 1, wallH, C.wallLine);
    g.r(0, wallH - 4, w, 2, C.wallDark);
    g.r(0, wallH - 2, w, 2, C.woodLine);
    g.r(0, wallH, w, h - wallH, C.wood);
    // 木目
    for (let y = wallH + 6; y < h; y += 9) {
      const off = (y * 37) % 23;
      for (let x = -off; x < w; x += 46) {
        g.r(x, y, 20, 1, C.woodDark);
        g.r(x + 24, y + 4, 12, 1, C.woodLight);
      }
    }
    g.r(0, wallH, w, 1, C.woodLight);
  });
}

/** 書類箱。count 枚ぶん紙を積む（最大 6 段） */
export function tray(w: number, h: number, count: number): CanvasTexture {
  return paint(w, h, (g) => {
    const n = Math.min(count, 6);
    // 奥の縁
    g.box(3, h - 17, w - 6, 6, C.woodDark);
    for (let i = 0; i < n; i++) {
      const y = h - 14 - i * 3;
      const x = 6 + ((i * 3) % 4) - 1;
      g.box(x, y, w - 12, 4, C.paper, C.paperLine);
    }
    if (n > 0) {
      const y = h - 14 - (n - 1) * 3;
      g.r(10, y + 1, w - 24, 1, C.paperLine);
    }
    // 手前
    g.box(1, h - 11, w - 2, 10, C.woodLight);
    g.r(2, h - 10, w - 4, 1, "#e0a868");
    g.r(2, h - 4, w - 4, 2, C.woodDark);
    g.r(w / 2 - 6, h - 8, 12, 3, C.woodDark);
  });
}

/** 題字の札 */
export function plate(w: number, h: number): CanvasTexture {
  return paint(w, h, (g) => {
    g.box(0, 0, w, h, C.gold, C.out);
    g.box(2, 2, w - 4, h - 4, C.redDark, C.goldDark);
    g.r(3, 3, w - 6, h - 7, C.red);
  });
}

/** バインダー（左に綴じ具） */
export function binder(w: number, h: number): CanvasTexture {
  return paint(w, h, (g) => {
    g.r(2, 3, w - 2, h - 3, "rgba(40,20,10,0.35)");
    g.box(0, 0, w - 2, h - 3, C.leather);
    g.r(1, 1, w - 4, 2, C.leatherLight);
    g.r(1, h - 6, w - 4, 2, C.leatherDark);
    // 綴じ具
    for (let y = 18; y < h - 16; y += 34) {
      g.box(5, y, 14, 9, C.metal, C.metalDark);
      g.r(7, y + 2, 10, 2, C.white);
    }
    // 紙を重ねた厚み
    g.r(17, 3, w - 21, h - 9, C.paperLine);
    g.r(17, 3, w - 22, h - 10, C.paperShade);
  });
}

export function hankoStand(): CanvasTexture {
  return paint(22, 10, (g) => {
    g.box(0, 2, 22, 8, C.black);
    g.r(1, 3, 20, 1, C.gray);
    g.r(6, 0, 10, 4, C.out);
    g.r(7, 1, 8, 3, C.gray);
  });
}

export function hanko(inked: boolean): CanvasTexture {
  return paint(14, 34, (g) => {
    g.box(3, 0, 8, 8, C.woodLight);
    g.r(4, 1, 2, 5, "#e8b47a");
    g.box(4, 7, 6, 4, C.woodDark);
    g.box(2, 10, 10, 22, C.woodLight);
    g.r(3, 11, 2, 19, "#e8b47a");
    g.r(9, 11, 2, 20, C.woodDark);
    g.r(5, 14, 4, 1, C.woodDark);
    g.box(1, 30, 12, 4, inked ? C.red : C.black);
    if (inked) g.r(2, 31, 10, 1, C.redLight);
  });
}

export function inkpad(): CanvasTexture {
  return paint(30, 22, (g) => {
    g.r(1, 3, 29, 19, "rgba(40,20,10,0.35)");
    g.box(0, 6, 29, 15, C.black);
    g.r(1, 7, 27, 2, C.gray);
    g.box(3, 9, 23, 9, C.red, C.redDark);
    g.r(5, 10, 6, 1, C.redLight);
    // 開いた蓋
    g.box(2, 0, 25, 7, C.gray);
    g.r(3, 1, 23, 1, "#6a6560");
  });
}

export function penTray(): CanvasTexture {
  return paint(36, 26, (g) => {
    g.r(1, 3, 35, 23, "rgba(40,20,10,0.35)");
    g.box(0, 8, 35, 17, C.black);
    g.r(1, 9, 33, 2, C.gray);
    g.box(5, 13, 25, 9, C.navyDark, C.gray);
    // ペン
    g.r(4, 4, 26, 4, C.out);
    g.r(5, 5, 20, 2, C.black);
    g.r(6, 5, 6, 1, C.gray);
    g.r(25, 5, 3, 2, C.gold);
    g.r(28, 5, 2, 2, C.metal);
    g.p(30, 6, C.out);
  });
}

export function phone(frame: 0 | 1): CanvasTexture {
  return paint(40, 34, (g) => {
    const dy = frame;
    g.r(2, 8, 37, 26, "rgba(40,20,10,0.35)");
    // 本体
    g.box(4, 12, 32, 20, C.green, C.greenDark);
    g.r(5, 13, 30, 2, C.greenLight);
    g.box(12, 16, 16, 12, C.paper, C.greenDark);
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) g.r(14 + i * 5, 18 + j * 3, 3, 2, C.gray);
    // 受話器
    g.box(0, 4 - dy, 40, 7, C.green, C.greenDark);
    g.r(1, 5 - dy, 38, 1, C.greenLight);
    g.box(0, 2 - dy, 10, 9, C.green, C.greenDark);
    g.box(30, 2 - dy, 10, 9, C.green, C.greenDark);
    g.r(16, 10, 8, 3, C.greenDark);
  });
}

export function teaCup(): CanvasTexture {
  return paint(22, 24, (g) => {
    g.r(1, 18, 21, 6, "rgba(40,20,10,0.35)");
    g.box(0, 17, 22, 6, C.cup, C.cupDark);
    g.box(4, 4, 14, 16, C.tea, C.teaDark);
    g.r(5, 5, 12, 2, "#a7c46a");
    g.r(5, 8, 3, 9, "#97b85b");
    g.r(14, 8, 3, 10, C.teaDark);
    g.box(4, 2, 14, 4, "#b8d47a", C.teaDark);
  });
}

export function steam(): CanvasTexture {
  return paint(4, 4, (g) => {
    g.r(1, 0, 2, 4, "rgba(255,255,255,0.8)");
    g.r(0, 1, 4, 2, "rgba(255,255,255,0.8)");
  });
}

export function speck(c: string): CanvasTexture {
  return paint(2, 2, (g) => g.r(0, 0, 2, 2, c));
}

export type Mood = "plead" | "calm" | "happy" | "sad";

/** 部長。上半身だけ（下は会話窓に隠れる） */
export function pm(mood: Mood, frame: 0 | 1): CanvasTexture {
  return paint(56, 72, (g) => {
    const bow = mood === "happy" ? 3 : mood === "sad" ? 2 : 0;
    const hy = 6 + bow + (frame === 1 && mood !== "happy" ? 1 : 0);
    // 体
    g.box(8, 34, 40, 38, C.navy, C.navyDark);
    g.r(9, 35, 38, 2, C.navyLight);
    g.r(22, 34, 12, 14, C.white);
    g.r(26, 35, 4, 13, C.red);
    g.r(26, 35, 4, 2, C.redDark);
    g.r(21, 34, 2, 12, C.navyDark);
    g.r(33, 34, 2, 12, C.navyDark);
    // 腕と手（plead は手を組む）
    if (mood === "plead") {
      g.box(18, 52, 20, 9, C.navy, C.navyDark);
      g.box(23, 49, 10, 7, C.skin, C.skinDark);
    } else {
      g.r(8, 44, 3, 28, C.navyDark);
      g.r(45, 44, 3, 28, C.navyDark);
    }
    // 首
    g.r(23, hy + 24, 10, 6, C.skinDark);
    // 頭
    g.box(14, hy, 28, 27, C.skin, C.skinDark);
    g.r(13, hy + 10, 2, 6, C.skinDark);
    g.r(41, hy + 10, 2, 6, C.skinDark);
    // 髪（七三）
    g.r(14, hy - 1, 28, 7, C.hair);
    g.r(13, hy + 1, 3, 10, C.hair);
    g.r(40, hy + 1, 3, 8, C.hair);
    g.r(22, hy + 5, 18, 2, C.hair);
    g.r(18, hy + 1, 4, 1, "#4a403c");
    const ey = hy + 13;
    if (mood === "happy") {
      g.r(19, ey, 5, 1, C.out); g.p(18, ey + 1, C.out); g.p(24, ey + 1, C.out);
      g.r(32, ey, 5, 1, C.out); g.p(31, ey + 1, C.out); g.p(37, ey + 1, C.out);
      g.r(25, hy + 20, 6, 2, C.out); g.r(26, hy + 21, 4, 1, C.redLight);
    } else {
      // 眉：plead と sad は八の字
      if (mood === "calm") {
        g.r(18, ey - 4, 6, 1, C.hair); g.r(32, ey - 4, 6, 1, C.hair);
      } else {
        g.r(18, ey - 3, 2, 1, C.hair); g.r(20, ey - 4, 4, 1, C.hair);
        g.r(32, ey - 4, 4, 1, C.hair); g.r(36, ey - 3, 2, 1, C.hair);
      }
      const look = mood === "sad" ? 1 : 0;
      g.r(20, ey + look, 3, 3, C.out); g.p(21, ey + look, C.white);
      g.r(33, ey + look, 3, 3, C.out); g.p(34, ey + look, C.white);
      if (mood === "plead") g.r(25, hy + 21, 6, 1, C.out);
      else if (mood === "sad") { g.r(25, hy + 21, 6, 1, C.out); g.p(24, hy + 22, C.out); g.p(31, hy + 22, C.out); }
      else { g.r(25, hy + 20, 6, 1, C.out); g.p(24, hy + 19, C.out); g.p(31, hy + 19, C.out); }
    }
    g.r(17, hy + 18, 3, 1, "#f0a890");
    g.r(36, hy + 18, 3, 1, "#f0a890");
    // 汗と縦線
    if (mood === "plead" && frame === 0) {
      g.r(44, hy + 6, 3, 4, C.sweat); g.r(45, hy + 10, 1, 2, C.sweat); g.p(45, hy + 6, C.white);
    }
    if (mood === "sad") for (let i = 0; i < 4; i++) g.r(17 + i * 4, hy + 3, 1, 6, C.blue);
  });
}
