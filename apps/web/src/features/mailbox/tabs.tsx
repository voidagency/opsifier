import type { ComponentType } from "react";
import { DeploymentsTab } from "../services/tabs/deployments/DeploymentsTab";
import { ResourcesTab } from "../services/tabs/resources/ResourcesTab";
import { MessagesTab } from "./MessagesTab";
import { ServersTab } from "./ServersTab";

const BASE = "/projects/$project/mailbox/$service" as const;

/**
 * The tabs of a mailbox. What an App has and it lacks would be refused by the server: it runs the panel's own
 * program in the panel's own image, and nobody reaches it from outside its project.
 */
export const mailboxTabs = [
  { key: "overview", path: "/", to: `${BASE}/`, component: MessagesTab },
  { key: "servers", path: "servers", to: `${BASE}/servers`, component: ServersTab },
  { key: "resources", path: "resources", to: `${BASE}/resources`, component: ResourcesTab },
  {
    key: "deployments",
    path: "deployments",
    to: `${BASE}/deployments`,
    component: () => <DeploymentsTab historyOnly />,
  },
] as const satisfies ReadonlyArray<{ key: string; path: string; to: string; component: ComponentType }>;
