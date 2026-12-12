// /api/events（SSE）を1本だけ開き、イベントの種類ごとに「取り直しの合図」を数える。
// 各画面は resource() でこの数を見て一覧を取り直す
import type { DomainEvent, RunEvent } from "@ringi/core";

type Topic = "projects" | "tickets" | "jobs" | "workers" | "notifications";

export const live = $state({
  connected: false,
  tick: { projects: 0, tickets: 0, jobs: 0, workers: 0, notifications: 0 } as Record<Topic, number>,
  /** 業務日誌の実況（新しいものが後ろ）。上限を超えたら古いものから捨てる */
  log: [] as RunEvent[],
});

const LOG_MAX = 3000;
const TYPES: DomainEvent["type"][] = [
  "project_state", "ticket_created", "ticket_updated", "job_updated", "progress_reported", "run_event", "resource",
];

let source: EventSource | undefined;

export function connect(): void {
  if (source) return;
  source = new EventSource("/api/events");
  source.onopen = () => (live.connected = true);
  source.onerror = () => (live.connected = false);
  for (const t of TYPES) {
    source.addEventListener(t, (m) => handle(JSON.parse((m as MessageEvent<string>).data) as DomainEvent));
  }
}

const bump = (...topics: Topic[]) => {
  for (const t of topics) live.tick[t]++;
};

function handle(ev: DomainEvent): void {
  switch (ev.type) {
    case "project_state":
    case "progress_reported":
      bump("projects", "notifications");
      break;
    case "ticket_created":
    case "ticket_updated":
      bump("tickets", "projects", "notifications");
      break;
    case "job_updated":
      bump("jobs", "workers", "notifications");
      break;
    case "resource":
      bump("workers");
      break;
    case "run_event":
      live.log.push(ev.event);
      if (live.log.length > LOG_MAX) live.log.splice(0, live.log.length - LOG_MAX);
      if (ev.event.type === "run_finished") bump("projects");
      break;
  }
}
