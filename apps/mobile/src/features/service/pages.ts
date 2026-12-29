import type { RouteName, ServiceRef } from "@opsifier/client";
import { databaseEngines } from "@opsifier/contract";
import type { ComponentType } from "react";
import type { IconName } from "../../ui/kit/menu";
import { AccessPage } from "./AccessPage";
import { BackupsPage } from "./BackupsPage";
import { CredentialsPage } from "./CredentialsPage";
import { DeploymentsPage } from "./DeploymentsPage";
import { DomainsPage } from "./DomainsPage";
import { EnvironmentPage } from "./EnvironmentPage";
import { MaintenancePage } from "./MaintenancePage";
import { MetricsPage } from "./MetricsPage";
import type { en } from "./messages";
import { RedirectsPage } from "./RedirectsPage";
import { ResourcesPage } from "./ResourcesPage";
import { ScriptsPage } from "./ScriptsPage";
import { SourcePage } from "./SourcePage";
import { StoragePage } from "./StoragePage";
import { TestsPage } from "./TestsPage";
import { VulnerabilitiesPage } from "./VulnerabilitiesPage";

export type ServicePageKey = keyof typeof en.list;

export interface ServicePage {
  key: ServicePageKey;
  icon: IconName;
  /** What the page reads first: who may not call it is not shown the page. */
  reads: RouteName;
  /** Following what goes on, or changing how the service is set. */
  group: "follow" | "set";
  types: readonly string[];
  Screen: ComponentType<{ target: ServiceRef }>;
}

const CONTAINERS = ["app", "box"] as const;
const SITES = ["app", "box", "compose"] as const;

/** The pages of a service on the phone, by type, as the web interface has its tabs. */
export const SERVICE_PAGES: readonly ServicePage[] = [
  {
    key: "metrics",
    icon: "pulse-outline",
    reads: "metricsHistory",
    group: "follow",
    types: [...SITES, ...databaseEngines],
    Screen: MetricsPage,
  },
  {
    key: "deployments",
    icon: "layers-outline",
    reads: "deployments",
    group: "follow",
    types: SITES,
    Screen: DeploymentsPage,
  },
  {
    key: "backups",
    icon: "archive-outline",
    reads: "backups",
    group: "follow",
    // Redis has no database to export, and the panel keeps no copy of it.
    types: [...databaseEngines.filter((engine) => engine !== "redis"), ...CONTAINERS],
    Screen: BackupsPage,
  },
  {
    key: "scripts",
    icon: "terminal-outline",
    reads: "scripts",
    group: "follow",
    types: CONTAINERS,
    Screen: ScriptsPage,
  },
  {
    key: "vulnerabilities",
    icon: "shield-half-outline",
    reads: "vulnerabilities",
    group: "follow",
    types: ["app", ...databaseEngines],
    Screen: VulnerabilitiesPage,
  },
  {
    key: "tests",
    icon: "phone-portrait-outline",
    reads: "tests",
    group: "follow",
    types: SITES,
    Screen: TestsPage,
  },
  {
    key: "source",
    icon: "git-branch-outline",
    reads: "source",
    group: "set",
    types: ["app"],
    Screen: SourcePage,
  },
  {
    key: "environment",
    icon: "options-outline",
    reads: "serviceEnv",
    group: "set",
    types: SITES,
    Screen: EnvironmentPage,
  },
  {
    key: "domains",
    icon: "globe-outline",
    reads: "domains",
    group: "set",
    types: SITES,
    Screen: DomainsPage,
  },
  {
    key: "access",
    icon: "lock-closed-outline",
    reads: "passwords",
    group: "set",
    types: SITES,
    Screen: AccessPage,
  },
  {
    key: "redirects",
    icon: "return-up-forward-outline",
    reads: "redirects",
    group: "set",
    types: SITES,
    Screen: RedirectsPage,
  },
  {
    key: "maintenance",
    icon: "construct-outline",
    reads: "maintenance",
    group: "set",
    types: SITES,
    Screen: MaintenancePage,
  },
  {
    key: "credentials",
    icon: "key-outline",
    reads: "credentials",
    group: "set",
    types: databaseEngines,
    Screen: CredentialsPage,
  },
  {
    key: "resources",
    icon: "speedometer-outline",
    reads: "resources",
    group: "set",
    types: [...CONTAINERS, ...databaseEngines],
    Screen: ResourcesPage,
  },
  {
    key: "storage",
    icon: "folder-open-outline",
    reads: "storage",
    group: "set",
    types: CONTAINERS,
    Screen: StoragePage,
  },
];
