// 認証プロバイダ境界（ADR-056）。
// 認証（誰か）は外部サービスに委譲し、認可（部メンバー・ロール）は Ringi DB が持つ。

export interface AuthIdentity {
  email: string;
  displayName?: string;
}

export interface AuthProvider {
  readonly mode: "none" | "external";
  authenticate(req: Request): Promise<AuthIdentity | null>;
}

export const LOCAL_USER_EMAIL = "local@ringi.local";
export const LOCAL_USER_ID = "usr_local";

/** 認証なし（従来のローカル単一プロセス運用向け）。常に既定のローカル社長として扱う */
export class NoAuthProvider implements AuthProvider {
  readonly mode = "none" as const;

  async authenticate(): Promise<AuthIdentity> {
    return { email: LOCAL_USER_EMAIL, displayName: "社長" };
  }
}

/** テスト・信頼済みリバースプロキシ向けのヘッダ認証 */
export class HeaderAuthProvider implements AuthProvider {
  readonly mode = "external" as const;
  private readonly emailHeader: string;
  private readonly nameHeader: string;

  constructor(opts?: { emailHeader?: string; nameHeader?: string }) {
    this.emailHeader = opts?.emailHeader ?? "x-ringi-user-email";
    this.nameHeader = opts?.nameHeader ?? "x-ringi-user-name";
  }

  async authenticate(req: Request): Promise<AuthIdentity | null> {
    const email = req.headers.get(this.emailHeader)?.trim().toLowerCase();
    if (!email) return null;
    const rawName = req.headers.get(this.nameHeader)?.trim();
    let displayName: string | undefined;
    if (rawName) {
      try {
        displayName = decodeURIComponent(rawName);
      } catch {
        displayName = rawName;
      }
    }
    return displayName ? { email, displayName } : { email };
  }
}
