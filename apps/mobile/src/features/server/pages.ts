import type { RouteName } from "@opsifier/client";
import type { ComponentType } from "react";
import type { IconName } from "../../ui/kit/menu";
import { ApprovalsPage } from "../approvals/ApprovalsPage";
import { AccountsPage } from "./AccountsPage";
import { AttacksPage } from "./AttacksPage";
import { BackupPage } from "./BackupPage";
import { CertificatesPage } from "./CertificatesPage";
import { DomainsPage } from "./DomainsPage";
import { FiguresPage } from "./FiguresPage";
import { NotificationsPage } from "./NotificationsPage";
import { ServersPage } from "./ServersPage";
import { SessionsPage } from "./SessionsPage";
import { StoragePage } from "./StoragePage";
import { VersionPage } from "./VersionPage";
import { WatchPage } from "./WatchPage";

export interface ServerPage {
  key:
    | "figures"
    | "storage"
    | "servers"
    | "attacks"
    | "security"
    | "backup"
    | "approvals"
    | "domains"
    | "certificates"
    | "notifications"
    | "accounts"
    | "sessions"
    | "version";
  /** What is looked at every day is on the home tab, what is set now and then in the settings. */
  on: "home" | "settings";
  icon: IconName;
  /** The call that fills it: without the right to it, the page isn't offered. */
  reads: RouteName;
  Screen: ComponentType;
}

/** The pages about the panel and its servers, in the order they are offered. */
export const SERVER_PAGES: readonly ServerPage[] = [
  { key: "figures", on: "home", icon: "pulse-outline", reads: "systemHistory", Screen: FiguresPage },
  { key: "servers", on: "home", icon: "server-outline", reads: "nodes", Screen: ServersPage },
  { key: "storage", on: "home", icon: "pie-chart-outline", reads: "storageReport", Screen: StoragePage },
  { key: "security", on: "home", icon: "shield-half-outline", reads: "security", Screen: WatchPage },
  { key: "attacks", on: "home", icon: "eye-outline", reads: "attackWatch", Screen: AttacksPage },
  { key: "backup", on: "home", icon: "archive-outline", reads: "serverBackup", Screen: BackupPage },
  { key: "approvals", on: "home", icon: "checkbox-outline", reads: "approvals", Screen: ApprovalsPage },
  { key: "domains", on: "settings", icon: "globe-outline", reads: "allDomains", Screen: DomainsPage },
  {
    key: "certificates",
    on: "settings",
    icon: "ribbon-outline",
    reads: "certificates",
    Screen: CertificatesPage,
  },
  {
    key: "notifications",
    on: "settings",
    icon: "notifications-outline",
    reads: "notifications",
    Screen: NotificationsPage,
  },
  { key: "accounts", on: "settings", icon: "people-outline", reads: "users", Screen: AccountsPage },
  {
    key: "version",
    on: "settings",
    icon: "arrow-up-circle-outline",
    reads: "panelUpdate",
    Screen: VersionPage,
  },
  {
    key: "sessions",
    on: "settings",
    icon: "phone-portrait-outline",
    reads: "sessions",
    Screen: SessionsPage,
  },
];
