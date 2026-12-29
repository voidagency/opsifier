import type { ServiceRef } from "@opsifier/client";
import type { MetricsRange } from "@opsifier/contract";
import { useState } from "react";
import { useI18n } from "../../i18n/I18nProvider";
import { useServerQuery } from "../../state/use-server-query";
import { Muted } from "../../ui/components";
import { QueryPart } from "../../ui/kit/QueryPart";
import { PulledScreen } from "../../ui/kit/QueryScreen";
import { HistoryCharts, RangeChips, stepOf } from "../metrics/HistoryCharts";
import { serviceKey } from "./keys";

/** What a service used, hour after hour. */
export function MetricsPage({ target }: { target: ServiceRef }) {
  const { t } = useI18n();
  const [range, setRange] = useState<MetricsRange>("4h");
  const history = useServerQuery(
    [...serviceKey("metrics-history", target), range],
    (api, signal) => api.pages.history(target, { range, step: stepOf(range) }, signal),
    { refetchInterval: 60_000 },
  );
  return (
    <PulledScreen queries={[history]}>
      <RangeChips value={range} onChange={setRange} />
      <QueryPart query={history}>
        {(data) => (
          <>
            <HistoryCharts history={data} />
            <Muted>{t(data.origin === "simulated" ? "metrics.simulated" : "metrics.note")}</Muted>
          </>
        )}
      </QueryPart>
    </PulledScreen>
  );
}
