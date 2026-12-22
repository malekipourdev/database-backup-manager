import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";

import i18n from "../src/i18n";
import { UsersPage } from "../src/pages/UsersPage";
import { mockFetch, renderWithProviders } from "./render";

const META = {
  areas: ["servers", "instances", "bots"],
  admin_only_areas: ["api-access", "users"],
  roles: ["admin", "operator", "viewer", "custom"],
  presets: {
    operator: { servers: "read", instances: "write" },
    viewer: { servers: "read", instances: "read" },
  },
  hidden_when_limited: ["bots"],
  read_only_when_limited: [],
  password_min_length: 10,
};
const USERS = [
  {
    id: 1,
    username: "admin",
    role: "admin",
    enabled: true,
    permissions: {},
    server_ids: null,
    two_factor_enabled: true,
    last_login_at: null,
    created_at: "2026-10-01T10:00:00Z",
    is_you: true,
  },
  {
    id: 2,
    username: "vera",
    role: "viewer",
    enabled: true,
    permissions: META.presets.viewer,
    server_ids: [7],
    two_factor_enabled: false,
    last_login_at: "2026-10-02T10:00:00Z",
    created_at: "2026-10-01T10:00:00Z",
    is_you: false,
  },
];
const bodyOf = (init?: RequestInit) => JSON.parse(String(init?.body));

function api() {
  return mockFetch((url, init) => {
    if (url === "/api/users/meta") return { status: 200, body: META };
    if (url === "/api/users" && init.method === "POST") return { status: 201, body: USERS[1] };
    if (url === "/api/users") return { status: 200, body: USERS };
    if (url.startsWith("/api/users/audit"))
      return {
        status: 200,
        body: [
          {
            id: 1,
            created_at: "2026-10-02T10:00:00Z",
            actor: "admin",
            action: "user.created",
            target: "vera",
            detail: { role: "viewer" },
          },
        ],
      };
    if (url === "/api/servers")
      return {
        status: 200,
        body: [
          { id: 1, name: "main", kind: "local", paired: true },
          { id: 7, name: "edge", kind: "remote", paired: true },
        ],
      };
    return { status: 404, body: { code: "not_found" } };
  });
}

describe("the users page", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
  });

  it("lists users with their role and servers", async () => {
    api();
    renderWithProviders(<UsersPage />);
    const vera = await screen.findByTestId("user-vera");
    expect(within(vera).getByText("Viewer")).toBeInTheDocument();
    expect(await within(vera).findByText("edge")).toBeInTheDocument();
    const admin = screen.getByTestId("user-admin");
    expect(within(admin).getByText("you")).toBeInTheDocument();
    expect(within(admin).getByText("Admin")).toBeInTheDocument();
  });

  it("creates a user with a preset, chosen servers and the admin's password", async () => {
    const fetchMock = api();
    const user = userEvent.setup();
    renderWithProviders(<UsersPage />);
    await user.click(await screen.findByRole("button", { name: "New user" }));
    await user.type(await screen.findByLabelText(/Username/), "Dana");
    await user.type(screen.getByLabelText(/^Password/), "Long-enough-1");
    await user.click(screen.getByRole("radio", { name: "Operator" }));
    // the matrix follows the preset
    const row = screen.getByTestId("area-instances");
    expect(within(row).getByRole("radio", { name: "Change" })).toBeChecked();
    await user.type(screen.getByLabelText(/Your password/), "Adm1n-pass");
    await user.click(screen.getByRole("button", { name: "Create user" }));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([url, init]) => url === "/api/users" && init?.method === "POST",
      );
      expect(call).toBeTruthy();
      expect(bodyOf(call![1])).toEqual({
        username: "Dana",
        password: "Long-enough-1",
        role: "operator",
        permissions: META.presets.operator,
        server_ids: null,
        admin_password: "Adm1n-pass",
      });
    });
  });

  it("turns a preset into custom when a row is changed", async () => {
    api();
    const user = userEvent.setup();
    renderWithProviders(<UsersPage />);
    await user.click(await screen.findByRole("button", { name: "New user" }));
    const row = await screen.findByTestId("area-servers");
    await user.click(within(row).getByRole("radio", { name: "Change" }));
    expect(screen.getByRole("radio", { name: "Custom" })).toBeChecked();
  });

  it("shows the activity log", async () => {
    api();
    const user = userEvent.setup();
    renderWithProviders(<UsersPage />);
    await user.click(await screen.findByRole("tab", { name: "Activity" }));
    expect(await screen.findByText("Created user vera")).toBeInTheDocument();
  });
});
