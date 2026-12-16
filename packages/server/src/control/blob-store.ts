// 稟議書の添付画像などを保存・取得する抽象ストレージ（ADR-055・ADR-061）。
// Node.js ローカル運用ではファイルシステム、Cloudflare Workers では R2 実装を使う。

export interface BlobEntry {
  data: Uint8Array;
  contentType: string;
}

export interface BlobStore {
  put(data: Uint8Array, contentType: string, idHint?: string): Promise<{ id: string; url: string }>;
  get(id: string): Promise<BlobEntry | null>;
}

const ALLOWED_TYPES: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/svg+xml": "svg",
};

export function extensionForContentType(contentType: string): string {
  const base = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  return ALLOWED_TYPES[base] ?? "bin";
}

export function contentTypeForPath(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  return "application/octet-stream";
}

export function randomBlobId(contentType: string): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `blob_${hex}.${extensionForContentType(contentType)}`;
}

/** テスト・インメモリ用の BlobStore */
export class MemoryBlobStore implements BlobStore {
  private readonly items = new Map<string, BlobEntry>();

  async put(data: Uint8Array, contentType: string, idHint?: string): Promise<{ id: string; url: string }> {
    const id = idHint ?? randomBlobId(contentType);
    this.items.set(id, { data: new Uint8Array(data), contentType });
    return { id, url: `/api/blobs/${id}` };
  }

  async get(id: string): Promise<BlobEntry | null> {
    return this.items.get(id) ?? null;
  }
}
