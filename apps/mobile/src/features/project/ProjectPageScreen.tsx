import { Stack, useLocalSearchParams } from "expo-router";
import { useI18n } from "../../i18n/I18nProvider";
import { EmptyRow, Screen } from "../../ui/components";
import { useProjectName } from "./keys";
import { PROJECT_PAGES } from "./pages";

/** One page of a project, by its name in the address. */
export default function ProjectPageScreen() {
  const { t } = useI18n();
  const project = useProjectName();
  const { page } = useLocalSearchParams<{ page: string }>();
  const found = PROJECT_PAGES.find((one) => one.key === page);
  if (found === undefined) {
    return (
      <Screen>
        <EmptyRow text={t("errors.not_found")} />
      </Screen>
    );
  }
  return (
    <>
      <Stack.Screen options={{ title: t(`project.list.${found.key}`) }} />
      <found.Screen project={project} />
    </>
  );
}
