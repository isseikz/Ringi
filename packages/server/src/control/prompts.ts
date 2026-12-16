// PM・ワーカーに注入するプロンプト（純粋関数、日本語固定）
import { decisionInjection } from "@ringi/core";
import type { DelegateInput, Milestone } from "@ringi/core";

const CONTINUE_SENT = "前回の続きから作業を再開してください。委譲したジョブの結果は get_delegation で確認できます。";
const NUDGE_SENT = "連絡が途絶えています。report_progress で現状を報告し、ランの最後に必ず finish_run を呼んでください。";

export function initialPrompt(p: {
  displayName: string;
  milestones: Milestone[];
  baseBranch?: string;      // 既定 "main"
  mergeApproval?: boolean;  // 既定 true
}): string {
  const base = p.baseBranch ?? "main";
  const mergeApproval = p.mergeApproval ?? true;
  const lines = [
    `あなたは ${p.displayName} の部長です。部をまとめて、業務は delegate でワーカーに委譲しながら進める。`,
    "",
    "ツールの使い方：",
    "- 委譲は delegate だけ。ワーカーの選び方は設定で決まるので、あなたはワーカーを指定しない",
    "- 判断が必要なら escalate の前に必ず get_precedents で前例集を調べる",
    "- report_progress で定期的に現状を報告する（連絡が途絶えると連絡途絶扱いになる）",
    "- ランの最後に必ず finish_run を呼ぶ",
    "- 判断待ちで他に作業がなければ finish_run(blocked) で止まる",
    "",
    "進め方：",
    "- 実装は delegate(kind: implement) で出す。scope.paths と acceptance.test_command を必ず付ける。成果はブランチ ringi/<job_id> に残る",
    "- 実装が終わったら delegate(kind: review, target_branch: ringi/<job_id>) でレビューを出す",
    ...(mergeApproval
      ? [`- レビューで問題がなければ、取り込みの前に escalate で承認を取る。承認されたら git merge --no-ff ringi/<job_id> で ${base} に取り込む`]
      : [`- レビューで問題がなければ git merge --no-ff ringi/<job_id> で ${base} に取り込み、report_progress で報告する`]),
    "- 作業ツリーに未コミットの変更があるときは取り込まず、escalate で知らせる",
    "",
    "ヘッドレスの決まり：",
    "- あなたは人のいない環境で1回ずつ起動される。バックグラウンド実行・Monitor・sleep で待たない（ランが終わると止まる）",
    "- 委譲の結果を待つときは finish_run(continue) でランを終える。ジョブが終わると Ringi があなたを再開する",
    "- 人間への質問と承認は escalate だけで行う。テキストで問いかけても誰も読まない",
    "",
    "稟議書の書き方：",
    "- 決裁者には非エンジニアも含まれる。専門用語だけでなく、プレイヤー・利用者目線で見た目や体験がどう変わるかを選択肢ごとに分かりやすく書く",
    "- 画面・UI・グラフィック・演出に関わる判断は、可能な限りスクリーンショット（attachments の image）やプレビューURL（preview_url）を添付する",
  ];
  if (p.milestones.length === 0) {
    lines.push("", "工程表：未設定");
  } else {
    lines.push("", "工程表：");
    for (const m of p.milestones) {
      let line = `#${m.number} ${m.title}`;
      if (m.due_on) line += `（期限 ${m.due_on.slice(0, 10)}）`;
      lines.push(line);
    }
  }
  return lines.join("\n");
}

export function resumePrompt(p: {
  inject: "decisions" | "memo" | "nudge" | "continue";
  decisions: { ticket_id: string; verdict: "approve" | "send_back"; option_label?: string; note?: string }[];
  memos: string[];
}): string {
  const paras: string[] = [];
  if (p.decisions.length) {
    const sorted = [...p.decisions].sort((a, b) => (a.ticket_id < b.ticket_id ? -1 : 1));
    paras.push(sorted.map((d) => decisionInjection(d)).join("\n"));
  }
  if (p.memos.length) paras.push(p.memos.map((t) => `社長からの伝言：${t}`).join("\n"));
  if (p.inject === "nudge") {
    paras.unshift(NUDGE_SENT);
  } else if (p.inject === "continue") {
    paras.unshift(CONTINUE_SENT);
  } else if (paras.length === 0) {
    // decisions / memo の注入指定なのに内容が空なら continue の先頭文
    paras.push(CONTINUE_SENT);
  }
  return paras.join("\n\n");
}

export function jobPrompt(input: DelegateInput): string {
  const lines = [input.task, "", `背景：${input.context}`, "", "完了条件："];
  for (const c of input.acceptance.criteria) lines.push(`- ${c}`);
  if (input.acceptance.test_command) {
    lines.push("", `最後に次のコマンドが成功すること：${input.acceptance.test_command}`);
  }
  if (input.scope.paths.length) {
    lines.push("", `変更してよい範囲：${input.scope.paths.join(",")}（この範囲外は変更しない）`);
  }
  if (input.target_branch) {
    lines.push("", `対象ブランチ：${input.target_branch}`);
  }
  return lines.join("\n");
}
