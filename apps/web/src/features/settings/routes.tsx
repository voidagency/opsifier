import { type AnyRoute, createRoute, type RouteComponent } from "@tanstack/react-router";
import { AttackWatchPage } from "../attack-watch/AttackWatchPage";
import { DnsPage } from "../dns/DnsPage";
import { ImageBuildingPage } from "../images/ImageBuildingPage";
import { AddressPage } from "../opsifier-address/AddressPage";
import { createOutsideSitesRoutes } from "../outside-sites/routes";
import { PipelinePage } from "../pipeline/PipelinePage";
import { SandboxesPage } from "../sandboxes/SandboxesPage";
import { createSeriesRoutes } from "../series/routes";
import { AboutPage } from "./AboutPage";
import { ApiReferencePage } from "./server/ApiReferencePage";
import { CertificatesPage } from "./server/CertificatesPage";
import { GeneralPage } from "./server/GeneralPage";
import { MonitoringPage } from "./server/MonitoringPage";
import { NodesPage } from "./server/NodesPage";
import { NotificationsPage } from "./server/NotificationsPage";
import { ServerBackupPage } from "./server/ServerBackupPage";
import { UsersPage } from "./server/UsersPage";
import { ApiKeysPage } from "./user/ApiKeysPage";

interface SettingsPage {
  path: string;
  crumb: string;
  component: RouteComponent;
}

const pages: readonly SettingsPage[] = [
  { path: "user/api-keys", crumb: "settingsNav.apiKeys", component: ApiKeysPage },
  { path: "server/general", crumb: "settingsNav.general", component: GeneralPage },
  { path: "server/nodes", crumb: "settingsNav.nodes", component: NodesPage },
  { path: "server/address", crumb: "settingsNav.address", component: AddressPage },
  { path: "server/users", crumb: "settingsNav.users", component: UsersPage },
  { path: "server/notifications", crumb: "settingsNav.notifications", component: NotificationsPage },
  { path: "server/dns", crumb: "settingsNav.dns", component: DnsPage },
  { path: "server/certificates", crumb: "settingsNav.certificates", component: CertificatesPage },
  { path: "server/attacks", crumb: "settingsNav.attacks", component: AttackWatchPage },
  { path: "server/monitoring", crumb: "settingsNav.monitoring", component: MonitoringPage },
  { path: "server/image-building", crumb: "settingsNav.imageBuilding", component: ImageBuildingPage },
  { path: "server/pipelines", crumb: "settingsNav.pipelines", component: PipelinePage },
  { path: "server/sandboxes", crumb: "settingsNav.sandboxes", component: SandboxesPage },
  { path: "server/backup", crumb: "settingsNav.backup", component: ServerBackupPage },
  { path: "user/api", crumb: "settingsNav.api", component: ApiReferencePage },
  { path: "about", crumb: "settingsNav.about", component: AboutPage },
];

/** The settings pages of this feature, for the router to mount under the settings layout. */
export function createPlatformSettingsRoutes<TParent extends AnyRoute>(getParentRoute: () => TParent) {
  return [
    ...pages.map((page) =>
      createRoute({
        getParentRoute,
        path: page.path,
        staticData: { crumb: page.crumb },
        component: page.component,
      }),
    ),
    createOutsideSitesRoutes(getParentRoute),
    createSeriesRoutes(getParentRoute),
  ];
}
