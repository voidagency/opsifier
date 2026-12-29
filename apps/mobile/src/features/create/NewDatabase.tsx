import { type DatabaseEngine, databaseEngine, MAIN_NODE } from "@opsifier/contract";
import { useRouter } from "expo-router";
import { useState } from "react";
import { useI18n } from "../../i18n/I18nProvider";
import { useServer } from "../../state/ServerContext";
import { useCall } from "../../state/use-server-query";
import { Button, Muted, Section } from "../../ui/components";
import { ChoiceRows } from "../../ui/kit/fields";
import { NameField } from "../../ui/kit/NameField";
import { Sheet } from "../../ui/kit/sheet";
import { routes } from "../../ui/navigation";
import { ServerField } from "./ServerField";
import { isServiceName, nodeOf } from "./use-new-service";

const ENGINES: Record<DatabaseEngine, string> = {
  postgres: "Postgres",
  mysql: "MySQL",
  mariadb: "MariaDB",
  mongo: "Mongo",
  redis: "Redis",
};

/** A database, which the panel sets up and deploys at once. */
export function NewDatabase({ project, onClose }: { project: string; onClose: () => void }) {
  const { t } = useI18n();
  const { server: panel } = useServer();
  const router = useRouter();
  const [engine, setEngine] = useState<DatabaseEngine>("postgres");
  const [named, setNamed] = useState<string | null>(null);
  const [server, setServer] = useState<string>(MAIN_NODE);
  const name = (named ?? engine).trim();
  const add = useCall((api) => api.createDatabase({ project, service: name }, engine, nodeOf(server)), {
    refresh: [["projects"], ["project"]],
    done: t("create.added", { name }),
    onDone: (service) => {
      onClose();
      router.replace(routes.service(panel.id, service.projectName, service.name));
    },
  });
  return (
    <Sheet
      title={t("create.database.row")}
      onClose={onClose}
      footer={
        <Button
          label={t("create.submit")}
          loading={add.isPending}
          disabled={!isServiceName(name)}
          onPress={() => add.mutate(undefined)}
        />
      }
    >
      <Section title={t("create.database.engine")}>
        <ChoiceRows
          options={databaseEngine.options.map((value) => ({ value, label: ENGINES[value] }))}
          value={engine}
          onChange={setEngine}
        />
      </Section>
      <NameField of="service" label={t("create.name")} value={named ?? engine} onChange={setNamed} />
      <ServerField value={server} onChange={setServer} />
      <Muted>{t("create.database.starts")}</Muted>
    </Sheet>
  );
}
