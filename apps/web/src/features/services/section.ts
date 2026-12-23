import { isDatabaseEngine } from "@opsifier/contract";
import { boxTabs } from "../box/tabs";
import { composeTabs } from "../compose/tabs";
import { servicePageLink } from "../databases/links";
import { databaseTabsFor } from "../databases/tabs";
import { serviceTabs } from "./tabs";

/** The section of a service's page an address is about, by its segment. Null on its first one. */
export function sectionOf(pathname: string): string | null {
  // "/projects/<project>/<type>/<service>/<section>"
  return pathname.split("/")[5] || null;
}

/** The same section of another service, or its first one when a service of that type has none like it. */
export function serviceSectionLink(project: string, name: string, type: string, section: string | null) {
  const params = { project, service: name };
  if (type === "compose") {
    const tab = composeTabs.find(({ key }) => key === section);
    return tab === undefined ? servicePageLink(project, name, type) : { to: tab.to, params };
  }
  if (type === "box") {
    const tab = boxTabs.find(({ key }) => key === section);
    return tab === undefined ? servicePageLink(project, name, type) : { to: tab.to, params };
  }
  if (isDatabaseEngine(type)) {
    const tab = databaseTabsFor(type).find(({ key }) => key === section);
    return tab === undefined
      ? servicePageLink(project, name, type)
      : { to: tab.to, params: { project, engine: type, service: name } };
  }
  const tab = serviceTabs.find(({ key }) => key === section);
  return tab === undefined ? servicePageLink(project, name, type) : { to: tab.to, params };
}
