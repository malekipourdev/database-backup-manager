import type { Icon } from "@phosphor-icons/react";

import { type Me, hasLevel } from "./api/auth";

import {
  Archive,
  Bell,
  ClockCountdown,
  Cloud,
  Code,
  Cube,
  Database,
  GearSix,
  Globe,
  HardDrives,
  Question,
  Robot,
  RocketLaunch,
  ShieldCheck,
  SquaresFour,
  UsersThree,
} from "./components/Icons";

export interface NavItem {
  to: string;
  /** i18n key of the menu label (also the page's title in the header and the tab). */
  label: string;
  icon: Icon;
  /** Shows only the current server's items. */
  scoped?: boolean;
  /** Extra words the "Go to" search matches (i18n key). */
  keywords?: string;
  /** The panel area the page belongs to (see mbp.permissions): needs at least read on it. */
  area?: string;
  /** Not listed in the menu (reached another way); still titled and found by "Go to". */
  hidden?: boolean;
}

export interface NavGroup {
  id: string;
  /** i18n key of the group heading; none for the overview at the top. */
  label?: string;
  items: NavItem[];
}

/** The panel's menu, grouped from the widest scope down: servers, applications, databases. */
export const NAV_GROUPS: NavGroup[] = [
  {
    id: "home",
    items: [{ to: "/overview", label: "nav.overview", icon: SquaresFour, scoped: true }],
  },
  {
    id: "infra",
    label: "nav.groups.infra",
    items: [
      // Opened from the current-server card ("Manage all servers").
      { to: "/servers", label: "nav.servers", icon: HardDrives, hidden: true, area: "servers" },
      {
        to: "/webservers",
        label: "nav.webservers",
        icon: Globe,
        area: "webservers",
        scoped: true,
        keywords: "nav.keywords.webservers",
      },
      {
        to: "/s3",
        label: "nav.s3",
        icon: Cloud,
        area: "s3",
        scoped: true,
        keywords: "nav.keywords.s3",
      },
    ],
  },
  {
    id: "apps",
    label: "nav.groups.apps",
    items: [
      {
        to: "/projects",
        label: "nav.projects",
        icon: RocketLaunch,
        area: "projects",
        scoped: true,
      },
      { to: "/containers", label: "nav.containers", icon: Cube, area: "containers", scoped: true },
    ],
  },
  {
    id: "data",
    label: "nav.groups.data",
    items: [
      { to: "/instances", label: "nav.instances", icon: Database, area: "instances", scoped: true },
      { to: "/backups", label: "nav.backups", icon: Archive, area: "backups", scoped: true },
      {
        to: "/schedules",
        label: "nav.schedules",
        icon: ClockCountdown,
        area: "schedules",
        scoped: true,
      },
      {
        to: "/settings/backups",
        label: "nav.settings",
        icon: GearSix,
        area: "backup-settings",
        keywords: "nav.keywords.settings",
      },
    ],
  },
  {
    id: "alerts",
    label: "nav.groups.alerts",
    items: [
      { to: "/notifications", label: "nav.notifications", icon: Bell, area: "notifications" },
      { to: "/bots", label: "nav.bots", icon: Robot, area: "bots", keywords: "nav.keywords.bots" },
    ],
  },
  {
    id: "system",
    label: "nav.groups.system",
    items: [
      { to: "/account", label: "nav.account", icon: ShieldCheck, keywords: "nav.keywords.account" },
      {
        to: "/api-access",
        label: "nav.api",
        icon: Code,
        area: "api-access",
        keywords: "nav.keywords.api",
      },
      {
        to: "/users",
        label: "nav.users",
        icon: UsersThree,
        area: "users",
        keywords: "nav.keywords.users",
      },
      { to: "/help", label: "nav.help", icon: Question },
    ],
  },
];

/** Whether the user may open the item's page (the server decides; this only hides it). */
export function canOpen(item: NavItem, me: Me | null | undefined): boolean {
  return !item.area || hasLevel(me, item.area);
}

export const NAV_ITEMS: NavItem[] = NAV_GROUPS.flatMap((group) => group.items);

/** The phone's bottom bar: the most used pages; everything else is under "Menu". */
export const TAB_ITEMS: NavItem[] = ["/overview", "/containers", "/projects", "/instances"].map(
  (to) => NAV_ITEMS.find((item) => item.to === to)!,
);

export function isActive(item: NavItem, pathname: string): boolean {
  return pathname === item.to || pathname.startsWith(`${item.to}/`);
}

export interface NavLocation {
  group: NavGroup | null;
  item: NavItem | null;
  /** i18n key of a page below the item (new, edit, details), if any. */
  sub: string | null;
}

/** Where a path is in the menu: its group, item and sub-page, for the breadcrumbs and title. */
export function locate(pathname: string): NavLocation {
  for (const group of NAV_GROUPS) {
    const item = group.items.find((candidate) => isActive(candidate, pathname));
    if (!item) continue;
    const rest = pathname.slice(item.to.length).replace(/^\/|\/$/g, "");
    let sub: string | null = null;
    if (rest === "new") sub = "nav.sub.new";
    else if (rest.endsWith("/edit")) sub = "nav.sub.edit";
    else if (rest && item.to === "/help") sub = "nav.sub.article";
    else if (rest) sub = "nav.sub.details";
    return { group, item, sub };
  }
  return { group: null, item: null, sub: null };
}
