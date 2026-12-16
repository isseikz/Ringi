// Cloudflare R2 向けの BlobStore 実装（ADR-055・ADR-061）。
import { randomBlobId, type BlobEntry, type BlobStore } from "@ringi/server/control/blob-store";
import type { R2BucketLike } from "./cf-env.ts";

export class R2BlobStore implements BlobStore {
  private readonly bucket: R2BucketLike;

  constructor(bucket: R2BucketLike) {
    this.bucket = bucket;
  }

  async put(data: Uint8Array, contentType: string, idHint?: string): Promise<{ id: string; url: string }> {
    const id = idHint ?? randomBlobId(contentType);
    await this.bucket.put(id, data, { httpMetadata: { contentType } });
    return { id, url: `/api/blobs/${id}` };
  }

  async get(id: string): Promise<BlobEntry | null> {
    if (!id || id.includes("/") || id.includes("..")) return null;
    const obj = await this.bucket.get(id);
    if (!obj) return null;
    const buf = new Uint8Array(await obj.arrayBuffer());
    return {
      data: buf,
      contentType: obj.httpMetadata?.contentType ?? "application/octet-stream",
    };
  }
}
