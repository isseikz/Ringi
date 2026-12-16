// ログイン中のユーザー情報（/api/me）をアプリ全体で共有するストア（D7）。
import { api, type UpdateProfileRequest, type UserProfile } from "./api.ts";

class MeStore {
  user = $state<UserProfile | undefined>(undefined);
  authMode = $state<"none" | "external">("none");
  loaded = $state(false);
  error = $state("");

  get isAdmin(): boolean {
    return this.user?.is_admin ?? true;
  }

  async load(): Promise<void> {
    try {
      const r = await api.me();
      this.user = r.user;
      this.authMode = r.auth_mode;
      this.error = "";
    } catch (e) {
      this.error = e instanceof Error ? e.message : String(e);
    } finally {
      this.loaded = true;
    }
  }

  async update(req: UpdateProfileRequest): Promise<boolean> {
    const updated = await api.updateMe(req);
    this.user = updated;
    return true;
  }
}

export const me = new MeStore();
