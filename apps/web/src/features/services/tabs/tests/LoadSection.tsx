import type { LoadCheck, StartLoadCheckRequest } from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Gauge } from "lucide-react";
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatDateTime } from "../../../../lib/format";
import { errorMessage } from "../../../../lib/forms";
import { Button, ErrorState, Field, SectionIntro, Select, toast } from "../../../../ui";
import { LiveActionPanel, useLiveAction } from "../../LiveAction";
import { LOAD_ACTION_TYPE, loadChecksKey, loadChecksQuery, testsApi } from "./api";
import { LoadDialog } from "./LoadDialog";
import { LoadResults } from "./LoadResults";

const TYPES = [LOAD_ACTION_TYPE];

/** How an app holds many visitors at once, with one copy and with more. */
export function LoadSection({
  project,
  service,
  disabledReason,
  onLog,
}: {
  project: string;
  service: string;
  disabledReason: string | undefined;
  onLog: (actionId: string) => Promise<void>;
}) {
  const { t, i18n } = useTranslation(["service-tests", "common"]);
  const queryClient = useQueryClient();
  const { data, isPending, isError, error, refetch } = useQuery(loadChecksQuery(project, service));
  const refresh = useCallback(
    () => queryClient.invalidateQueries({ queryKey: loadChecksKey(project, service) }),
    [queryClient, project, service],
  );
  const { live, run } = useLiveAction({ project, service, types: TYPES, onEnd: refresh });
  const [isAsking, setAsking] = useState(false);
  const [chosen, setChosen] = useState<string | null>(null);

  // A stack or a box has no pages to measure: there is nothing to say of it here, not even for a moment.
  if (isPending || (data?.unavailable === "not_supported" && data.checks.length === 0)) {
    return null;
  }

  const start = (request: StartLoadCheckRequest) =>
    new Promise<void>((accepted, refused) => {
      run(async () => {
        const action = await testsApi.measure(project, service, request);
        setChosen(null);
        accepted();
        return action;
      }).then(({ status, error: reason }) => {
        if (status === "succeeded") {
          toast.success(t("load.done"));
        } else if (status !== "cancelled") {
          toast.error(t("load.failed"), reason ?? undefined);
        }
      }, refused);
    });

  const results = () => {
    if (isError) {
      return <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />;
    }
    // One that goes on is told by the panel above, and has its figures once it is over.
    const checks = data.checks.filter(({ status }) => status !== "running");
    const shown: LoadCheck | undefined = checks.find(({ id }) => id === chosen) ?? checks[0];
    if (shown === undefined) {
      return live === null ? (
        <p className="text-sm text-muted">
          {t(data.unavailable === null ? "load.empty" : `load.unavailable.${data.unavailable}`)}
        </p>
      ) : null;
    }
    return (
      <>
        {checks.length > 1 && (
          <Field label={t("load.shown")} hint={t("load.shownHint")} className="max-w-sm">
            <Select
              value={shown.id}
              onValueChange={setChosen}
              options={checks.map(({ id, startedAt }) => ({
                value: id,
                label: formatDateTime(startedAt, i18n.language),
              }))}
            />
          </Field>
        )}
        <LoadResults key={shown.id} check={shown} onLog={onLog} />
      </>
    );
  };

  const refused =
    data === undefined || data.unavailable === null ? undefined : t(`load.unavailable.${data.unavailable}`);
  const busy = live === null ? undefined : t("load.busy");

  return (
    <section className="grid grid-cols-1 gap-4">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <SectionIntro pictogram="cpu" title={t("load.title")} description={t("load.description")} />
        {data !== undefined && (
          <Button
            icon={<Gauge aria-hidden="true" className="size-4" />}
            disabledReason={disabledReason ?? refused ?? busy}
            onClick={() => setAsking(true)}
          >
            {t("load.start")}
          </Button>
        )}
      </div>
      {live !== null && (
        <LiveActionPanel live={live} title={t("load.running")} stopLabel={t("load.cancel")} />
      )}
      {results()}
      {data !== undefined && (
        <LoadDialog service={service} state={data} open={isAsking} onOpenChange={setAsking} onRun={start} />
      )}
    </section>
  );
}
