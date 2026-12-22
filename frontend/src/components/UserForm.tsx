import {
  Alert,
  PasswordInput,
  SegmentedControl,
  Stack,
  Table,
  Text,
  TextInput,
} from "@mantine/core";
import { useTranslation } from "react-i18next";

import type { Level } from "../api/auth";
import { ApiError } from "../api/client";
import { type Role, type User, type UserMeta } from "../api/users";
import { ServerLimitPicker } from "./ApiShared";
import { Lock } from "./Icons";

const FULL: Level = "write";
const NO_ACCESS: Level = "none";

export type Grants = Record<string, Exclude<Level, "none">>;

export interface UserDraft {
  username: string;
  password: string;
  role: Role;
  grants: Grants;
  /** null: every server. */
  servers: number[] | null;
  adminPassword: string;
}

export function emptyDraft(meta: UserMeta): UserDraft {
  return {
    username: "",
    password: "",
    role: "viewer",
    grants: { ...meta.presets.viewer },
    servers: null,
    adminPassword: "",
  };
}

export function draftOf(user: User): UserDraft {
  return {
    username: user.username,
    password: "",
    role: user.role,
    grants: { ...user.permissions },
    servers: user.server_ids,
    adminPassword: "",
  };
}

/** The role a set of grants amounts to: a preset when it is exactly that, else custom. */
export function roleOf(meta: UserMeta, grants: Grants): Role {
  const same = (a: Grants, b: Grants) =>
    Object.keys(a).length === Object.keys(b).length &&
    Object.entries(a).every(([area, level]) => b[area] === level);
  const preset = (["operator", "viewer"] as const).find((name) =>
    same(grants, meta.presets[name] as Grants),
  );
  return preset ?? "custom";
}

/** The message for a field of the request. `password` is both the new user's password and (on
 * a wrong one) the confirming admin's: `confirming` picks which of the two is meant. */
export function fieldError(
  t: (k: string) => string,
  error: unknown,
  field: string,
  confirming?: boolean,
): string | undefined {
  if (!(error instanceof ApiError) || !error.fields?.[field]) return undefined;
  const code = error.fields[field];
  if (confirming !== undefined && (code === "wrong_password") !== confirming) return undefined;
  return t(`users.validation.${code}`);
}

/** The level an area really has with the chosen servers (as the server will enforce it). */
export function shownLevel(
  meta: UserMeta,
  limited: boolean,
  area: string,
  level: Level,
): { level: Level; note: "hidden" | "readOnly" | null } {
  if (limited && meta.hidden_when_limited.includes(area)) return { level: "none", note: "hidden" };
  if (limited && meta.read_only_when_limited.includes(area) && level === "write") {
    return { level: "read", note: "readOnly" };
  }
  return { level, note: null };
}

/** The matrix: one row per area of the panel, none / read / change. */
export function PermissionMatrix(props: {
  meta: UserMeta;
  role: Role;
  grants: Grants;
  limited: boolean;
  onChange: (grants: Grants) => void;
}) {
  const { t } = useTranslation();
  const { meta, grants } = props;
  const admin = props.role === "admin";
  return (
    <Table.ScrollContainer minWidth={420}>
      <Table verticalSpacing={6} aria-label={t("users.access")}>
        <Table.Thead>
          <Table.Tr>
            <Table.Th>{t("users.area")}</Table.Th>
            <Table.Th>{t("users.level")}</Table.Th>
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {meta.areas.map((area) => {
            const own: Level = admin ? FULL : (grants[area] ?? NO_ACCESS);
            const shown = shownLevel(meta, props.limited, area, own);
            return (
              <Table.Tr key={area} data-testid={`area-${area}`}>
                <Table.Td>
                  <Text size="sm" fw={500}>
                    {t(`users.areas.${area}.label`)}
                  </Text>
                  <Text size="xs" c="dimmed">
                    {shown.note && !admin
                      ? t(`users.limited.${shown.note}`)
                      : t(`users.areas.${area}.hint`)}
                  </Text>
                </Table.Td>
                <Table.Td>
                  <SegmentedControl
                    size="xs"
                    disabled={admin || shown.note === "hidden"}
                    aria-label={t(`users.areas.${area}.label`)}
                    value={shown.level}
                    onChange={(value) => {
                      const next = { ...grants };
                      if (value === "none") delete next[area];
                      else next[area] = value as "read" | "write";
                      props.onChange(next);
                    }}
                    data={[
                      { value: "none", label: t("users.levels.none") },
                      { value: "read", label: t("users.levels.read") },
                      {
                        value: "write",
                        label: t("users.levels.write"),
                        disabled: shown.note === "readOnly",
                      },
                    ]}
                  />
                </Table.Td>
              </Table.Tr>
            );
          })}
        </Table.Tbody>
      </Table>
    </Table.ScrollContainer>
  );
}

/** Everything about one user's access: name, password, role, servers, areas. */
export function UserFields(props: {
  meta: UserMeta;
  draft: UserDraft;
  editing: User | null;
  error: unknown;
  onChange: (draft: UserDraft) => void;
}) {
  const { t } = useTranslation();
  const { meta, draft, editing } = props;
  const set = (patch: Partial<UserDraft>) => props.onChange({ ...draft, ...patch });
  const admin = draft.role === "admin";
  const roles = meta.roles;
  return (
    <Stack gap="md">
      {!editing && (
        <>
          <TextInput
            label={t("users.username")}
            description={t("users.usernameHint")}
            value={draft.username}
            onChange={(e) => set({ username: e.currentTarget.value })}
            maxLength={64}
            error={fieldError(t, props.error, "username")}
            autoComplete="off"
            data-autofocus
            required
          />
          <PasswordInput
            label={t("users.password")}
            description={t("users.passwordHint", { n: meta.password_min_length })}
            value={draft.password}
            onChange={(e) => set({ password: e.currentTarget.value })}
            error={fieldError(t, props.error, "password", false)}
            autoComplete="new-password"
            required
          />
        </>
      )}
      <div>
        <Text size="sm" fw={500} mb={6}>
          {t("users.role")}
        </Text>
        <SegmentedControl
          fullWidth
          value={draft.role}
          onChange={(value) => {
            const role = value as Role;
            if (role === "operator" || role === "viewer") {
              set({ role, grants: { ...(meta.presets[role] as Grants) } });
            } else {
              set({ role, servers: role === "admin" ? null : draft.servers });
            }
          }}
          data={roles.map((role) => ({ value: role, label: t(`users.roles.${role}`) }))}
        />
        <Text size="xs" c="dimmed" mt={6}>
          {t(`users.rolesHint.${draft.role}`)}
        </Text>
      </div>
      {admin ? (
        <Alert color="orange" variant="light" icon={<Lock size={18} />}>
          {t("users.adminWarning")}
        </Alert>
      ) : (
        <ServerLimitPicker
          label={t("users.servers")}
          allHint={t("users.serversAllHint")}
          someHint={t("users.serversSomeHint")}
          value={draft.servers}
          onChange={(servers) => set({ servers })}
          error={fieldError(t, props.error, "server_ids") ?? null}
        />
      )}
      <div>
        <Text size="sm" fw={500} mb={6}>
          {t("users.access")}
        </Text>
        <PermissionMatrix
          meta={meta}
          role={draft.role}
          grants={draft.grants}
          limited={draft.servers !== null && !admin}
          onChange={(grants) => set({ grants, role: admin ? draft.role : roleOf(meta, grants) })}
        />
        {!admin && (
          <Text size="xs" c="dimmed" mt={6}>
            {t("users.adminOnlyNote")}
          </Text>
        )}
      </div>
      <PasswordInput
        label={t("users.adminPassword")}
        description={t("users.adminPasswordHint")}
        value={draft.adminPassword}
        onChange={(e) => set({ adminPassword: e.currentTarget.value })}
        error={fieldError(t, props.error, "password", true)}
        autoComplete="current-password"
        required
      />
    </Stack>
  );
}

/** Whether a draft can be saved. */
export function draftValid(meta: UserMeta, draft: UserDraft, editing: User | null): boolean {
  if (!draft.adminPassword) return false;
  if (draft.servers !== null && draft.role !== "admin" && draft.servers.length === 0) return false;
  if (editing) return true;
  return draft.username.trim().length > 0 && draft.password.length >= meta.password_min_length;
}
