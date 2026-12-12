// リポジトリの候補（GET /api/repos、ADR-050）：local.yaml の repo_roots の直下を歩く
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { RepoCandidate } from "@ringi/core";

/** mtime を ms で返す。存在しない・読めなければ null */
function mtimeMs(p: string): number | null {
  try {
    return statSync(p).mtimeMs;
  } catch {
    return null;
  }
}

/** .git/HEAD が "ref: refs/heads/<x>" なら <x>。読めない・detached・.git がファイルなら undefined */
function readBranch(dir: string): string | undefined {
  try {
    const head = readFileSync(join(dir, ".git", "HEAD"), "utf8").trim();
    const prefix = "ref: refs/heads/";
    return head.startsWith(prefix) ? head.slice(prefix.length) : undefined;
  } catch {
    return undefined;
  }
}

/** <dir>/.git が存在する（ファイルでもディレクトリでもよい）か */
function hasGitDir(dir: string): boolean {
  return existsSync(join(dir, ".git"));
}

/** 候補 1 件を作る。updated_at は .git/index・.git/HEAD・.git の mtime の最大値。全部読めなければ null */
function makeCandidate(root: string, name: string, usedBy: Map<string, string>): RepoCandidate | null {
  const path = join(root, name);
  const times = [mtimeMs(join(path, ".git", "index")), mtimeMs(join(path, ".git", "HEAD")), mtimeMs(join(path, ".git"))];
  const max = Math.max(...times.filter((t): t is number => t !== null));
  if (!Number.isFinite(max)) return null;
  const used_by = usedBy.get(path);
  const branch = readBranch(path);
  const c: Record<string, unknown> = { path, name, updated_at: new Date(max).toISOString() };
  if (branch !== undefined) c["branch"] = branch;
  if (used_by !== undefined) c["used_by"] = used_by;
  return c as unknown as RepoCandidate;
}

/** roots の直下にある git リポジトリを、最終更新の新しい順に返す */
export function listRepos(roots: string[], projects: { project: string; repo_path: string }[]): RepoCandidate[] {
  const usedBy = new Map<string, string>();
  for (const p of projects) {
    usedBy.set(p.repo_path.replace(/\/+$/, ""), p.project);
  }

  const byPath = new Map<string, RepoCandidate>();
  for (const root of roots) {
    let entries;
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch {
      continue; // root が存在しない・読めない
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue; // シンボリックリンクはたどらない
      const dir = join(root, e.name);
      if (!hasGitDir(dir)) continue;
      const c = makeCandidate(root, e.name, usedBy);
      if (c && !byPath.has(c.path)) byPath.set(c.path, c); // root の重複で同じパスが出ても 1 回
    }
  }

  const all = [...byPath.values()];
  all.sort((a, b) => (a.updated_at === b.updated_at ? (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) : a.updated_at < b.updated_at ? 1 : -1));
  return all.slice(0, 200);
}
