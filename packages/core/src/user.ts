// マルチユーザー（ユーザープロフィール・部メンバー・招待・ランナー）。
import { z } from "zod";
import { IsoDateTime, MemberRole, ProjectId, UserId } from "./common.ts";

export const UserProfile = z.object({
  id: UserId,
  email: z.string().min(1),
  display_name: z.string().min(1).max(40),
  /** 決裁机のハンコに刻む文字（1〜4文字。例：「社長」「花子」「副」） */
  stamp_text: z.string().min(1).max(4),
  role_title: z.string().max(20).default(""),
  is_admin: z.boolean(),
  created_at: IsoDateTime,
});
export type UserProfile = z.infer<typeof UserProfile>;

export const UpdateProfileRequest = z.object({
  display_name: z.string().min(1).max(40).optional(),
  stamp_text: z.string().min(1).max(4).optional(),
  role_title: z.string().max(20).optional(),
});
export type UpdateProfileRequest = z.infer<typeof UpdateProfileRequest>;

export const ProjectMember = z.object({
  project_id: ProjectId,
  user_id: UserId,
  email: z.string().min(1),
  display_name: z.string().min(1),
  stamp_text: z.string().min(1),
  role_title: z.string().default(""),
  role: MemberRole,
  joined_at: IsoDateTime,
});
export type ProjectMember = z.infer<typeof ProjectMember>;

export const Invitation = z.object({
  token: z.string().min(1),
  project_id: ProjectId,
  project_name: z.string().optional(),
  role: MemberRole,
  created_by: UserId,
  expires_at: IsoDateTime,
  used_by: UserId.optional(),
  used_at: IsoDateTime.optional(),
});
export type Invitation = z.infer<typeof Invitation>;

export const CreateInvitationRequest = z.object({
  role: MemberRole.default("approver"),
  expires_in_hours: z.number().int().min(1).max(720).default(168),
});
export type CreateInvitationRequest = z.infer<typeof CreateInvitationRequest>;

export const AcceptInvitationRequest = z.object({
  display_name: z.string().min(1).max(40).optional(),
  stamp_text: z.string().min(1).max(4).optional(),
  role_title: z.string().max(20).optional(),
});
export type AcceptInvitationRequest = z.infer<typeof AcceptInvitationRequest>;

export const RunnerInfo = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  status: z.enum(["online", "offline"]),
  last_seen_at: IsoDateTime.optional(),
  created_at: IsoDateTime,
});
export type RunnerInfo = z.infer<typeof RunnerInfo>;
