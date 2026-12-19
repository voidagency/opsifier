import {
  type DependencyAdvisory,
  type DependencyNodeMismatch,
  type DependencyPackage,
  type DependencyProject,
  type DependencyTarget,
  MAX_DEPENDENCY_UPDATES,
  type UpdateBoxDependenciesRequest,
  versionJump,
} from "@opsifier/contract";
import { Link } from "@tanstack/react-router";
import { ExternalLink, PackageCheck } from "lucide-react";
import { useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../../../lib/cn";
import {
  Badge,
  Button,
  Checkbox,
  Field,
  FormBanner,
  Input,
  Lamp,
  Table,
  TBody,
  TD,
  TH,
  THead,
  TR,
} from "../../../../ui";
import { useServiceParams } from "../../api";
import { SeverityLabel } from "../vulnerabilities/Severity";
import { MANAGER_NAMES, MANIFESTS } from "./names";

/** Rows drawn at a time: a project can have up to 1000 packages with something to say. */
const PAGE = 50;
/** From this many packages on, the list can be searched. */
const SEARCH_FROM = 12;

type Choices = ReadonlyMap<string, DependencyTarget>;

const NOTHING_CHOSEN: Choices = new Map();

const byPackage = (advisories: readonly DependencyAdvisory[]): ReadonlyMap<string, DependencyAdvisory[]> => {
  const groups = new Map<string, DependencyAdvisory[]>();
  for (const advisory of advisories) {
    groups.set(advisory.packageName, [...(groups.get(advisory.packageName) ?? []), advisory]);
  }
  return groups;
};

function AdvisoryLine({ advisory }: { advisory: DependencyAdvisory }) {
  const { t } = useTranslation("service-box-dependencies");
  return (
    <li className="text-xs">
      <span className="inline-flex flex-wrap items-center gap-x-2">
        <SeverityLabel severity={advisory.severity} />
        {advisory.url === null ? (
          <span className="font-mono">{advisory.id}</span>
        ) : (
          <a
            href={advisory.url}
            target="_blank"
            rel="noreferrer noopener"
            className="inline-flex items-center gap-1 font-mono underline underline-offset-2 hover:text-ink"
          >
            {advisory.id}
            <ExternalLink aria-hidden="true" className="size-3" />
            <span className="sr-only">{t("opensElsewhere")}</span>
          </a>
        )}
      </span>
      {advisory.title !== null && (
        <span className="block max-w-[60ch] text-muted [overflow-wrap:anywhere]">{advisory.title}</span>
      )}
    </li>
  );
}

/** The known vulnerabilities of one package, the worst always in sight and the others on demand. */
function PackageAdvisories({
  name,
  advisories,
}: {
  name: string;
  advisories: readonly DependencyAdvisory[];
}) {
  const { t } = useTranslation("service-box-dependencies");
  const [open, setOpen] = useState(false);
  const id = useId();
  const more = advisories.length - 1;
  return (
    <div className="mt-1.5 grid justify-items-start gap-1.5">
      <ul id={id} aria-label={t("advisories.of", { name })} className="grid gap-1.5">
        {(open ? advisories : advisories.slice(0, 1)).map((advisory) => (
          <AdvisoryLine key={advisory.id} advisory={advisory} />
        ))}
      </ul>
      {more > 0 && (
        <button
          type="button"
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen((value) => !value)}
          className="text-xs text-muted underline underline-offset-2 hover:text-ink"
        >
          {open ? t("advisories.less") : t("advisories.more", { count: more })}
        </button>
      )}
    </div>
  );
}

/** One version a package can be moved to, ticked to ask for it. */
function VersionChoice({
  of,
  version,
  checked,
  onChange,
}: {
  of: DependencyPackage;
  version: string | null;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  const { t } = useTranslation("service-box-dependencies");
  if (version === null) {
    return <span className="text-muted">--</span>;
  }
  const jump = versionJump(of.current, version);
  return (
    <Checkbox
      checked={checked}
      aria-label={t("choose", { name: of.name, version })}
      label={
        <span className="inline-flex flex-col gap-x-1.5 whitespace-nowrap sm:flex-row sm:items-baseline">
          <span className="font-mono text-xs">{version}</span>
          {jump !== null && (
            <span className={cn("text-xs", jump === "major" ? "font-medium" : "text-muted")}>
              {t(`jumps.${jump}`)}
            </span>
          )}
        </span>
      }
      onChange={(event) => onChange(event.currentTarget.checked)}
    />
  );
}

/** A package's name. A narrow column breaks it after its vendor before anywhere else. */
function PackageName({ name }: { name: string }) {
  const end = name.indexOf("/") + 1;
  return (
    <span className="font-mono text-xs [overflow-wrap:anywhere]">
      {name.slice(0, end)}
      <wbr />
      {name.slice(end)}
    </span>
  );
}

function PackageRow({
  package: found,
  advisories,
  chosen,
  onChoose,
}: {
  package: DependencyPackage;
  advisories: readonly DependencyAdvisory[];
  chosen: DependencyTarget | undefined;
  onChoose: (target: DependencyTarget | null) => void;
}) {
  const { t } = useTranslation("service-box-dependencies");
  const choice = (target: DependencyTarget) => (
    <VersionChoice
      of={found}
      version={found[target]}
      checked={chosen === target}
      onChange={(checked) => onChoose(checked ? target : null)}
    />
  );
  return (
    <TR>
      <TD className="py-2 align-top sm:min-w-60">
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <PackageName name={found.name} />
          {found.development && <Badge tone="off">{t("badges.development")}</Badge>}
          {found.deprecated !== null && <Badge tone="busy">{t("badges.deprecated")}</Badge>}
        </span>
        <p className="text-xs text-muted">
          {found.constraint === null ? (
            t("indirect")
          ) : (
            <>
              {t("allows")} <span className="font-mono">{found.constraint}</span>
            </>
          )}
        </p>
        {/* A phone has no room for this column, which is the one nothing is chosen in. */}
        <p className="text-xs text-muted sm:hidden">
          {t("columns.current")} <span className="font-mono">{found.current}</span>
        </p>
        {found.deprecated !== null && (
          <p className="max-w-[60ch] text-xs text-muted [overflow-wrap:anywhere]">
            {[
              found.deprecated.message,
              found.deprecated.replacement === null
                ? null
                : t("replacement", { name: found.deprecated.replacement }),
            ]
              .filter((part) => part !== null)
              .join(" ")}
          </p>
        )}
        {found.copies
          ?.filter((c) => !c.direct)
          .map((c) => (
            <div key={c.path} className="my-1 break-all border-l pl-2 text-xs">
              <code>
                {c.path} · {c.version}
              </code>{" "}
              {c.advisories.join(", ")}
            </div>
          ))}
        {advisories.length > 0 && <PackageAdvisories name={found.name} advisories={advisories} />}
      </TD>
      <TD mono className="py-2 align-top whitespace-nowrap max-sm:hidden">
        {found.current}
      </TD>
      <TD className="py-2 align-top">{choice("compatible")}</TD>
      <TD className="py-2 align-top">{choice("latest")}</TD>
    </TR>
  );
}

const lineOf = (version: string): string => version.split(".", 1)[0] ?? version;

/** A project made for another Node.js than the box's, which its manager can refuse to update because of it. */
function NodeNotice({ wanted, current, available }: DependencyNodeMismatch) {
  const { t } = useTranslation("service-box-dependencies");
  const params = useServiceParams();
  const remedy = () => {
    if (available === null) {
      return t("node.none");
    }
    return lineOf(available) === lineOf(current)
      ? t("node.deploy", { available })
      : t("node.choose", { line: lineOf(available) });
  };
  return (
    <FormBanner tone="warning" title={t("node.title")}>
      {t("node.body", { wanted, current })} {remedy()}{" "}
      {available !== null && (
        <Link
          to="/projects/$project/box/$service/modules"
          params={params}
          className="underline underline-offset-2 hover:text-ink"
        >
          {t("node.link")}
        </Link>
      )}
    </FormBanner>
  );
}

/** Why a project's list is missing or only partly there, and what to do about it. */
function ProjectNotices({ project }: { project: DependencyProject }) {
  const { t } = useTranslation("service-box-dependencies");
  const params = useServiceParams();
  const { problem, nodeMismatch, advisoriesProblem, omitted } = project;
  const manager = MANAGER_NAMES[project.manager];
  const words = (text: string) =>
    text === "" ? null : (
      <pre className="mt-1 max-h-40 overflow-auto font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]">
        {text}
      </pre>
    );
  return (
    <>
      {problem !== null && (
        <FormBanner tone="warning" title={t(`problems.${problem.code}.title`, { manager })}>
          {t(`problems.${problem.code}.body`, { manager, detail: problem.detail })}{" "}
          {problem.code === "tool_missing" && (
            <Link
              to="/projects/$project/box/$service/modules"
              params={params}
              className="underline underline-offset-2 hover:text-ink"
            >
              {t("problems.tool_missing.link")}
            </Link>
          )}
          {problem.code === "failed" && words(problem.detail)}
        </FormBanner>
      )}
      {nodeMismatch !== null && <NodeNotice {...nodeMismatch} />}
      {advisoriesProblem !== null && (
        <FormBanner tone="warning" title={t("problems.advisories.title")}>
          {t("problems.advisories.body")}
          {words(advisoriesProblem)}
        </FormBanner>
      )}
      {omitted > 0 && <FormBanner tone="info">{t("omitted", { count: omitted })}</FormBanner>}
    </>
  );
}

export interface ProjectPanelProps {
  project: DependencyProject;
  /** Why nothing can be updated for now. */
  disabledReason: string | undefined;
  onUpdate: (request: UpdateBoxDependenciesRequest) => Promise<void>;
}

/** One project of the workspace: what its package manager says of it, and the versions to move to. */
export function ProjectPanel({ project, disabledReason, onUpdate }: ProjectPanelProps) {
  const { t } = useTranslation("service-box-dependencies");
  const { folder, manager, packages, problem } = project;
  const [exact, setExact] = useState("");
  const [choices, setChoices] = useState<Choices>(NOTHING_CHOSEN);
  const [everything, setEverything] = useState(false);
  const [search, setSearch] = useState("");
  const [shown, setShown] = useState(PAGE);
  const [pending, setPending] = useState(false);
  const titleId = useId();

  const advisories = useMemo(() => byPackage(project.advisories), [project.advisories]);
  // What others brought in is their business, until something in it is known to be vulnerable.
  const concerns = ({ name, direct }: DependencyPackage) => direct || advisories.has(name);
  const hidden = packages.filter((found) => !concerns(found)).length;
  const needle = search.trim().toLowerCase();
  const listed = packages.filter(
    (found) => (everything || concerns(found)) && found.name.toLowerCase().includes(needle),
  );
  const rows = listed.slice(0, shown);
  const newer = packages.filter(({ compatible, latest }) => compatible !== null || latest !== null);

  const choose = (name: string, target: DependencyTarget | null) =>
    setChoices((current) => {
      const next = new Map(current);
      if (target === null) {
        next.delete(name);
      } else {
        next.set(name, target);
      }
      return next;
    });
  const chooseAllowed = (wanted: (found: DependencyPackage) => boolean) =>
    setChoices(
      new Map(
        listed
          .filter((found) => found.compatible !== null && wanted(found))
          .slice(0, MAX_DEPENDENCY_UPDATES)
          .map(({ name }) => [name, "compatible"] as const),
      ),
    );

  const submit = async () => {
    setPending(true);
    try {
      await onUpdate({ folder, manager, packages: [...choices].map(([name, to]) => ({ name, to })) });
    } finally {
      setPending(false);
    }
  };

  const unread = problem?.code === "tool_missing" || problem?.code === "unsupported";
  const widening = [...choices.values()].filter((target) => target === "latest").length;
  const allowed = listed.filter(({ compatible }) => compatible !== null);
  const concernsCurrent = (p: DependencyPackage) =>
    (advisories.get(p.name) ?? []).filter(
      (issue) =>
        !p.direct ||
        !p.copies?.some((c) => c.advisories.includes(issue.id)) ||
        p.copies.some((c) => c.direct && c.advisories.includes(issue.id)),
    );
  const vulnerable = allowed.filter((p) => concernsCurrent(p).length > 0);

  return (
    <section aria-labelledby={titleId} className="grid gap-4">
      <div className="grid gap-1 border-b pb-3">
        <h3 id={titleId} className="flex flex-wrap items-center gap-x-2.5 gap-y-1 font-medium">
          <span className={cn(folder !== "." && "font-mono [overflow-wrap:anywhere]")}>
            {folder === "." ? t("root") : folder}
          </span>
          <Badge>{MANAGER_NAMES[manager]}</Badge>
        </h3>
        {!unread && (
          <p className="text-sm text-muted tabular-nums">
            {t("counts.direct", { count: project.directCount })},{" "}
            {t("counts.newer", { count: newer.filter(({ direct }) => direct).length })}
            {project.advisoriesProblem === null &&
              ` · ${t("counts.advisories", { count: project.advisories.length })}`}
          </p>
        )}
      </div>

      <ProjectNotices project={project} />
      {packages.length > 0 && !unread && (
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={async (event) => {
            event.preventDefault();
            if (disabledReason || pending) return;
            const at = exact.lastIndexOf("@");
            if (at <= 0) return;
            setPending(true);
            try {
              await onUpdate({
                folder,
                manager,
                packages: [{ name: exact.slice(0, at), to: "exact", version: exact.slice(at + 1) }],
              });
            } finally {
              setPending(false);
            }
          }}
        >
          <Field className="grow" label={t("exact")} hint={t("exactHint")}>
            <Input
              mono
              required
              pattern=".+@[0-9]+[.][0-9]+[.][0-9]+"
              placeholder="package@1.2.3"
              value={exact}
              onChange={(e) => setExact(e.target.value.trim())}
            />
          </Field>
          <Button type="submit" disabled={!!disabledReason || pending || !exact}>
            {t("exactApply")}
          </Button>
        </form>
      )}

      {packages.length === 0 && problem === null && (
        <div className="flex items-start gap-3 rounded-sm border p-4">
          <Lamp state="running" decorative className="mt-1" />
          <div>
            <p className="font-medium">{t("clean.title")}</p>
            <p className="max-w-[60ch] text-sm text-muted">
              {project.advisoriesProblem === null ? t("clean.description") : t("clean.newerOnly")}
            </p>
          </div>
        </div>
      )}

      {packages.length > 0 && (
        <>
          {(hidden > 0 || packages.length >= SEARCH_FROM) && (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
              {packages.length >= SEARCH_FROM && (
                <Input
                  type="search"
                  value={search}
                  onChange={(event) => {
                    setSearch(event.currentTarget.value);
                    setShown(PAGE);
                  }}
                  aria-label={t("search")}
                  placeholder={t("search")}
                  className="w-full sm:w-72"
                />
              )}
              {hidden > 0 && (
                <Checkbox
                  label={t("showIndirect", { count: hidden })}
                  checked={everything}
                  onChange={(event) => {
                    setEverything(event.currentTarget.checked);
                    setShown(PAGE);
                  }}
                />
              )}
            </div>
          )}

          {listed.length === 0 ? (
            <p className="text-sm text-muted">{needle === "" ? t("directClean") : t("noMatch")}</p>
          ) : (
            <Table aria-labelledby={titleId} className="sm:min-w-[640px]">
              <THead>
                <TR>
                  <TH>{t("columns.package")}</TH>
                  <TH className="max-sm:hidden">{t("columns.current")}</TH>
                  <TH>{t("columns.compatible")}</TH>
                  <TH>{t("columns.latest")}</TH>
                </TR>
              </THead>
              <TBody>
                {rows.map((found) => (
                  <PackageRow
                    key={found.name}
                    package={found}
                    advisories={concernsCurrent(found)}
                    chosen={choices.get(found.name)}
                    onChoose={(target) => choose(found.name, target)}
                  />
                ))}
              </TBody>
            </Table>
          )}

          {listed.length > rows.length && (
            <div>
              <Button size="sm" onClick={() => setShown((current) => current + PAGE)}>
                {t("showMore", { count: Math.min(PAGE, listed.length - rows.length) })}
              </Button>
            </div>
          )}

          {listed.some(({ latest }) => latest !== null) && (
            <p className="max-w-[80ch] text-xs text-muted">{t("legend", { manifest: MANIFESTS[manager] })}</p>
          )}

          {newer.length > 0 && (
            // Stays in sight once something is ticked, however long the list is.
            <div
              className={cn(
                "flex flex-wrap items-center gap-x-3 gap-y-2",
                choices.size > 0 && "sticky bottom-0 z-10 border-t bg-bg py-3",
              )}
            >
              <Button
                variant="primary"
                icon={<PackageCheck aria-hidden="true" className="size-4" />}
                pending={pending}
                disabledReason={
                  disabledReason ??
                  (choices.size === 0
                    ? t("nothingChosen")
                    : choices.size > MAX_DEPENDENCY_UPDATES
                      ? t("tooMany", { count: MAX_DEPENDENCY_UPDATES })
                      : undefined)
                }
                onClick={submit}
              >
                {choices.size === 0 ? t("updateNone") : t("update", { count: choices.size })}
              </Button>
              {choices.size > 0 ? (
                <Button size="sm" variant="ghost" onClick={() => setChoices(NOTHING_CHOSEN)}>
                  {t("select.none")}
                </Button>
              ) : (
                <>
                  {allowed.length > 1 && (
                    <Button size="sm" variant="ghost" onClick={() => chooseAllowed(() => true)}>
                      {t("select.allowed")}
                    </Button>
                  )}
                  {vulnerable.length > 0 && vulnerable.length < allowed.length && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => chooseAllowed((p) => concernsCurrent(p).length > 0)}
                    >
                      {t("select.vulnerable")}
                    </Button>
                  )}
                </>
              )}
              {widening > 0 && (
                <p className="basis-full text-sm text-muted">
                  {t("widening", { count: widening, manifest: MANIFESTS[manager] })}
                </p>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
