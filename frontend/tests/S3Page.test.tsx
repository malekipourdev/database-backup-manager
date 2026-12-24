import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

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
    expect(screen.getByRole("button", { name: "Publish bucket" })).toBeInTheDocument();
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

  it("saves an external S3 origin without installing a virtual host", async () => {
    let current = RUNNING;
    const fetchMock = domainPage(
      () => current,
      (path, init) => {
        if (path !== "/api/s3/origins" || init.method !== "PUT") return null;
        current = { ...RUNNING, share_origin: "https://s3.example.org" };
        return { status: 200, body: current };
      },
    );
    page();
    await userEvent.click(await screen.findByRole("tab", { name: "Domain" }));
    await userEvent.type(
      await screen.findByRole("textbox", { name: /Temporary links/ }),
      "https://s3.example.org",
    );
    await userEvent.click(screen.getByRole("button", { name: "Save link settings" }));
    expect(await screen.findByText(/Temporary links use your external proxy/)).toBeInTheDocument();
    const call = fetchMock.mock.calls.find(([, init]) => init?.method === "PUT")!;
    expect(JSON.parse(String(call[1]?.body))).toEqual({
      share_origin: "https://s3.example.org",
      public_origin: "",
    });
  });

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

describe("S3 files", () => {
  const BUCKET = {
    id: "b1",
    name: "media",
    created: null,
    objects: 0,
    bytes: 0,
    max_size: null,
    max_objects: null,
    keys: [],
  };
  const listing = (prefix: string) =>
    prefix === ""
      ? {
          prefix,
          folders: [{ prefix: "photos/", name: "photos" }],
          files: [
            { key: "readme.txt", name: "readme.txt", size: 2048, modified: "2026-12-22T10:00:00Z" },
          ],
          next_token: null,
        }
      : {
          prefix,
          folders: [],
          files: [
            { key: "photos/a.png", name: "a.png", size: 10, modified: "2026-12-22T10:00:00Z" },
          ],
          next_token: null,
        };

  function files(
    current: S3Space,
    extra?: (
      path: string,
      init: RequestInit,
      query: URLSearchParams,
    ) => { status: number; body?: unknown } | null,
  ) {
    return serve((url, init) => {
      const [path, qs] = url.split("?");
      const query = new URLSearchParams(qs);
      const custom = extra?.(path, init, query);
      if (custom) return custom;
      if (path === "/api/s3/buckets") return { status: 200, body: { buckets: [BUCKET] } };
      if (path === "/api/s3/buckets/media/objects" && (init.method ?? "GET") === "GET") {
        return { status: 200, body: listing(query.get("prefix") ?? "") };
      }
      return { status: 200, body: current };
    });
  }

  afterEach(() => vi.unstubAllGlobals());

  async function open() {
    page();
    await userEvent.click(await screen.findByRole("tab", { name: "Files" }));
  }

  it("shows the folders and files of the bucket and walks into a folder", async () => {
    files(RUNNING);
    await open();
    expect(await screen.findByText("readme.txt")).toBeInTheDocument();
    expect(screen.getByText("2 KB")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /photos/ }));
    expect(await screen.findByText("a.png")).toBeInTheDocument();
    expect(screen.queryByText("readme.txt")).not.toBeInTheDocument();
    // The way back: the bucket in the breadcrumb.
    await userEvent.click(screen.getByRole("button", { name: "media" }));
    expect(await screen.findByText("readme.txt")).toBeInTheDocument();
  });

  it("downloads through a link to the panel", async () => {
    files(RUNNING);
    await open();
    const link = await screen.findAllByRole("link", { name: "Download" });
    expect(link[0]).toHaveAttribute(
      "href",
      "/api/s3/buckets/media/download?key=readme.txt&server=1",
    );
  });

  it("creates a folder inside the current one", async () => {
    const fetchMock = files(RUNNING, (path, init) =>
      path === "/api/s3/buckets/media/folders" && init.method === "POST"
        ? { status: 201, body: { prefix: "photos/new/", name: "new" } }
        : null,
    );
    await open();
    await userEvent.click(await screen.findByRole("button", { name: /photos/ }));
    await userEvent.click(await screen.findByRole("button", { name: "New folder" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.type(within(dialog).getByLabelText("Folder name"), "new");
    await userEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
      expect(JSON.parse(String(call?.[1]?.body))).toEqual({ prefix: "photos/", name: "new" });
    });
  });

  it("deletes a file only after confirming, and a folder with everything in it", async () => {
    const fetchMock = files(RUNNING, (path, init) => {
      if (init.method === "DELETE" && path.endsWith("/objects")) return { status: 204 };
      if (init.method === "DELETE" && path.endsWith("/folders"))
        return { status: 200, body: { deleted: 3 } };
      return null;
    });
    await open();
    const row = (await screen.findByText("readme.txt")).closest("tr")!;
    await userEvent.click(within(row).getByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/readme.txt will be deleted for good/)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([, init]) => init?.method === "DELETE");
      expect(String(call?.[0])).toBe("/api/s3/buckets/media/objects?key=readme.txt&server=1");
    });
    const folderRow = (await screen.findByRole("button", { name: /photos/ })).closest("tr")!;
    await userEvent.click(within(folderRow).getByRole("button", { name: "Delete" }));
    await userEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete" }),
    );
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(
          ([url]) => String(url) === "/api/s3/buckets/media/folders?prefix=photos%2F&server=1",
        ),
      ).toBe(true),
    );
  });

  it("uploads chosen files into the current folder with progress", async () => {
    const sent: { method: string; url: string; headers: Record<string, string>; body: unknown }[] =
      [];
    class FakeXhr {
      upload: { onprogress: ((e: { loaded: number }) => void) | null } = { onprogress: null };
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      status = 201;
      responseText = "{}";
      private call = {
        method: "",
        url: "",
        headers: {} as Record<string, string>,
        body: null as unknown,
      };
      open(method: string, url: string) {
        this.call.method = method;
        this.call.url = url;
      }
      setRequestHeader(name: string, value: string) {
        this.call.headers[name] = value;
      }
      send(body: unknown) {
        this.call.body = body;
        sent.push(this.call);
        this.upload.onprogress?.({ loaded: 3 });
        queueMicrotask(() => this.onload?.());
      }
      abort() {}
    }
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
    files(RUNNING);
    await open();
    await userEvent.click(await screen.findByRole("button", { name: /photos/ }));
    const file = new File(["abc"], "new file.txt", { type: "text/plain" });
    await userEvent.upload(screen.getByTestId("s3-file-input"), file);
    expect(await screen.findByText("Done")).toBeInTheDocument();
    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe("PUT");
    expect(sent[0].url).toBe("/api/s3/buckets/media/upload?key=photos%2Fnew+file.txt&server=1");
    expect(sent[0].headers["X-Requested-With"]).toBe("mbp");
    expect(sent[0].body).toBe(file);
  });

  it("shows a failed upload with the reason", async () => {
    class FailingXhr {
      upload = { onprogress: null };
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      status = 409;
      responseText = JSON.stringify({ code: "s3_quota_exceeded" });
      open() {}
      setRequestHeader() {}
      send() {
        queueMicrotask(() => this.onload?.());
      }
      abort() {}
    }
    vi.stubGlobal("XMLHttpRequest", FailingXhr);
    files(RUNNING);
    await open();
    await screen.findByText("readme.txt");
    await userEvent.upload(screen.getByTestId("s3-file-input"), new File(["x"], "big.bin"));
    expect(await screen.findByText(/size or object limit is reached/)).toBeInTheDocument();
  });

  it("publishes just the selected file and copies its permanent link", async () => {
    let published = false;
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, "writeText");
    try {
      files(RUNNING, (path, init) => {
        if (path.endsWith("/visibility") && init.method === "PUT") {
          const body = JSON.parse(String(init.body));
          published = body.public === true && body.key === "readme.txt";
          return { status: 204 };
        }
        if (published && path.endsWith("/objects")) {
          const data = listing("");
          return {
            status: 200,
            body: {
              ...data,
              files: [
                {
                  ...data.files[0],
                  published: true,
                  public_url: "https://cdn.example.org/api/public/s3/example?key=readme.txt",
                },
              ],
            },
          };
        }
        return null;
      });
      await open();
      await user.click(await screen.findByRole("button", { name: "Publish file" }));
      await user.click(await screen.findByRole("button", { name: "Copy direct link" }));
      expect(writeText).toHaveBeenCalledWith(
        "https://cdn.example.org/api/public/s3/example?key=readme.txt",
      );
    } finally {
      confirm.mockRestore();
      writeText.mockRestore();
    }
  });

  it("offers share links only when the space has an HTTPS domain", async () => {
    files(RUNNING);
    await open();
    await screen.findByText("readme.txt");
    expect(screen.queryByRole("button", { name: "Share link" })).not.toBeInTheDocument();
    expect(screen.getByText(/need the space's HTTPS domain/)).toBeInTheDocument();
  });

  it("offers signed links through an external proxy without a managed certificate", async () => {
    files({ ...RUNNING, share_origin: "https://s3.example.org" });
    await open();
    expect(await screen.findByRole("button", { name: "Share link" })).toBeInTheDocument();
  });

  it("makes a share link for a chosen time", async () => {
    const secure = {
      ...RUNNING,
      domain: "s3.example.com",
      domain_https: true,
      web_kind: "nginx" as const,
    };
    const fetchMock = files(secure, (path, init) =>
      path === "/api/s3/buckets/media/share" && init.method === "POST"
        ? {
            status: 200,
            body: {
              url: "https://s3.example.com/media/readme.txt?X-Amz-Signature=1",
              expires_in: 3600,
            },
          }
        : null,
    );
    await open();
    const row = (await screen.findByText("readme.txt")).closest("tr")!;
    await userEvent.click(within(row).getByRole("button", { name: "Share link" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Make the link" }));
    expect(
      await within(dialog).findByDisplayValue(/https:\/\/s3\.example\.com\/media\/readme\.txt/),
    ).toBeInTheDocument();
    const call = fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({ key: "readme.txt", expires_in: 3600 });
  });

  it("blocks changes while the server is read-only but still lists files", async () => {
    files({ ...RUNNING, read_only: true });
    await open();
    await screen.findByText("readme.txt");
    expect(screen.getByRole("button", { name: "Upload files" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "New folder" })).toBeDisabled();
    const row = screen.getByText("readme.txt").closest("tr")!;
    expect(within(row).getByRole("button", { name: "Delete" })).toBeDisabled();
  });

  it("asks for a bucket first when there is none", async () => {
    serve((url) => ({
      status: 200,
      body: url.startsWith("/api/s3/buckets") ? { buckets: [] } : RUNNING,
    }));
    await open();
    expect(await screen.findByText(/Create a bucket first/)).toBeInTheDocument();
  });
});
