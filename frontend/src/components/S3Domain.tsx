import {
  Alert,
  Anchor,
  Badge,
  Button,
  Code,
  Group,
  Loader,
  Paper,
  Select,
  Stack,
  Text,
  TextInput,
  Title,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import type { TFunction } from "i18next";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";

import { errorMessage } from "../api/client";
import {
  type S3Space,
  s3Keys,
  useIssueCertificate,
  useLinkOrigins,
  useRemoveDomain,
  useSetDomain,
} from "../api/s3";
import { type WebServerKind, useWebJob, useWebServers } from "../api/webservers";
import { useQueryClient } from "@tanstack/react-query";
import { ConfirmDialog } from "./ConfirmDialog";

const fail = (t: TFunction) => (error: unknown) =>
  notifications.show({ color: "red", message: errorMessage(t, error) });

const EXAMPLE_DOMAIN = `s3.example.com`;
const EXAMPLE_S3_ORIGIN = "https://s3.example.org";
const EXAMPLE_MEDIA_ORIGIN = "https://cdn.example.org";

function Certificate({
  server,
  space,
  locked,
}: {
  server: number | null;
  space: S3Space;
  locked: boolean;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const issue = useIssueCertificate(server);
  const [email, setEmail] = useState("");
  const [jobId, setJobId] = useState<string | null>(null);
  const job = useWebJob(server, jobId);
  const running = issue.isPending || job.data?.status === "running";
  return (
    <Stack gap="xs">
      <Alert color="yellow">{t("s3.domain.httpWarning")}</Alert>
      <Text size="sm">{t("s3.domain.certIntro", { domain: space.domain })}</Text>
      <TextInput
        dir="ltr"
        label={t("s3.domain.email")}
        description={t("s3.domain.emailHint")}
        value={email}
        onChange={(event) => setEmail(event.currentTarget.value.trim())}
        disabled={running}
      />
      <div>
        <Button
          loading={running}
          disabled={locked}
          onClick={() =>
            issue.mutate(email || null, {
              onSuccess: (started) => setJobId(started.id),
              onError: fail(t),
            })
          }
        >
          {t("s3.domain.getCert")}
        </Button>
      </div>
      {job.data && job.data.status !== "running" && (
        <Alert
          color={job.data.status === "success" ? "green" : "red"}
          title={t(`s3.domain.cert.${job.data.status}`)}
          onClose={() => void queryClient.invalidateQueries({ queryKey: s3Keys.all })}
        >
          <Code
            block
            dir="ltr"
            style={{ maxHeight: 200, overflow: "auto", whiteSpace: "pre-wrap" }}
          >
            {job.data.output || "—"}
          </Code>
        </Alert>
      )}
    </Stack>
  );
}

type DomainProps = { server: number | null; space: S3Space; locked: boolean };

export function S3Domain(props: DomainProps) {
  const { t } = useTranslation();
  const { server, space, locked } = props;
  const save = useLinkOrigins(server);
  const [share, setShare] = useState(space.share_origin ?? "");
  const [direct, setDirect] = useState(space.public_origin ?? "");
  return (
    <Stack>
      <Paper withBorder p="lg">
        <Stack gap="sm">
          <Title order={4}>{t("s3.domain.externalTitle")}</Title>
          <Text size="sm" c="dimmed">
            {t("s3.domain.externalHint")}
          </Text>
          <TextInput
            dir="ltr"
            label={t("s3.domain.temporary")}
            description={t("s3.domain.temporaryHint")}
            placeholder={EXAMPLE_S3_ORIGIN}
            value={share}
            onChange={(e) => setShare(e.currentTarget.value)}
            disabled={locked || save.isPending}
          />
          <TextInput
            dir="ltr"
            label={t("s3.domain.permanent")}
            description={t("s3.domain.permanentHint")}
            placeholder={EXAMPLE_MEDIA_ORIGIN}
            value={direct}
            onChange={(e) => setDirect(e.currentTarget.value)}
            disabled={locked || save.isPending}
          />
          <Group>
            <Button
              loading={save.isPending}
              disabled={locked}
              onClick={() =>
                save.mutate(
                  { share_origin: share.trim(), public_origin: direct.trim() },
                  {
                    onError: fail(t),
                    onSuccess: (updated) => {
                      setShare(updated.share_origin ?? "");
                      setDirect(updated.public_origin ?? "");
                      notifications.show({ color: "green", message: t("s3.domain.savedOrigins") });
                    },
                  },
                )
              }
            >
              {t("s3.domain.saveOrigins")}
            </Button>
          </Group>
        </Stack>
      </Paper>
      {space.share_origin && !space.domain ? (
        <Alert color="blue">
          {t("s3.domain.manualActive")} <Code dir="ltr">{space.share_origin}</Code>
        </Alert>
      ) : (
        <ManagedDomain {...props} />
      )}
    </Stack>
  );
}

function ManagedDomain({
  server,
  space,
  locked,
}: {
  server: number | null;
  space: S3Space;
  locked: boolean;
}) {
  const { t } = useTranslation();
  const web = useWebServers(server);
  const setDomain = useSetDomain(server);
  const remove = useRemoveDomain(server);
  const [domain, setDomainText] = useState("");
  const [kind, setKind] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);

  if (web.isPending) return <Loader />;
  const kinds = (web.data?.servers ?? []).filter((s) => !s.error).map((s) => s.kind);
  const chosen = (kind ?? kinds[0] ?? null) as WebServerKind | null;

  if (space.loopback === false) {
    return <Alert color="orange">{t("s3.domain.needsReinstall")}</Alert>;
  }

  if (space.domain) {
    return (
      <Paper withBorder p="lg">
        <Stack gap="md">
          <Group justify="space-between" wrap="nowrap">
            <Group gap="sm">
              <Title order={4} dir="ltr">
                {space.domain}
              </Title>
              <Badge color={space.domain_https ? "green" : "yellow"} variant="light">
                {space.domain_https ? t("s3.domain.https") : t("s3.domain.httpOnly")}
              </Badge>
            </Group>
            <Button color="red" variant="light" disabled={locked} onClick={() => setRemoving(true)}>
              {t("s3.domain.remove")}
            </Button>
          </Group>
          <Text size="sm" c="dimmed">
            {t("s3.domain.served", { kind: space.web_kind })}
          </Text>
          {space.domain_https ? (
            <Alert color="green">{t("s3.domain.ready", { endpoint: space.endpoint })}</Alert>
          ) : (
            <Certificate server={server} space={space} locked={locked} />
          )}
          <Text size="xs" c="dimmed">
            {t("s3.domain.exposed")}
          </Text>
        </Stack>
        <ConfirmDialog
          opened={removing}
          title={t("s3.domain.removeTitle")}
          body={t("s3.domain.removeBody", { domain: space.domain })}
          confirmLabel={t("s3.domain.remove")}
          loading={remove.isPending}
          onConfirm={() =>
            remove.mutate(undefined, {
              onSuccess: () =>
                notifications.show({ color: "green", message: t("s3.domain.removed") }),
              onError: fail(t),
              onSettled: () => setRemoving(false),
            })
          }
          onCancel={() => setRemoving(false)}
        />
      </Paper>
    );
  }

  return (
    <Paper withBorder p="lg">
      <Stack gap="sm">
        <Title order={4}>{t("s3.domain.title")}</Title>
        <Text size="sm">{t("s3.domain.intro")}</Text>
        {kinds.length === 0 ? (
          <Alert color="orange">
            {t("s3.domain.noWebServer")}{" "}
            <Anchor component={Link} to="/webservers">
              {t("nav.webservers")}
            </Anchor>
          </Alert>
        ) : (
          <>
            <TextInput
              dir="ltr"
              label={t("s3.domain.domain")}
              description={t("s3.domain.domainHint")}
              placeholder={EXAMPLE_DOMAIN}
              value={domain}
              onChange={(event) => setDomainText(event.currentTarget.value.trim().toLowerCase())}
            />
            <Select
              label={t("s3.domain.webServer")}
              allowDeselect={false}
              data={kinds.map((k) => ({ value: k, label: k === "nginx" ? "nginx" : "Apache" }))}
              value={chosen}
              onChange={setKind}
            />
            <Text size="xs" c="dimmed">
              {t("s3.domain.dns")}
            </Text>
            <div>
              <Button
                loading={setDomain.isPending}
                disabled={locked || !chosen || domain.length < 3}
                onClick={() =>
                  chosen &&
                  setDomain.mutate(
                    { domain, kind: chosen },
                    {
                      onSuccess: () =>
                        notifications.show({ color: "green", message: t("s3.domain.created") }),
                      onError: fail(t),
                    },
                  )
                }
              >
                {t("s3.domain.setUp")}
              </Button>
            </div>
          </>
        )}
      </Stack>
    </Paper>
  );
}
