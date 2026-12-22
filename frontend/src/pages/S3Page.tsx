import {
  Alert,
  Badge,
  Button,
  Code,
  Group,
  Loader,
  Paper,
  SimpleGrid,
  Stack,
  Tabs,
  Text,
  TextInput,
  Title,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useState } from "react";
import { useTranslation } from "react-i18next";

import { errorMessage } from "../api/client";
import {
  type S3Action,
  type S3Space,
  type S3State,
  useS3Action,
  useS3DeleteData,
  useS3Install,
  useS3Logs,
  useS3Space,
} from "../api/s3";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { S3Buckets } from "../components/S3Buckets";
import { S3Domain } from "../components/S3Domain";
import { S3Files } from "../components/S3Files";
import { S3Keys } from "../components/S3Keys";
import { Cloud, Play, Stop } from "../components/Icons";
import { PageHeader } from "../components/PageHeader";
import { ServerBadge } from "../components/ServerBadge";
import { formatDuration } from "../format";
import { formatDateTime } from "../i18n";
import { useCurrentServer } from "../server/CurrentServer";

const COLORS: Record<S3State, string> = {
  none: "gray",
  installing: "blue",
  running: "green",
  stopped: "gray",
  unhealthy: "orange",
  failed: "red",
  removed: "gray",
};
// Agent errors that have their own explanation on the page.
const HELP_CODES = new Set(["s3_local_agent_off", "agent_outdated"]);

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div className="cl-stat">
      <div className="cl-stat-label">
        <span>{label}</span>
      </div>
      <div className="cl-stat-value" style={{ fontSize: 18 }}>
        {value}
      </div>
    </div>
  );
}

function AgentProblem({ space }: { space: S3Space }) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const code = space.agent_error ?? "";
  return (
    <Alert color="orange" title={t(`s3.agent.${HELP_CODES.has(code) ? code : "other"}.title`)}>
      <Stack gap="xs">
        <Text size="sm">
          {t(`s3.agent.${HELP_CODES.has(code) ? code : "other"}.body`, {
            error: t(`errors.${code}`, { defaultValue: code }),
          })}
        </Text>
        {code === "s3_local_agent_off" && (
          <Code block dir="ltr">
            {`echo "COMPOSE_PROFILES=containers" >> .env\necho "MBP_DOCKER_GID=$(stat -c %g /var/run/docker.sock)" >> .env\ndocker compose up -d`}
          </Code>
        )}
        {code === "agent_outdated" && (
          <Code block dir="ltr">
            {space.is_local
              ? `git pull\ndocker compose --profile containers up -d --build`
              : `git pull\ndocker compose -f docker-compose.agent.yml --env-file .env.agent up -d --build`}
          </Code>
        )}
        {space.state !== "none" && space.last_seen_at && (
          <Text size="xs" c="dimmed">
            {t("s3.agent.lastKnown", { time: formatDateTime(space.last_seen_at, lang) })}
          </Text>
        )}
      </Stack>
    </Alert>
  );
}

function Logs({ server, enabled }: { server: number | null; enabled: boolean }) {
  const { t } = useTranslation();
  const logs = useS3Logs(server, enabled);
  return (
    <Paper withBorder p="md">
      <Title order={5} mb="xs">
        {t("s3.logs.title")}
      </Title>
      {logs.isPending ? (
        <Loader size="sm" />
      ) : (
        <Code
          block
          dir="ltr"
          style={{ maxHeight: 320, overflow: "auto", whiteSpace: "pre-wrap" }}
          aria-label={t("s3.logs.title")}
        >
          {logs.data?.lines.length
            ? logs.data.lines.map((line) => line.text).join("\n")
            : t("s3.logs.empty")}
        </Code>
      )}
    </Paper>
  );
}

export function S3Page() {
  const { t, i18n } = useTranslation();
  const server = useCurrentServer().id;
  const space = useS3Space(server);
  const install = useS3Install(server);
  const change = useS3Action(server);
  const wipe = useS3DeleteData(server);
  const [confirm, setConfirm] = useState<"remove" | "delete" | null>(null);
  const [typed, setTyped] = useState("");

  const fail = (error: unknown) =>
    notifications.show({ color: "red", message: errorMessage(t, error) });
  const done = (key: string) => () => notifications.show({ color: "green", message: t(key) });
  const close = () => {
    setConfirm(null);
    setTyped("");
  };

  const data = space.data;
  const busy = install.isPending || change.isPending || wipe.isPending;
  const locked = !data || data.read_only || Boolean(data.agent_error);
  const usable =
    data !== undefined &&
    (data.state === "running" || data.state === "unhealthy") &&
    !data.agent_error;
  const run = (action: S3Action) =>
    change.mutate(action, {
      onSuccess: done(`s3.done.${action}`),
      onError: fail,
      onSettled: close,
    });

  let body;
  if (space.isPending) {
    body = <Loader />;
  } else if (space.isError || !data) {
    body = (
      <Alert color="red" title={t("s3.loadFailed")}>
        {errorMessage(t, space.error)}
      </Alert>
    );
  } else {
    const present = data.state !== "none" && data.state !== "removed" && data.state !== "failed";
    body = (
      <Stack gap="md">
        {data.agent_error && <AgentProblem space={data} />}
        {data.read_only && <Alert color="yellow">{t("s3.readOnly")}</Alert>}

        {present && (
          <Paper withBorder p="lg">
            <Stack gap="md">
              <Group justify="space-between" wrap="nowrap">
                <Group gap="sm">
                  <span className="cl-icon-tile">
                    <Cloud size={20} />
                  </span>
                  <Title order={4}>{t("s3.space")}</Title>
                  <Badge color={COLORS[data.state]} variant="light">
                    {t(`s3.state.${data.state}`)}
                  </Badge>
                </Group>
                <Group gap="xs">
                  {data.state === "stopped" ? (
                    <Button
                      leftSection={<Play size={16} />}
                      disabled={locked}
                      loading={change.isPending}
                      onClick={() => run("start")}
                    >
                      {t("s3.actions.start")}
                    </Button>
                  ) : (
                    <Button
                      variant="default"
                      leftSection={<Stop size={16} />}
                      disabled={locked}
                      loading={change.isPending}
                      onClick={() => run("stop")}
                    >
                      {t("s3.actions.stop")}
                    </Button>
                  )}
                  <Button
                    color="red"
                    variant="light"
                    disabled={locked}
                    onClick={() => setConfirm("remove")}
                  >
                    {t("s3.actions.remove")}
                  </Button>
                </Group>
              </Group>
              <SimpleGrid cols={{ base: 1, xs: 2, md: 4 }} spacing={12}>
                <Fact label={t("s3.facts.version")} value={data.version ?? "—"} />
                <Fact
                  label={t("s3.facts.uptime")}
                  value={
                    data.uptime_seconds === null
                      ? "—"
                      : formatDuration(data.uptime_seconds * 1000, t, i18n.language)
                  }
                />
                <Fact
                  label={t("s3.facts.installed")}
                  value={data.installed_at ? formatDateTime(data.installed_at, i18n.language) : "—"}
                />
                <Fact label={t("s3.facts.server")} value={data.server_name} />
              </SimpleGrid>
              <Text size="sm" c="dimmed">
                {data.is_local ? t("s3.reach.local") : t("s3.reach.remote")}
              </Text>
              <Text size="xs" c="dimmed">
                {t("s3.backupWarning")}
              </Text>
            </Stack>
          </Paper>
        )}

        {data.state === "failed" && (
          <Alert color="red" title={t("s3.failed.title")}>
            <Stack gap="xs">
              <Code>{data.last_error ?? "—"}</Code>
              <Group>
                <Button disabled={locked} loading={install.isPending} onClick={() => installNow()}>
                  {t("s3.actions.retry")}
                </Button>
                <Button
                  variant="default"
                  disabled={locked}
                  loading={change.isPending}
                  onClick={() => run("remove")}
                >
                  {t("s3.actions.dismiss")}
                </Button>
              </Group>
            </Stack>
          </Alert>
        )}

        {data.state === "none" && (
          <Paper withBorder p="lg">
            <Stack gap="sm">
              <Group gap="sm">
                <span className="cl-icon-tile">
                  <Cloud size={20} />
                </span>
                <Title order={4}>{t("s3.install.title")}</Title>
              </Group>
              <Text size="sm">{t("s3.install.intro")}</Text>
              <Text size="xs" c="dimmed">
                {data.is_local ? t("s3.reach.local") : t("s3.reach.remote")}
              </Text>
              <div>
                <Button disabled={locked} loading={install.isPending} onClick={() => installNow()}>
                  {t("s3.actions.install")}
                </Button>
              </div>
            </Stack>
          </Paper>
        )}

        {data.state === "removed" && (
          <Paper withBorder p="lg">
            <Stack gap="sm">
              <Title order={4}>{t("s3.removed.title")}</Title>
              <Text size="sm">{t("s3.removed.body")}</Text>
              <Group>
                <Button disabled={locked} loading={install.isPending} onClick={() => installNow()}>
                  {t("s3.actions.installAgain")}
                </Button>
                <Button
                  color="red"
                  variant="light"
                  disabled={locked}
                  onClick={() => setConfirm("delete")}
                >
                  {t("s3.actions.deleteData")}
                </Button>
              </Group>
            </Stack>
          </Paper>
        )}

        {present && <Logs server={server} enabled={!data.agent_error} />}
      </Stack>
    );
  }

  function installNow() {
    install.mutate(undefined, { onSuccess: done("s3.done.install"), onError: fail });
  }

  return (
    <Stack gap={18}>
      <PageHeader
        help="s3-space"
        title={t("s3.title")}
        badge={<ServerBadge />}
        subtitle={t("s3.subtitle")}
      />
      <Tabs defaultValue="space" keepMounted={false}>
        <Tabs.List mb="md">
          <Tabs.Tab value="space">{t("s3.tabs.space")}</Tabs.Tab>
          <Tabs.Tab value="buckets">{t("s3.tabs.buckets")}</Tabs.Tab>
          <Tabs.Tab value="files">{t("s3.tabs.files")}</Tabs.Tab>
          <Tabs.Tab value="keys">{t("s3.tabs.keys")}</Tabs.Tab>
          <Tabs.Tab value="domain">{t("s3.tabs.domain")}</Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="space">{body}</Tabs.Panel>
        <Tabs.Panel value="buckets">
          {data && usable ? (
            <S3Buckets key={server ?? 0} server={server} locked={data.read_only} />
          ) : (
            <Alert color="gray">{t("s3.needsRunning")}</Alert>
          )}
        </Tabs.Panel>
        <Tabs.Panel value="files">
          {data && usable ? (
            <S3Files key={server ?? 0} server={server} space={data} locked={data.read_only} />
          ) : (
            <Alert color="gray">{t("s3.needsRunning")}</Alert>
          )}
        </Tabs.Panel>
        <Tabs.Panel value="keys">
          {data && usable ? (
            <S3Keys key={server ?? 0} server={server} space={data} locked={data.read_only} />
          ) : (
            <Alert color="gray">{t("s3.needsRunning")}</Alert>
          )}
        </Tabs.Panel>
        <Tabs.Panel value="domain">
          {data && usable ? (
            <S3Domain key={server ?? 0} server={server} space={data} locked={data.read_only} />
          ) : (
            <Alert color="gray">{t("s3.needsRunning")}</Alert>
          )}
        </Tabs.Panel>
      </Tabs>
      <ConfirmDialog
        opened={confirm === "remove"}
        title={t("s3.confirm.removeTitle")}
        body={t("s3.confirm.removeBody")}
        confirmLabel={t("s3.actions.remove")}
        loading={change.isPending}
        onConfirm={() => run("remove")}
        onCancel={close}
      />
      <ConfirmDialog
        opened={confirm === "delete"}
        title={t("s3.confirm.deleteTitle")}
        body={t("s3.confirm.deleteBody", { name: data?.server_name })}
        confirmLabel={t("s3.actions.deleteData")}
        loading={wipe.isPending}
        confirmDisabled={typed !== data?.server_name}
        onConfirm={() =>
          wipe.mutate(typed, {
            onSuccess: done("s3.done.deleteData"),
            onError: fail,
            onSettled: close,
          })
        }
        onCancel={close}
      >
        <TextInput
          mb="md"
          dir="ltr"
          label={t("s3.confirm.typeName", { name: data?.server_name })}
          value={typed}
          onChange={(event) => setTyped(event.currentTarget.value)}
          disabled={busy}
        />
      </ConfirmDialog>
    </Stack>
  );
}
