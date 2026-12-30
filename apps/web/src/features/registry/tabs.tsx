import type { ComponentType } from "react";
import { DeploymentsTab } from "../services/tabs/deployments/DeploymentsTab";
import { DomainsTab } from "../services/tabs/domains/DomainsTab";
import { ResourcesTab } from "../services/tabs/resources/ResourcesTab";
import { VulnerabilitiesTab } from "../services/tabs/vulnerabilities/VulnerabilitiesTab";
import { AccessesTab } from "./AccessesTab";
import { CleanupTab } from "./CleanupTab";
import { CopiesTab } from "./CopiesTab";
import { UnlessCopy } from "./CopyNotice";
import { ImagesTab } from "./ImagesTab";
import { RegistryOverviewTab } from "./RegistryOverviewTab";

const BASE = "/projects/$project/registry/$service" as const;

/**
 * The tabs of an image registry. What an App has and it lacks would be refused by the server: it runs one task
 * of the image that comes with the panel, on settings the panel writes, and signs everyone in by itself.
 */
export const registryTabs = [
  { key: "overview", path: "/", to: `${BASE}/`, component: RegistryOverviewTab },
  { key: "images", path: "images", to: `${BASE}/images`, component: ImagesTab },
  {
    key: "accesses",
    path: "accesses",
    to: `${BASE}/accesses`,
    component: () => (
      <UnlessCopy part="accesses">
        <AccessesTab />
      </UnlessCopy>
    ),
  },
  {
    key: "cleanup",
    path: "cleanup",
    to: `${BASE}/cleanup`,
    component: () => (
      <UnlessCopy part="cleanup">
        <CleanupTab />
      </UnlessCopy>
    ),
  },
  { key: "copies", path: "copies", to: `${BASE}/copies`, component: CopiesTab },
  {
    key: "domains",
    path: "domains",
    to: `${BASE}/domains`,
    component: () => (
      <UnlessCopy part="domains">
        <DomainsTab registry />
      </UnlessCopy>
    ),
  },
  { key: "resources", path: "resources", to: `${BASE}/resources`, component: ResourcesTab },
  {
    key: "deployments",
    path: "deployments",
    to: `${BASE}/deployments`,
    component: () => <DeploymentsTab historyOnly />,
  },
  {
    key: "vulnerabilities",
    path: "vulnerabilities",
    to: `${BASE}/vulnerabilities`,
    component: VulnerabilitiesTab,
  },
] as const satisfies ReadonlyArray<{ key: string; path: string; to: string; component: ComponentType }>;
