import { Stack, useLocalSearchParams } from "expo-router";
import { useI18n } from "../../i18n/I18nProvider";
import { EmptyRow, Screen } from "../../ui/components";
import { useServiceTarget } from "./keys";
import { SERVICE_PAGES } from "./pages";
import { useServiceChanges } from "./use-service-changes";

/** One page of a service, by its name in the address. */
export default function ServicePageScreen() {
  const { t } = useI18n();
  const target = useServiceTarget();
  const { page } = useLocalSearchParams<{ page: string }>();
  useServiceChanges(target);
  const found = SERVICE_PAGES.find((one) => one.key === page);
  if (found === undefined) {
    return (
      <Screen>
        <EmptyRow text={t("errors.not_found")} />
      </Screen>
    );
  }
  return (
    <>
      <Stack.Screen options={{ title: t(`pages.list.${found.key}`) }} />
      <found.Screen target={target} />
    </>
  );
}
