import type { ServiceRef } from "@opsifier/client";
import type { ConfigChange, DeploymentEntry, ReleaseEntry } from "@opsifier/contract";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useRouter } from "expo-router";
import { useState } from "react";
import { actionLabel } from "../../i18n/action-labels";
import { type Translate, useI18n } from "../../i18n/I18nProvider";
import { elapsed, formatBytes, formatDuration, formatRelative } from "../../lib/format";
import { useServer } from "../../state/ServerContext";
import { useCall, useFollowAction, useMay, useServerQuery } from "../../state/use-server-query";
import { Banner, Button, ErrorView, Muted, Pill, Row, Section, StatusDot } from "../../ui/components";
import { QueryPart } from "../../ui/kit/QueryPart";
import { PulledScreen } from "../../ui/kit/QueryScreen";
import { Rows } from "../../ui/kit/Rows";
import { ConfirmByName, Sheet } from "../../ui/kit/sheet";
import { routes } from "../../ui/navigation";
import { actionTone } from "../../ui/tones";
import { serviceKey } from "./keys";

/** A commit as people read it. */
const short = (commit: string): string => commit.slice(0, 8);

const changeLine = (t: Translate, change: ConfigChange) => ({
  title: [t(`work.deployments.areas.${change.area}`), change.name].filter((part) => part !== "").join(" "),
  subtitle: [
    t(`work.deployments.kinds.${change.kind}`),
    change.before === null && change.after === null
      ? null
      : `${change.before ?? "—"} → ${change.after ?? "—"}`,
  ]
    .filter((part) => part !== null)
    .join(" · "),
});

/** What waits, the versions the service can go back to, and every attempt so far. */
export function DeploymentsPage({ target }: { target: ServiceRef }) {
  const { t, language } = useI18n();
  const { server, api } = useServer();
  const router = useRouter();
  const [chosen, setChosen] = useState<ReleaseEntry | null>(null);
  const pending = useServerQuery(serviceKey("pending", target), (one) => one.pages.pendingChanges(target));
  const releases = useServerQuery(serviceKey("releases", target), (one) => one.releases(target));
  const history = useInfiniteQuery({
    queryKey: [server.id, ...serviceKey("deployments", target), "all"],
    queryFn: ({ pageParam }) => api.deployments(target, { limit: 15, cursor: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
  const about = (entry: DeploymentEntry) => {
    const took = elapsed(entry.startedAt, entry.finishedAt);
    const commit = entry.deployment?.builtCommit ?? null;
    return [
      t(`actionStatus.${entry.status}`),
      formatRelative(entry.createdAt, language),
      took === null || entry.finishedAt === null ? null : formatDuration(took, language),
      commit === null ? null : t("work.deployments.commit", { commit: short(commit) }),
      entry.actorEmail,
    ]
      .filter((part) => part !== null)
      .join(" · ");
  };
  return (
    <PulledScreen queries={[pending, releases, history]}>
      <QueryPart query={pending}>
        {(data) =>
          data.known && data.changes.length > 0 ? (
            <Section title={t("work.deployments.pending")} footer={t("work.deployments.pendingText")}>
              <Rows
                items={data.changes.map((change, index) => ({ change, index }))}
                keyOf={(one) => String(one.index)}
              >
                {({ change }) => <Row {...changeLine(t, change)} />}
              </Rows>
            </Section>
          ) : null
        }
      </QueryPart>
      <Section title={t("work.deployments.versions")} footer={t("work.deployments.versionsText")}>
        <QueryPart query={releases}>
          {(data) => (
            <Rows
              items={data.items}
              keyOf={(one) => String(one.number)}
              empty={t("work.deployments.noVersion")}
            >
              {(release) => (
                <Row
                  title={t("work.deployments.version", { number: release.number })}
                  subtitle={[
                    release.image,
                    release.builtCommit === null ? null : short(release.builtCommit),
                    release.rollbackOf === null
                      ? null
                      : t("work.deployments.backTo", { number: release.rollbackOf }),
                    formatRelative(release.createdAt, language),
                    formatBytes(release.sizeBytes, language),
                  ]
                    .filter((part) => part !== null)
                    .join(" · ")}
                  right={release.active ? <Pill label={t("work.deployments.active")} tone="ok" /> : undefined}
                  onPress={() => setChosen(release)}
                  chevron={!release.active}
                />
              )}
            </Rows>
          )}
        </QueryPart>
      </Section>
      <Section title={t("work.deployments.history")}>
        {history.isError ? <ErrorView error={history.error} onRetry={() => history.refetch()} /> : null}
        {history.data === undefined ? null : (
          <Rows
            items={history.data.pages.flatMap((page) => page.items)}
            keyOf={(entry) => entry.id}
            empty={t("work.deployments.historyEmpty")}
          >
            {(entry) => (
              <Row
                title={actionLabel(entry, language)}
                subtitle={about(entry)}
                left={<StatusDot tone={actionTone(entry.status)} />}
                onPress={() => router.push(routes.action(server.id, entry.id))}
              />
            )}
          </Rows>
        )}
      </Section>
      {history.hasNextPage ? (
        <Button
          label={t("work.deployments.earlier")}
          variant="secondary"
          loading={history.isFetchingNextPage}
          onPress={() => history.fetchNextPage()}
        />
      ) : null}
      {chosen === null ? null : <GoBack target={target} release={chosen} onClose={() => setChosen(null)} />}
    </PulledScreen>
  );
}

/** One version kept: what going back to it would change, then the name typed to do it. */
function GoBack({
  target,
  release,
  onClose,
}: {
  target: ServiceRef;
  release: ReleaseEntry;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const may = useMay();
  const follow = useFollowAction();
  const detail = useServerQuery([...serviceKey("release", target), release.number], (api) =>
    api.pages.release(target, release.number),
  );
  const back = useCall((api) => api.rollback(target, release.number, target.service), {
    refresh: [
      serviceKey("service", target),
      serviceKey("releases", target),
      serviceKey("deployments", target),
    ],
    onDone: (entry) => {
      onClose();
      follow(entry);
    },
  });
  const changes = (
    <QueryPart query={detail}>
      {(data) => (
        <Section title={t("work.deployments.changesFrom")}>
          <Rows
            items={data.changes.map((change, index) => ({ change, index }))}
            keyOf={(one) => String(one.index)}
            empty={t("work.deployments.sameSettings")}
          >
            {({ change }) => <Row {...changeLine(t, change)} />}
          </Rows>
        </Section>
      )}
    </QueryPart>
  );
  if (release.refusal !== null || !may("rollback", target.project)) {
    return (
      <Sheet title={t("work.deployments.version", { number: release.number })} onClose={onClose}>
        {release.refusal === null ? null : (
          <Banner
            tone={release.refusal === "active" ? "ok" : "off"}
            text={t(`work.deployments.refusal.${release.refusal}`)}
          />
        )}
        <Muted>{release.image}</Muted>
        {release.refusal === "active" ? null : changes}
      </Sheet>
    );
  }
  return (
    <ConfirmByName
      title={t("work.deployments.goBackTitle", { number: release.number })}
      text={t("work.deployments.goBackText")}
      name={target.service}
      action={t("work.deployments.goBackAction")}
      busy={back.isPending}
      onConfirm={() => back.mutate(undefined)}
      onClose={onClose}
    >
      {changes}
    </ConfirmByName>
  );
}
