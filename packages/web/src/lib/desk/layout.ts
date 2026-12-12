// 決裁机の配置（論理ドット）。three の場面と、上に重ねる DOM の両方がこれを使う
export const W = 216;
export const H = 416;
export const WALL = 44;

export type Rect = { x: number; y: number; w: number; h: number };

export const L = {
  trayIn: { x: 4, y: 4, w: 52, h: 30 },
  trayOut: { x: 160, y: 4, w: 52, h: 30 },
  title: { x: 62, y: 7, w: 92, h: 24 },
  binder: { x: 4, y: 46, w: 208, h: 208 },
  paper: { x: 23, y: 50, w: 184, h: 196 },
  box: { x: 162, y: 205, w: 38, h: 38 },
  stand: { x: 8, y: 300, w: 22, h: 10 },
  hanko: { x: 12, y: 268, w: 14, h: 34 },
  pad: { x: 36, y: 284, w: 30, h: 22 },
  pen: { x: 72, y: 282, w: 36, h: 26 },
  phone: { x: 112, y: 262, w: 40, h: 34 },
  tea: { x: 186, y: 262, w: 22, h: 24 },
  pm: { x: 156, y: 290, w: 56, h: 72 },
  bubble: { x: 100, y: 298, w: 58, h: 20 },
  nameTag: { x: 128, y: 345, w: 84, h: 14 },
  dialog: { x: 4, y: 358, w: 208, h: 54 },
} satisfies Record<string, Rect>;

/** DOM を論理ドットの位置に置く style（--s は1ドットの px） */
export const at = (r: Rect): string =>
  `left:calc(var(--s)*${r.x}px);top:calc(var(--s)*${r.y}px);width:calc(var(--s)*${r.w}px);height:calc(var(--s)*${r.h}px)`;

export const inside = (r: Rect, x: number, y: number): boolean => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;
