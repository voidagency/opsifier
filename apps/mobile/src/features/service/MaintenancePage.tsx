import type { ServiceRef } from "@opsifier/client";
import type { MaintenanceSettings } from "@opsifier/contract";
import { useState } from "react";
import { useI18n } from "../../i18n/I18nProvider";
import { useCall, useMay, useServerQuery } from "../../state/use-server-query";
import { Banner, Button, Muted, Section, Separator } from "../../ui/components";
import { SwitchRow, TextField } from "../../ui/kit/fields";
import { confirm } from "../../ui/kit/menu";
import { QueryPart } from "../../ui/kit/QueryPart";
import { PulledScreen } from "../../ui/kit/QueryScreen";
import { serviceKey } from "./keys";

export function MaintenancePage({ target }: { target: ServiceRef }) {
  const settings = useServerQuery(serviceKey("maintenance", target), (api) => api.maintenance(target));
  return (
    <PulledScreen queries={[settings]}>
      <QueryPart query={settings}>
        {(data) => <MaintenanceForm key={JSON.stringify(data)} target={target} saved={data} />}
      </QueryPart>
    </PulledScreen>
  );
}

function MaintenanceForm({ target, saved }: { target: ServiceRef; saved: MaintenanceSettings }) {
  const { t } = useI18n();
  const may = useMay();
  const maySave = may("saveMaintenance", target.project);
  const [page, setPage] = useState({
    title: saved.title,
    subtitle: saved.subtitle,
    hideLinks: saved.hideLinks,
    hideLogo: saved.hideLogo,
  });
  const save = useCall((api, next: MaintenanceSettings) => api.saveMaintenance(target, next), {
    refresh: [serviceKey("maintenance", target)],
    done: (answer) =>
      answer.enabled === saved.enabled
        ? t("pages.maintenance.pageSaved")
        : t(answer.enabled ? "pages.maintenance.turnedOn" : "pages.maintenance.turnedOff"),
  });
  const turn = async (enabled: boolean) => {
    const sure =
      !enabled ||
      (await confirm(t, {
        title: t("pages.maintenance.confirmOn"),
        body: t("pages.maintenance.confirmOnText"),
        action: t("pages.maintenance.confirmOnAction"),
        destructive: true,
      }));
    if (sure) {
      save.mutate({ ...saved, ...page, enabled });
    }
  };
  const changed =
    page.title !== saved.title ||
    page.subtitle !== saved.subtitle ||
    page.hideLinks !== saved.hideLinks ||
    page.hideLogo !== saved.hideLogo;
  return (
    <>
      <Muted>{t("pages.maintenance.lead")}</Muted>
      {saved.enabled ? <Banner tone="busy" text={t("pages.maintenance.active")} /> : null}
      <Section>
        <SwitchRow
          title={t("pages.maintenance.on")}
          subtitle={t("pages.maintenance.onHint")}
          value={saved.enabled}
          onChange={turn}
          disabled={!maySave || save.isPending}
        />
      </Section>
      <TextField
        label={t("pages.maintenance.heading")}
        hint={t("pages.maintenance.headingHint")}
        value={page.title}
        onChangeText={(title) => setPage({ ...page, title })}
        autoCapitalize="sentences"
        autoCorrect
        maxLength={200}
        editable={maySave}
      />
      <TextField
        label={t("pages.maintenance.subtitle")}
        value={page.subtitle}
        onChangeText={(subtitle) => setPage({ ...page, subtitle })}
        autoCapitalize="sentences"
        autoCorrect
        maxLength={200}
        editable={maySave}
      />
      <Section>
        <SwitchRow
          title={t("pages.maintenance.hideLinks")}
          value={page.hideLinks}
          onChange={(hideLinks) => setPage({ ...page, hideLinks })}
          disabled={!maySave}
        />
        <Separator />
        <SwitchRow
          title={t("pages.maintenance.hideLogo")}
          value={page.hideLogo}
          onChange={(hideLogo) => setPage({ ...page, hideLogo })}
          disabled={!maySave}
        />
      </Section>
      {maySave ? (
        <Button
          label={t("common.save")}
          loading={save.isPending}
          disabled={!changed}
          onPress={() => save.mutate({ ...saved, ...page })}
        />
      ) : null}
    </>
  );
}
