import { Stack, useLocalSearchParams } from "expo-router";
import { useI18n } from "../../i18n/I18nProvider";
import { EmptyRow, Screen } from "../../ui/components";
import { SERVER_PAGES } from "./pages";

/** One page about the panel or its servers, by its name in the address. */
export default function ServerPageScreen() {
  const { t } = useI18n();
  const { page } = useLocalSearchParams<{ page: string }>();
  const found = SERVER_PAGES.find((one) => one.key === page);
  if (found === undefined) {
    return (
      <Screen>
        <EmptyRow text={t("errors.not_found")} />
      </Screen>
    );
  }
  return (
    <>
      <Stack.Screen options={{ title: t(`panel.list.${found.key}`) }} />
      <found.Screen />
    </>
  );
}
