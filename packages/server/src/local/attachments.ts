// escalate のローカル画像添付（attachments[].path）を安全に読み込んでアップロードし、url に差し替える（ADR-060・ADR-061）。
import { readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { contentTypeForPath } from "../control/blob-store.ts";

export type UploadBlobFn = (data: Uint8Array, contentType: string) => Promise<{ url: string }>;

const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

/** リポジトリ内相対パスを検証して読み込む。リポジトリ外への参照は拒否する */
export function readRepoAttachment(repoPath: string, relPath: string): { data: Uint8Array; contentType: string } {
  if (isAbsolute(relPath)) throw new Error(`attachment path must be relative: ${relPath}`);
  const root = resolve(repoPath);
  const abs = resolve(root, relPath);
  const rel = relative(root, abs);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`attachment path escapes repo root: ${relPath}`);
  }
  const buf = readFileSync(abs);
  if (buf.byteLength > MAX_ATTACHMENT_BYTES) {
    throw new Error(`attachment exceeds 10MB: ${relPath}`);
  }
  return {
    data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
    contentType: contentTypeForPath(abs),
  };
}

/** escalate ツールの arguments に含まれる image.path をアップロードして image.url に変換する */
export async function resolveEscalateAttachments(
  repoPath: string | undefined,
  args: unknown,
  upload: UploadBlobFn,
): Promise<unknown> {
  if (!repoPath || !args || typeof args !== "object" || Array.isArray(args)) return args;
  const rec = args as Record<string, unknown>;
  const list = rec["attachments"];
  if (!Array.isArray(list) || list.length === 0) return args;

  const resolved: unknown[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      resolved.push(item);
      continue;
    }
    const a = item as Record<string, unknown>;
    if (a["kind"] === "image" && typeof a["path"] === "string" && typeof a["url"] !== "string") {
      const { data, contentType } = readRepoAttachment(repoPath, a["path"]);
      const uploaded = await upload(data, contentType);
      const next: Record<string, unknown> = { kind: "image", url: uploaded.url };
      if (typeof a["caption"] === "string") next["caption"] = a["caption"];
      resolved.push(next);
    } else {
      resolved.push(item);
    }
  }
  return { ...rec, attachments: resolved };
}
