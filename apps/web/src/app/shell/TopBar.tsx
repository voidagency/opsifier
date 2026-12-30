import { useQuery } from "@tanstack/react-query";
import { Link, useMatches } from "@tanstack/react-router";
import { Check, Copy, Search } from "lucide-react";
import { type ComponentType, Fragment } from "react";
import { useTranslation } from "react-i18next";
import { useCurrentUser } from "../../features/auth/session";
import { useSeesImages } from "../../features/images/api";
import { isShown, useChosenNode, useNodes, useServerNode } from "../../features/nodes/chosen";
import { NodeSwitcher } from "../../features/nodes/NodeSwitcher";
import { PanelVersion } from "../../features/panel-update/PanelVersion";
import { projectsQuery } from "../../features/projects/api";
import { ServerPurposeIndicator } from "../../features/server-purpose/ProtectionIndicator";
import type { CrumbControlProps } from "../../features/services/Crumbs";
import { serviceCounts } from "../../features/services/serviceState";
import { studioOverviewQuery } from "../../features/studio/api";
import { useStudioOnly } from "../../features/studio/studioOnly";
import { cn } from "../../lib/cn";
import {
  Kbd,
  Lamp,
  Mark,
  overallState,
  Pictogram,
  type PictogramName,
  problemCount,
  stateLanguage,
  Tooltip,
  useCopy,
  useDocumentTitle,
} from "../../ui";
import { setPaletteOpen } from "../commands";
import { systemInfoOn } from "./systemInfo";
import { UserMenu } from "./UserMenu";

const primaryNav = [
  { to: "/", key: "overview", exact: true, pictogram: "node" },
  { to: "/activity", key: "activity", exact: false, pictogram: "activity" },
  { to: "/monitor", key: "monitor", exact: false, pictogram: "metrics" },
  { to: "/security", key: "security", exact: false, pictogram: "vulnerability" },
  { to: "/domains", key: "domains", exact: false, pictogram: "domain" },
  { to: "/images", key: "images", exact: false, pictogram: "image" },
  { to: "/studio", key: "studio", exact: false, pictogram: "editor" },
  { to: "/settings", key: "settings", exact: false, pictogram: "settings" },
] as const satisfies ReadonlyArray<{ pictogram: PictogramName } & Record<string, unknown>>;

/**
 * What only the server's administrators see in the bar. The Studio also shows to whoever has a project in it,
 * and the images to whoever has one to see.
 */
const ADMIN_ONLY: ReadonlySet<string> = new Set(["monitor", "security", "images", "studio"]);

function PrimaryNav({ className }: { className?: string }) {
  const { t } = useTranslation("shell");
  const user = useCurrentUser();
  const admin = user?.role === "admin";
  const studio = useQuery({ ...studioOverviewQuery, enabled: user !== null && user !== undefined && !admin });
  const shared: Readonly<Record<string, boolean>> = {
    studio: (studio.data?.apps.length ?? 0) > 0,
    images: useSeesImages(),
  };
  const items = primaryNav.filter(({ key }) => !ADMIN_ONLY.has(key) || admin || shared[key]);
  return (
    <nav aria-label={t("nav.label")} className={cn("gap-5", className)}>
      {items.map((item) => (
        <Link
          key={item.to}
          to={item.to}
          activeOptions={{ exact: item.exact }}
          data-tour={`nav-${item.key}`}
          className="relative flex h-11 shrink-0 items-center gap-1.5 text-base text-muted after:absolute after:inset-x-0 after:bottom-0 after:h-0.5 after:origin-left after:scale-x-0 after:bg-accent after:transition-transform after:duration-[160ms] after:ease-out hover:text-ink data-[status=active]:text-ink data-[status=active]:after:scale-x-100"
        >
          <Pictogram name={item.pictogram} size={16} />
          {t(`nav.${item.key}`)}
        </Link>
      ))}
    </nav>
  );
}

/** How what the pages show is doing, on every screen: one lamp, and how many problems there are. */
function ServerHealth() {
  const { t, i18n } = useTranslation(["shell", "visual", "nodes"]);
  const { data } = useQuery({ ...projectsQuery, refetchInterval: 15_000 });
  const node = useChosenNode();
  const away = useNodes()
    .filter(({ name, status }) => (status === "unreachable" || status === "blocked") && isShown(node, name))
    .map(({ name }) => name);
  const counts = serviceCounts(
    (data?.projects ?? []).flatMap(({ services }) =>
      services.filter((service) => isShown(node, service.node)),
    ),
  );
  const problems = problemCount(counts);
  // What runs on a node nobody can ask is neither fine nor failing.
  const overall = problems === 0 && away.length > 0 ? "unknown" : overallState(counts);
  if (overall === null) {
    return null;
  }

  const label = [
    problems > 0
      ? t("visual:health.problems", { count: problems })
      : away.length > 0
        ? null
        : overall === "running"
          ? t("visual:health.allClear")
          : t(`visual:${stateLanguage[overall].labelKey}`),
    away.length === 0
      ? null
      : t("nodes:away.nodes", {
          count: away.length,
          nodes: new Intl.ListFormat(i18n.language).format(away),
        }),
  ]
    .filter((part) => part !== null)
    .join(" · ");

  return (
    <Tooltip content={label}>
      <Link
        to="/"
        aria-label={label}
        className="flex h-8 shrink-0 items-center gap-1 rounded-sm px-1.5 hover:bg-wash"
      >
        <Lamp state={overall} still decorative />
        {problems > 0 && <span className="font-mono text-xs tabular-nums">{problems}</span>}
      </Link>
    </Tooltip>
  );
}

interface Crumb {
  id: string;
  control?: ComponentType<CrumbControlProps>;
  label: string;
  to: string;
}

function Breadcrumb({ className }: { className?: string }) {
  const { t } = useTranslation("shell");
  const matches = useMatches();
  const crumbs = matches.flatMap((match): Crumb[] => {
    const { crumb, crumbControl, crumbParam } = match.staticData;
    if (crumbControl !== undefined) {
      const params = match.params as Record<string, string | undefined>;
      return [
        {
          id: match.id,
          control: crumbControl,
          label: crumbParam ? (params[crumbParam] ?? "") : "",
          to: match.pathname,
        },
      ];
    }
    return crumb ? [{ id: match.id, label: t(crumb), to: match.pathname }] : [];
  });
  useDocumentTitle(crumbs.at(-1)?.label);

  return (
    <nav aria-label={t("breadcrumb")} className={cn("min-w-0 overflow-x-clip", className)}>
      <ol className="flex min-w-0 items-center gap-1.5 text-base">
        {crumbs.map((crumb, index) => {
          const isLast = index === crumbs.length - 1;
          const Control = crumb.control;
          return (
            <Fragment key={crumb.id}>
              <li aria-hidden="true" className={cn("text-off", !isLast && "hidden sm:block")}>
                /
              </li>
              <li className={cn("min-w-0", !isLast && "hidden sm:block")}>
                {Control !== undefined ? (
                  <Control isLast={isLast} />
                ) : isLast ? (
                  <span aria-current="page" className="block truncate font-medium">
                    {crumb.label}
                  </span>
                ) : (
                  <Link to={crumb.to} className="block truncate text-muted hover:text-ink">
                    {crumb.label}
                  </Link>
                )}
              </li>
            </Fragment>
          );
        })}
      </ol>
    </nav>
  );
}

const isMac = typeof navigator !== "undefined" && /mac|iphone|ipad/i.test(navigator.platform);

function PaletteTrigger() {
  const { t } = useTranslation("shell");
  return (
    <button
      type="button"
      aria-label={t("palette.open")}
      onClick={() => setPaletteOpen(true)}
      data-tour="palette"
      className="flex size-8 items-center justify-center rounded-sm text-sm text-muted hover:text-ink min-[110rem]:h-8 min-[110rem]:w-auto min-[110rem]:justify-start min-[110rem]:gap-2 min-[110rem]:border min-[110rem]:pr-1 min-[110rem]:pl-2 min-[110rem]:hover:bg-wash"
    >
      <Search aria-hidden="true" className="size-4" />
      <span className="hidden min-[110rem]:inline">{t("palette.trigger")}</span>
      <span className="ml-3 hidden min-[110rem]:inline-flex">
        <Kbd>{isMac ? "⌘K" : "Ctrl K"}</Kbd>
      </span>
    </button>
  );
}

function ServerIpButton() {
  const { t } = useTranslation("shell");
  const { data } = useQuery(systemInfoOn(useServerNode()));
  const ip = data?.serverIp ?? null;
  const { copied, copy } = useCopy(ip ?? "");

  if (ip === null) {
    return null;
  }

  return (
    <Tooltip content={t("server.copyIp")}>
      <button
        type="button"
        onClick={copy}
        aria-label={copied ? t("common:copy.copied") : t("server.copyIpValue", { ip })}
        className="hidden h-8 shrink-0 items-center gap-1.5 rounded-sm px-2 text-muted hover:bg-wash hover:text-ink min-[118.75rem]:inline-flex"
      >
        {copied ? (
          <>
            <Check aria-hidden="true" className="size-3.5 text-ok" />
            <span className="text-xs">{t("common:copy.copied")}</span>
          </>
        ) : (
          <>
            <span className="font-mono text-xs text-ink">{ip}</span>
            <Copy aria-hidden="true" className="size-3" />
          </>
        )}
      </button>
    </Tooltip>
  );
}

/** From which width everything fits on one row: the choice of a node takes some of it. */
const oneRow = {
  bar: "min-[87.5rem]:grid min-[87.5rem]:grid-cols-[minmax(0,1fr)_auto_auto] min-[87.5rem]:gap-6 min-[125rem]:grid-cols-[minmax(0,1fr)_auto_minmax(max-content,1fr)]",
  brand: "min-[87.5rem]:hidden min-[110rem]:block",
  crumbs: "",
  // Closer together until there is room for everything else too.
  inline: "hidden min-[87.5rem]:flex min-[87.5rem]:gap-3 min-[125rem]:gap-5",
  below: "min-[87.5rem]:hidden",
};
const oneRowWithNodes: typeof oneRow = {
  bar: "min-[131.25rem]:grid min-[131.25rem]:grid-cols-[minmax(0,1fr)_auto_minmax(max-content,1fr)] min-[131.25rem]:gap-6",
  brand: "",
  // A phone has no room left for them, and each page starts with its own title.
  crumbs: "hidden sm:block",
  inline: "hidden min-[131.25rem]:flex",
  below: "min-[131.25rem]:hidden",
};

export function TopBar() {
  const { t } = useTranslation("shell");
  const row = useNodes().length > 0 ? oneRowWithNodes : oneRow;
  // Someone who only has the Studio, a designer, sees the Studio and their own account, nothing else.
  const studioOnly = useStudioOnly();
  const panelUi = studioOnly === false;
  return (
    <header className="brand-bar z-30 shrink-0 border-b bg-bg">
      <div className={cn("flex h-11 items-center gap-3 px-4 md:px-6", row.bar)}>
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <Link
            to={studioOnly === true ? "/studio" : "/"}
            aria-label={t("home")}
            className="flex shrink-0 items-center gap-2 rounded-sm"
          >
            <Mark />
            <span className={cn("hidden font-semibold text-base tracking-[-0.005em] sm:block", row.brand)}>
              Opsifier
            </span>
          </Link>
          {panelUi && <ServerHealth />}
          {panelUi && <NodeSwitcher />}
          <Breadcrumb className={row.crumbs} />
        </div>
        {panelUi && <PrimaryNav className={row.inline} />}
        <div className="flex items-center justify-end gap-1">
          {panelUi && (
            <>
              <ServerPurposeIndicator />
              <PaletteTrigger />
              <ServerIpButton />
              <PanelVersion />
            </>
          )}
          <UserMenu />
        </div>
      </div>
      {panelUi && (
        <PrimaryNav
          className={cn("flex overflow-x-auto border-t px-4 [scrollbar-width:none] md:px-6", row.below)}
        />
      )}
    </header>
  );
}
