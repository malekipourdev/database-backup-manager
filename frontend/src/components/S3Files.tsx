import {
  Alert,
  Anchor,
  Badge,
  Breadcrumbs,
  Button,
  Code,
  Group,
  Loader,
  Modal,
  Paper,
  Progress,
  Select,
  Stack,
  Table,
  Text,
  TextInput,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useQueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { errorMessage } from "../api/client";
import {
  type S3File,
  type S3Folder,
  type S3Space,
  downloadUrl,
  fetchObject,
  s3Keys,
  uploadObject,
  useDeleteFolder,
  useDeleteObject,
  useMakeFolder,
  useS3Buckets,
  useS3Objects,
  useShareObject,
} from "../api/s3";
import { formatBytes } from "../format";
import { formatDateTime } from "../i18n";
import { ConfirmDialog } from "./ConfirmDialog";

const FOLDER_MARK = "\u{1F4C1}";
const FILE_MARK = "\u{1F4C4}";
const PREVIEW_LIMIT = 2 * 1024 * 1024;
const IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  avif: "image/avif",
};
const TEXT_TYPES = new Set([
  "txt",
  "md",
  "json",
  "csv",
  "log",
  "yml",
  "yaml",
  "xml",
  "html",
  "css",
  "js",
  "ts",
  "py",
  "sh",
  "conf",
  "ini",
  "toml",
  "sql",
  "env",
  "tsv",
]);
const SHARE_CHOICES = [
  { value: "600", key: "min10" },
  { value: "3600", key: "hour1" },
  { value: "86400", key: "day1" },
  { value: "604800", key: "day7" },
];

const fail = (t: TFunction) => (error: unknown) =>
  notifications.show({ color: "red", message: errorMessage(t, error) });

const extension = (name: string) => name.split(".").pop()?.toLowerCase() ?? "";
const previewKind = (file: S3File): "image" | "text" | null => {
  if (file.size > PREVIEW_LIMIT) return null;
  const ext = extension(file.name);
  if (IMAGE_TYPES[ext]) return "image";
  return TEXT_TYPES.has(ext) ? "text" : null;
};

interface Upload {
  id: number;
  name: string;
  size: number;
  loaded: number;
  state: "waiting" | "running" | "done" | "failed";
  error?: string;
}

function Preview({
  server,
  bucket,
  file,
  onClose,
}: {
  server: number | null;
  bucket: string;
  file: S3File;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [content, setContent] = useState<
    { kind: "image"; url: string } | { kind: "text"; text: string } | null
  >(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let url: string | null = null;
    let cancelled = false;
    fetchObject(server, bucket, file.key)
      .then((buffer) => {
        if (cancelled) return;
        if (previewKind(file) === "image") {
          // The type is set here from the extension, never taken from the stored file.
          url = URL.createObjectURL(
            new Blob([buffer], { type: IMAGE_TYPES[extension(file.name)] }),
          );
          setContent({ kind: "image", url });
        } else {
          setContent({ kind: "text", text: new TextDecoder().decode(buffer).slice(0, 200_000) });
        }
      })
      .catch((e) => !cancelled && setError(errorMessage(t, e)));
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [server, bucket, file, t]);
  return (
    <Modal opened onClose={onClose} title={file.name} size="xl" dir="ltr">
      {error ? (
        <Alert color="red">{error}</Alert>
      ) : !content ? (
        <Loader />
      ) : content.kind === "image" ? (
        <img src={content.url} alt={file.name} style={{ maxWidth: "100%" }} />
      ) : (
        <Code block style={{ maxHeight: 480, overflow: "auto", whiteSpace: "pre-wrap" }}>
          {content.text}
        </Code>
      )}
    </Modal>
  );
}

function Share({
  server,
  bucket,
  file,
  onClose,
}: {
  server: number | null;
  bucket: string;
  file: S3File;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const share = useShareObject(server);
  const [expires, setExpires] = useState("3600");
  return (
    <Modal opened onClose={onClose} title={t("s3.files.shareTitle", { name: file.name })}>
      <Stack gap="sm">
        <Text size="sm">{t("s3.files.shareIntro")}</Text>
        <Select
          label={t("s3.files.expires")}
          allowDeselect={false}
          data={SHARE_CHOICES.map((c) => ({
            value: c.value,
            label: t(`s3.files.expiry.${c.key}`),
          }))}
          value={expires}
          onChange={(value) => {
            setExpires(value ?? "3600");
            share.reset();
          }}
        />
        {share.data && (
          <TextInput
            dir="ltr"
            readOnly
            label={t("s3.files.link")}
            value={share.data.url}
            onFocus={(event) => event.currentTarget.select()}
          />
        )}
        <Group justify="flex-end">
          <Button
            loading={share.isPending}
            onClick={() =>
              share.mutate(
                { bucket, key: file.key, expires_in: Number(expires) },
                { onError: fail(t) },
              )
            }
          >
            {t("s3.files.makeLink")}
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

export function S3Files({
  server,
  space,
  locked,
}: {
  server: number | null;
  space: S3Space;
  locked: boolean;
}) {
  const { t, i18n } = useTranslation();
  const queryClient = useQueryClient();
  const buckets = useS3Buckets(server, true);
  const [bucket, setBucket] = useState<string | null>(null);
  const [prefix, setPrefix] = useState("");
  const names = (buckets.data?.buckets ?? []).map((b) => b.name);
  const current = bucket && names.includes(bucket) ? bucket : (names[0] ?? null);
  const listing = useS3Objects(server, current, prefix);
  const makeFolder = useMakeFolder(server);
  const deleteObject = useDeleteObject(server);
  const deleteFolder = useDeleteFolder(server);

  const [uploads, setUploads] = useState<Upload[]>([]);
  const [dragging, setDragging] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const queue = useRef<{ id: number; file: File; bucket: string; key: string }[]>([]);
  const running = useRef(false);
  const counter = useRef(0);
  const aborts = useRef(new Map<number, () => void>());

  const [folderOpen, setFolderOpen] = useState(false);
  const [folderName, setFolderName] = useState("");
  const [removing, setRemoving] = useState<
    { kind: "file"; file: S3File } | { kind: "folder"; folder: S3Folder } | null
  >(null);
  const [previewing, setPreviewing] = useState<S3File | null>(null);
  const [sharing, setSharing] = useState<S3File | null>(null);

  useEffect(() => setPrefix(""), [current]);

  const pages = listing.data?.pages ?? [];
  const folders = pages.flatMap((p) => p.folders);
  const files = pages.flatMap((p) => p.files);
  const parts = prefix.split("/").filter(Boolean);

  const patch = (id: number, change: Partial<Upload>) =>
    setUploads((all) => all.map((u) => (u.id === id ? { ...u, ...change } : u)));

  const pump = async () => {
    if (running.current) return;
    running.current = true;
    for (let job = queue.current.shift(); job; job = queue.current.shift()) {
      patch(job.id, { state: "running" });
      const started = uploadObject(server, job.bucket, job.key, job.file, (loaded) =>
        patch(job.id, { loaded }),
      );
      aborts.current.set(job.id, started.abort);
      try {
        await started.promise;
        patch(job.id, { state: "done", loaded: job.file.size });
      } catch (error) {
        patch(job.id, { state: "failed", error: errorMessage(t, error) });
      }
      aborts.current.delete(job.id);
      void queryClient.invalidateQueries({ queryKey: s3Keys.objects(server, job.bucket, "") });
      void queryClient.invalidateQueries({ queryKey: ["s3", server, "objects", job.bucket] });
    }
    running.current = false;
  };

  const addFiles = (list: FileList | File[]) => {
    if (!current || locked) return;
    for (const file of Array.from(list)) {
      counter.current += 1;
      const id = counter.current;
      queue.current.push({ id, file, bucket: current, key: `${prefix}${file.name}` });
      setUploads((all) => [
        ...all,
        { id, name: file.name, size: file.size, loaded: 0, state: "waiting" },
      ]);
    }
    void pump();
  };

  const confirmRemove = () => {
    if (!removing || !current) return;
    const done = () => setRemoving(null);
    if (removing.kind === "file") {
      deleteObject.mutate(
        { bucket: current, key: removing.file.key },
        {
          onSuccess: () => notifications.show({ color: "green", message: t("s3.files.deleted") }),
          onError: fail(t),
          onSettled: done,
        },
      );
    } else {
      deleteFolder.mutate(
        { bucket: current, prefix: removing.folder.prefix },
        {
          onSuccess: (r) =>
            notifications.show({
              color: "green",
              message: t("s3.files.folderDeleted", { count: r.deleted }),
            }),
          onError: fail(t),
          onSettled: done,
        },
      );
    }
  };

  if (buckets.isPending) return <Loader />;
  if (names.length === 0) return <Alert color="gray">{t("s3.files.noBuckets")}</Alert>;

  return (
    <Stack gap="md">
      <Group justify="space-between" align="flex-end">
        <Select
          label={t("s3.files.bucket")}
          allowDeselect={false}
          data={names}
          value={current}
          onChange={setBucket}
          w={260}
        />
        <Group gap="xs">
          <Button variant="default" disabled={locked} onClick={() => setFolderOpen(true)}>
            {t("s3.files.newFolder")}
          </Button>
          <Button disabled={locked} onClick={() => input.current?.click()}>
            {t("s3.files.upload")}
          </Button>
          <input
            ref={input}
            type="file"
            multiple
            hidden
            data-testid="s3-file-input"
            onChange={(event) => {
              if (event.currentTarget.files) addFiles(event.currentTarget.files);
              event.currentTarget.value = "";
            }}
          />
        </Group>
      </Group>

      <Breadcrumbs dir="ltr" separator="/">
        <Anchor component="button" type="button" onClick={() => setPrefix("")}>
          {current}
        </Anchor>
        {parts.map((part, index) => (
          <Anchor
            key={`${part}-${index}`}
            component="button"
            type="button"
            onClick={() => setPrefix(`${parts.slice(0, index + 1).join("/")}/`)}
          >
            {part}
          </Anchor>
        ))}
      </Breadcrumbs>

      {uploads.length > 0 && (
        <Paper withBorder p="sm">
          <Stack gap="xs">
            {uploads.map((u) => (
              <div key={u.id}>
                <Group justify="space-between" gap="xs" wrap="nowrap">
                  <Text size="sm" truncate dir="ltr">
                    {u.name}
                  </Text>
                  <Group gap="xs" wrap="nowrap">
                    <Text size="xs" c={u.state === "failed" ? "red" : "dimmed"}>
                      {u.state === "failed" ? u.error : t(`s3.files.upState.${u.state}`)}
                    </Text>
                    {(u.state === "running" || u.state === "waiting") && (
                      <Button
                        size="compact-xs"
                        variant="subtle"
                        color="red"
                        onClick={() => {
                          aborts.current.get(u.id)?.();
                          queue.current = queue.current.filter((q) => q.id !== u.id);
                          patch(u.id, { state: "failed", error: t("s3.files.cancelled") });
                        }}
                      >
                        {t("s3.files.cancel")}
                      </Button>
                    )}
                  </Group>
                </Group>
                <Progress
                  size="xs"
                  value={u.size ? (u.loaded / u.size) * 100 : u.state === "done" ? 100 : 0}
                  color={u.state === "failed" ? "red" : u.state === "done" ? "green" : "blue"}
                />
              </div>
            ))}
            <Group justify="flex-end">
              <Button
                size="compact-xs"
                variant="subtle"
                onClick={() =>
                  setUploads((all) =>
                    all.filter((u) => u.state === "running" || u.state === "waiting"),
                  )
                }
              >
                {t("s3.files.clearUploads")}
              </Button>
            </Group>
          </Stack>
        </Paper>
      )}

      <Paper
        withBorder
        p="md"
        onDragOver={(event) => {
          if (locked) return;
          event.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          addFiles(event.dataTransfer.files);
        }}
        style={dragging ? { outline: "2px dashed var(--mantine-color-blue-5)" } : undefined}
      >
        {listing.isPending ? (
          <Loader />
        ) : listing.isError ? (
          <Alert color="red">{errorMessage(t, listing.error)}</Alert>
        ) : folders.length === 0 && files.length === 0 ? (
          <Text c="dimmed" ta="center" py="xl">
            {t("s3.files.empty")}
          </Text>
        ) : (
          <Table.ScrollContainer minWidth={520}>
            <Table verticalSpacing="xs">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>{t("s3.files.name")}</Table.Th>
                  <Table.Th>{t("s3.files.size")}</Table.Th>
                  <Table.Th>{t("s3.files.modified")}</Table.Th>
                  <Table.Th />
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {folders.map((folder) => (
                  <Table.Tr key={folder.prefix}>
                    <Table.Td dir="ltr">
                      <Anchor
                        component="button"
                        type="button"
                        onClick={() => setPrefix(folder.prefix)}
                      >
                        {FOLDER_MARK} {folder.name}
                      </Anchor>
                    </Table.Td>
                    <Table.Td>—</Table.Td>
                    <Table.Td>—</Table.Td>
                    <Table.Td>
                      <Group gap="xs" justify="flex-end">
                        <Button
                          size="compact-xs"
                          color="red"
                          variant="light"
                          disabled={locked}
                          onClick={() => setRemoving({ kind: "folder", folder })}
                        >
                          {t("s3.files.delete")}
                        </Button>
                      </Group>
                    </Table.Td>
                  </Table.Tr>
                ))}
                {files.map((file) => (
                  <Table.Tr key={file.key}>
                    <Table.Td dir="ltr">
                      {FILE_MARK} <span>{file.name}</span>
                    </Table.Td>
                    <Table.Td>{formatBytes(file.size, t, i18n.language)}</Table.Td>
                    <Table.Td>{formatDateTime(file.modified, i18n.language)}</Table.Td>
                    <Table.Td>
                      <Group gap="xs" justify="flex-end" wrap="nowrap">
                        {previewKind(file) && (
                          <Button
                            size="compact-xs"
                            variant="default"
                            onClick={() => setPreviewing(file)}
                          >
                            {t("s3.files.preview")}
                          </Button>
                        )}
                        <Button
                          size="compact-xs"
                          variant="default"
                          component="a"
                          href={downloadUrl(server, current ?? "", file.key)}
                        >
                          {t("s3.files.download")}
                        </Button>
                        {space.domain_https && (
                          <Button
                            size="compact-xs"
                            variant="default"
                            disabled={locked}
                            onClick={() => setSharing(file)}
                          >
                            {t("s3.files.share")}
                          </Button>
                        )}
                        <Button
                          size="compact-xs"
                          color="red"
                          variant="light"
                          disabled={locked}
                          onClick={() => setRemoving({ kind: "file", file })}
                        >
                          {t("s3.files.delete")}
                        </Button>
                      </Group>
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </Table.ScrollContainer>
        )}
        {listing.hasNextPage && (
          <Group justify="center" mt="sm">
            <Button
              variant="default"
              loading={listing.isFetchingNextPage}
              onClick={() => void listing.fetchNextPage()}
            >
              {t("s3.files.more")}
            </Button>
          </Group>
        )}
        {!locked && (
          <Text size="xs" c="dimmed" mt="sm">
            {t("s3.files.dropHint")}
          </Text>
        )}
      </Paper>

      {!space.domain_https && (
        <Badge variant="light" color="gray" size="sm" style={{ alignSelf: "flex-start" }}>
          {t("s3.files.noShare")}
        </Badge>
      )}

      <Modal
        opened={folderOpen}
        onClose={() => setFolderOpen(false)}
        title={t("s3.files.newFolder")}
      >
        <Stack gap="sm">
          <TextInput
            dir="ltr"
            data-autofocus
            label={t("s3.files.folderName")}
            value={folderName}
            onChange={(event) => setFolderName(event.currentTarget.value)}
          />
          <Group justify="flex-end">
            <Button
              loading={makeFolder.isPending}
              disabled={!folderName.trim()}
              onClick={() =>
                current &&
                makeFolder.mutate(
                  { bucket: current, prefix, name: folderName },
                  {
                    onSuccess: () => {
                      setFolderOpen(false);
                      setFolderName("");
                    },
                    onError: fail(t),
                  },
                )
              }
            >
              {t("s3.files.create")}
            </Button>
          </Group>
        </Stack>
      </Modal>

      <ConfirmDialog
        opened={removing !== null}
        title={t(
          removing?.kind === "folder" ? "s3.files.deleteFolderTitle" : "s3.files.deleteFileTitle",
        )}
        body={t(
          removing?.kind === "folder" ? "s3.files.deleteFolderBody" : "s3.files.deleteFileBody",
          {
            name: removing?.kind === "folder" ? removing.folder.name : removing?.file.name,
          },
        )}
        confirmLabel={t("s3.files.delete")}
        loading={deleteObject.isPending || deleteFolder.isPending}
        onConfirm={confirmRemove}
        onCancel={() => setRemoving(null)}
      />
      {previewing && current && (
        <Preview
          server={server}
          bucket={current}
          file={previewing}
          onClose={() => setPreviewing(null)}
        />
      )}
      {sharing && current && (
        <Share server={server} bucket={current} file={sharing} onClose={() => setSharing(null)} />
      )}
    </Stack>
  );
}
