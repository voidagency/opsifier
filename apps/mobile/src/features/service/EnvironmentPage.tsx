import type { ServiceRef } from "@opsifier/client";
import { useI18n } from "../../i18n/I18nProvider";
import { useMay } from "../../state/use-server-query";
import { EnvEditor } from "../environment/EnvEditor";
import { serviceKey } from "./keys";

export function EnvironmentPage({ target }: { target: ServiceRef }) {
  const { t } = useI18n();
  const may = useMay();
  return (
    <EnvEditor
      lead={t("pages.environment.lead")}
      queryKey={serviceKey("environment", target)}
      names={(api) => api.serviceEnv(target)}
      reveal={(api) => api.revealServiceEnv(target)}
      save={(api, env) => api.saveServiceEnv(target, env)}
      mayReveal={may("revealServiceEnv", target.project)}
      maySave={may("saveServiceEnv", target.project)}
    />
  );
}
