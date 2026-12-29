import type { ServiceRef } from "@opsifier/client";
import { renameServiceRequest } from "@opsifier/contract";
import { useRouter } from "expo-router";
import { useState } from "react";
import { useI18n } from "../../i18n/I18nProvider";
import { useServer } from "../../state/ServerContext";
import { useCall, useFollowAction } from "../../state/use-server-query";
import { Banner, Button, Muted, Row, Section } from "../../ui/components";
import { NameField } from "../../ui/kit/NameField";
import { ConfirmByName, Sheet } from "../../ui/kit/sheet";
import { routes } from "../../ui/navigation";
import { PickProject } from "../project/PickProject";
import { serviceKey } from "./keys";

/** Another name, or another project: the service's data follows it. */
export function RenameService({
  target,
  running,
  onClose,
}: {
  target: ServiceRef;
  running: boolean;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const { server } = useServer();
  const router = useRouter();
  const [name, setName] = useState(target.service);
  const [projectName, setProjectName] = useState(target.project);
  const [picking, setPicking] = useState(false);
  const rename = useCall((api) => api.pages.rename(target, { projectName, name: name.trim() }), {
    refresh: [["projects"]],
    done: t("pages.danger.renamed"),
    onDone: (service) => {
      onClose();
      router.replace(routes.service(server.id, service.projectName, service.name));
    },
  });
  const wanted = name.trim();
  const valid = renameServiceRequest.safeParse({ projectName, name: wanted }).success;
  return (
    <Sheet
      title={t("pages.danger.renameTitle", { service: target.service })}
      onClose={onClose}
      footer={
        <Button
          label={t("common.save")}
          loading={rename.isPending}
          disabled={running || !valid || (wanted === target.service && projectName === target.project)}
          onPress={() => rename.mutate(undefined)}
        />
      }
    >
      {running ? <Banner tone="busy" text={t("pages.danger.renameStopped")} /> : null}
      <Muted>{t("pages.danger.renameText")}</Muted>
      <NameField of="service" label={t("pages.danger.name")} value={name} onChange={setName} />
      <Section
        title={t("pages.danger.project")}
        footer={projectName === target.project ? undefined : t("pages.danger.projectHint")}
      >
        <Row title={projectName} onPress={() => setPicking(true)} />
      </Section>
      {picking ? (
        <PickProject
          title={t("pages.danger.project")}
          onPick={(picked) => {
            setProjectName(picked);
            setPicking(false);
          }}
          onClose={() => setPicking(false)}
        />
      ) : null}
    </Sheet>
  );
}

/** Takes a service away for good, once its name is typed. */
export function RemoveService({ target, onClose }: { target: ServiceRef; onClose: () => void }) {
  const { t } = useI18n();
  const router = useRouter();
  const follow = useFollowAction();
  const remove = useCall((api) => api.destroyService(target, target.service), {
    refresh: [["projects"], serviceKey("service", target)],
    onDone: (entry) => {
      onClose();
      // The screen behind is about a service that goes away.
      if (router.canGoBack()) {
        router.back();
      }
      follow(entry);
    },
  });
  return (
    <ConfirmByName
      title={t("pages.danger.removeTitle", { service: target.service })}
      text={t("pages.danger.removeText")}
      name={target.service}
      action={t("pages.danger.removeAction")}
      busy={remove.isPending}
      onConfirm={() => remove.mutate(undefined)}
      onClose={onClose}
    />
  );
}
