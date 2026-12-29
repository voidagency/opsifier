import type { ProjectExpiry } from "@opsifier/contract";
import { useState } from "react";
import { useI18n } from "../../i18n/I18nProvider";
import { formatMoment } from "../../lib/format";
import { useCall } from "../../state/use-server-query";
import { Button, Muted, Section } from "../../ui/components";
import { ChoiceRows, SwitchRow } from "../../ui/kit/fields";
import { Sheet } from "../../ui/kit/sheet";

/** The delays a phone offers. Another date is set from the web interface. */
export const EXPIRY_DAYS = ["1", "3", "7", "14", "30", "90"] as const;

/** So many days from now, as the panel takes it. */
export const inDays = (days: string, now: number = Date.now()): string =>
  new Date(now + Number(days) * 86_400_000).toISOString();

/** When the project goes by itself, or that it stays. */
export function ExpirySheet({
  project,
  expiry,
  onClose,
}: {
  project: string;
  expiry: ProjectExpiry | null;
  onClose: () => void;
}) {
  const { t, language } = useI18n();
  const [days, setDays] = useState<string>("7");
  const [deleteVolumes, setDeleteVolumes] = useState(expiry?.deleteVolumes ?? false);
  const refresh = [["projects"], ["project", project]];
  const save = useCall((api) => api.setExpiry(project, { expiresAt: inDays(days), deleteVolumes }), {
    refresh,
    done: t("project.expiry.saved"),
    onDone: onClose,
  });
  const keep = useCall((api) => api.clearExpiry(project), {
    refresh,
    done: t("project.expiry.cleared"),
    onDone: onClose,
  });
  const busy = save.isPending || keep.isPending;
  return (
    <Sheet
      title={t("project.expiry.title", { project })}
      onClose={onClose}
      footer={
        <Button
          label={t("common.save")}
          loading={save.isPending}
          disabled={busy}
          onPress={() => save.mutate(undefined)}
        />
      }
    >
      <Muted>{t("project.expiry.lead")}</Muted>
      <Muted>
        {expiry === null
          ? t("project.expiry.stays")
          : t(expiry.deleteVolumes ? "project.expiry.goesWithVolumes" : "project.expiry.goes", {
              date: formatMoment(expiry.expiresAt, language),
            })}
      </Muted>
      <Section title={t("project.expiry.removeIn")}>
        <ChoiceRows
          options={EXPIRY_DAYS.map((value) => ({
            value,
            label: t("project.expiry.days", { count: Number(value) }),
            detail: formatMoment(inDays(value), language),
          }))}
          value={days}
          onChange={setDays}
        />
      </Section>
      <Section>
        <SwitchRow
          title={t("project.expiry.volumes")}
          subtitle={t("project.expiry.volumesHint")}
          value={deleteVolumes}
          onChange={setDeleteVolumes}
        />
      </Section>
      {expiry === null ? null : (
        <Button
          label={t("project.expiry.keep")}
          variant="secondary"
          loading={keep.isPending}
          disabled={busy}
          onPress={() => keep.mutate(undefined)}
        />
      )}
    </Sheet>
  );
}
