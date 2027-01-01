import { createProjectRequest } from "@opsifier/contract";
import { useState } from "react";
import { useI18n } from "../../i18n/I18nProvider";
import { useCall } from "../../state/use-server-query";
import { Button, Muted, Section } from "../../ui/components";
import { ChoiceRows, SwitchRow } from "../../ui/kit/fields";
import { NameField } from "../../ui/kit/NameField";
import { Sheet } from "../../ui/kit/sheet";
import { EXPIRY_DAYS, inDays } from "../project/ExpirySheet";

/** A project with nothing in it yet, that stays or goes by itself on its date. */
export function NewProjectSheet({
  onCreated,
  onClose,
}: {
  onCreated: (project: string) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [name, setName] = useState("");
  const [ephemeral, setEphemeral] = useState(false);
  const [days, setDays] = useState<string>("7");
  const [deleteVolumes, setDeleteVolumes] = useState(false);
  const wanted = name.trim();
  const create = useCall(
    (api) =>
      api.createProject(
        wanted,
        ephemeral ? { expiry: { expiresAt: inDays(days), deleteVolumes } } : undefined,
      ),
    {
      refresh: [["projects"]],
      done: (project) => t("create.makeProject.created", { name: project.name }),
      onDone: (project) => onCreated(project.name),
    },
  );
  return (
    <Sheet
      title={t("create.makeProject.title")}
      onClose={onClose}
      footer={
        <Button
          label={t("create.makeProject.submit")}
          loading={create.isPending}
          disabled={!createProjectRequest.safeParse({ name: wanted }).success}
          onPress={() => create.mutate(undefined)}
        />
      }
    >
      <Muted>{t("create.makeProject.lead")}</Muted>
      <NameField
        of="project"
        label={t("create.makeProject.name")}
        value={name}
        onChange={setName}
        autoFocus
      />
      <Section>
        <SwitchRow
          title={t("create.makeProject.ephemeral")}
          subtitle={t("create.makeProject.ephemeralHint")}
          value={ephemeral}
          onChange={setEphemeral}
        />
      </Section>
      {ephemeral ? (
        <>
          <Section title={t("project.expiry.removeIn")}>
            <ChoiceRows
              options={EXPIRY_DAYS.map((value) => ({
                value: value as string,
                label: t("project.expiry.days", { count: Number(value) }),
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
        </>
      ) : null}
    </Sheet>
  );
}
