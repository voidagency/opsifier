import { type DuplicateDataMode, duplicateProjectRequest } from "@opsifier/contract";
import { useState } from "react";
import { useI18n } from "../../i18n/I18nProvider";
import { useCall, useFollowAction } from "../../state/use-server-query";
import { Button, Muted, Section } from "../../ui/components";
import { ChoiceRows, SwitchRow } from "../../ui/kit/fields";
import { NameField } from "../../ui/kit/NameField";
import { Sheet } from "../../ui/kit/sheet";
import { EXPIRY_DAYS, inDays } from "./ExpirySheet";

const NEVER = "never";

/** A second project with this one's services, to try something without touching the first. */
export function DuplicateSheet({ project, onClose }: { project: string; onClose: () => void }) {
  const { t } = useI18n();
  const follow = useFollowAction();
  const [name, setName] = useState(`${project}-test`);
  const [data, setData] = useState<DuplicateDataMode>("copy");
  const [deploy, setDeploy] = useState(true);
  const [days, setDays] = useState<string>(NEVER);
  const [deleteVolumes, setDeleteVolumes] = useState(false);
  const request = {
    name: name.trim(),
    data,
    deploy,
    ...(days === NEVER ? {} : { expiry: { expiresAt: inDays(days), deleteVolumes } }),
  };
  const valid = duplicateProjectRequest.safeParse(request).success;
  const duplicate = useCall((api) => api.duplicateProject(project, request), {
    refresh: [["projects"]],
    onDone: (entry) => {
      onClose();
      follow(entry);
    },
  });
  return (
    <Sheet
      title={t("project.duplicate.title", { project })}
      onClose={onClose}
      footer={
        <Button
          label={t("project.duplicate.submit")}
          loading={duplicate.isPending}
          disabled={!valid}
          onPress={() => duplicate.mutate(undefined)}
        />
      }
    >
      <Muted>{t("project.duplicate.lead")}</Muted>
      <NameField of="project" label={t("project.duplicate.name")} value={name} onChange={setName} />
      <Section title={t("project.duplicate.data")}>
        <ChoiceRows
          options={[
            { value: "copy", label: t("project.duplicate.copy"), detail: t("project.duplicate.copyHint") },
            { value: "none", label: t("project.duplicate.none"), detail: t("project.duplicate.noneHint") },
          ]}
          value={data}
          onChange={setData}
        />
      </Section>
      <Section>
        <SwitchRow
          title={t("project.duplicate.deploy")}
          subtitle={t("project.duplicate.deployHint")}
          value={deploy}
          onChange={setDeploy}
        />
      </Section>
      <Section title={t("project.expiry.removeIn")}>
        <ChoiceRows
          options={[
            { value: NEVER, label: t("project.expiry.never") },
            ...EXPIRY_DAYS.slice(0, 5).map((value) => ({
              value: value as string,
              label: t("project.expiry.days", { count: Number(value) }),
            })),
          ]}
          value={days}
          onChange={setDays}
        />
      </Section>
      {days === NEVER ? null : (
        <Section>
          <SwitchRow
            title={t("project.expiry.volumes")}
            subtitle={t("project.expiry.volumesHint")}
            value={deleteVolumes}
            onChange={setDeleteVolumes}
          />
        </Section>
      )}
    </Sheet>
  );
}
