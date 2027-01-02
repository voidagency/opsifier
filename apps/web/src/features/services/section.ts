import { isDatabaseEngine, MAILBOX_TYPE, REGISTRY_TYPE } from "@opsifier/contract";
import type { PictogramName } from "../../ui";
import { boxTabs } from "../box/tabs";
import { composeTabs } from "../compose/tabs";
import { servicePageLink } from "../databases/links";
import { databaseTabsFor } from "../databases/tabs";
import { mailboxTabs } from "../mailbox/tabs";
import { registryTabs } from "../registry/tabs";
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
  if (type === REGISTRY_TYPE) {
    const tab = registryTabs.find(({ key }) => key === section);
    return tab === undefined ? servicePageLink(project, name, type) : { to: tab.to, params };
  }
  if (type === MAILBOX_TYPE) {
    const tab = mailboxTabs.find(({ key }) => key === section);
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

/** The sections a service of this type has, and the namespace that names them under `tabs`. */
export function sectionsOf(type: string): { namespace: string; sections: readonly string[] } {
  if (type === "compose") {
    return { namespace: "compose", sections: composeTabs.map(({ key }) => key) };
  }
  if (type === "box") {
    return { namespace: "box", sections: boxTabs.map(({ key }) => key) };
  }
  if (type === REGISTRY_TYPE) {
    return { namespace: "registry", sections: registryTabs.map(({ key }) => key) };
  }
  if (type === MAILBOX_TYPE) {
    return { namespace: "mailbox", sections: mailboxTabs.map(({ key }) => key) };
  }
  if (isDatabaseEngine(type)) {
    return { namespace: "databases", sections: databaseTabsFor(type).map(({ key }) => key) };
  }
  return { namespace: "services", sections: serviceTabs.map(({ key }) => key) };
}

/** Sections that answer the same question, under one name: `groups.<key>` in the `services` namespace. */
export interface SectionGroup {
  key: string;
  pictogram: PictogramName;
  sections: readonly string[];
}

/** What a page shows on its first line: a group of sections, or one that stands for itself. */
export type SectionEntry = SectionGroup | string;

/** As many sections as one line holds beside the project's services. More of them are grouped. */
const ONE_LINE = 8;

/**
 * The first line of a page with many sections, for every type of service: each keeps what it has. The first
 * section of a group is the one it opens on, so it is the one people come for most.
 */
const firstLine: readonly SectionEntry[] = [
  "overview",
  { key: "images", pictogram: "image", sections: ["images", "cleanup"] },
  "accesses",
  "copies",
  { key: "workspace", pictogram: "editor", sections: ["ide", "repository", "dependencies"] },
  { key: "runtime", pictogram: "box", sections: ["modules", "processes", "hooks"] },
  { key: "delivery", pictogram: "deployment", sections: ["source", "deployments"] },
  {
    key: "configuration",
    pictogram: "settings",
    sections: ["environment", "resources", "storage", "advanced"],
  },
  { key: "access", pictogram: "domain", sections: ["domains", "redirects", "security", "maintenance"] },
  { key: "checks", pictogram: "test", sections: ["tests", "vulnerabilities"] },
  "scripts",
];

/** The sections an entry of the first line leads to. */
export const sectionsIn = (entry: SectionEntry): readonly string[] =>
  typeof entry === "string" ? [entry] : entry.sections;

/**
 * The first line for these sections. A group left with one section gives its place to that section, and a
 * section no group knows of still shows, at the end: adding a tab never hides it.
 */
export function groupSections(sections: readonly string[]): SectionEntry[] {
  if (sections.length <= ONE_LINE) {
    return [...sections];
  }
  const entries = firstLine.flatMap((entry): SectionEntry[] => {
    const present = sectionsIn(entry).filter((section) => sections.includes(section));
    return typeof entry === "string" || present.length < 2 ? present : [{ ...entry, sections: present }];
  });
  const placed = new Set(entries.flatMap(sectionsIn));
  return [...entries, ...sections.filter((section) => !placed.has(section))];
}
