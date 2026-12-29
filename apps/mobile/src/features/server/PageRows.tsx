import { useRouter } from "expo-router";
import { useI18n } from "../../i18n/I18nProvider";
import { useServer } from "../../state/ServerContext";
import { useMay } from "../../state/use-server-query";
import { Row, Section } from "../../ui/components";
import { Icon } from "../../ui/kit/Icon";
import { Rows } from "../../ui/kit/Rows";
import { routes } from "../../ui/navigation";
import { usePalette } from "../../ui/theme";
import { SERVER_PAGES, type ServerPage } from "./pages";

/** The way to the pages about the panel that one tab offers, among those the account may read. */
export function PageRows({ on, title }: { on: ServerPage["on"]; title: string }) {
  const { t } = useI18n();
  const { server } = useServer();
  const router = useRouter();
  const palette = usePalette();
  const may = useMay();
  const pages = SERVER_PAGES.filter((page) => page.on === on && may(page.reads));
  if (pages.length === 0) {
    return null;
  }
  return (
    <Section title={title}>
      <Rows items={pages} keyOf={(page) => page.key}>
        {(page) => (
          <Row
            title={t(`panel.list.${page.key}`)}
            left={<Icon name={page.icon} size={20} color={palette.accent} />}
            onPress={() => router.push(routes.serverPage(server.id, page.key))}
          />
        )}
      </Rows>
    </Section>
  );
}
