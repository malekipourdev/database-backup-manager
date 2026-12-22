import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { type LogLine } from "./containers";
import type { WebJob, WebServerKind } from "./webservers";
import { apiFetch } from "./client";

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
