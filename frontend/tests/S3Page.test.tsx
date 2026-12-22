import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import type { S3Space } from "../src/api/s3";
import { S3Page } from "../src/pages/S3Page";
import { CurrentServerContext } from "../src/server/CurrentServer";
import { EDGE, LOCAL, currentOn } from "./servers";
import { mockFetch, renderWithProviders } from "./render";

const space = (over: Partial<S3Space>): S3Space => ({
  installed: false,
  state: "none",
  version: null,
  installed_at: null,
  last_error: null,
  last_seen_at: null,
  has_credentials: false,
  data_exists: false,
  uptime_seconds: null,
  agent_error: null,
  read_only: false,
  server_name: "main",
  is_local: true,
  endpoint: "http://mbp-s3:3900",
  region: "garage",
  domain: null,
  domain_https: null,
  web_kind: null,
  loopback: true,
  ...over,
});

const RUNNING = space({
  installed: true,
  state: "running",
  version: "v2.6.0",
  has_credentials: true,
  data_exists: true,
  uptime_seconds: 125,
});

const LOGS = { lines: [{ stream: "stdout", time: null, text: "ready" }], truncated: false };

/** A fetch mock that also answers the log request. */
function serve(handler: (url: string, init: RequestInit) => { status: number; body?: unknown }) {
  return mockFetch((url, init) =>
    url.startsWith("/api/s3/logs") ? { status: 200, body: LOGS } : handler(url, init),
  );
}

function page(server = LOCAL) {
  return renderWithProviders(
    <CurrentServerContext.Provider value={currentOn(server)}>
      <S3Page />
    </CurrentServerContext.Provider>,
  );
}

describe("S3Page", () => {
  it("installs a space on the current server", async () => {
    let current = space({});
    const fetchMock = serve((url) => {
      if (url.startsWith("/api/s3/install")) {
        current = RUNNING;
        return { status: 200, body: current };
      }
      return { status: 200, body: current };
    });
    page(EDGE);
    await userEvent.click(await screen.findByRole("button", { name: "Install" }));
    expect(await screen.findByText("v2.6.0")).toBeInTheDocument();
    const call = fetchMock.mock.calls.find(([url]) => String(url).includes("/s3/install"));
    expect(String(call?.[0])).toBe(`/api/s3/install?server=${EDGE.id}`);
  });

  it("shows the state, version and stops the service", async () => {
    let current = RUNNING;
    serve((url) => {
      if (url.startsWith("/api/s3/stop")) current = { ...RUNNING, state: "stopped" };
      if (url.startsWith("/api/s3/logs")) {
        return {
          status: 200,
          body: { lines: [{ stream: "stdout", time: null, text: "ready" }], truncated: false },
        };
      }
      return { status: 200, body: current };
    });
    page();
    expect(await screen.findByText("Running")).toBeInTheDocument();
    expect(await screen.findByText("ready")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(await screen.findByText("Stopped")).toBeInTheDocument();
  });

  it("deletes data only after the server's name is typed", async () => {
    const removed = space({ state: "removed", data_exists: true });
    const fetchMock = serve((url) => ({
      status: 200,
      body: url.includes("delete-data") ? space({}) : removed,
    }));
    page();
    await userEvent.click(await screen.findByRole("button", { name: "Delete data" }));
    const dialog = await screen.findByRole("dialog");
    const confirm = within(dialog).getByRole("button", { name: "Delete data" });
    expect(confirm).toBeDisabled();
    await userEvent.type(screen.getByLabelText("Type main to confirm"), "main");
    expect(confirm).toBeEnabled();
    await userEvent.click(confirm);
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes("delete-data"))).toBe(true),
    );
    const call = fetchMock.mock.calls.find(([url]) => String(url).includes("delete-data"))!;
    expect(JSON.parse(String(call[1]?.body))).toEqual({ confirm: "main" });
  });

  it("explains an agent that is off, and blocks changes", async () => {
    mockFetch(() => ({ status: 200, body: space({ agent_error: "s3_local_agent_off" }) }));
    page();
    expect(await screen.findByText("The agent is off")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Install" })).toBeDisabled();
  });

  it("explains an outdated agent", async () => {
    mockFetch(() => ({
      status: 200,
      body: space({ agent_error: "agent_outdated", is_local: false }),
    }));
    page(EDGE);
    expect(await screen.findByText("The agent is outdated")).toBeInTheDocument();
  });

  it("blocks changes in read-only mode", async () => {
    serve(() => ({ status: 200, body: { ...RUNNING, read_only: true } }));
    page();
    expect(await screen.findByRole("button", { name: "Stop" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Remove" })).toBeDisabled();
  });
});

describe("S3 buckets and keys", () => {
  const BUCKET = {
    id: "b1",
    name: "app-one",
    created: null,
    objects: 3,
    bytes: 2048,
    max_size: 5 * 1024 ** 3,
    max_objects: null,
    keys: [{ id: "GK1", name: "project-a", read: true, write: false, owner: false }],
  };
  const KEY = {
    id: "GK1",
    name: "project-a",
    created: null,
    buckets: [{ name: "app-one", read: true, write: false, owner: false }],
  };

  function storage(
    extra?: (url: string, init: RequestInit) => { status: number; body?: unknown } | null,
  ) {
    return serve((url, init) => {
      const custom = extra?.(url.split("?")[0], init);
      if (custom) return custom;
      if (url.startsWith("/api/s3/buckets")) return { status: 200, body: { buckets: [BUCKET] } };
      if (url.startsWith("/api/s3/keys")) return { status: 200, body: { keys: [KEY] } };
      return { status: 200, body: RUNNING };
    });
  }

  it("lists buckets with their usage, limits and keys", async () => {
    storage();
    page();
    await userEvent.click(await screen.findByRole("tab", { name: "Buckets" }));
    expect(await screen.findByText("app-one")).toBeInTheDocument();
    expect(screen.getByText(/3 objects/)).toBeInTheDocument();
    expect(screen.getByText("5 GB")).toBeInTheDocument();
  });

  it("asks for buckets only when the space is running", async () => {
    serve(() => ({ status: 200, body: space({}) }));
    page();
    await userEvent.click(await screen.findByRole("tab", { name: "Buckets" }));
    expect(await screen.findByText(/Install the S3 space/)).toBeInTheDocument();
  });

  it("creates a bucket with a size limit in bytes", async () => {
    const fetchMock = storage((url, init) =>
      url === "/api/s3/buckets" && init.method === "POST" ? { status: 201, body: BUCKET } : null,
    );
    page();
    await userEvent.click(await screen.findByRole("tab", { name: "Buckets" }));
    await userEvent.click(await screen.findByRole("button", { name: "New bucket" }));
    await userEvent.type(await screen.findByLabelText(/^Name/), "app-two");
    await userEvent.type(screen.getByLabelText(/Size limit/), "2");
    await userEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(true),
    );
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === "POST")!;
    expect(JSON.parse(String(post[1]?.body))).toEqual({
      name: "app-two",
      max_size: 2 * 1024 ** 3,
      max_objects: null,
    });
  });

  it("deletes a bucket only after its name is typed", async () => {
    const fetchMock = storage((_path, init) => (init.method === "DELETE" ? { status: 204 } : null));
    page();
    await userEvent.click(await screen.findByRole("tab", { name: "Buckets" }));
    await userEvent.click(await screen.findByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("dialog");
    const confirm = within(dialog).getByRole("button", { name: "Delete" });
    expect(confirm).toBeDisabled();
    await userEvent.type(within(dialog).getByLabelText("Type app-one to confirm"), "app-one");
    await userEvent.click(confirm);
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(true),
    );
    const call = fetchMock.mock.calls.find(([, init]) => init?.method === "DELETE")!;
    expect(String(call[0])).toBe("/api/s3/buckets/app-one?server=1&confirm=app-one");
  });

  it("changes what a key may do in a bucket", async () => {
    const fetchMock = storage((url, init) =>
      url === "/api/s3/grants" && init.method === "PUT" ? { status: 200, body: BUCKET } : null,
    );
    page();
    await userEvent.click(await screen.findByRole("tab", { name: "Buckets" }));
    await userEvent.click(await screen.findByRole("button", { name: "Access" }));
    await userEvent.click(await screen.findByRole("textbox", { name: "Access of project-a" }));
    await userEvent.click(await screen.findByRole("option", { name: "Read & write" }));
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(true),
    );
    const put = fetchMock.mock.calls.find(([, init]) => init?.method === "PUT")!;
    expect(JSON.parse(String(put[1]?.body))).toEqual({
      bucket: "app-one",
      key_id: "GK1",
      read: true,
      write: true,
      owner: false,
    });
  });

  it("shows a new key's secret once, with how to reach the space", async () => {
    storage((url, init) =>
      url === "/api/s3/keys" && init.method === "POST"
        ? {
            status: 201,
            body: { ...KEY, id: "GK2", name: "project-b", buckets: [], secret_key: "S".repeat(64) },
          }
        : null,
    );
    page();
    await userEvent.click(await screen.findByRole("tab", { name: "Access keys" }));
    expect(await screen.findByText("GK1")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "New key" }));
    await userEvent.type(await screen.findByLabelText(/^Name/), "project-b");
    await userEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(await screen.findByText("S".repeat(64))).toBeInTheDocument();
    expect(screen.getByText("http://mbp-s3:3900")).toBeInTheDocument();
    expect(screen.getByText(/does not keep it/)).toBeInTheDocument();
    // After closing, the secret is gone for good.
    await userEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByText("S".repeat(64))).not.toBeInTheDocument());
  });

  it("blocks bucket and key changes in read-only mode", async () => {
    storage((url) =>
      url === "/api/s3" ? { status: 200, body: { ...RUNNING, read_only: true } } : null,
    );
    page();
    await userEvent.click(await screen.findByRole("tab", { name: "Buckets" }));
    expect(await screen.findByRole("button", { name: "New bucket" })).toBeDisabled();
  });
});

describe("S3 domain", () => {
  const WEB = {
    available: true,
    servers: [
      {
        kind: "nginx",
        config: "/etc/nginx/nginx.conf",
        error: null,
        warnings: [],
        files: 1,
        sites: [],
      },
    ],
  };
  const withDomain = (over: Partial<S3Space>): S3Space => ({
    ...RUNNING,
    domain: "s3.example.com",
    web_kind: "nginx",
    domain_https: false,
    endpoint: "http://s3.example.com",
    ...over,
  });

  function domainPage(
    current: () => S3Space,
    extra?: (path: string, init: RequestInit) => { status: number; body?: unknown } | null,
  ) {
    return serve((url, init) => {
      const path = url.split("?")[0];
      const custom = extra?.(path, init);
      if (custom) return custom;
      if (path === "/api/webservers") return { status: 200, body: WEB };
      return { status: 200, body: current() };
    });
  }

  it("sets up a domain on the chosen web server", async () => {
    let space = RUNNING;
    const fetchMock = domainPage(
      () => space,
      (path, init) => {
        if (path === "/api/s3/domain" && init.method === "PUT") {
          space = withDomain({});
          return { status: 200, body: space };
        }
        return null;
      },
    );
    page();
    await userEvent.click(await screen.findByRole("tab", { name: "Domain" }));
    await userEvent.type(await screen.findByRole("textbox", { name: /^Domain/ }), "S3.Example.com");
    await userEvent.click(screen.getByRole("button", { name: "Set up the domain" }));
    expect(await screen.findByText("HTTP only")).toBeInTheDocument();
    const put = fetchMock.mock.calls.find(([, init]) => init?.method === "PUT")!;
    expect(JSON.parse(String(put[1]?.body))).toEqual({ domain: "s3.example.com", kind: "nginx" });
  });

  it("explains when the server has no web server", async () => {
    mockFetch((url) => {
      if (url.startsWith("/api/s3/logs")) return { status: 200, body: LOGS };
      if (url.startsWith("/api/webservers"))
        return { status: 200, body: { available: true, servers: [] } };
      return { status: 200, body: RUNNING };
    });
    page();
    await userEvent.click(await screen.findByRole("tab", { name: "Domain" }));
    expect(await screen.findByText(/No nginx or Apache was found/)).toBeInTheDocument();
  });

  it("asks to install again when the port is not published", async () => {
    domainPage(() => ({ ...RUNNING, loopback: false }));
    page();
    await userEvent.click(await screen.findByRole("tab", { name: "Domain" }));
    expect(await screen.findByText(/installed before domains were supported/)).toBeInTheDocument();
  });

  it("gets the certificate, follows the job and shows the HTTPS address", async () => {
    let space = withDomain({});
    const job = (status: string) => ({
      id: "a".repeat(32),
      action: "certbot_issue",
      target: "s3.example.com",
      status,
      output: "Congratulations",
      started_at: "2026-12-22T10:00:00Z",
      finished_at: null,
    });
    const fetchMock = domainPage(
      () => space,
      (path, init) => {
        if (path === "/api/s3/domain/certificate" && init.method === "POST") {
          return { status: 202, body: job("running") };
        }
        if (path.startsWith("/api/webservers/-/jobs/")) {
          space = withDomain({ domain_https: true, endpoint: "https://s3.example.com" });
          return { status: 200, body: job("success") };
        }
        return null;
      },
    );
    page();
    await userEvent.click(await screen.findByRole("tab", { name: "Domain" }));
    expect(await screen.findByText(/travel unencrypted/)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText(/Email for certificate notices/), "ops@example.com");
    await userEvent.click(screen.getByRole("button", { name: "Get the HTTPS certificate" }));
    expect(await screen.findByText("The certificate is installed")).toBeInTheDocument();
    const post = fetchMock.mock.calls.find(([url]) => String(url).includes("/domain/certificate"))!;
    expect(JSON.parse(String(post[1]?.body))).toEqual({ email: "ops@example.com" });
  });

  it("shows the ready state with the HTTPS address, and removes the domain", async () => {
    let space = withDomain({ domain_https: true, endpoint: "https://s3.example.com" });
    const fetchMock = domainPage(
      () => space,
      (path, init) => {
        if (path === "/api/s3/domain" && init.method === "DELETE") {
          space = RUNNING;
          return { status: 200, body: space };
        }
        return null;
      },
    );
    page();
    await userEvent.click(await screen.findByRole("tab", { name: "Domain" }));
    expect(await screen.findByText("HTTPS")).toBeInTheDocument();
    expect(screen.getByText(/https:\/\/s3\.example\.com with their own key/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Remove the domain" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Remove the domain" }));
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(true),
    );
  });
});
