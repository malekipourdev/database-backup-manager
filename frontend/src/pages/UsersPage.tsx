import {
  ActionIcon,
  Alert,
  Badge,
  Button,
  Group,
  Menu,
  Modal,
  Paper,
  PasswordInput,
  Stack,
  Table,
  Tabs,
  Text,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import type { TFunction } from "i18next";
import { useState } from "react";
import { useTranslation } from "react-i18next";

import { errorMessage } from "../api/client";
import {
  type AuditEvent,
  type User,
  type UserMeta,
  useCreateUser,
  useDeleteUser,
  useResetUserPassword,
  useResetUserTwoFactor,
  useUpdateUser,
  useUserAudit,
  useUserMeta,
  useUsers,
} from "../api/users";
import { ServerLimitSummary } from "../components/ApiShared";
import { PageHeader } from "../components/PageHeader";
import {
  type UserDraft,
  UserFields,
  draftOf,
  draftValid,
  emptyDraft,
  fieldError,
} from "../components/UserForm";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { DotsThree, Plus, ShieldCheck } from "../components/Icons";
import { formatDateTime } from "../i18n";

const PASSWORD_FIELD = "password";

const ROLE_COLOR: Record<string, string> = {
  admin: "red",
  operator: "blue",
  viewer: "teal",
  custom: "grape",
};

function UserModal(props: {
  meta: UserMeta;
  editing: User | null;
  opened: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const create = useCreateUser();
  const update = useUpdateUser();
  const { editing, meta } = props;
  const passwordError = fieldError(t, update.error ?? create.error, PASSWORD_FIELD);
  const [draft, setDraft] = useState<UserDraft>(() =>
    editing ? draftOf(editing) : emptyDraft(meta),
  );
  const mutation = editing ? update : create;
  const submit = () => {
    const common = {
      role: draft.role,
      permissions: draft.role === "admin" ? {} : draft.grants,
      server_ids: draft.role === "admin" ? null : draft.servers,
      admin_password: draft.adminPassword,
    };
    const done = () => {
      notifications.show({
        color: "green",
        message: t(editing ? "users.saved" : "users.created"),
      });
      props.onClose();
    };
    if (editing) update.mutate({ id: editing.id, ...common }, { onSuccess: done });
    else
      create.mutate(
        { ...common, username: draft.username.trim(), password: draft.password },
        { onSuccess: done },
      );
  };
  return (
    <Modal
      opened={props.opened}
      onClose={props.onClose}
      size="lg"
      title={editing ? t("users.editTitle", { name: editing.username }) : t("users.newTitle")}
    >
      <Stack gap="md">
        <UserFields
          meta={meta}
          draft={draft}
          editing={editing}
          error={mutation.error}
          onChange={setDraft}
        />
        {mutation.isError && !passwordError && (
          <Alert color="red" variant="light">
            {errorMessage(t, mutation.error)}
          </Alert>
        )}
        <Group justify="flex-end">
          <Button variant="default" onClick={props.onClose} disabled={mutation.isPending}>
            {t("common.cancel")}
          </Button>
          <Button
            onClick={submit}
            loading={mutation.isPending}
            disabled={!draftValid(meta, draft, editing)}
          >
            {editing ? t("common.save") : t("users.create")}
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

/** Asks for your own password (and a new one) before a sensitive change to another user. */
function PasswordResetModal(props: { user: User; meta: UserMeta; onClose: () => void }) {
  const { t } = useTranslation();
  const reset = useResetUserPassword();
  const [next, setNext] = useState("");
  const [mine, setMine] = useState("");
  const confirmError = fieldError(t, reset.error, PASSWORD_FIELD, true);
  return (
    <Modal
      opened
      onClose={props.onClose}
      title={t("users.resetTitle", { name: props.user.username })}
    >
      <Stack gap="md">
        <Text size="sm">{t("users.resetBody")}</Text>
        <PasswordInput
          label={t("users.newPassword")}
          description={t("users.passwordHint", { n: props.meta.password_min_length })}
          value={next}
          onChange={(e) => setNext(e.currentTarget.value)}
          autoComplete="new-password"
          data-autofocus
          required
        />
        <PasswordInput
          label={t("users.adminPassword")}
          description={t("users.adminPasswordHint")}
          value={mine}
          onChange={(e) => setMine(e.currentTarget.value)}
          error={confirmError}
          autoComplete="current-password"
          required
        />
        {reset.isError && !confirmError && (
          <Alert color="red" variant="light">
            {errorMessage(t, reset.error)}
          </Alert>
        )}
        <Group justify="flex-end">
          <Button variant="default" onClick={props.onClose}>
            {t("common.cancel")}
          </Button>
          <Button
            loading={reset.isPending}
            disabled={next.length < props.meta.password_min_length || !mine}
            onClick={() =>
              reset.mutate(
                { id: props.user.id, new_password: next, admin_password: mine },
                {
                  onSuccess: () => {
                    notifications.show({ color: "green", message: t("users.resetDone") });
                    props.onClose();
                  },
                },
              )
            }
          >
            {t("users.reset")}
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

type Pending =
  | { kind: "delete"; user: User }
  | { kind: "twoFactor"; user: User }
  | { kind: "disable"; user: User }
  | { kind: "enable"; user: User };

function PasswordConfirm(props: { pending: Pending; onClose: () => void }) {
  const { t } = useTranslation();
  const { kind, user } = props.pending;
  const remove = useDeleteUser();
  const twoFactor = useResetUserTwoFactor();
  const update = useUpdateUser();
  const [password, setPassword] = useState("");
  const mutation = kind === "delete" ? remove : kind === "twoFactor" ? twoFactor : update;
  const confirmError = fieldError(t, mutation.error, PASSWORD_FIELD, true);
  const run = () => {
    const done = () => {
      notifications.show({ color: "green", message: t(`users.${kind}Done`) });
      props.onClose();
    };
    if (kind === "delete") remove.mutate({ id: user.id, password }, { onSuccess: done });
    else if (kind === "twoFactor") twoFactor.mutate({ id: user.id, password }, { onSuccess: done });
    else
      update.mutate(
        { id: user.id, enabled: kind === "enable", admin_password: password },
        { onSuccess: done },
      );
  };
  return (
    <ConfirmDialog
      opened
      title={t(`users.${kind}Title`, { name: user.username })}
      body={t(`users.${kind}Body`, { name: user.username })}
      confirmLabel={t(`users.${kind}Confirm`)}
      loading={mutation.isPending}
      confirmDisabled={!password}
      onConfirm={run}
      onCancel={props.onClose}
    >
      <Stack gap="sm" mb="md">
        <PasswordInput
          label={t("users.adminPassword")}
          value={password}
          onChange={(e) => setPassword(e.currentTarget.value)}
          error={confirmError}
          autoComplete="current-password"
          data-autofocus
        />
        {mutation.isError && !confirmError && (
          <Alert color="red" variant="light">
            {errorMessage(t, mutation.error)}
          </Alert>
        )}
      </Stack>
    </ConfirmDialog>
  );
}

function UsersTable(props: {
  users: User[];
  onEdit: (user: User) => void;
  onPending: (pending: Pending) => void;
  onReset: (user: User) => void;
}) {
  const { t, i18n } = useTranslation();
  return (
    <Table.ScrollContainer minWidth={640}>
      <Table verticalSpacing="sm" highlightOnHover aria-label={t("users.title")}>
        <Table.Thead>
          <Table.Tr>
            <Table.Th>{t("users.username")}</Table.Th>
            <Table.Th>{t("users.role")}</Table.Th>
            <Table.Th>{t("users.servers")}</Table.Th>
            <Table.Th>{t("users.lastLogin")}</Table.Th>
            <Table.Th aria-label={t("users.actions")} />
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {props.users.map((user) => (
            <Table.Tr key={user.id} data-testid={`user-${user.username}`}>
              <Table.Td>
                <Group gap={6} wrap="nowrap">
                  <Text fw={600} dir="ltr">
                    {user.username}
                  </Text>
                  {user.is_you && (
                    <Badge size="sm" variant="light">
                      {t("users.you")}
                    </Badge>
                  )}
                  {!user.enabled && (
                    <Badge size="sm" color="gray">
                      {t("users.disabledBadge")}
                    </Badge>
                  )}
                  {user.two_factor_enabled && (
                    <ShieldCheck
                      size={14}
                      color="var(--color-success)"
                      role="img"
                      aria-label={t("layout.twoFactorOn")}
                    />
                  )}
                </Group>
              </Table.Td>
              <Table.Td>
                <Badge variant="light" color={ROLE_COLOR[user.role] ?? "gray"}>
                  {t(`users.roles.${user.role}`)}
                </Badge>
              </Table.Td>
              <Table.Td>
                <ServerLimitSummary ids={user.server_ids} />
              </Table.Td>
              <Table.Td>
                <Text size="sm" c="dimmed">
                  {user.last_login_at
                    ? formatDateTime(user.last_login_at, i18n.language)
                    : t("users.never")}
                </Text>
              </Table.Td>
              <Table.Td>
                <Menu position="bottom-end" withinPortal>
                  <Menu.Target>
                    <ActionIcon variant="subtle" color="gray" aria-label={t("api.keys.more")}>
                      <DotsThree size={18} aria-hidden />
                    </ActionIcon>
                  </Menu.Target>
                  <Menu.Dropdown>
                    <Menu.Item onClick={() => props.onEdit(user)}>{t("users.edit")}</Menu.Item>
                    <Menu.Item onClick={() => props.onReset(user)}>
                      {t("users.resetPassword")}
                    </Menu.Item>
                    {user.two_factor_enabled && (
                      <Menu.Item onClick={() => props.onPending({ kind: "twoFactor", user })}>
                        {t("users.resetTwoFactor")}
                      </Menu.Item>
                    )}
                    {!user.is_you && (
                      <Menu.Item
                        onClick={() =>
                          props.onPending({ kind: user.enabled ? "disable" : "enable", user })
                        }
                      >
                        {user.enabled ? t("users.disable") : t("users.enable")}
                      </Menu.Item>
                    )}
                    {!user.is_you && (
                      <Menu.Item
                        color="red"
                        onClick={() => props.onPending({ kind: "delete", user })}
                      >
                        {t("users.delete")}
                      </Menu.Item>
                    )}
                  </Menu.Dropdown>
                </Menu>
              </Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
    </Table.ScrollContainer>
  );
}

function describe(t: TFunction, event: AuditEvent): string {
  const detail = event.detail ?? {};
  const parts: string[] = [];
  if (Array.isArray(detail.role))
    parts.push(t("users.audit.role", { from: detail.role[0], to: detail.role[1] }));
  if (detail.permissions && typeof detail.permissions === "object") {
    const changed = Object.keys(detail.permissions as object).length;
    parts.push(t("users.audit.areas", { count: changed }));
  }
  if (detail.server_ids !== undefined) parts.push(t("users.audit.servers"));
  return parts.join(" · ");
}

function AuditTab() {
  const { t, i18n } = useTranslation();
  const audit = useUserAudit(true);
  if (audit.isError) return <Alert color="red">{errorMessage(t, audit.error)}</Alert>;
  if (!audit.data) return null;
  if (audit.data.length === 0) {
    return (
      <Text size="sm" c="dimmed">
        {t("users.audit.empty")}
      </Text>
    );
  }
  return (
    <Table.ScrollContainer minWidth={560}>
      <Table verticalSpacing="xs" aria-label={t("users.audit.title")}>
        <Table.Thead>
          <Table.Tr>
            <Table.Th>{t("users.audit.when")}</Table.Th>
            <Table.Th>{t("users.audit.who")}</Table.Th>
            <Table.Th>{t("users.audit.what")}</Table.Th>
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {audit.data.map((event) => (
            <Table.Tr key={event.id}>
              <Table.Td>{formatDateTime(event.created_at, i18n.language)}</Table.Td>
              <Table.Td dir="ltr">{event.actor}</Table.Td>
              <Table.Td>
                {t(`users.audit.actions.${event.action.replace(".", "_")}`, {
                  defaultValue: event.action,
                  target: event.target ?? "",
                })}{" "}
                <Text span size="xs" c="dimmed">
                  {describe(t, event)}
                </Text>
              </Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
    </Table.ScrollContainer>
  );
}

/** Users of the panel: who may sign in, which servers and which areas each may use. */
export function UsersPage() {
  const { t } = useTranslation();
  const users = useUsers();
  const meta = useUserMeta();
  const [form, setForm] = useState<{ user: User | null } | null>(null);
  const [reset, setReset] = useState<User | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);

  return (
    <Stack gap={18}>
      <PageHeader
        help="users"
        title={t("users.title")}
        subtitle={t("users.subtitle")}
        actions={
          <Button
            leftSection={<Plus size={16} aria-hidden />}
            disabled={!meta.data}
            onClick={() => setForm({ user: null })}
          >
            {t("users.new")}
          </Button>
        }
      />
      <Tabs defaultValue="users" variant="pills" radius="md">
        <Tabs.List mb="sm">
          <Tabs.Tab value="users">{t("users.tabs.users")}</Tabs.Tab>
          <Tabs.Tab value="audit">{t("users.tabs.audit")}</Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="users">
          <Paper withBorder p="md" radius="md">
            {users.isError && <Alert color="red">{errorMessage(t, users.error)}</Alert>}
            {users.data && meta.data && (
              <UsersTable
                users={users.data}
                onEdit={(user) => setForm({ user })}
                onReset={setReset}
                onPending={setPending}
              />
            )}
          </Paper>
        </Tabs.Panel>
        <Tabs.Panel value="audit">
          <Paper withBorder p="md" radius="md">
            <AuditTab />
          </Paper>
        </Tabs.Panel>
      </Tabs>
      {form && meta.data && (
        <UserModal
          key={form.user?.id ?? "new"}
          meta={meta.data}
          editing={form.user}
          opened
          onClose={() => setForm(null)}
        />
      )}
      {reset && meta.data && (
        <PasswordResetModal user={reset} meta={meta.data} onClose={() => setReset(null)} />
      )}
      {pending && <PasswordConfirm pending={pending} onClose={() => setPending(null)} />}
    </Stack>
  );
}
