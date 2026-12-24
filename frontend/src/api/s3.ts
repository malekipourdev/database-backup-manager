import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { type LogLine } from "./containers";
import type { WebJob, WebServerKind } from "./webservers";
import { ApiError, apiFetch } from "./client";

export type S3State =
  "none" | "installing" | "running" | "stopped" | "unhealthy" | "failed" | "removed";
export type S3Action = "start" | "stop" | "remove";

export interface S3Space {
  installed: boolean;
  state: S3State;
  version: string | null;
  installed_at: string | null;
  last_error: string | null;
  last_seen_at: string | null;
  has_credentials: boolean;
  data_exists: boolean;
  uptime_seconds: number | null;
  /** Why the live state could not be read; the rest is then the last known state. */
  agent_error: string | null;
  read_only: boolean;
  server_name: string;
  is_local: boolean;
  /** Where a project on this server reaches the space, and its region (path-style requests). */
  endpoint: string;
  region: string;
  /** The domain the server's web server serves the space on, and whether it has a valid certificate. */
  domain: string | null;
  domain_https: boolean | null;
  share_origin?: string | null;
  public_origin?: string | null;
  web_kind: "nginx" | "apache" | null;
  /** Published on the server's loopback interface, as a web server needs (null: unknown). */
  loopback: boolean | null;
}

export interface S3KeyAccess {
  id: string;
  name: string;
  read: boolean;
  write: boolean;
  owner: boolean;
}

export interface S3Bucket {
  bucket_public?: boolean;
  id: string;
  name: string;
  created: string | null;
  objects: number;
  bytes: number;
  max_size: number | null;
  max_objects: number | null;
  keys: S3KeyAccess[];
}

export interface S3BucketAccess {
  name: string;
  read: boolean;
  write: boolean;
  owner: boolean;
}

export interface S3Key {
  id: string;
  name: string;
  created: string | null;
  buckets: S3BucketAccess[];
}

/** Returned once, when a key is made: the panel does not keep the secret. */
export interface S3KeyCreated extends S3Key {
  secret_key: string;
}

export interface S3Limits {
  max_size: number | null;
  max_objects: number | null;
}

export type S3Level = "none" | "read" | "write" | "owner";

export function levelOf(access: { read: boolean; write: boolean; owner: boolean }): S3Level {
  if (access.owner) return "owner";
  if (access.write) return "write";
  return access.read ? "read" : "none";
}

export function rightsOf(level: S3Level) {
  return {
    read: level !== "none",
    write: level === "write" || level === "owner",
    owner: level === "owner",
  };
}

/** The state refreshes by itself this often while the page is open. */
export const S3_LIVE_MS = 5000;

/** null: the panel's own server. */
type ServerRef = number | null;

export const s3Keys = {
  all: ["s3"] as const,
  space: (server: ServerRef) => ["s3", server, "space"] as const,
  logs: (server: ServerRef) => ["s3", server, "logs"] as const,
  buckets: (server: ServerRef) => ["s3", server, "buckets"] as const,
  keys: (server: ServerRef) => ["s3", server, "keys"] as const,
  objects: (server: ServerRef, bucket: string, prefix: string) =>
    ["s3", server, "objects", bucket, prefix] as const,
};

function withServer(path: string, server: ServerRef): string {
  return server === null ? path : `${path}?server=${server}`;
}

export function useS3Space(server: ServerRef) {
  return useQuery({
    queryKey: s3Keys.space(server),
    queryFn: () => apiFetch<S3Space>(withServer("/s3", server)),
    refetchInterval: S3_LIVE_MS,
  });
}

export function useS3Logs(server: ServerRef, enabled: boolean) {
  return useQuery({
    queryKey: s3Keys.logs(server),
    queryFn: () =>
      apiFetch<{ lines: LogLine[]; truncated: boolean }>(
        server === null ? "/s3/logs?tail=200" : `/s3/logs?tail=200&server=${server}`,
      ),
    enabled,
    refetchInterval: S3_LIVE_MS,
  });
}

function useChange<V>(server: ServerRef, run: (value: V) => Promise<S3Space>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: run,
    onSuccess: (space) => queryClient.setQueryData(s3Keys.space(server), space),
    onSettled: () => queryClient.invalidateQueries({ queryKey: s3Keys.all }),
  });
}

export function useS3Install(server: ServerRef) {
  return useChange<void>(server, () =>
    apiFetch<S3Space>(withServer("/s3/install", server), { method: "POST" }),
  );
}

export function useS3Action(server: ServerRef) {
  return useChange<S3Action>(server, (action) =>
    apiFetch<S3Space>(withServer(`/s3/${action}`, server), { method: "POST" }),
  );
}

export function useS3DeleteData(server: ServerRef) {
  return useChange<string>(server, (confirm) =>
    apiFetch<S3Space>(withServer("/s3/delete-data", server), {
      method: "POST",
      body: { confirm },
    }),
  );
}

export function useS3Buckets(server: ServerRef, enabled: boolean) {
  return useQuery({
    queryKey: s3Keys.buckets(server),
    queryFn: () => apiFetch<{ buckets: S3Bucket[] }>(withServer("/s3/buckets", server)),
    enabled,
    refetchInterval: S3_LIVE_MS * 2,
  });
}

export function useS3KeyList(server: ServerRef, enabled: boolean) {
  return useQuery({
    queryKey: s3Keys.keys(server),
    queryFn: () => apiFetch<{ keys: S3Key[] }>(withServer("/s3/keys", server)),
    enabled,
    refetchInterval: S3_LIVE_MS * 2,
  });
}

function useStorageChange<V, R>(run: (value: V) => Promise<R>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: run,
    onSettled: () => queryClient.invalidateQueries({ queryKey: s3Keys.all }),
  });
}

const enc = encodeURIComponent;

export function useCreateBucket(server: ServerRef) {
  return useStorageChange((body: { name: string } & S3Limits) =>
    apiFetch<S3Bucket>(withServer("/s3/buckets", server), { method: "POST", body }),
  );
}

export function useSetLimits(server: ServerRef) {
  return useStorageChange(({ name, ...body }: { name: string } & S3Limits) =>
    apiFetch<S3Bucket>(withServer(`/s3/buckets/${enc(name)}/quota`, server), {
      method: "PUT",
      body,
    }),
  );
}

export function useDeleteBucket(server: ServerRef) {
  return useStorageChange((name: string) =>
    apiFetch<void>(
      `${withServer(`/s3/buckets/${enc(name)}`, server)}${server === null ? "?" : "&"}confirm=${enc(name)}`,
      { method: "DELETE" },
    ),
  );
}

export function useCreateKey(server: ServerRef) {
  return useStorageChange((name: string) =>
    apiFetch<S3KeyCreated>(withServer("/s3/keys", server), { method: "POST", body: { name } }),
  );
}

export function useDeleteKey(server: ServerRef) {
  return useStorageChange((id: string) =>
    apiFetch<void>(withServer(`/s3/keys/${enc(id)}`, server), { method: "DELETE" }),
  );
}

export function useSetGrant(server: ServerRef) {
  return useStorageChange(
    (body: { bucket: string; key_id: string; read: boolean; write: boolean; owner: boolean }) =>
      apiFetch<S3Bucket>(withServer("/s3/grants", server), { method: "PUT", body }),
  );
}

export function useSetDomain(server: ServerRef) {
  return useChange<{ domain: string; kind: WebServerKind }>(server, (body) =>
    apiFetch<S3Space>(withServer("/s3/domain", server), { method: "PUT", body }),
  );
}

export function useRemoveDomain(server: ServerRef) {
  return useChange<void>(server, () =>
    apiFetch<S3Space>(withServer("/s3/domain", server), { method: "DELETE" }),
  );
}

/** Starts the certificate job; follow it with useWebJob (the web servers' own job endpoint). */
export function useIssueCertificate(server: ServerRef) {
  return useStorageChange((email: string | null) =>
    apiFetch<WebJob>(withServer("/s3/domain/certificate", server), {
      method: "POST",
      body: { email },
    }),
  );
}

export interface S3Folder {
  prefix: string;
  name: string;
}

export interface S3File {
  public_url?: string | null;
  published?: boolean;
  key: string;
  name: string;
  size: number;
  modified: string;
}

export interface S3Listing {
  bucket_public?: boolean;
  prefix: string;
  folders: S3Folder[];
  files: S3File[];
  next_token: string | null;
}

const bucketPath = (bucket: string) => `/s3/buckets/${encodeURIComponent(bucket)}`;

function withQuery(path: string, server: ServerRef, query: Record<string, string>): string {
  const params = new URLSearchParams(query);
  if (server !== null) params.set("server", String(server));
  return `${path}?${params.toString()}`;
}

/** One folder of a bucket, page by page (`fetchNextPage` loads the next one). */
export function useS3Objects(server: ServerRef, bucket: string | null, prefix: string) {
  return useInfiniteQuery({
    queryKey: s3Keys.objects(server, bucket ?? "", prefix),
    queryFn: ({ pageParam }) => {
      const query: Record<string, string> = { prefix, limit: "100" };
      if (pageParam) query.token = pageParam;
      return apiFetch<S3Listing>(withQuery(`${bucketPath(bucket ?? "")}/objects`, server, query));
    },
    initialPageParam: "",
    getNextPageParam: (last) => last.next_token ?? undefined,
    enabled: bucket !== null,
  });
}

export function useMakeFolder(server: ServerRef) {
  return useStorageChange(
    ({ bucket, prefix, name }: { bucket: string; prefix: string; name: string }) =>
      apiFetch<S3Folder>(withServer(`${bucketPath(bucket)}/folders`, server), {
        method: "POST",
        body: { prefix, name },
      }),
  );
}

export function useDeleteObject(server: ServerRef) {
  return useStorageChange(({ bucket, key }: { bucket: string; key: string }) =>
    apiFetch<void>(withQuery(`${bucketPath(bucket)}/objects`, server, { key }), {
      method: "DELETE",
    }),
  );
}

export function useDeleteFolder(server: ServerRef) {
  return useStorageChange(({ bucket, prefix }: { bucket: string; prefix: string }) =>
    apiFetch<{ deleted: number }>(withQuery(`${bucketPath(bucket)}/folders`, server, { prefix }), {
      method: "DELETE",
    }),
  );
}

export function useShareObject(server: ServerRef) {
  return useStorageChange(
    ({ bucket, key, expires_in }: { bucket: string; key: string; expires_in: number }) =>
      apiFetch<{ url: string; expires_in: number }>(
        withServer(`${bucketPath(bucket)}/share`, server),
        { method: "POST", body: { key, expires_in } },
      ),
  );
}

/** The address a browser downloads a file from (the session cookie authorises it). */
export function downloadUrl(server: ServerRef, bucket: string, key: string): string {
  return `/api${withQuery(`${bucketPath(bucket)}/download`, server, { key })}`;
}

/** A file's bytes in memory, for a preview; the caller keeps files small. */
export async function fetchObject(
  server: ServerRef,
  bucket: string,
  key: string,
  signal: AbortSignal,
): Promise<ArrayBuffer> {
  let response: Response;
  try {
    response = await fetch(downloadUrl(server, bucket, key), {
      credentials: "same-origin",
      signal,
    });
  } catch {
    throw new ApiError(0, "network_error");
  }
  if (!response.ok) {
    let code = "internal_error";
    try {
      code = ((await response.json()) as { code?: string }).code ?? code;
    } catch {
      // Not JSON.
    }
    throw new ApiError(response.status, code);
  }
  return response.arrayBuffer();
}

/** Uploads one file, reporting progress; rejects with an ApiError. `abort()` cancels it. */
export function uploadObject(
  server: ServerRef,
  bucket: string,
  key: string,
  file: File,
  onProgress: (loaded: number) => void,
): { promise: Promise<void>; abort: () => void } {
  const xhr = new XMLHttpRequest();
  const promise = new Promise<void>((resolve, reject) => {
    xhr.open("PUT", `/api${withQuery(`${bucketPath(bucket)}/upload`, server, { key })}`);
    xhr.setRequestHeader("X-Requested-With", "mbp");
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.upload.onprogress = (event) => onProgress(event.loaded);
    xhr.onerror = () => reject(new ApiError(0, "network_error"));
    xhr.onabort = () => reject(new ApiError(0, "upload_cancelled"));
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve();
        return;
      }
      let code = "internal_error";
      try {
        code = (JSON.parse(xhr.responseText) as { code?: string }).code ?? code;
      } catch {
        // Not JSON (for example a proxy's page when the file is too big).
        if (xhr.status === 413) code = "upload_too_large";
      }
      reject(new ApiError(xhr.status, code));
    };
    xhr.send(file);
  });
  return { promise, abort: () => xhr.abort() };
}

export function useVisibility(server: ServerRef) {
  return useStorageChange(
    ({ bucket, ...body }: { bucket: string; key: string | null; public: boolean }) =>
      apiFetch<void>(withServer(`${bucketPath(bucket)}/visibility`, server), {
        method: "PUT",
        body,
      }),
  );
}

export function useLinkOrigins(server: ServerRef) {
  return useStorageChange((body: { share_origin: string; public_origin: string }) =>
    apiFetch<S3Space>(withServer("/s3/origins", server), { method: "PUT", body }),
  );
}
