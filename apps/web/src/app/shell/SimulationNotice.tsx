import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { demoAccountQuery } from "../../features/auth/demo";
import { formatTimeOfDay } from "../../lib/format";
import { Lamp } from "../../ui";
import { systemInfoQuery } from "./systemInfo";

/**
 * Says so on every screen when the panel runs on its simulated Docker driver, because everything
 * else about a simulated deployment looks exactly like a real one. It cannot be dismissed. A public
 * demonstration says when it starts again from scratch, which is when a visitor's changes go.
 */
export function SimulationNotice() {
  const { t, i18n } = useTranslation("shell");
  const { data } = useQuery(systemInfoQuery);
  const simulated = data?.simulated === true;
  const { data: demo } = useQuery({ ...demoAccountQuery, enabled: simulated });

  if (!simulated) {
    return null;
  }

  return (
    <p className="flex shrink-0 items-center gap-2.5 border-b-2 border-b-highlight bg-raised px-4 py-1.5 text-base md:px-6">
      <Lamp state="unknown" size="md" decorative />
      <span className="font-medium">{demo ? t("demo.label") : t("simulated.label")}</span>
      <span className="min-w-0 text-muted">
        {demo
          ? t("demo.detail", { time: formatTimeOfDay(demo.resetsAt, i18n.language) })
          : t("simulated.detail")}
      </span>
    </p>
  );
}
