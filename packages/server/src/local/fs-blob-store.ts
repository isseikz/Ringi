// Node.js 向けのファイルシステム BlobStore（~/.ringi/blobs/）。
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { contentTypeForPath, randomBlobId, type BlobEntry, type BlobStore } from "../control/blob-store.ts";

export class FsBlobStore implements BlobStore {
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  async put(data: Uint8Array, contentType: string, idHint?: string): Promise<{ id: string; url: string }> {
    const id = basename(idHint ?? randomBlobId(contentType));
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(join(this.dir, id), data);
    return { id, url: `/api/blobs/${id}` };
  }

  async get(id: string): Promise<BlobEntry | null> {
    const safe = basename(id);
    if (!safe || safe !== id) return null;
    try {
      const buf = readFileSync(join(this.dir, safe));
      return { data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), contentType: contentTypeForPath(safe) };
    } catch {
      return null;
    }
  }
}
