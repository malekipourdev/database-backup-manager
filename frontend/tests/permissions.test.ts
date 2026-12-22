import { describe, expect, it } from "vitest";

import { type Me, hasLevel } from "../src/api/auth";
import { NAV_ITEMS, canOpen } from "../src/navigation";
import { roleOf, shownLevel } from "../src/components/UserForm";
import type { UserMeta } from "../src/api/users";

const viewer: Me = {
  username: "vera",
  permissions: { instances: "read", backups: "read", containers: "write", users: "none" },
  server_ids: [2],
};
const META: UserMeta = {
  areas: ["instances", "bots", "storage"],
  admin_only_areas: ["users", "api-access"],
  roles: ["admin", "operator", "viewer", "custom"],
  presets: { operator: { instances: "write" }, viewer: { instances: "read" } },
  hidden_when_limited: ["bots"],
  read_only_when_limited: ["storage"],
  password_min_length: 10,
};

describe("what a user's levels allow", () => {
  it("reads and changes follow the level, none hides", () => {
    expect(hasLevel(viewer, "instances")).toBe(true);
    expect(hasLevel(viewer, "instances", "write")).toBe(false);
    expect(hasLevel(viewer, "containers", "write")).toBe(true);
    expect(hasLevel(viewer, "bots")).toBe(false);
  });

  it("does not hide anything when the server did not say (full access)", () => {
    expect(hasLevel({ username: "admin" }, "users", "write")).toBe(true);
    expect(hasLevel(undefined, "bots")).toBe(true);
  });

  it("filters the menu by area", () => {
    const open = NAV_ITEMS.filter((item) => canOpen(item, viewer)).map((item) => item.to);
    expect(open).toContain("/instances");
    expect(open).toContain("/account");
    expect(open).toContain("/help");
    expect(open).not.toContain("/bots");
    expect(open).not.toContain("/users");
    expect(open).not.toContain("/api-access");
  });
});

describe("the permission form", () => {
  it("names a preset when the grants equal it, else custom", () => {
    expect(roleOf(META, { instances: "read" })).toBe("viewer");
    expect(roleOf(META, { instances: "write" })).toBe("operator");
    expect(roleOf(META, { instances: "read", bots: "read" })).toBe("custom");
  });

  it("shows what limits on servers take away", () => {
    expect(shownLevel(META, true, "bots", "write")).toEqual({ level: "none", note: "hidden" });
    expect(shownLevel(META, true, "storage", "write")).toEqual({ level: "read", note: "readOnly" });
    expect(shownLevel(META, false, "storage", "write")).toEqual({ level: "write", note: null });
  });
});
