import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import type { Level } from "./auth";
import { apiFetch } from "./client";

/** Users of the panel and what each may do (admins only). */

export type Role = "admin" | "operator" | "viewer" | "custom";

export interface User {
  id: number;
  username: string;
  role: Role;
  enabled: boolean;
  /** Granted areas; an area not listed is out of reach. Admins have everything. */
  permissions: Record<string, Exclude<Level, "none">>;
  /** null: every server. */
  server_ids: number[] | null;
  two_factor_enabled: boolean;
  last_login_at: string | null;
  created_at: string;
  is_you: boolean;
}

export interface UserMeta {
  areas: string[];
  admin_only_areas: string[];
  roles: Role[];
  presets: Record<string, Record<string, Exclude<Level, "none">>>;
  hidden_when_limited: string[];
  read_only_when_limited: string[];
  password_min_length: number;
}

export interface AuditEvent {
  id: number;
  created_at: string;
  actor: string;
  action: string;
  target: string | null;
  detail: Record<string, unknown> | null;
}

export interface UserFields {
  role: Role;
  permissions: Record<string, string>;
  /** null: every server. */
  server_ids: number[] | null;
}

export const userKeys = {
  all: ["users"] as const,
  meta: ["users", "meta"] as const,
  audit: ["users", "audit"] as const,
};

export function useUsers() {
  return useQuery({ queryKey: userKeys.all, queryFn: () => apiFetch<User[]>("/users") });
}

export function useUserMeta() {
  return useQuery({
    queryKey: userKeys.meta,
    queryFn: () => apiFetch<UserMeta>("/users/meta"),
    staleTime: Infinity,
  });
}

export function useUserAudit(enabled: boolean) {
  return useQuery({
    queryKey: userKeys.audit,
    queryFn: () => apiFetch<AuditEvent[]>("/users/audit?limit=100"),
    enabled,
  });
}

function useUserMutation<V>(fn: (vars: V) => Promise<unknown>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: userKeys.all }),
  });
}

export function useCreateUser() {
  return useUserMutation(
    (body: UserFields & { username: string; password: string; admin_password: string }) =>
      apiFetch<User>("/users", { method: "POST", body }),
  );
}

export function useUpdateUser() {
  return useUserMutation(
    ({
      id,
      ...body
    }: Partial<UserFields> & { id: number; enabled?: boolean; admin_password: string }) =>
      apiFetch<User>(`/users/${id}`, { method: "PATCH", body }),
  );
}

export function useDeleteUser() {
  return useUserMutation(({ id, password }: { id: number; password: string }) =>
    apiFetch<void>(`/users/${id}/delete`, { method: "POST", body: { password } }),
  );
}

export function useResetUserPassword() {
  return useUserMutation(
    ({ id, ...body }: { id: number; new_password: string; admin_password: string }) =>
      apiFetch<void>(`/users/${id}/password`, { method: "POST", body }),
  );
}

export function useResetUserTwoFactor() {
  return useUserMutation(({ id, password }: { id: number; password: string }) =>
    apiFetch<void>(`/users/${id}/2fa/disable`, { method: "POST", body: { password } }),
  );
}
