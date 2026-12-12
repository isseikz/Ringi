// ワーカー別キューの並び順。全部署共通の先着順で、部署間の優先度差はない。
// 社長が緊急指定したジョブだけが「実行中の次」に割り込む（実行中は止めない＝非プリエンプティブ）。
import type { JobStatus } from "@ringi/core";

export interface QueuedJob {
  id: string;
  status: JobStatus;
  enqueuedAt: string;   // ISO 8601（UTC）なので文字列比較で順序が決まる
  urgentAt?: string;
}

/** 待ち行列（queued のみ）を処理順に並べる：緊急（指定順）→ 通常（受付順） */
export function orderQueue<T extends QueuedJob>(jobs: T[]): T[] {
  return jobs
    .filter((j) => j.status === "queued")
    .sort((a, b) => {
      if (a.urgentAt && b.urgentAt) return a.urgentAt.localeCompare(b.urgentAt) || a.enqueuedAt.localeCompare(b.enqueuedAt);
      if (a.urgentAt) return -1;
      if (b.urgentAt) return 1;
      return a.enqueuedAt.localeCompare(b.enqueuedAt) || a.id.localeCompare(b.id);
    });
}

/** 空き枠（max_parallel − 実行中）の数だけ、次に起動するジョブを返す */
export function nextToStart<T extends QueuedJob>(jobs: T[], maxParallel: number): T[] {
  const running = jobs.filter((j) => j.status === "running").length;
  const free = Math.max(0, maxParallel - running);
  return orderQueue(jobs).slice(0, free);
}

/**
 * 待ち時間の見積り。avgDurationS はそのワーカーの直近の平均所要時間。
 * 自分より前にいる件数 ÷ 並列数 × 平均 ＋ 実行中の残り（平均の半分で近似）
 */
export function estimateEtaS(position: number, maxParallel: number, avgDurationS: number, running: number): number {
  const ahead = Math.floor(position / maxParallel) * avgDurationS;
  const tail = running >= maxParallel ? avgDurationS / 2 : 0;
  return Math.round(ahead + tail);
}
