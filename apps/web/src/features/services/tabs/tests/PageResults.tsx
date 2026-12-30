import {
  type FoundPage,
  foundPages,
  problemKey,
  type SeenProblem,
  type TestRunDetail,
} from "@opsifier/contract";
import { ExternalLink } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Lamp } from "../../../../ui";
import { useOpenSite } from "../../../server-purpose/open-site";
import { useServiceParams } from "../../api";
import { testPicturePath } from "./api";
import { Picture } from "./Picture";

/** The page's own address, when the path stays on the site it was opened on. */
function addressOf(site: string, path: string): string | null {
  const root = URL.parse(site);
  const url = root === null ? null : URL.parse(path, root);
  return url !== null && url.origin === root?.origin && /^https?:$/.test(url.protocol) ? url.href : null;
}

export function ProblemLine({ problem, screens }: { problem: SeenProblem; screens: number }) {
  const { t } = useTranslation("service-tests");
  const [screen] = problem.screens;
  // These say their detail in the sentence itself.
  const saidAlready = ["timeout", "slow-load", "wide-page"].includes(problem.code);
  return (
    <li className="flex gap-2 text-sm">
      <Lamp
        state={problem.level === "error" ? "failed" : "degraded"}
        size="xs"
        still
        label={t(`level.${problem.level}`)}
        className="mt-1 self-start"
      />
      <div className="min-w-0">
        <p>
          {t(`problems.${problem.code}`, { detail: problem.detail ?? "", status: problem.status ?? "" })}
          {problem.count > 1 && (
            <span className="text-muted"> {t("problems.times", { count: problem.count })}</span>
          )}
          {screens > 1 && problem.screens.length === 1 && (
            <span className="text-muted">
              {" · "}
              {t(`only.${screen === "phone" ? "phone" : "desktop"}`)}
            </span>
          )}
        </p>
        {problem.detail !== null && !saidAlready && (
          <p className="font-mono text-xs text-muted [overflow-wrap:anywhere]">{problem.detail}</p>
        )}
        {problem.url !== null && (
          <p className="font-mono text-xs text-muted [overflow-wrap:anywhere]">{problem.url}</p>
        )}
      </div>
    </li>
  );
}

function PageCard({ run, page, node }: { run: TestRunDetail; page: FoundPage; node: string | null }) {
  const { t } = useTranslation("service-tests");
  const { project, service } = useServiceParams();
  const openSite = useOpenSite(node);
  const address = addressOf(run.address, page.path);
  const title = page.views.find((view) => view.page?.title != null)?.page?.title ?? null;
  const state = page.failed ? "failed" : page.problems.length > 0 ? "degraded" : "running";
  return (
    <li className="grid grid-cols-1 content-start gap-3 rounded-sm border p-4">
      <div className="flex items-start gap-2.5">
        <Lamp
          state={state}
          size="md"
          still
          label={t(page.failed ? "page.failed" : page.problems.length > 0 ? "page.warned" : "page.passed")}
        />
        <div className="min-w-0">
          <h4 className="font-mono text-sm [overflow-wrap:anywhere]">
            {address === null ? (
              page.path
            ) : (
              <a
                href={address}
                target="_blank"
                rel="noreferrer noopener"
                onClick={(event) => openSite(event, address)}
                className="underline underline-offset-2"
              >
                {page.path}
                <ExternalLink aria-hidden="true" className="ml-1 inline size-3" />
                <span className="sr-only"> {t("opensElsewhere")}</span>
              </a>
            )}
          </h4>
          {title !== null && <p className="truncate text-sm text-muted">{title}</p>}
        </div>
      </div>
      {page.views.some(({ pictures }) => pictures.length > 0) && (
        <div className="flex gap-3">
          {page.views.map((view) => {
            const [picture] = view.pictures;
            const isPhone = view.project === "phone";
            const size = isPhone ? "h-44 w-24 shrink-0" : "h-44 min-w-0 flex-1";
            return picture === undefined ? null : (
              <Picture
                key={view.project}
                path={testPicturePath(project, service, run.id, picture.file)}
                label={t(isPhone ? "picture.phone" : "picture.desktop", { path: page.path })}
                className={size}
              />
            );
          })}
        </div>
      )}
      {page.problems.length === 0 ? (
        <p className="text-sm text-muted">{t("page.nothing")}</p>
      ) : (
        <ul aria-label={t("page.problems", { path: page.path })} className="grid grid-cols-1 gap-2">
          {page.problems.map((problem) => (
            <ProblemLine key={problemKey(problem)} problem={problem} screens={page.views.length} />
          ))}
        </ul>
      )}
    </li>
  );
}

/** Each page a check opened, as it looked on a computer's screen and on a phone's, and what is wrong with it. */
export function PageResults({ run, node }: { run: TestRunDetail; node: string | null }) {
  const { t } = useTranslation("service-tests");
  return (
    <ul aria-label={t("results.pages")} className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      {foundPages(run.tests).map((page) => (
        <PageCard key={page.path} run={run} page={page} node={node} />
      ))}
    </ul>
  );
}
