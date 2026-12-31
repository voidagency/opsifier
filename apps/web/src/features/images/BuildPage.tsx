import { gainedBytes, type ImageBuild } from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatBytes, formatDateTime, formatDuration } from "../../lib/format";
import { errorMessage } from "../../lib/forms";
import {
  Button,
  ErrorState,
  Lamp,
  MonoValue,
  PageHeader,
  Skeleton,
  Table,
  TBody,
  TD,
  TH,
  THead,
  TR,
} from "../../ui";
import { ActionLog } from "../activity/ActionLog";
import { useFollowedAction } from "../activity/FollowedAction";
import { useProjectRole } from "../auth/identity";
import { useServerName } from "../nodes/servers";
import { imageBuildQuery, isOpen, useLiveImages } from "./api";
import { useBuildCalls } from "./calls";
import { GiveNameDialog } from "./GiveNameDialog";
import { BuiltFrom, ProblemBanner, useNow, useStartedBy, useWaitWords } from "./parts";
import { buildStates, gaveVersion } from "./states";

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-1 min-w-0 content-start gap-0.5">
      <dt className="text-xs text-muted">{label}</dt>
      <dd className="min-w-0 text-sm wrap-anywhere">{children}</dd>
    </div>
  );
}

function Facts({ build, now }: { build: ImageBuild; now: number }) {
  const { t, i18n } = useTranslation("images");
  const serverName = useServerName();
  const startedBy = useStartedBy();
  const { recipe, digest, reusedBuild } = build;
  const gained = gainedBytes(build);
  return (
    <dl className="grid grid-cols-2 gap-x-6 gap-y-4 md:grid-cols-3 xl:grid-cols-4">
      <Fact label={t("build.from")}>
        <BuiltFrom build={build} />
      </Fact>
      <Fact label={t("build.commit")}>
        <MonoValue value={build.commit} truncate copy className="text-xs" />
      </Fact>
      {build.repository !== null && (
        <Fact label={t("build.repository")}>
          <MonoValue value={build.repository} className="text-xs" />
        </Fact>
      )}
      {recipe !== null && (
        <Fact label={t("build.recipe")}>
          <span className="font-mono text-xs">{recipe.dockerfile}</span>
          <span className="block text-xs text-muted">
            {[
              t("recipe.inFolder", { folder: recipe.context }),
              recipe.stage !== "" && t("recipe.toStage", { stage: recipe.stage }),
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
        </Fact>
      )}
      <Fact label={t("build.by")}>{startedBy(build)}</Fact>
      {build.requestKey !== null && (
        <Fact label={t("build.requestKey")}>
          <MonoValue value={build.requestKey} className="text-xs" />
        </Fact>
      )}
      <Fact label={t("build.asked")}>{formatDateTime(build.requestedAt, i18n.language)}</Fact>
      <Fact label={t("build.took")}>
        {build.startedAt === null ? "–" : formatDuration(build.startedAt, build.finishedAt, now)}
        {build.returns > 0 && (
          <span className="block text-xs text-muted">{t("build.returned", { count: build.returns })}</span>
        )}
      </Fact>
      <Fact label={t("build.size")}>
        {formatBytes(build.sizeBytes)}
        {gained !== null && (
          <span className="block text-xs text-muted">{t("build.gained", { size: formatBytes(gained) })}</span>
        )}
      </Fact>
      <Fact label={t("build.server")}>
        {build.server === null ? "–" : serverName(build.server)}
        <span className="block text-xs text-muted">
          {t(`platform.${build.platform === "linux/amd64" ? "amd64" : "arm64"}`)}
          {build.fresh && ` · ${t("build.fresh")}`}
        </span>
      </Fact>
      {digest !== null && (
        <Fact label={t("build.digest")}>
          <MonoValue value={digest} truncate copy className="text-xs" />
        </Fact>
      )}
      {reusedBuild !== null && (
        <Fact label={t("build.reused")}>
          <Link
            to="/images/$project/$image/builds/$number"
            params={{ project: build.projectName, image: build.imageName, number: String(reusedBuild) }}
            className="underline underline-offset-2"
          >
            {t("build.title", { number: reusedBuild })}
          </Link>
        </Fact>
      )}
    </dl>
  );
}

/** Which registry has which name, once it is known. */
function NamesTable({ build }: { build: ImageBuild }) {
  const { t } = useTranslation("images");
  const settled = !isOpen(build);
  return (
    <section className="grid grid-cols-1 gap-2" aria-label={t("names.title")}>
      <h2 className="eyebrow">{t("names.title")}</h2>
      <Table className="w-auto">
        <THead>
          <TR>
            <TH>{t("names.name")}</TH>
            {build.repositories.map((repository) => (
              <TH key={repository} className="font-mono normal-case">
                {repository}
              </TH>
            ))}
          </TR>
        </THead>
        <TBody>
          {build.names.map(({ name, moves, outcomes }) => (
            <TR key={name}>
              <TD>
                <span className="font-mono text-xs">{name}</span>
                <span className="block text-xs text-muted sm:ml-2 sm:inline">
                  {t(moves ? "names.moves" : "names.version")}
                </span>
              </TD>
              {build.repositories.map((repository) => {
                const outcome = outcomes[repository] ?? "pending";
                const fate = outcome !== "pending" ? outcome : settled ? "notGiven" : "waiting";
                return (
                  <TD key={repository} className={fate === "refused" || fate === "failed" ? "text-bad" : ""}>
                    {t(`fate.${fate}`)}
                  </TD>
                );
              })}
            </TR>
          ))}
        </TBody>
      </Table>
    </section>
  );
}

/** One build: what it is made of, where it went, and its log as it is written. */
function Build({ build }: { build: ImageBuild }) {
  const { t } = useTranslation("images");
  const role = useProjectRole(build.projectName);
  const waits = useWaitWords();
  const { cancel, again } = useBuildCalls();
  const [naming, setNaming] = useState(false);
  const log = useFollowedAction();
  const now = useNow(build.status === "running");
  const operator = role !== null && role !== "viewer";
  const maintainer = role === "admin" || role === "maintainer";
  const { number, status, wait, problem, actionId } = build;
  const holdUp = problem ?? wait?.problem ?? null;
  return (
    <>
      <PageHeader
        leading={<Lamp state={buildStates[status]} size="lg" label={t(`status.${status}`)} />}
        title={t("build.title", { number })}
        description={
          <span className="text-sm">
            <Link
              to="/images/$project/$image"
              params={{ project: build.projectName, image: build.imageName }}
              className="font-mono text-xs underline underline-offset-2 hover:text-ink"
            >
              {`${build.projectName}/${build.imageName}`}
            </Link>
            {" · "}
            {t(`status.${status}`)}
            {status === "waiting" && ` · ${waits(build)}`}
          </span>
        }
        actions={
          operator ? (
            <>
              {maintainer && build.digest !== null && (
                <Button onClick={() => setNaming(true)}>{t("give.label")}</Button>
              )}
              {isOpen(build) ? (
                <Button onClick={() => cancel(build)}>{t("cancel.label")}</Button>
              ) : (
                <Button
                  onClick={() => again(build)}
                  disabledReason={
                    gaveVersion(build)
                      ? t("again.version")
                      : build.chosen && !maintainer
                        ? t("again.chosen")
                        : undefined
                  }
                >
                  {t("again.label")}
                </Button>
              )}
            </>
          ) : undefined
        }
      />
      <div className="grid grid-cols-[minmax(0,1fr)] gap-6 px-4 py-6 md:px-6 lg:px-8">
        {holdUp !== null && <ProblemBanner problem={holdUp} />}
        <Facts build={build} now={now} />
        {build.names.length > 0 && <NamesTable build={build} />}
        <section className="grid grid-cols-1 gap-2" aria-label={t("build.log")}>
          <h2 className="eyebrow">{t("build.log")}</h2>
          {!operator ? (
            <p className="text-sm text-muted">{t("build.logForOperators")}</p>
          ) : actionId === null ? (
            <p className="text-sm text-muted">
              {t(status === "waiting" ? "build.notStarted" : "build.noLog")}
            </p>
          ) : (
            <div className="h-[60dvh] min-h-60 overflow-hidden rounded-sm border bg-raised">
              <ActionLog key={actionId} actionId={actionId} />
            </div>
          )}
        </section>
      </div>
      {naming && (
        <GiveNameDialog
          project={build.projectName}
          image={build.imageName}
          build={number}
          onClose={() => setNaming(false)}
          onStarted={log.follow}
        />
      )}
      {log.dialog}
    </>
  );
}

export function BuildPage() {
  const { t } = useTranslation(["images", "common"]);
  const { project, image, number } = useParams({ strict: false }) as {
    project: string;
    image: string;
    number: string;
  };
  const { data, isError, error, refetch } = useQuery(imageBuildQuery(project, image, Number(number)));
  useLiveImages();
  if (data === undefined) {
    return (
      <div className="px-4 py-6 md:px-6 lg:px-8">
        {isError ? (
          <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
        ) : (
          <div className="grid grid-cols-1 gap-3">
            <Skeleton className="h-16" />
            <Skeleton className="h-24" />
            <Skeleton className="h-60" />
          </div>
        )}
      </div>
    );
  }
  return <Build key={data.number} build={data} />;
}
