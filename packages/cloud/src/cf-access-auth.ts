// Cloudflare Access JWT（Cf-Access-Jwt-Assertion）検証 AuthProvider（ADR-056）。
// Web Crypto API のみで RS256 署名と aud / iss / exp を検証する。
import type { AuthIdentity, AuthProvider } from "@ringi/server/control/auth";

export interface JwkKey {
  kid?: string;
  kty: string;
  n?: string;
  e?: string;
  alg?: string;
  use?: string;
}

export interface CfAccessOptions {
  teamDomain: string;
  aud: string;
  /** テスト用：JWKS の取得関数を差し替える */
  fetchJwks?: (url: string) => Promise<{ keys: JwkKey[] }>;
  /** テスト用：現在時刻（ミリ秒） */
  nowMs?: () => number;
}

function base64UrlToBytes(input: string): Uint8Array {
  const padded = input.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (input.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function parseJsonSegment<T>(seg: string): T | null {
  try {
    return JSON.parse(new TextDecoder().decode(base64UrlToBytes(seg))) as T;
  } catch {
    return null;
  }
}

function extractJwt(req: Request): string | null {
  const hdr = req.headers.get("cf-access-jwt-assertion")?.trim();
  if (hdr) return hdr;
  const cookie = req.headers.get("cookie") ?? "";
  for (const part of cookie.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === "CF_Authorization") {
      return part.slice(eq + 1).trim();
    }
  }
  return null;
}

export class CloudflareAccessAuthProvider implements AuthProvider {
  readonly mode = "external" as const;
  private readonly teamDomain: string;
  private readonly aud: string;
  private readonly fetchJwks: (url: string) => Promise<{ keys: JwkKey[] }>;
  private readonly nowMs: () => number;
  private cachedKeys: { keys: JwkKey[]; fetchedAt: number } | null = null;

  constructor(opts: CfAccessOptions) {
    this.teamDomain = opts.teamDomain.replace(/^https?:\/\//, "").replace(/\/$/, "");
    this.aud = opts.aud;
    this.nowMs = opts.nowMs ?? (() => Date.now());
    this.fetchJwks = opts.fetchJwks ?? (async (url) => {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`failed to fetch CF Access JWKS: ${res.status}`);
      return (await res.json()) as { keys: JwkKey[] };
    });
  }

  async authenticate(req: Request): Promise<AuthIdentity | null> {
    const jwt = extractJwt(req);
    if (!jwt) return null;
    const parts = jwt.split(".");
    if (parts.length !== 3) return null;
    const [headSeg, payloadSeg, sigSeg] = parts as [string, string, string];

    const header = parseJsonSegment<{ alg?: string; kid?: string }>(headSeg);
    const payload = parseJsonSegment<{
      email?: string;
      name?: string;
      aud?: string | string[];
      iss?: string;
      exp?: number;
      nbf?: number;
    }>(payloadSeg);
    if (!header || !payload || header.alg !== "RS256" || !payload.email) return null;

    const nowSec = Math.floor(this.nowMs() / 1000);
    if (typeof payload.exp !== "number" || payload.exp <= nowSec) return null;
    if (typeof payload.nbf === "number" && payload.nbf > nowSec + 60) return null;

    const expectedIss = `https://${this.teamDomain}`;
    if (payload.iss !== expectedIss) return null;

    const auds = Array.isArray(payload.aud) ? payload.aud : typeof payload.aud === "string" ? [payload.aud] : [];
    if (!auds.includes(this.aud)) return null;

    const keys = await this.getKeys(header.kid);
    const candidates = header.kid ? keys.filter((k) => k.kid === header.kid) : keys;
    if (candidates.length === 0) return null;

    const signingInput = new TextEncoder().encode(`${headSeg}.${payloadSeg}`);
    const sigBytes = base64UrlToBytes(sigSeg);

    for (const jwk of candidates) {
      if (jwk.kty !== "RSA") continue;
      try {
        const key = await crypto.subtle.importKey(
          "jwk",
          jwk as JsonWebKey,
          { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
          false,
          ["verify"],
        );
        const ok = await crypto.subtle.verify(
          "RSASSA-PKCS1-v1_5",
          key,
          new Uint8Array(sigBytes),
          new Uint8Array(signingInput),
        );
        if (ok) {
          const email = payload.email.trim().toLowerCase();
          return payload.name ? { email, displayName: payload.name } : { email };
        }
      } catch {
        continue;
      }
    }
    return null;
  }

  private async getKeys(kid?: string): Promise<JwkKey[]> {
    const now = this.nowMs();
    const fresh = this.cachedKeys && now - this.cachedKeys.fetchedAt < 3600_000;
    if (fresh && (!kid || this.cachedKeys!.keys.some((k) => k.kid === kid))) {
      return this.cachedKeys!.keys;
    }
    const data = await this.fetchJwks(`https://${this.teamDomain}/cdn-cgi/access/certs`);
    this.cachedKeys = { keys: data.keys ?? [], fetchedAt: now };
    return this.cachedKeys.keys;
  }
}
