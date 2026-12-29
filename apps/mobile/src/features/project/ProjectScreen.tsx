import { MAIN_NODE } from "@opsifier/contract";
import { Stack, useRouter } from "expo-router";
import { useState } from "react";
import { useI18n } from "../../i18n/I18nProvider";
import { formatMoment } from "../../lib/format";
import { useServer, useThrottledInvalidate, useTopic } from "../../state/ServerContext";
import { useFollowAction, useMay, useServerQuery } from "../../state/use-server-query";
import { Banner, Button, EmptyRow, Row, Section } from "../../ui/components";
import { copy, IconButton } from "../../ui/kit/controls";
import { Icon } from "../../ui/kit/Icon";
import { type IconName, showMenu } from "../../ui/kit/menu";
import { QueryScreen } from "../../ui/kit/QueryScreen";
import { Rows } from "../../ui/kit/Rows";
import { routes } from "../../ui/navigation";
import { usePalette } from "../../ui/theme";
import { MoveSheet } from "../move/MoveSheet";
import { useServers } from "../nodes/servers";
import { DuplicateSheet } from "./DuplicateSheet";
import { ExpirySheet } from "./ExpirySheet";
import { Installs } from "./Installs";
import { useProjectName } from "./keys";
import { PROJECT_PAGES } from "./pages";
import { RemoveProject } from "./RemoveProject";
import { ServiceRow } from "./ServiceRow";

type Open = { kind: "duplicate" | "expiry" | "remove" } | { kind: "move"; from: string };

/** One project: its services, what they share, and what can be done to it as a whole. */
export default function ProjectScreen() {
  const project = useProjectName();
  const { server } = useServer();
  const { t, language } = useI18n();
  const router = useRouter();
  const may = useMay();
  const follow = useFollowAction();
  const { servers, nameOf } = useServers();
  const [open, setOpen] = useState<Open | null>(null);
  const found = useServerQuery(["project", project], (api) => api.project(project), {
    refetchInterval: (data) => (data?.moving == null ? false : 5_000),
  });
  useTopic("actions", useThrottledInvalidate([[server.id, "project", project]]));

  const services = found.data?.services ?? [];
  const places = [...new Set(services.map((service) => service.node ?? MAIN_NODE))];
  const pages = PROJECT_PAGES.filter((page) => may(page.reads, project));
  const several = servers.length > 1;
  const movable = several && may("moveProject", project) ? places : [];
  const expiry = found.data?.expiry ?? null;
  const moving = found.data?.moving ?? null;

  const more = () =>
    showMenu(
      t,
      [
        {
          label: t("project.copyName"),
          icon: "copy-outline",
          onPress: () => copy(project, t("common.copied")),
        },
        may("duplicateProject", project)
          ? {
              label: t("project.duplicate.row"),
              icon: "duplicate-outline",
              onPress: () => setOpen({ kind: "duplicate" }),
            }
          : null,
        ...movable.map((from) => ({
          label: places.length > 1 ? t("project.move.from", { server: nameOf(from) }) : t("project.move.row"),
          icon: "swap-horizontal-outline" as IconName,
          onPress: () => setOpen({ kind: "move", from }),
        })),
        may("setExpiry", project)
          ? {
              label: t("project.expiry.row"),
              icon: "hourglass-outline",
              onPress: () => setOpen({ kind: "expiry" }),
            }
          : null,
        may("deleteProject", project)
          ? {
              label: t("project.remove.row"),
              icon: "trash-outline",
              destructive: true,
              onPress: () => setOpen({ kind: "remove" }),
            }
          : null,
      ],
      project,
    );

  return (
    <>
      <Stack.Screen
        options={{
          title: project,
          headerRight: () => (
            <IconButton icon="ellipsis-horizontal" label={t("project.menu", { project })} onPress={more} />
          ),
        }}
      />
      <QueryScreen query={found}>
        {(data) => (
          <>
            {moving === null ? null : (
              <Banner
                tone="busy"
                text={
                  moving.service === null
                    ? t("project.moving", { to: nameOf(moving.to) })
                    : t("project.serviceMoving", { service: moving.service, to: nameOf(moving.to) })
                }
              >
                {moving.actionId === null ? null : (
                  <Button
                    label={t("move.notice.follow")}
                    variant="secondary"
                    compact
                    onPress={() => follow({ id: moving.actionId as string })}
                  />
                )}
              </Banner>
            )}
            {expiry === null ? null : (
              <Banner
                tone={expiry.blocked === null ? "busy" : "bad"}
                text={
                  expiry.blocked !== null
                    ? t("project.expiry.blocked", { reason: expiry.blocked })
                    : expiry.removing
                      ? t("project.expiry.removing")
                      : t(expiry.deleteVolumes ? "project.expiry.goesWithVolumes" : "project.expiry.goes", {
                          date: formatMoment(expiry.expiresAt, language),
                        })
                }
              />
            )}
            {data.services.length === 0 ? (
              <EmptyRow text={t("project.empty")} />
            ) : (
              <Section
                title={t("project.services")}
                footer={[
                  t("project.running", {
                    count: data.services.filter((service) => service.replicas.running > 0).length,
                    all: data.services.length,
                  }),
                  several && places.length === 1 ? t("pages.onNode", { node: nameOf(places[0]) }) : null,
                ]
                  .filter((part) => part !== null)
                  .join(" · ")}
              >
                <Rows items={data.services} keyOf={(service) => service.name}>
                  {(service) => (
                    <ServiceRow
                      service={service}
                      node={several && places.length > 1 ? nameOf(service.node) : undefined}
                    />
                  )}
                </Rows>
              </Section>
            )}
            {may("createService", project) && moving === null ? (
              <Button
                label={t("project.add")}
                variant="secondary"
                onPress={() => router.push(routes.create(server.id, project))}
              />
            ) : null}
            <Installs project={project} />
            {pages.length === 0 ? null : (
              <Section title={t("project.shared")}>
                <Rows items={pages} keyOf={(page) => page.key}>
                  {(page) => (
                    <PageRow
                      icon={page.icon}
                      title={t(`project.list.${page.key}`)}
                      onPress={() => router.push(routes.projectPage(server.id, project, page.key))}
                    />
                  )}
                </Rows>
              </Section>
            )}
          </>
        )}
      </QueryScreen>
      {open?.kind === "duplicate" ? <DuplicateSheet project={project} onClose={() => setOpen(null)} /> : null}
      {open?.kind === "expiry" ? (
        <ExpirySheet project={project} expiry={expiry} onClose={() => setOpen(null)} />
      ) : null}
      {open?.kind === "remove" ? (
        <RemoveProject project={project} services={services.length} onClose={() => setOpen(null)} />
      ) : null}
      {open?.kind === "move" ? (
        <MoveSheet project={project} from={open.from} onClose={() => setOpen(null)} />
      ) : null}
    </>
  );
}

function PageRow({ icon, title, onPress }: { icon: IconName; title: string; onPress: () => void }) {
  const palette = usePalette();
  return <Row title={title} left={<Icon name={icon} size={20} color={palette.accent} />} onPress={onPress} />;
}
