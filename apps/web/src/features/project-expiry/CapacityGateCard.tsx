import type { CapacityGateSettings } from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { errorMessage } from "../../lib/forms";
import { Button, Field, FormBanner, Input, Skeleton, Switch, toast } from "../../ui";
import { useServerNode } from "../nodes/chosen";
import { capacityGateQuery, projectExpiryApi } from "./api";

type Limit = "memoryPercent" | "cpuPercent" | "diskPercent";
const LIMITS: readonly Limit[] = ["memoryPercent", "cpuPercent", "diskPercent"];

const shown = (value: number | null) => (value === null ? "—" : `${Math.round(value)} %`);

/** Settings, General: the limits above which the chosen server holds ephemeral projects back. */
export function CapacityGateCard() {
  const { t } = useTranslation(["project-expiry", "common"]);
  const queryClient = useQueryClient();
  const node = useServerNode();
  const query = capacityGateQuery(node);
  const { data, isPending, isError, error } = useQuery(query);
  const [draft, setDraft] = useState<CapacityGateSettings | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [banner, setBanner] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  // biome-ignore lint/correctness/useExhaustiveDependencies: refill only when the stored settings arrive
  useEffect(() => {
    if (data !== undefined && draft === null) {
      setDraft(data.settings);
    }
  }, [data]);

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (draft === null) {
      return;
    }
    setPending(true);
    setBanner(null);
    setFields({});
    try {
      const saved = await projectExpiryApi.saveGate(node, draft);
      queryClient.setQueryData(query.queryKey, saved);
      toast.success(t("gate.saved"));
    } catch (failure) {
      const named = (failure as { fields?: Record<string, string> }).fields;
      if (named !== undefined) {
        setFields(named);
      }
      setBanner(errorMessage(failure, t));
    } finally {
      setPending(false);
    }
  };

  return (
    <section className="grid gap-x-10 gap-y-3 lg:grid-cols-[minmax(0,260px)_minmax(0,1fr)]">
      <div>
        <h2 className="text-md font-medium">{t("gate.title")}</h2>
        <p className="mt-1 text-sm text-muted">
          {t(node === null ? "gate.description" : "gate.nodeDescription")}
        </p>
      </div>
      {isPending || draft === null ? (
        isError ? (
          <FormBanner>{errorMessage(error, t)}</FormBanner>
        ) : (
          <Skeleton className="h-32 max-w-[650px]" />
        )
      ) : (
        <form onSubmit={save} noValidate className="grid max-w-[650px] gap-4">
          {banner !== null && <FormBanner>{banner}</FormBanner>}
          <Switch
            label={t("gate.enabled")}
            hint={t("gate.enabledHint")}
            checked={draft.enabled}
            onCheckedChange={(enabled) => setDraft({ ...draft, enabled })}
          />
          <div className="grid gap-4 sm:grid-cols-3">
            {LIMITS.map((limit) => (
              <Field key={limit} label={t(`gate.${limit}`)} hint={t("gate.limitHint")} error={fields[limit]}>
                <Input
                  type="number"
                  min={10}
                  max={100}
                  inputMode="numeric"
                  disabled={!draft.enabled}
                  value={String(draft[limit])}
                  onChange={(event) => setDraft({ ...draft, [limit]: Number(event.currentTarget.value) })}
                />
              </Field>
            ))}
          </div>
          {data !== undefined && (
            <p className="text-sm text-muted" data-testid="capacity-readings">
              {data.readings.readAt === null
                ? t("gate.noReadings")
                : t("gate.readings", {
                    memory: shown(data.readings.memoryPercent),
                    cpu: shown(data.readings.cpuPercent),
                    disk: shown(data.readings.diskPercent),
                  })}
            </p>
          )}
          {data?.refusal != null && <FormBanner tone="warning">{t("gate.refusing")}</FormBanner>}
          <div>
            <Button type="submit" variant="primary" pending={pending}>
              {t("gate.save")}
            </Button>
          </div>
        </form>
      )}
    </section>
  );
}
