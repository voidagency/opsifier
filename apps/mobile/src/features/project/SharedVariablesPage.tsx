import { useI18n } from "../../i18n/I18nProvider";
import { useMay } from "../../state/use-server-query";
import { EnvEditor } from "../environment/EnvEditor";

/** The variables every service of the project receives. */
export function SharedVariablesPage({ project }: { project: string }) {
  const { t } = useI18n();
  const may = useMay();
  return (
    <EnvEditor
      lead={t("project.environment.lead")}
      queryKey={["project-environment", project]}
      names={(api) => api.projectEnv(project)}
      reveal={(api) => api.revealProjectEnv(project)}
      save={(api, env) => api.saveProjectEnv(project, env)}
      mayReveal={may("revealProjectEnv", project)}
      maySave={may("saveProjectEnv", project)}
    />
  );
}
