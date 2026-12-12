// 通知をどこまで見たか（この端末だけ）。机の電話は、これより新しい通知があると鳴る
const KEY = "ringi.notifications.seen";

export function seenAt(): string {
  try {
    return localStorage.getItem(KEY) ?? "";
  } catch {
    return "";
  }
}

export function markSeen(): void {
  try {
    localStorage.setItem(KEY, new Date().toISOString());
  } catch {
    // 保存できない環境では鳴りっぱなしになるだけ
  }
}
