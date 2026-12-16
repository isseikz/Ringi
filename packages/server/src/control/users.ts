// ユーザー・部メンバー・招待・ランナー管理と権限判定（ADR-056）。
import type {
  AcceptInvitationRequest, CreateInvitationRequest, Invitation, MemberRole,
  ProjectMember, RunnerInfo, UpdateProfileRequest, UserProfile,
} from "@ringi/core";
import type { Clock } from "../clock.ts";
import { ulid } from "../clock.ts";
import { LOCAL_USER_EMAIL, LOCAL_USER_ID, type AuthIdentity } from "./auth.ts";
import { randomToken, sha256Hex } from "./crypto.ts";
import { PlaneError } from "./errors.ts";
import { tx, type SqlDatabase } from "./sql.ts";

interface UserRow {
  id: string;
  email: string;
  display_name: string;
  stamp_text: string;
  role_title: string;
  is_admin: number;
  created_at: string;
}

interface MemberRow {
  project_id: string;
  user_id: string;
  email: string;
  display_name: string;
  stamp_text: string;
  role_title: string;
  role: MemberRole;
  joined_at: string;
}

interface InvitationRow {
  token: string;
  project_id: string;
  project_name: string | null;
  role: MemberRole;
  created_by: string;
  expires_at: string;
  used_by: string | null;
  used_at: string | null;
}

interface RunnerRow {
  id: string;
  name: string;
  status: "online" | "offline";
  last_seen_at: string | null;
  created_at: string;
}

function toUser(r: UserRow): UserProfile {
  return {
    id: r.id,
    email: r.email,
    display_name: r.display_name,
    stamp_text: r.stamp_text,
    role_title: r.role_title,
    is_admin: r.is_admin === 1,
    created_at: r.created_at,
  };
}

function toMember(r: MemberRow): ProjectMember {
  return {
    project_id: r.project_id,
    user_id: r.user_id,
    email: r.email,
    display_name: r.display_name,
    stamp_text: r.stamp_text,
    role_title: r.role_title,
    role: r.role,
    joined_at: r.joined_at,
  };
}

function toInvitation(r: InvitationRow): Invitation {
  const out: Invitation = {
    token: r.token,
    project_id: r.project_id,
    role: r.role,
    created_by: r.created_by,
    expires_at: r.expires_at,
  };
  if (r.project_name !== null) out.project_name = r.project_name;
  if (r.used_by !== null) out.used_by = r.used_by;
  if (r.used_at !== null) out.used_at = r.used_at;
  return out;
}

function toRunner(r: RunnerRow): RunnerInfo {
  const out: RunnerInfo = {
    id: r.id,
    name: r.name,
    status: r.status,
    created_at: r.created_at,
  };
  if (r.last_seen_at !== null) out.last_seen_at = r.last_seen_at;
  return out;
}

function defaultStampText(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "社長";
  return [...trimmed].slice(0, 2).join("");
}

/** 既定のローカル社長ユーザー（無認証モード用）を確実に作成して返す */
export function ensureLocalUser(db: SqlDatabase, clock: Clock): UserProfile {
  return ensureUser(db, clock, { email: LOCAL_USER_EMAIL, displayName: "社長" }, { forceId: LOCAL_USER_ID, forceAdmin: true });
}

/** 認証済み ID に対応するユーザーを取得・自動作成する。最初のユーザーまたは adminEmails に含まれる場合は admin */
export function ensureUser(
  db: SqlDatabase,
  clock: Clock,
  identity: AuthIdentity,
  opts?: { adminEmails?: readonly string[]; forceId?: string; forceAdmin?: boolean },
): UserProfile {
  const email = identity.email.trim().toLowerCase();
  const existing = db.prepare(
    "SELECT id, email, display_name, stamp_text, role_title, is_admin, created_at FROM users WHERE email = ?",
  ).get(email) as UserRow | undefined;
  if (existing) {
    if (opts?.forceAdmin && existing.is_admin === 0) {
      db.prepare("UPDATE users SET is_admin = 1 WHERE id = ?").run(existing.id);
      return toUser({ ...existing, is_admin: 1 });
    }
    return toUser(existing);
  }

  return tx(db, () => {
    const countRow = db.prepare("SELECT count(*) AS n FROM users").get() as { n: number };
    const adminList = (opts?.adminEmails ?? []).map((e) => e.trim().toLowerCase());
    const isAdmin =
      opts?.forceAdmin === true ||
      adminList.includes(email) ||
      (adminList.length === 0 && countRow.n === 0);

    const now = clock.now();
    const id = opts?.forceId ?? `usr_${ulid(Date.parse(now))}`;
    const displayName = identity.displayName?.trim() || email.split("@")[0] || "ユーザー";
    const stampText = isAdmin && displayName === "社長" ? "社長" : defaultStampText(displayName);
    const roleTitle = isAdmin ? "社長" : "";

    db.prepare(
      "INSERT INTO users (id, email, display_name, stamp_text, role_title, is_admin, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(id, email, displayName, stampText, roleTitle, isAdmin ? 1 : 0, now);

    return {
      id,
      email,
      display_name: displayName,
      stamp_text: stampText,
      role_title: roleTitle,
      is_admin: isAdmin,
      created_at: now,
    };
  });
}

export function getUser(db: SqlDatabase, userId: string): UserProfile | undefined {
  const r = db.prepare(
    "SELECT id, email, display_name, stamp_text, role_title, is_admin, created_at FROM users WHERE id = ?",
  ).get(userId) as UserRow | undefined;
  return r ? toUser(r) : undefined;
}

export function updateProfile(db: SqlDatabase, userId: string, req: UpdateProfileRequest): UserProfile {
  const cur = getUser(db, userId);
  if (!cur) throw new PlaneError("not_found", `user not found: ${userId}`);
  const displayName = req.display_name?.trim() || cur.display_name;
  const stampText = req.stamp_text?.trim() || cur.stamp_text;
  const roleTitle = req.role_title !== undefined ? req.role_title.trim() : cur.role_title;
  db.prepare("UPDATE users SET display_name = ?, stamp_text = ?, role_title = ? WHERE id = ?").run(
    displayName, stampText, roleTitle, userId,
  );
  return { ...cur, display_name: displayName, stamp_text: stampText, role_title: roleTitle };
}

// ── 部メンバーと権限 ────────────────────────────────────

export function listProjectMembers(db: SqlDatabase, projectId: string): ProjectMember[] {
  const rows = db.prepare(
    `SELECT pm.project_id, pm.user_id, u.email, u.display_name, u.stamp_text, u.role_title, pm.role, pm.joined_at
     FROM project_members AS pm
     JOIN users AS u ON u.id = pm.user_id
     WHERE pm.project_id = ?
     ORDER BY (pm.role = 'owner') DESC, pm.joined_at ASC, pm.user_id ASC`,
  ).all(projectId) as unknown as MemberRow[];
  return rows.map(toMember);
}

export function addProjectMember(
  db: SqlDatabase,
  clock: Clock,
  projectId: string,
  userId: string,
  role: MemberRole,
): ProjectMember {
  const p = db.prepare("SELECT id FROM projects WHERE id = ?").get(projectId);
  if (!p) throw new PlaneError("not_found", `project not found: ${projectId}`);
  const u = getUser(db, userId);
  if (!u) throw new PlaneError("not_found", `user not found: ${userId}`);

  const now = clock.now();
  db.prepare(
    `INSERT INTO project_members (project_id, user_id, role, joined_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(project_id, user_id) DO UPDATE SET role = excluded.role`,
  ).run(projectId, userId, role, now);

  const row = db.prepare(
    `SELECT pm.project_id, pm.user_id, u.email, u.display_name, u.stamp_text, u.role_title, pm.role, pm.joined_at
     FROM project_members AS pm JOIN users AS u ON u.id = pm.user_id
     WHERE pm.project_id = ? AND pm.user_id = ?`,
  ).get(projectId, userId) as MemberRow;
  return toMember(row);
}

export function removeProjectMember(db: SqlDatabase, projectId: string, userId: string): void {
  const res = db.prepare("DELETE FROM project_members WHERE project_id = ? AND user_id = ?").run(projectId, userId);
  if (Number(res.changes) === 0) throw new PlaneError("not_found", `member not found: ${userId}`);
}

/** ユーザーがその部にアクセス（閲覧・決裁・メモ）できるか */
export function canAccessProject(db: SqlDatabase, user: UserProfile, projectId: string): boolean {
  if (user.is_admin) return true;
  const row = db.prepare("SELECT 1 FROM project_members WHERE project_id = ? AND user_id = ?").get(projectId, user.id);
  return row !== undefined;
}

/** ユーザーがその部を管理（起動/停止・設定・招待）できるか */
export function canManageProject(db: SqlDatabase, user: UserProfile, projectId: string): boolean {
  if (user.is_admin) return true;
  const row = db.prepare("SELECT role FROM project_members WHERE project_id = ? AND user_id = ?").get(projectId, user.id) as
    | { role: MemberRole }
    | undefined;
  return row?.role === "owner";
}

/** ユーザーがアクセス可能な部 ID の集合（admin は null＝制限なし） */
export function accessibleProjectIds(db: SqlDatabase, user: UserProfile): Set<string> | null {
  if (user.is_admin) return null;
  const rows = db.prepare("SELECT project_id FROM project_members WHERE user_id = ?").all(user.id) as { project_id: string }[];
  return new Set(rows.map((r) => r.project_id));
}

// ── 招待 ────────────────────────────────────────────────

export function createInvitation(
  db: SqlDatabase,
  clock: Clock,
  projectId: string,
  createdBy: string,
  req: CreateInvitationRequest,
): Invitation {
  const p = db.prepare("SELECT id, display_name FROM projects WHERE id = ?").get(projectId) as
    | { id: string; display_name: string }
    | undefined;
  if (!p) throw new PlaneError("not_found", `project not found: ${projectId}`);
  const token = randomToken(24);
  const nowMs = Date.parse(clock.now());
  const expiresAt = new Date(nowMs + req.expires_in_hours * 3600_000).toISOString();
  db.prepare(
    "INSERT INTO invitations (token, project_id, role, created_by, expires_at) VALUES (?, ?, ?, ?, ?)",
  ).run(token, projectId, req.role, createdBy, expiresAt);
  return {
    token,
    project_id: projectId,
    project_name: p.display_name,
    role: req.role,
    created_by: createdBy,
    expires_at: expiresAt,
  };
}

export function listInvitations(db: SqlDatabase, projectId: string): Invitation[] {
  const rows = db.prepare(
    `SELECT i.token, i.project_id, p.display_name AS project_name, i.role, i.created_by, i.expires_at, i.used_by, i.used_at
     FROM invitations AS i LEFT JOIN projects AS p ON p.id = i.project_id
     WHERE i.project_id = ?
     ORDER BY i.expires_at DESC`,
  ).all(projectId) as unknown as InvitationRow[];
  return rows.map(toInvitation);
}

export function getInvitation(db: SqlDatabase, token: string): Invitation {
  const row = db.prepare(
    `SELECT i.token, i.project_id, p.display_name AS project_name, i.role, i.created_by, i.expires_at, i.used_by, i.used_at
     FROM invitations AS i LEFT JOIN projects AS p ON p.id = i.project_id
     WHERE i.token = ?`,
  ).get(token) as InvitationRow | undefined;
  if (!row) throw new PlaneError("not_found", `invitation not found`);
  return toInvitation(row);
}

export function acceptInvitation(
  db: SqlDatabase,
  clock: Clock,
  token: string,
  user: UserProfile,
  req: AcceptInvitationRequest,
): { project_id: string; member: ProjectMember } {
  return tx(db, () => {
    const inv = getInvitation(db, token);
    if (inv.used_at) throw new PlaneError("conflict", "invitation already used");
    if (Date.parse(inv.expires_at) < Date.parse(clock.now())) {
      throw new PlaneError("conflict", "invitation expired");
    }
    if (req.display_name || req.stamp_text || req.role_title !== undefined) {
      updateProfile(db, user.id, req);
    }
    // 招待を発行した管理者（owner）がまだ project_members にいなければ、連名押印の枠に出るよう自動で owner 登録する
    const creatorMember = db.prepare(
      "SELECT 1 FROM project_members WHERE project_id = ? AND user_id = ?",
    ).get(inv.project_id, inv.created_by);
    if (!creatorMember) {
      const creator = getUser(db, inv.created_by);
      if (creator) addProjectMember(db, clock, inv.project_id, creator.id, "owner");
    }
    const member = addProjectMember(db, clock, inv.project_id, user.id, inv.role);
    db.prepare("UPDATE invitations SET used_by = ?, used_at = ? WHERE token = ?").run(
      user.id, clock.now(), token,
    );
    return { project_id: inv.project_id, member };
  });
}

// ── ランナー管理 ────────────────────────────────────────

export function createRunner(db: SqlDatabase, clock: Clock, name: string): { runner: RunnerInfo; token: string } {
  const now = clock.now();
  const id = `rnr_${ulid(Date.parse(now))}`;
  const token = `rng_${randomToken(28)}`;
  db.prepare(
    "INSERT INTO runners (id, name, token_hash, status, created_at) VALUES (?, ?, ?, 'offline', ?)",
  ).run(id, name.trim(), sha256Hex(token), now);
  return {
    runner: { id, name: name.trim(), status: "offline", created_at: now },
    token,
  };
}

export function listRunners(db: SqlDatabase): RunnerInfo[] {
  const rows = db.prepare(
    "SELECT id, name, status, last_seen_at, created_at FROM runners ORDER BY created_at ASC",
  ).all() as unknown as RunnerRow[];
  return rows.map(toRunner);
}

export function authenticateRunner(db: SqlDatabase, token: string): RunnerInfo | undefined {
  const row = db.prepare(
    "SELECT id, name, status, last_seen_at, created_at FROM runners WHERE token_hash = ?",
  ).get(sha256Hex(token)) as RunnerRow | undefined;
  return row ? toRunner(row) : undefined;
}

export function setRunnerStatus(
  db: SqlDatabase,
  clock: Clock,
  runnerId: string,
  status: "online" | "offline",
): void {
  db.prepare("UPDATE runners SET status = ?, last_seen_at = ? WHERE id = ?").run(status, clock.now(), runnerId);
}
