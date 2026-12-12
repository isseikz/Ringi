// git worktree の作成・変更検出・コミット（DESIGN-D4.md §9.3）。シェルは通さない
import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

/** git -C <dir> <args>。非0終了は reject */
function git(dir: string, args: string[]): Promise<{ stdout: string }> {
  return exec("git", ["-C", dir, ...args]);
}

/** branch ありは -B でブランチ作成、なしは detach。親ディレクトリも作る。前に prune して消えた worktree の登録を消す（ADR-052）。同じパスが残っていれば消してから作る（再試行で同じ jobId が同じ worktree を使う） */
export async function addWorktree(repo: string, path: string, ref: string, branch?: string): Promise<void> {
  mkdirSync(dirname(path), { recursive: true });
  try {
    await git(repo, ["worktree", "prune"]);
  } catch {
    // 放置（この後の add で失敗すれば分かる）
  }
  if (existsSync(path)) await removeWorktree(repo, path);
  if (branch) {
    await git(repo, ["worktree", "add", "-B", branch, path, ref]);
  } else {
    await git(repo, ["worktree", "add", "--detach", path, ref]);
  }
}

/** git status --porcelain -uall のファイル一覧（ソート済み）。名前変更は新しい名前 */
export async function changedFiles(path: string): Promise<string[]> {
  // 日本語などのパスを \ooo でエスケープさせない
  const { stdout } = await git(path, ["-c", "core.quotepath=false", "status", "--porcelain", "-uall"]);
  const files: string[] = [];
  for (const line of stdout.split("\n")) {
    if (line === "") continue;
    const xy = line.slice(0, 2);
    let p = line.slice(3);
    if (xy.includes("R") || xy.includes("C")) p = p.split(" -> ").pop() ?? p;
    if (p.startsWith('"') && p.endsWith('"')) p = p.slice(1, -1);
    files.push(p);
  }
  files.sort();
  return files;
}

/** add -A してコミット。変更がなければ false。コミット作者は Ringi 固定 */
export async function commitAll(path: string, message: string): Promise<boolean> {
  await git(path, ["add", "-A"]);
  try {
    await git(path, ["diff", "--cached", "--quiet"]);
    return false; // ステージに変更なし
  } catch (e) {
    if ((e as { code?: number }).code !== 1) throw e;
  }
  await git(path, [
    "-c",
    "user.name=Ringi",
    "-c",
    "user.email=ringi@localhost",
    "commit",
    "-q",
    "-m",
    message,
  ]);
  return true;
}

/** git diff --stat <base>..HEAD（diffStat の base は headCommit で取る） */
export async function diffStat(path: string, base: string): Promise<string> {
  const { stdout } = await git(path, ["diff", "--stat", `${base}..HEAD`]);
  return stdout.replace(/\n$/, "");
}

/** HEAD のコミットハッシュ */
export async function headCommit(path: string): Promise<string> {
  const { stdout } = await git(path, ["rev-parse", "HEAD"]);
  return stdout.replace(/\n$/, "");
}

/** worktree remove --force。失敗したら rm -rf 相当で消す。どちらでも prune して例外にしない */
export async function removeWorktree(repo: string, path: string): Promise<void> {
  try {
    await git(repo, ["worktree", "remove", "--force", path]);
  } catch {
    rmSync(path, { recursive: true, force: true });
  }
  try {
    await git(repo, ["worktree", "prune"]);
  } catch {
    // 放置
  }
}

/** scope（ディレクトリなら末尾 / なしでも同じ）の配下にないファイル */
export function outOfScope(files: string[], scope: string[]): string[] {
  const prefixes = scope.map((s) => (s.endsWith("/") ? s.slice(0, -1) : s));
  return files.filter((f) => !prefixes.some((p) => f === p || f.startsWith(`${p}/`)));
}

/** .git/info/exclude に pattern の行がなければ追記 */
export async function ensureExcluded(repo: string, pattern: string): Promise<void> {
  const file = join(repo, ".git", "info", "exclude");
  mkdirSync(dirname(file), { recursive: true });
  let cur = "";
  if (existsSync(file)) cur = readFileSync(file, "utf8");
  if (cur.split("\n").some((l) => l === pattern)) return;
  const sep = cur === "" || cur.endsWith("\n") ? "" : "\n";
  appendFileSync(file, `${sep}${pattern}\n`);
}
