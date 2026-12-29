import { useRouter } from "expo-router";
import { useI18n } from "../../i18n/I18nProvider";
import { formatBytes, formatRelative } from "../../lib/format";
import { useServer } from "../../state/ServerContext";
import { useServerQuery } from "../../state/use-server-query";
import { Meter, Muted, Row, Section } from "../../ui/components";
import { QueryPart } from "../../ui/kit/QueryPart";
import { PulledScreen } from "../../ui/kit/QueryScreen";
import { Rows } from "../../ui/kit/Rows";
import { routes } from "../../ui/navigation";
import { useOneServer } from "./one-server";

/** A panel may run hundreds of services: past this many, what is left weighs little. */
const SHOWN = 40;

/** What takes the room of a server's disk: Docker's own share, then each service. */
export function StoragePage() {
  const { t, language } = useI18n();
  const { server } = useServer();
  const router = useRouter();
  const { key, on, choice } = useOneServer();
  const report = useServerQuery([...key, "storage"], (api) => on(api).storage(), {
    refetchInterval: (data) => (data?.scanning === true ? 5_000 : false),
  });
  const size = (bytes: number | null) => formatBytes(bytes, language) ?? t("panel.storage.unknown");
  return (
    <PulledScreen queries={[report]}>
      {choice}
      <QueryPart query={report}>
        {({ disk, docker, services, scannedAt, scanning }) => {
          const bySize = [...services].sort((a, b) => (b.sizeBytes ?? -1) - (a.sizeBytes ?? -1));
          const shown = bySize.slice(0, SHOWN);
          const percent =
            disk.usedBytes === null || disk.totalBytes === null || disk.totalBytes === 0
              ? null
              : (disk.usedBytes / disk.totalBytes) * 100;
          return (
            <>
              <Section
                footer={
                  scanning
                    ? t("panel.storage.measuring")
                    : scannedAt === null
                      ? undefined
                      : t("panel.storage.measured", { when: formatRelative(scannedAt, language) })
                }
              >
                <Meter
                  label={t("panel.storage.disk")}
                  percent={percent}
                  detail={t("overview.usedOf", { used: size(disk.usedBytes), total: size(disk.totalBytes) })}
                />
              </Section>
              {docker === null ? null : (
                <Section title={t("panel.storage.docker")}>
                  <Rows
                    items={
                      [
                        ["images", docker.imagesBytes],
                        ["buildCache", docker.buildCacheBytes],
                        ["volumes", docker.volumesBytes],
                        ["containers", docker.containersBytes],
                      ] as const
                    }
                    keyOf={([name]) => name}
                  >
                    {([name, bytes]) => (
                      <Row title={t(`panel.storage.${name}`)} right={<Muted>{size(bytes)}</Muted>} />
                    )}
                  </Rows>
                </Section>
              )}
              <Section
                title={t("panel.storage.services")}
                footer={
                  services.length > shown.length
                    ? t("panel.storage.biggest", { shown: shown.length, total: services.length })
                    : undefined
                }
              >
                <Rows
                  items={shown}
                  keyOf={(one) => `${one.projectName}/${one.serviceName}`}
                  empty={t("panel.storage.none")}
                >
                  {(one) => (
                    <Row
                      title={`${one.projectName} / ${one.serviceName}`}
                      right={<Muted>{size(one.sizeBytes)}</Muted>}
                      onPress={() => router.push(routes.service(server.id, one.projectName, one.serviceName))}
                    />
                  )}
                </Rows>
              </Section>
            </>
          );
        }}
      </QueryPart>
    </PulledScreen>
  );
}
