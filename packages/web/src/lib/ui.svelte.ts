// 画面共通：操作結果のお知らせ、エラー文、日時の表示
import { ApiError } from "./api.ts";

export const toast = $state({ text: "", kind: "ok" as "ok" | "error", n: 0 });

export function say(text: string, kind: "ok" | "error" = "ok"): void {
  toast.text = text;
  toast.kind = kind;
  toast.n++;
}

export function errorText(e: unknown): string {
  if (e instanceof ApiError) return e.message;
  if (e instanceof Error) return e.message;
  return String(e);
}

/** 操作を実行し、成功なら ok を、失敗ならエラーをお知らせに出す。成功したかを返す */
export async function act(fn: () => Promise<unknown>, ok?: string): Promise<boolean> {
  try {
    await fn();
    if (ok) say(ok);
    return true;
  } catch (e) {
    say(errorText(e), "error");
    return false;
  }
}

const pad = (n: number) => String(n).padStart(2, "0");

export function when(iso: string | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  const diff = (Date.now() - d.getTime()) / 1000;
  if (diff < 60) return "たった今";
  if (diff < 3600) return `${Math.floor(diff / 60)}分前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}時間前`;
  if (diff < 86400 * 7) return `${Math.floor(diff / 86400)}日前`;
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export function clock(iso: string | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function duration(s: number): string {
  if (s <= 0) return "—";
  if (s < 60) return `${Math.round(s)}秒`;
  if (s < 3600) return `${Math.round(s / 60)}分`;
  return `${(s / 3600).toFixed(1)}時間`;
}
