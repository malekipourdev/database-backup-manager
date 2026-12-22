import {
  Alert,
  Button,
  CopyButton,
  Code,
  Group,
  Loader,
  Modal,
  Paper,
  Stack,
  Table,
  Text,
  TextInput,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useState } from "react";
import { useTranslation } from "react-i18next";

import { errorMessage } from "../api/client";
import {
  type S3KeyCreated,
  type S3Key,
  type S3Space,
  levelOf,
  useCreateKey,
  useDeleteKey,
  useS3KeyList,
} from "../api/s3";
import { ConfirmDialog } from "./ConfirmDialog";

function Copy({ value, label }: { value: string; label: string }) {
  const { t } = useTranslation();
  return (
    <CopyButton value={value}>
      {({ copied, copy }) => (
        <Button size="xs" variant="default" onClick={copy} aria-label={label}>
          {copied ? t("s3.keys.copied") : t("s3.keys.copy")}
        </Button>
      )}
    </CopyButton>
  );
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <Text size="xs" c="dimmed">
        {label}
      </Text>
      <Group gap="xs" wrap="nowrap" justify="space-between">
        <Code dir="ltr" style={{ overflowWrap: "anywhere" }}>
          {value}
        </Code>
        <Copy value={value} label={label} />
      </Group>
    </div>
  );
}

/** The new key with its secret: this is the only time it is shown. */
function Created({
  created,
  space,
  onClose,
}: {
  created: S3KeyCreated;
  space: S3Space;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const env = [
    `AWS_ACCESS_KEY_ID=${created.id}`,
    `AWS_SECRET_ACCESS_KEY=${created.secret_key}`,
    `AWS_DEFAULT_REGION=${space.region}`,
    `S3_ENDPOINT_URL=${space.endpoint}`,
  ].join("\n");
  return (
    <Modal
      opened
      onClose={onClose}
      title={t("s3.keys.createdTitle", { name: created.name })}
      centered
      size="lg"
    >
      <Stack>
        <Alert color="yellow">{t("s3.keys.secretOnce")}</Alert>
        <Field label={t("s3.keys.accessKey")} value={created.id} />
        <Field label={t("s3.keys.secretKey")} value={created.secret_key} />
        <Field label={t("s3.keys.endpoint")} value={space.endpoint} />
        <Field label={t("s3.keys.region")} value={space.region} />
        <Text size="sm" c="dimmed">
          {space.domain
            ? space.domain_https
              ? t("s3.keys.reachPublic")
              : t("s3.keys.reachPlain")
            : space.is_local
              ? t("s3.keys.reachLocal")
              : t("s3.keys.reachRemote")}
        </Text>
        <Text size="sm">{t("s3.keys.pathStyle")}</Text>
        <Group justify="space-between">
          <Copy value={env} label={t("s3.keys.copyEnv")} />
          <Button onClick={onClose}>{t("s3.keys.done")}</Button>
        </Group>
      </Stack>
    </Modal>
  );
}

export function S3Keys({
  server,
  space,
  locked,
}: {
  server: number | null;
  space: S3Space;
  locked: boolean;
}) {
  const { t } = useTranslation();
  const keys = useS3KeyList(server, true);
  const create = useCreateKey(server);
  const remove = useDeleteKey(server);
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState("");
  const [created, setCreated] = useState<S3KeyCreated | null>(null);
  const [deleting, setDeleting] = useState<S3Key | null>(null);

  if (keys.isPending) return <Loader />;
  if (keys.isError) return <Alert color="red">{errorMessage(t, keys.error)}</Alert>;
  const closeNew = () => {
    setNaming(false);
    setName("");
  };
  return (
    <Stack gap="md">
      <Group justify="space-between">
        <Text size="sm" c="dimmed">
          {t("s3.keys.intro")}
        </Text>
        <Button disabled={locked} onClick={() => setNaming(true)}>
          {t("s3.keys.new")}
        </Button>
      </Group>
      {keys.data.keys.length === 0 ? (
        <Paper withBorder p="lg">
          <Text size="sm">{t("s3.keys.empty")}</Text>
        </Paper>
      ) : (
        <Paper withBorder style={{ overflowX: "auto" }}>
          <Table verticalSpacing="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>{t("s3.keys.name")}</Table.Th>
                <Table.Th>{t("s3.keys.accessKey")}</Table.Th>
                <Table.Th>{t("s3.keys.buckets")}</Table.Th>
                <Table.Th />
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {keys.data.keys.map((key) => (
                <Table.Tr key={key.id}>
                  <Table.Td fw={500}>{key.name}</Table.Td>
                  <Table.Td dir="ltr">
                    <Code>{key.id}</Code>
                  </Table.Td>
                  <Table.Td>
                    {key.buckets.length
                      ? key.buckets
                          .map((b) => `${b.name} (${t(`s3.levels.${levelOf(b)}`)})`)
                          .join(", ")
                      : t("s3.keys.noBuckets")}
                  </Table.Td>
                  <Table.Td>
                    <Group justify="flex-end">
                      <Button
                        size="xs"
                        color="red"
                        variant="light"
                        disabled={locked}
                        onClick={() => setDeleting(key)}
                      >
                        {t("common.delete")}
                      </Button>
                    </Group>
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Paper>
      )}
      <Modal opened={naming} onClose={closeNew} title={t("s3.keys.newTitle")} centered>
        <Stack>
          <TextInput
            label={t("s3.keys.name")}
            description={t("s3.keys.nameHint")}
            value={name}
            onChange={(event) => setName(event.currentTarget.value)}
            data-autofocus
          />
          <Group justify="flex-end">
            <Button variant="default" onClick={closeNew}>
              {t("common.cancel")}
            </Button>
            <Button
              loading={create.isPending}
              disabled={!name.trim()}
              onClick={() =>
                create.mutate(name.trim(), {
                  onSuccess: (key) => {
                    closeNew();
                    setCreated(key);
                  },
                  onError: (error) =>
                    notifications.show({ color: "red", message: errorMessage(t, error) }),
                })
              }
            >
              {t("s3.keys.create")}
            </Button>
          </Group>
        </Stack>
      </Modal>
      {created && <Created created={created} space={space} onClose={() => setCreated(null)} />}
      <ConfirmDialog
        opened={deleting !== null}
        title={t("s3.keys.deleteTitle")}
        body={t("s3.keys.deleteBody", { name: deleting?.name })}
        confirmLabel={t("common.delete")}
        loading={remove.isPending}
        onConfirm={() =>
          deleting &&
          remove.mutate(deleting.id, {
            onSuccess: () => notifications.show({ color: "green", message: t("s3.keys.deleted") }),
            onError: (error) =>
              notifications.show({ color: "red", message: errorMessage(t, error) }),
            onSettled: () => setDeleting(null),
          })
        }
        onCancel={() => setDeleting(null)}
      />
    </Stack>
  );
}
