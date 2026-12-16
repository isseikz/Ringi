// Cloudflare Workers / Durable Objects / R2 の最小型定義（ランタイム依存なしで型検査・テスト可能にする）。

export interface DoSqlCursor {
  toArray(): Record<string, unknown>[];
  one(): Record<string, unknown>;
  readonly rowsWritten: number;
}

export interface DoSqlStorage {
  exec(query: string, ...bindings: unknown[]): DoSqlCursor;
}

export interface DoStorageLike {
  readonly sql: DoSqlStorage;
  transactionSync<T>(closure: () => T): T;
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number | Date): Promise<void>;
}

export interface CfWebSocket {
  send(message: string): void;
  close(code?: number, reason?: string): void;
  accept?(): void;
}

export interface DoStateLike {
  readonly storage: DoStorageLike;
  acceptWebSocket(ws: CfWebSocket, tags?: string[]): void;
  getWebSockets(tag?: string): CfWebSocket[];
  getTags(ws: CfWebSocket): string[];
}

export interface R2ObjectBodyLike {
  arrayBuffer(): Promise<ArrayBuffer>;
  httpMetadata?: { contentType?: string };
}

export interface R2BucketLike {
  put(key: string, value: ArrayBuffer | Uint8Array, options?: { httpMetadata?: { contentType?: string } }): Promise<unknown>;
  get(key: string): Promise<R2ObjectBodyLike | null>;
}

export interface DoStubLike {
  fetch(request: Request): Promise<Response>;
}

export interface DoNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): DoStubLike;
}

export interface AssetsBindingLike {
  fetch(request: Request): Promise<Response>;
}

export interface CloudEnv {
  RINGI_PLANE: DoNamespaceLike;
  RINGI_BLOBS?: R2BucketLike;
  ASSETS?: AssetsBindingLike;
  RINGI_AUTH_MODE?: string;
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_AUD?: string;
  RINGI_ADMIN_EMAILS?: string;
}
