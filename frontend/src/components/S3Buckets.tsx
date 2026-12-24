import {
  Alert,
  Badge,
  Button,
  Group,
  Loader,
  Modal,
  NumberInput,
  Paper,
  Select,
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
  type S3Bucket,
  type S3Level,
  levelOf,
  rightsOf,
  useCreateBucket,
  useDeleteBucket,
  useS3Buckets,
  useS3KeyList,
  useSetGrant,
  useSetLimits,
  useVisibility,
} from "../api/s3";
import { formatBytes } from "../format";
import { formatNumber } from "../i18n";
import { ConfirmDialog } from "./ConfirmDialog";

const GB = 1024 ** 3;
const LEVELS: S3Level[] = ["none", "read", "write", "owner"];

function toBytes(gb: number | string): number | null {
  return gb === "" || Number(gb) <= 0 ? null : Math.round(Number(gb) * GB);
}

function toCount(value: number | string): number | null {
  return value === "" || Number(value) <= 0 ? null : Math.round(Number(value));
}

/** The fields of a bucket's limits; empty means no limit. */
function LimitFields(props: {
  size: number | string;
  objects: number | string;
  onSize: (value: number | string) => void;
  onObjects: (value: number | string) => void;
}) {
  const { t } = useTranslation();
  return (
    <Group grow align="flex-start">
      <NumberInput
        label={t("s3.buckets.maxSize")}
        description={t("s3.buckets.emptyNoLimit")}
        min={0}
        decimalScale={2}
        value={props.size}
        onChange={props.onSize}
      />
      <NumberInput
        label={t("s3.buckets.maxObjects")}
        description={t("s3.buckets.emptyNoLimit")}
        min={0}
        allowDecimal={false}
        value={props.objects}
        onChange={props.onObjects}
      />
    </Group>
  );
}

function CreateBucket({ server, onClose }: { server: number | null; onClose: () => void }) {
  const { t } = useTranslation();
  const create = useCreateBucket(server);
  const [name, setName] = useState("");
  const [size, setSize] = useState<number | string>("");
  const [objects, setObjects] = useState<number | string>("");
  return (
    <Modal opened onClose={onClose} title={t("s3.buckets.newTitle")} centered>
      <Stack>
        <TextInput
          dir="ltr"
          label={t("s3.buckets.name")}
          description={t("s3.buckets.nameHint")}
          value={name}
          onChange={(event) => setName(event.currentTarget.value.trim())}
          data-autofocus
        />
        <LimitFields size={size} objects={objects} onSize={setSize} onObjects={setObjects} />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button
            loading={create.isPending}
            disabled={name.length < 3}
            onClick={() =>
              create.mutate(
                { name, max_size: toBytes(size), max_objects: toCount(objects) },
                {
                  onSuccess: () => {
                    notifications.show({ color: "green", message: t("s3.buckets.created") });
                    onClose();
                  },
                  onError: (error) =>
                    notifications.show({ color: "red", message: errorMessage(t, error) }),
                },
              )
            }
          >
            {t("s3.buckets.create")}
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

function Limits({
  server,
  bucket,
  onClose,
}: {
  server: number | null;
  bucket: S3Bucket;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const save = useSetLimits(server);
  const [size, setSize] = useState<number | string>(
    bucket.max_size === null ? "" : bucket.max_size / GB,
  );
  const [objects, setObjects] = useState<number | string>(bucket.max_objects ?? "");
  return (
    <Modal
      opened
      onClose={onClose}
      title={t("s3.buckets.limitsTitle", { name: bucket.name })}
      centered
    >
      <Stack>
        <LimitFields size={size} objects={objects} onSize={setSize} onObjects={setObjects} />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button
            loading={save.isPending}
            onClick={() =>
              save.mutate(
                { name: bucket.name, max_size: toBytes(size), max_objects: toCount(objects) },
                {
                  onSuccess: () => {
                    notifications.show({ color: "green", message: t("s3.buckets.limitsSaved") });
                    onClose();
                  },
                  onError: (error) =>
                    notifications.show({ color: "red", message: errorMessage(t, error) }),
                },
              )
            }
          >
            {t("common.save")}
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

/** What each key may do in one bucket; a change applies as soon as it is picked. */
function Access({
  server,
  name,
  onClose,
}: {
  server: number | null;
  name: string;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const buckets = useS3Buckets(server, true);
  const keys = useS3KeyList(server, true);
  const grant = useSetGrant(server);
  const bucket = buckets.data?.buckets.find((b) => b.name === name);
  return (
    <Modal
      opened
      onClose={onClose}
      title={t("s3.buckets.accessTitle", { name })}
      centered
      size="lg"
    >
      {keys.isPending || buckets.isPending ? (
        <Loader size="sm" />
      ) : !keys.data?.keys.length ? (
        <Text size="sm">{t("s3.buckets.noKeys")}</Text>
      ) : (
        <Stack gap="sm">
          <Text size="sm" c="dimmed">
            {t("s3.buckets.accessHint")}
          </Text>
          {keys.data.keys.map((key) => {
            const current = bucket?.keys.find((k) => k.id === key.id);
            return (
              <Group key={key.id} justify="space-between" wrap="nowrap">
                <div style={{ minWidth: 0 }}>
                  <Text fw={500} truncate>
                    {key.name}
                  </Text>
                  <Text size="xs" c="dimmed" dir="ltr">
                    {key.id}
                  </Text>
                </div>
                <Select
                  w={190}
                  allowDeselect={false}
                  aria-label={t("s3.buckets.accessFor", { name: key.name })}
                  data={LEVELS.map((level) => ({ value: level, label: t(`s3.levels.${level}`) }))}
                  value={current ? levelOf(current) : "none"}
                  disabled={grant.isPending}
                  onChange={(level) =>
                    level &&
                    grant.mutate(
                      { bucket: name, key_id: key.id, ...rightsOf(level as S3Level) },
                      {
                        onError: (error) =>
                          notifications.show({ color: "red", message: errorMessage(t, error) }),
                      },
                    )
                  }
                />
              </Group>
            );
          })}
        </Stack>
      )}
    </Modal>
  );
}

function limitText(bucket: S3Bucket, t: ReturnType<typeof useTranslation>["t"], lang: string) {
  const parts = [];
  if (bucket.max_size !== null) parts.push(formatBytes(bucket.max_size, t, lang));
  if (bucket.max_objects !== null) {
    parts.push(t("s3.buckets.objectsLimit", { n: formatNumber(bucket.max_objects, lang) }));
  }
  return parts.length ? parts.join(" · ") : t("s3.buckets.noLimit");
}

export function S3Buckets({ server, locked }: { server: number | null; locked: boolean }) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const buckets = useS3Buckets(server, true);
  const remove = useDeleteBucket(server);
  const visibility = useVisibility(server);
  const [creating, setCreating] = useState(false);
  const [limits, setLimits] = useState<S3Bucket | null>(null);
  const [access, setAccess] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<S3Bucket | null>(null);
  const [typed, setTyped] = useState("");

  if (buckets.isPending) return <Loader />;
  if (buckets.isError) {
    return <Alert color="red">{errorMessage(t, buckets.error)}</Alert>;
  }
  const rows = buckets.data.buckets;
  const closeDelete = () => {
    setDeleting(null);
    setTyped("");
  };
  return (
    <Stack gap="md">
      <Group justify="space-between">
        <Text size="sm" c="dimmed">
          {t("s3.buckets.intro")}
        </Text>
        <Button disabled={locked} onClick={() => setCreating(true)}>
          {t("s3.buckets.new")}
        </Button>
      </Group>
      {rows.length === 0 ? (
        <Paper withBorder p="lg">
          <Text size="sm">{t("s3.buckets.empty")}</Text>
        </Paper>
      ) : (
        <Paper withBorder style={{ overflowX: "auto" }}>
          <Table verticalSpacing="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>{t("s3.buckets.name")}</Table.Th>
                <Table.Th>{t("s3.buckets.usage")}</Table.Th>
                <Table.Th>{t("s3.buckets.limits")}</Table.Th>
                <Table.Th>{t("s3.buckets.keys")}</Table.Th>
                <Table.Th />
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((bucket) => (
                <Table.Tr key={bucket.id}>
                  <Table.Td dir="ltr" fw={500}>
                    <Group gap="xs">
                      <span>{bucket.name}</span>
                      <Badge color={bucket.bucket_public ? "orange" : "gray"}>
                        {t(
                          bucket.bucket_public ? "s3.files.publicBucket" : "s3.files.privateBucket",
                        )}
                      </Badge>
                    </Group>
                  </Table.Td>
                  <Table.Td>
                    {t("s3.buckets.usageValue", {
                      size: formatBytes(bucket.bytes, t, lang),
                      n: formatNumber(bucket.objects, lang),
                    })}
                  </Table.Td>
                  <Table.Td>{limitText(bucket, t, lang)}</Table.Td>
                  <Table.Td>
                    <Badge variant="light" color={bucket.keys.length ? "teal" : "gray"}>
                      {formatNumber(bucket.keys.length, lang)}
                    </Badge>
                  </Table.Td>
                  <Table.Td>
                    <Group gap="xs" justify="flex-end" wrap="nowrap">
                      <Button
                        size="xs"
                        variant="default"
                        disabled={locked || visibility.isPending}
                        onClick={() => {
                          if (
                            !window.confirm(
                              t(
                                bucket.bucket_public
                                  ? "s3.files.revokeBucket"
                                  : "s3.files.confirmBucket",
                                { name: bucket.name },
                              ),
                            )
                          )
                            return;
                          visibility.mutate(
                            { bucket: bucket.name, key: null, public: !bucket.bucket_public },
                            {
                              onError: (error) =>
                                notifications.show({
                                  color: "red",
                                  message: errorMessage(t, error),
                                }),
                            },
                          );
                        }}
                      >
                        {t(bucket.bucket_public ? "s3.files.hideBucket" : "s3.files.showBucket")}
                      </Button>
                      <Button size="xs" variant="default" onClick={() => setAccess(bucket.name)}>
                        {t("s3.buckets.access")}
                      </Button>
                      <Button
                        size="xs"
                        variant="default"
                        disabled={locked}
                        onClick={() => setLimits(bucket)}
                      >
                        {t("s3.buckets.limits")}
                      </Button>
                      <Button
                        size="xs"
                        color="red"
                        variant="light"
                        disabled={locked}
                        onClick={() => setDeleting(bucket)}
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
      {creating && <CreateBucket server={server} onClose={() => setCreating(false)} />}
      {limits && <Limits server={server} bucket={limits} onClose={() => setLimits(null)} />}
      {access && <Access server={server} name={access} onClose={() => setAccess(null)} />}
      <ConfirmDialog
        opened={deleting !== null}
        title={t("s3.buckets.deleteTitle")}
        body={t("s3.buckets.deleteBody", { name: deleting?.name })}
        confirmLabel={t("common.delete")}
        loading={remove.isPending}
        confirmDisabled={typed !== deleting?.name}
        onConfirm={() =>
          deleting &&
          remove.mutate(deleting.name, {
            onSuccess: () =>
              notifications.show({ color: "green", message: t("s3.buckets.deleted") }),
            onError: (error) =>
              notifications.show({ color: "red", message: errorMessage(t, error) }),
            onSettled: closeDelete,
          })
        }
        onCancel={closeDelete}
      >
        <TextInput
          mb="md"
          dir="ltr"
          label={t("s3.buckets.typeName", { name: deleting?.name })}
          value={typed}
          onChange={(event) => setTyped(event.currentTarget.value)}
        />
      </ConfirmDialog>
    </Stack>
  );
}
