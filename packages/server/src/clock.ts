// 時刻とID。時刻は ISO 8601（UTC, 'Z'）。ID は run_ / job_ + ULID（Crockford Base32、26文字）。
export interface Clock {
  now(): string;
}

export const systemClock: Clock = { now: () => new Date().toISOString() };

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** 先頭10文字がミリ秒時刻（base32・上位桁優先）、残り16文字が乱数。rand は 0以上1未満を返し、乱数1文字ごとに1回呼ぶ */
export function ulid(nowMs: number, rand: () => number = Math.random): string {
  let t = nowMs;
  let time = "";
  for (let i = 0; i < 10; i++) {
    time = ALPHABET.charAt(t % 32) + time;
    t = Math.floor(t / 32);
  }
  let tail = "";
  for (let i = 0; i < 16; i++) tail += ALPHABET.charAt(Math.floor(rand() * 32));
  return time + tail;
}

export function newRunId(c: Clock, rand?: () => number): string {
  return "run_" + ulid(Date.parse(c.now()), rand);
}

export function newJobId(c: Clock, rand?: () => number): string {
  return "job_" + ulid(Date.parse(c.now()), rand);
}
