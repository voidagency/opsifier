import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { useLayoutEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { type PaletteCommand, useRegisterCommands } from "../../app/commands";
import { Pictogram, type PictogramName, Tooltip } from "../../ui";
import {
  groupSections,
  type SectionGroup,
  sectionOf,
  sectionsIn,
  sectionsOf,
  serviceSectionLink,
} from "./section";

/** What the command palette knows of a section: its pictogram, and the words people look for it by. */
const sectionFacts: Readonly<Record<string, { pictogram: PictogramName; words: readonly string[] }>> = {
  overview: { pictogram: "metrics", words: ["overview", "logs", "journaux"] },
  source: { pictogram: "git", words: ["source", "image", "build", "dockerfile", "branch"] },
  deployments: { pictogram: "deployment", words: ["deployments", "history", "rollback", "webhook"] },
  environment: { pictogram: "environment", words: ["environment", "variables", "env", "secrets"] },
  domains: { pictogram: "domain", words: ["domains", "host", "url", "https", "certificate", "certificat"] },
  redirects: { pictogram: "redirect", words: ["redirects", "301", "302"] },
  scripts: { pictogram: "console", words: ["scripts", "commands", "commandes", "cron", "schedule"] },
  security: { pictogram: "access", words: ["security", "password", "mot de passe", "basic"] },
  vulnerabilities: { pictogram: "vulnerability", words: ["vulnerabilities", "cve", "scan", "failles"] },
  tests: { pictogram: "test", words: ["tests", "playwright", "browser", "navigateur"] },
  resources: { pictogram: "cpu", words: ["resources", "memory", "mémoire", "cpu", "limits", "limites"] },
  maintenance: { pictogram: "maintenance", words: ["maintenance"] },
  storage: { pictogram: "volume", words: ["storage", "volume", "mount", "files", "fichiers", "disk"] },
  advanced: { pictogram: "settings", words: ["advanced", "port", "replicas", "process"] },
  backups: { pictogram: "backup", words: ["backups", "restore", "restaurer", "export"] },
  credentials: { pictogram: "access", words: ["credentials", "password", "mot de passe", "connection"] },
  expose: { pictogram: "port", words: ["expose", "port", "public"] },
  modules: { pictogram: "box", words: ["modules", "php", "node", "python", "ruby"] },
  processes: { pictogram: "activity", words: ["processes", "worker", "command"] },
  hooks: { pictogram: "webhook", words: ["hooks", "build", "start"] },
  ide: { pictogram: "editor", words: ["editor", "éditeur", "code"] },
  dependencies: { pictogram: "dependency", words: ["dependencies", "packages", "composer", "npm"] },
  repository: { pictogram: "git", words: ["repository", "dépôt", "commit", "push", "branch"] },
  images: { pictogram: "image", words: ["images", "tags", "digest", "docker"] },
  accesses: { pictogram: "access", words: ["accesses", "accès", "password", "mot de passe", "docker login"] },
  cleanup: { pictogram: "schedule", words: ["clean-up", "ménage", "retention", "old versions", "rules"] },
  servers: { pictogram: "redirect", words: ["mail servers", "smtp", "courriel", "serveurs"] },
  copies: { pictogram: "duplicate", words: ["copies", "copy", "replica", "mirror", "miroir", "server"] },
};

/** The underlined tab of the first line, with its pictogram. */
const tabClass =
  "relative flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap text-sm text-muted after:absolute after:inset-x-0 after:bottom-0 after:h-0.5 after:origin-left after:scale-x-0 after:bg-highlight after:transition-transform after:duration-[160ms] after:ease-out hover:text-ink data-[status=active]:font-medium data-[status=active]:text-ink data-[status=active]:after:scale-x-100";

/** A page of the open group, on the second line. */
const pageClass =
  "flex h-7 shrink-0 items-center rounded-sm px-2 text-sm whitespace-nowrap text-muted hover:bg-wash hover:text-ink data-[status=active]:bg-wash data-[status=active]:font-medium data-[status=active]:text-ink";

export interface SectionNavProps {
  project: string;
  service: string;
  /** The type of the service, which says what sections its page has. */
  type: string;
}

/** What both lines draw: the first line's entries, what is open, and how each thing is called. */
function useSections(type: string) {
  const { t } = useTranslation(["services", "compose", "box", "databases", "registry", "mailbox"]);
  const current = useRouterState({ select: (state) => sectionOf(state.location.pathname) }) ?? "overview";
  return useMemo(() => {
    const { namespace, sections } = sectionsOf(type);
    return {
      current,
      entries: groupSections(sections),
      label: t(`${namespace}:tabs.label`),
      /** What the command palette lists them under. */
      heading: t("services:groups.palette"),
      nameOf: (section: string) => t(`${namespace}:tabs.${section}`),
      groupName: (group: SectionGroup) => t(`services:groups.${group.key}`),
      pagesLabel: (group: SectionGroup) =>
        t("services:groups.pages", { group: t(`services:groups.${group.key}`) }),
    };
  }, [type, current, t]);
}

/** On a narrow screen a line scrolls sideways, and what is open can be out of it. Only the line moves. */
function useOpenInSight(open: string) {
  const line = useRef<HTMLElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: another section open is what moves the line
  useLayoutEffect(() => {
    let left = false;
    const show = () => {
      const shown = line.current?.getBoundingClientRect();
      const tab = line.current?.querySelector('[data-status="active"]')?.getBoundingClientRect();
      if (!left && line.current !== null && shown !== undefined && tab !== undefined) {
        line.current.scrollLeft += tab.left + tab.width / 2 - (shown.left + shown.width / 2);
      }
    };
    show();
    // The words get wider once their font is there, which moves the end of the line.
    void document.fonts?.ready.then(show);
    return () => {
      left = true;
    };
  }, [open]);
  return line;
}

/** The sections of the open service in the command palette, where one is found by any of its names. */
function useSectionCommands({ project, service, type }: SectionNavProps): void {
  const navigate = useNavigate();
  const { entries, nameOf, groupName, heading } = useSections(type);
  useRegisterCommands(
    useMemo<PaletteCommand[]>(
      () =>
        entries.flatMap((entry) =>
          sectionsIn(entry).map((section) => ({
            id: `section.${section}`,
            group: heading,
            title: nameOf(section),
            pictogram: sectionFacts[section]?.pictogram,
            keywords: [
              ...(typeof entry === "string" ? [] : [groupName(entry)]),
              ...(sectionFacts[section]?.words ?? []),
            ],
            run: () => navigate(serviceSectionLink(project, service, type, section)),
          })),
        ),
      [entries, nameOf, groupName, heading, project, service, type, navigate],
    ),
  );
}

/**
 * The first line of a service's page, flush with the rule under its header: every section, or the groups they
 * make when there are too many to read at a glance. A group opens on its first section.
 */
export function SectionTabs({ project, service, type }: SectionNavProps) {
  const { current, entries, label, nameOf, groupName } = useSections(type);
  const line = useOpenInSight(current);
  useSectionCommands({ project, service, type });
  return (
    <nav
      ref={line}
      aria-label={label}
      data-tour="service-tabs"
      className="-mb-px flex gap-x-5 overflow-x-auto [scrollbar-width:none] md:flex-wrap md:overflow-visible"
    >
      {entries.map((entry) => {
        const group = typeof entry === "string" ? null : entry;
        const sections = sectionsIn(entry);
        const first = sections[0] as string;
        const open = sections.includes(current);
        const pictogram = group === null ? sectionFacts[first]?.pictogram : group.pictogram;
        return (
          // The open group already shows its pages, under this line.
          <Tooltip
            key={group?.key ?? first}
            side="top"
            content={group && !open && sections.map(nameOf).join(", ")}
          >
            <Link
              {...serviceSectionLink(project, service, type, first)}
              activeOptions={{ exact: true, includeHash: false, includeSearch: false }}
              data-status={open ? "active" : undefined}
              aria-current={open ? "true" : undefined}
              className={tabClass}
            >
              {pictogram !== undefined && <Pictogram name={pictogram} size={16} />}
              {group === null ? nameOf(first) : groupName(group)}
            </Link>
          </Tooltip>
        );
      })}
    </nav>
  );
}

/** The second line, under the header: the pages of the open group. Nothing for a section on its own. */
export function SectionPages({ project, service, type }: SectionNavProps) {
  const { current, entries, nameOf, pagesLabel } = useSections(type);
  const line = useOpenInSight(current);
  const group = entries.find(
    (entry): entry is SectionGroup => typeof entry !== "string" && entry.sections.includes(current),
  );
  if (group === undefined) {
    return null;
  }
  return (
    <nav
      ref={line}
      aria-label={pagesLabel(group)}
      className="flex gap-x-1 overflow-x-auto border-b px-2 py-1 [scrollbar-width:none] md:px-4 lg:px-6"
    >
      {group.sections.map((section) => (
        <Link
          key={section}
          {...serviceSectionLink(project, service, type, section)}
          activeOptions={{ exact: false, includeHash: false, includeSearch: false }}
          className={pageClass}
        >
          {nameOf(section)}
        </Link>
      ))}
    </nav>
  );
}
