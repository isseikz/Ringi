// 表示名（昭和のオフィス）。識別子は英語のまま、ここで日英を引く。
import type { ProjectState } from "./common.ts";

type L = { ja: string; en: string };

export const STATE_LABEL: Record<ProjectState, L> = {
  idle: { ja: "未着手", en: "Idle" },
  running: { ja: "業務中", en: "Working" },
  awaiting_decision: { ja: "決裁待ち", en: "Awaiting approval" },
  waiting_quota: { ja: "予算待ち", en: "Out of budget" },
  paused: { ja: "業務停止", en: "Suspended" },
  stalled: { ja: "連絡途絶", en: "No contact" },
  failed: { ja: "事故報告", en: "Incident" },
  done: { ja: "完了", en: "Completed" },
};

export const TERMS = {
  user: { ja: "社長", en: "President" },
  project: { ja: "部", en: "Department" },
  pm: { ja: "部長", en: "Department Head" },
  internalWorker: { ja: "社員", en: "Staff" },
  contractorWorker: { ja: "協力会社", en: "Contractor" },
  ticket: { ja: "稟議書", en: "Ringi request" },
  approve: { ja: "決裁", en: "Approve" },
  sendBack: { ja: "差戻", en: "Send back" },
  precedents: { ja: "前例集", en: "Precedents" },
  reminder: { ja: "督促", en: "Reminder" },
  report: { ja: "日報", en: "Daily report" },
  schedule: { ja: "工程表", en: "Schedule" },
  assignment: { ja: "業務指示", en: "Assignment" },
  order: { ja: "発注", en: "Order" },
  inbox: { ja: "未決箱", en: "Inbox" },
  outbox: { ja: "既決箱", en: "Outbox" },
  memo: { ja: "伝言メモ", en: "Memo" },
  workLog: { ja: "業務日誌", en: "Work log" },
  staffDirectory: { ja: "社員名簿", en: "Staff Directory" },
} satisfies Record<string, L>;

/** 再開時に注入する決裁文（PMへの指示）。ここは日本語固定でよい */
export function decisionInjection(d: {
  ticket_id: string; verdict: "approve" | "send_back"; option_label?: string; note?: string;
}): string {
  const head = d.verdict === "approve"
    ? `稟議 ${d.ticket_id}：選択肢「${d.option_label}」で決裁。`
    : `稟議 ${d.ticket_id}：差戻。`;
  const note = d.note ? `補足：${d.note}。` : "";
  return `${head}${note}この決裁に従って作業を再開してください。`;
}
