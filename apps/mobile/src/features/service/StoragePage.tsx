import type { ServiceRef } from "@opsifier/client";
import type { MountEntry } from "@opsifier/contract";
import { useI18n } from "../../i18n/I18nProvider";
import { useServerQuery } from "../../state/use-server-query";
import { Muted, Row, Section, StatusDot } from "../../ui/components";
import { QueryScreen } from "../../ui/kit/QueryScreen";
import { Rows } from "../../ui/kit/Rows";
import { serviceKey } from "./keys";

/** What the containers of a service find on their disk. */
export function StoragePage({ target }: { target: ServiceRef }) {
  const { t } = useI18n();
  const storage = useServerQuery(serviceKey("storage", target), (api) => api.pages.storage(target));
  const about = (mount: MountEntry) =>
    [
      t(`pages.storage.types.${mount.type}`),
      mount.type === "volume" ? mount.name : mount.type === "bind" ? mount.hostPath : null,
      mount.type === "bind" && mount.risk !== null ? t(`pages.storage.risks.${mount.risk}`) : null,
    ]
      .filter((part) => part !== null)
      .join(" · ");
  return (
    <QueryScreen query={storage}>
      {(data) => (
        <>
          <Muted>{t("pages.storage.lead")}</Muted>
          <Section>
            <Rows items={data.mounts} keyOf={(mount) => mount.mountPath} empty={t("pages.storage.empty")}>
              {(mount) => (
                <Row
                  title={mount.mountPath}
                  subtitle={about(mount)}
                  left={mount.type === "bind" && mount.risk !== null ? <StatusDot tone="bad" /> : undefined}
                />
              )}
            </Rows>
          </Section>
        </>
      )}
    </QueryScreen>
  );
}
