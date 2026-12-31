import {
  type CheckedDatabase,
  type CheckedDeployDetail,
  type CheckedPage,
  type CheckedPageView,
  type CheckedScript,
  mayLackScript,
  problemKey,
  seenProblems,
} from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Undo2 } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn";
import { formatBytes, formatDateTime, formatDuration } from "../../lib/format";
import { errorMessage } from "../../lib/forms";
import {
  Button,
  Dialog,
  ErrorState,
  FormBanner,
  Lamp,
  MonoValue,
  Skeleton,
  stateFromCheckedDeploy,
  stateFromScriptRun,
} from "../../ui";
import { ProblemLine } from "../services/tabs/tests/PageResults";
import { Picture } from "../services/tabs/tests/Picture";
import { checkedDeployQuery, checkedPicturePath } from "./api";
import { checkedSummary } from "./words";

/** A page on every screen it was opened on. */
interface SeenPage {
  key: string;
  service: string;
  path: string;
  screens: CheckedPage[];
}

function pagesOf(views: readonly CheckedPage[]): SeenPage[] {
  const pages = new Map<string, SeenPage>();
  for (const view of views) {
    const key = `${view.service} ${view.path}`;
    const page = pages.get(key) ?? { key, service: view.service, path: view.path, screens: [] };
    page.screens.push(view);
    pages.set(key, page);
  }
  // Worst first is how they come. A computer's screen before a phone's, whichever got worse.
  return [...pages.values()].map((page) => ({
    ...page,
    screens: page.screens.sort((one, other) => one.device.localeCompare(other.device)),
  }));
}

function Pictures({
  title,
  views,
  pathOf,
  path,
  label,
}: {
  title: string;
  views: { device: CheckedPage["device"]; view: CheckedPageView | null }[];
  pathOf: (file: string) => string;
  path: string;
  /** The key of the words that name a picture of this moment. */
  label: "detail.picture" | "detail.pictureAfter";
}) {
  const { t } = useTranslation(["service-checked-deploys", "service-tests"]);
  const seen = views.some(({ view }) => view !== null);
  return (
    <div className="grid min-w-0 content-start gap-1.5">
      <p className="text-xs text-muted">{title}</p>
      <div className="flex gap-2">
        {views.map(({ device, view }) => {
          const size = device === "phone" ? "h-36 w-20 shrink-0" : "h-36 min-w-0 flex-1";
          const picture = view?.picture ?? null;
          return picture === null ? (
            <div
              key={device}
              className={`grid place-items-center rounded-sm border border-dashed p-1 text-center text-xs text-muted ${size}`}
            >
              {t(seen ? "detail.noPicture" : "detail.notSeen")}
            </div>
          ) : (
            <Picture
              key={device}
              path={pathOf(picture)}
              label={t(label, { label: t(`service-tests:picture.${device}`, { path }) })}
              className={size}
            />
          );
        })}
      </div>
    </div>
  );
}

/** What makes a page worse, and what about it was not there before. */
function Changes({ page }: { page: SeenPage }) {
  const { t } = useTranslation(["service-checked-deploys", "service-tests"]);
  const several = page.screens.length > 1;
  const codes = [...new Set(page.screens.flatMap(({ worse }) => worse))];
  const news = seenProblems(
    page.screens.map(({ device, before, after }) => {
      const known = new Set(before.problems.map(problemKey));
      return {
        screen: device,
        problems: (after?.problems ?? []).filter((problem) => !known.has(problemKey(problem))),
      };
    }),
  );
  if (codes.length === 0 && news.length === 0) {
    return null;
  }
  return (
    <ul aria-label={t("detail.newProblems", { path: page.path })} className="grid grid-cols-1 gap-2">
      {codes.map((code) => {
        const screens = page.screens.filter(({ worse }) => worse.includes(code));
        const [first] = screens;
        const details =
          code === "moved"
            ? first?.after?.url && t("detail.leads", { url: first.after.url })
            : code === "emptied"
              ? t("detail.changed", { before: first?.before.words ?? 0, after: first?.after?.words ?? 0 })
              : null;
        return (
          <li key={code} className="flex gap-2 text-sm">
            <Lamp state="failed" size="xs" still decorative className="mt-1 self-start" />
            <div className="min-w-0">
              <p>
                {t(`worse.${code}`)}
                {several && screens.length === 1 && first !== undefined && (
                  <span className="text-muted">
                    {" · "}
                    {t(`service-tests:only.${first.device}`)}
                  </span>
                )}
              </p>
              {details && <p className="text-xs text-muted [overflow-wrap:anywhere]">{details}</p>}
            </div>
          </li>
        );
      })}
      {news.map((problem) => (
        <ProblemLine key={problemKey(problem)} problem={problem} screens={page.screens.length} />
      ))}
    </ul>
  );
}

function PageRow({
  page,
  deployed,
  pathOf,
}: {
  page: SeenPage;
  /** The service that was deployed: a page of another one says whose it is. */
  deployed: string;
  pathOf: (file: string) => string;
}) {
  const { t } = useTranslation("service-checked-deploys");
  const worse = page.screens.some((screen) => screen.worse.length > 0);
  const again = page.screens.some(({ after }) => after !== null);
  const title = page.screens.find(({ before }) => before.title !== null)?.before.title ?? null;
  return (
    <li className="grid grid-cols-1 gap-3 border-b py-4 first:pt-0 last:border-b-0 last:pb-0">
      <div className="flex items-start gap-2.5">
        <Lamp
          state={worse ? "failed" : again ? "running" : "stopped"}
          still
          label={t(worse ? "detail.worse" : again ? "detail.holds" : "detail.notSeen")}
          className="mt-0.5"
        />
        <div className="min-w-0">
          <h4 className="font-mono text-sm [overflow-wrap:anywhere]">
            {page.service !== deployed && <span className="text-muted">{page.service} </span>}
            {page.path}
          </h4>
          {title !== null && <p className="truncate text-sm text-muted">{title}</p>}
        </div>
      </div>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Pictures
          title={t("detail.before")}
          views={page.screens.map(({ device, before }) => ({ device, view: before }))}
          pathOf={pathOf}
          path={page.path}
          label="detail.picture"
        />
        <Pictures
          title={t("detail.after")}
          views={page.screens.map(({ device, after }) => ({ device, view: after }))}
          pathOf={pathOf}
          path={page.path}
          label="detail.pictureAfter"
        />
      </div>
      <Changes page={page} />
    </li>
  );
}

function DatabaseLine({ database }: { database: CheckedDatabase }) {
  const { t } = useTranslation("service-checked-deploys");
  const { service, databaseName, backupId, sizeBytes, skipped, restored } = database;
  const fate = skipped ?? (restored ? "restored" : backupId === null ? null : "copied");
  return (
    <li className="text-sm [overflow-wrap:anywhere]">
      <span className="font-mono">
        {databaseName === null ? service : t("database.name", { name: databaseName, service })}
      </span>
      {fate !== null && <span className="text-muted"> · {t(`database.${fate}`)}</span>}
      {sizeBytes !== null && <span className="text-muted"> · {formatBytes(sizeBytes)}</span>}
    </li>
  );
}

const SAID_ENDS: readonly string[] = ["succeeded", "failed", "timed_out", "cancelled", "skipped"];

function ScriptLine({ script }: { script: CheckedScript }) {
  const { t } = useTranslation("service-checked-deploys");
  const { name, status, exitCode, during } = script;
  const failed = exitCode !== null && exitCode !== 0;
  return (
    <li className="flex flex-wrap items-center gap-x-2 text-sm">
      <Lamp
        state={stateFromScriptRun(status)}
        size="xs"
        still
        label={t(`script.${SAID_ENDS.includes(status) ? status : "other"}`)}
      />
      <span>{name}</span>
      <span className="text-muted">
        {t(`script.${SAID_ENDS.includes(status) ? status : "other"}`)}
        {failed && ` (${exitCode})`}
        {during === "undo" && ` · ${t("script.undo")}`}
      </span>
    </li>
  );
}

function Facts({ project, deploy }: { project: string; deploy: CheckedDeployDetail }) {
  const { t } = useTranslation("service-checked-deploys");
  const facts: { key: string; label: string; value: ReactNode; isLong?: boolean }[] = [
    {
      key: "duration",
      label: t("detail.duration"),
      value: formatDuration(deploy.startedAt, deploy.finishedAt),
    },
    {
      key: "by",
      label: t("detail.by"),
      value: deploy.originDetail
        ? t("detail.apiKey", { name: deploy.originDetail })
        : (deploy.actorEmail ?? t("detail.automatic")),
    },
  ];
  if (deploy.release !== null) {
    facts.unshift({
      key: "version",
      label: t("detail.version"),
      value: (
        <>
          <MonoValue value={`#${deploy.release}`} />
          {deploy.previousRelease !== null && (
            <span className="text-muted"> {t("detail.from", { number: deploy.previousRelease })}</span>
          )}
        </>
      ),
    });
  }
  if (deploy.image !== null) {
    facts.push({
      key: "image",
      label: t("detail.image"),
      value: <MonoValue value={deploy.image} />,
      // Its version comes last, which is what one looks for.
      isLong: true,
    });
  }
  // A server behind this version says neither of these two.
  if (deploy.made) {
    const { image, build, commit } = deploy.made;
    facts.push({
      key: "made",
      label: t("detail.made"),
      value: (
        <>
          <Link
            to="/images/$project/$image/builds/$number"
            params={{ project, image, number: String(build) }}
            className="underline underline-offset-2"
          >
            {t("detail.build", { number: build, image })}
          </Link>
          <span className="block text-xs text-muted">
            {t("detail.commit")} <MonoValue value={commit} />
          </span>
        </>
      ),
      isLong: true,
    });
  }
  if (deploy.requestKey) {
    facts.push({
      key: "requestKey",
      label: t("detail.requestKey"),
      value: <MonoValue value={deploy.requestKey} />,
      isLong: true,
    });
  }
  return (
    <dl className="grid grid-cols-2 gap-x-6 gap-y-3 text-sm sm:grid-cols-4">
      {facts.map((fact) => (
        <div key={fact.key} className={cn("min-w-0", fact.isLong && "col-span-full")}>
          <dt className="text-xs text-muted">{fact.label}</dt>
          <dd className="min-w-0 [overflow-wrap:anywhere]">{fact.value}</dd>
        </div>
      ))}
    </dl>
  );
}

function Outcome({ deploy }: { deploy: CheckedDeployDetail }) {
  const { t } = useTranslation(["service-checked-deploys", "service-tests"]);
  const { status, reason, detail } = deploy;
  return (
    <div className="grid grid-cols-1 gap-3">
      <div className="flex items-start gap-2.5">
        <Lamp state={stateFromCheckedDeploy({ status, reason })} size="md" still decorative />
        <div className="min-w-0">
          <p className="font-medium">{t(`status.${status}`)}</p>
          <p className="text-sm">{checkedSummary(deploy, t)}</p>
        </div>
      </div>
      {deploy.stillWorse.length > 0 && (
        <FormBanner tone="warning">{t("detail.still", { pages: deploy.stillWorse.join(", ") })}</FormBanner>
      )}
      {deploy.stillShown.length > 0 && (
        <FormBanner tone="warning">{t("detail.shown", { pages: deploy.stillShown.join(", ") })}</FormBanner>
      )}
      {mayLackScript(deploy) && <FormBanner tone="info">{t("detail.lacksScript")}</FormBanner>}
      {deploy.simulated && <FormBanner tone="info">{t("simulated")}</FormBanner>}
      {deploy.notes.map((note) => (
        <FormBanner key={`${note.code}:${note.detail}`} tone="warning">
          {t(`service-tests:notes.${note.code}`, { detail: note.detail ?? "" })}
        </FormBanner>
      ))}
      {detail !== null && (
        <section aria-label={t("detail.said")} className="grid grid-cols-1 gap-1">
          <h3 className="text-xs text-muted">{t("detail.said")}</h3>
          <pre className="max-h-40 overflow-auto rounded-sm border bg-wash p-2.5 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]">
            {detail}
          </pre>
        </section>
      )}
    </div>
  );
}

/** One checked deployment in full: how it ended, and each page as it was before and after it. */
export function CheckedDeployView({
  project,
  service,
  id,
  undoReason,
  onClose,
  onUndo,
}: {
  project: string;
  service: string;
  id: string;
  /** Why it can't be undone right now, for one that can be. */
  undoReason: string | undefined;
  onClose: () => void;
  onUndo: () => void;
}) {
  const { t, i18n } = useTranslation(["service-checked-deploys", "common"]);
  const { data, isError, error, refetch } = useQuery(checkedDeployQuery(project, service, id));
  const pathOf = (file: string) => checkedPicturePath(project, service, id, file);

  const body = () => {
    if (data === undefined) {
      return isError ? (
        <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
      ) : (
        <Skeleton className="h-72" />
      );
    }
    const pages = pagesOf(data.views);
    return (
      <div className="grid grid-cols-1 gap-6">
        <Outcome deploy={data} />
        <Facts project={project} deploy={data} />
        <section aria-label={t("detail.list")} className="grid grid-cols-1 gap-3">
          <h3 className="font-medium">{t("detail.list")}</h3>
          {pages.length === 0 ? (
            <p className="text-sm text-muted">{t("detail.nothingToSee")}</p>
          ) : (
            <ul>
              {pages.map((page) => (
                <PageRow key={page.key} page={page} deployed={service} pathOf={pathOf} />
              ))}
            </ul>
          )}
        </section>
        {data.databases.length > 0 && (
          <section aria-label={t("detail.databases")} className="grid grid-cols-1 gap-1.5">
            <h3 className="font-medium">{t("detail.databases")}</h3>
            <ul className="grid grid-cols-1 gap-1">
              {data.databases.map((database) => (
                <DatabaseLine key={`${database.service} ${database.databaseName}`} database={database} />
              ))}
            </ul>
          </section>
        )}
        <section aria-label={t("detail.scripts")} className="grid grid-cols-1 gap-1.5">
          <h3 className="font-medium">{t("detail.scripts")}</h3>
          {data.scripts.length === 0 ? (
            <p className="text-sm text-muted">{t("detail.noScripts")}</p>
          ) : (
            <ul className="grid grid-cols-1 gap-1">
              {data.scripts.map((script) => (
                <ScriptLine key={`${script.name} ${script.during}`} script={script} />
              ))}
            </ul>
          )}
        </section>
      </div>
    );
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
      size="lg"
      title={
        data === undefined
          ? t("title")
          : t("detail.title", { when: formatDateTime(data.startedAt, i18n.language) })
      }
      footer={
        data?.canRevert ? (
          <Button
            icon={<Undo2 aria-hidden="true" className="size-4" />}
            disabledReason={undoReason}
            onClick={onUndo}
          >
            {t("undo")}
          </Button>
        ) : undefined
      }
    >
      {body()}
    </Dialog>
  );
}
