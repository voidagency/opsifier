import type { ServiceRef } from "@opsifier/client";
import {
  isDatabaseEngine,
  MIN_CPU_CORES,
  MIN_MEMORY_MEGABYTES,
  type ResourcesSpec,
} from "@opsifier/contract";
import { useState } from "react";
import { useI18n } from "../../i18n/I18nProvider";
import { useCall, useMay, useServerQuery } from "../../state/use-server-query";
import { Button, Muted } from "../../ui/components";
import { TextField } from "../../ui/kit/fields";
import { QueryPart } from "../../ui/kit/QueryPart";
import { PulledScreen } from "../../ui/kit/QueryScreen";
import { serviceKey } from "./keys";

const FIELDS = ["memoryLimit", "memoryReservation", "cpuLimit", "cpuReservation"] as const;
type Field = (typeof FIELDS)[number];

/** A number as people type it, a comma for a point included. Null when it is not one. */
export function numberFrom(text: string): number | null {
  const value = Number(text.trim().replace(",", "."));
  return text.trim() === "" || !Number.isFinite(value) || value < 0 ? null : value;
}

export function ResourcesPage({ target }: { target: ServiceRef }) {
  const service = useServerQuery(serviceKey("service", target), (api) => api.service(target));
  const database = isDatabaseEngine(service.data?.type ?? "");
  const resources = useServerQuery(
    serviceKey("resources", target),
    (api) => (database ? api.pages.databaseResources(target) : api.pages.resources(target)),
    { enabled: service.data !== undefined },
  );
  return (
    <PulledScreen queries={[resources]}>
      <QueryPart query={resources}>
        {(data) => (
          // Read again after a save or by a pull, the form starts from what the panel has.
          <ResourcesForm key={JSON.stringify(data)} target={target} database={database} saved={data} />
        )}
      </QueryPart>
    </PulledScreen>
  );
}

function ResourcesForm({
  target,
  database,
  saved,
}: {
  target: ServiceRef;
  database: boolean;
  saved: ResourcesSpec;
}) {
  const { t, language } = useI18n();
  const may = useMay();
  const shown = (value: number) => (language === "fr" ? String(value).replace(".", ",") : String(value));
  const [typed, setTyped] = useState<Record<Field, string>>({
    memoryLimit: shown(saved.memoryLimit),
    memoryReservation: shown(saved.memoryReservation),
    cpuLimit: shown(saved.cpuLimit),
    cpuReservation: shown(saved.cpuReservation),
  });
  const value = (field: Field) => numberFrom(typed[field]);
  const problem = (field: Field): string | null => {
    const memory = field.startsWith("memory");
    const number = value(field);
    if (number === null || (number > 0 && number < (memory ? MIN_MEMORY_MEGABYTES : MIN_CPU_CORES))) {
      return t(memory ? "pages.resources.memoryInvalid" : "pages.resources.cpuInvalid");
    }
    const limit = value(memory ? "memoryLimit" : "cpuLimit");
    return field.endsWith("Reservation") && limit !== null && limit > 0 && number > limit
      ? t("pages.resources.overLimit")
      : null;
  };
  const save = useCall(
    (api, next: ResourcesSpec) =>
      database ? api.pages.saveDatabaseResources(target, next) : api.pages.saveResources(target, next),
    {
      refresh: [serviceKey("resources", target), serviceKey("service", target)],
      done: t("pages.nextDeployment"),
    },
  );
  const maySave = may(database ? "saveDatabaseResources" : "saveResources", target.project);
  const next = () => ({
    memoryLimit: value("memoryLimit") ?? 0,
    memoryReservation: value("memoryReservation") ?? 0,
    cpuLimit: value("cpuLimit") ?? 0,
    cpuReservation: value("cpuReservation") ?? 0,
  });
  return (
    <>
      <Muted>{t("pages.resources.lead")}</Muted>
      {FIELDS.map((field) => (
        <TextField
          key={field}
          label={t(`pages.resources.${field}`)}
          value={typed[field]}
          onChangeText={(text) => setTyped((current) => ({ ...current, [field]: text }))}
          error={problem(field)}
          keyboardType="decimal-pad"
          editable={maySave}
        />
      ))}
      {maySave ? (
        <Button
          label={t("common.save")}
          loading={save.isPending}
          disabled={
            FIELDS.some((field) => problem(field) !== null) ||
            FIELDS.every((field) => value(field) === saved[field])
          }
          onPress={() => save.mutate(next())}
        />
      ) : null}
    </>
  );
}
