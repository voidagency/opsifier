import type { AccountSession } from "@opsifier/contract";
import { useI18n } from "../../i18n/I18nProvider";
import { formatRelative } from "../../lib/format";
import { useCall, useServerQuery } from "../../state/use-server-query";
import { Muted, Row, Section } from "../../ui/components";
import { Icon } from "../../ui/kit/Icon";
import { confirm, type IconName } from "../../ui/kit/menu";
import { QueryScreen } from "../../ui/kit/QueryScreen";
import { Rows } from "../../ui/kit/Rows";
import { usePalette } from "../../ui/theme";
import { browserName } from "./browser-name";

const ICONS: Record<AccountSession["kind"], IconName> = {
  browser: "globe-outline",
  "command-line": "terminal-outline",
  mobile: "phone-portrait-outline",
};

/** Where the account is signed in: a lost phone or an old browser is signed out from here. */
export function SessionsPage() {
  const { t, language } = useI18n();
  const palette = usePalette();
  const sessions = useServerQuery(["sessions"], (api) => api.sessions());
  const end = useCall((api, session: AccountSession) => api.endSession(session.id), {
    refresh: [["sessions"]],
    done: t("panel.sessions.ended"),
  });
  const ask = async (session: AccountSession) => {
    const sure = await confirm(t, {
      title: t("panel.sessions.endTitle"),
      body: t("panel.sessions.endBody"),
      action: t("panel.sessions.end"),
      destructive: true,
    });
    if (sure) {
      end.mutate(session);
    }
  };
  const row = (session: AccountSession) => {
    const kind = t(`panel.sessions.kinds.${session.kind}`);
    const title = session.current
      ? t("panel.sessions.current")
      : (session.client ?? browserName(session.userAgent) ?? kind);
    return (
      <Row
        title={title}
        subtitle={[
          title === kind ? null : kind,
          session.ip,
          session.lastUsedAt === null
            ? t("panel.sessions.unused")
            : t("panel.sessions.used", { when: formatRelative(session.lastUsedAt, language) }),
        ]
          .filter((part) => part !== null)
          .join(" · ")}
        left={<Icon name={ICONS[session.kind]} size={20} color={palette.accent} />}
        chevron={false}
        onPress={
          session.current || end.isPending
            ? undefined
            : () => {
                ask(session).catch(() => undefined);
              }
        }
      />
    );
  };
  return (
    <QueryScreen query={sessions}>
      {(data) => (
        <>
          <Muted>{t("panel.sessions.lead")}</Muted>
          <Section>
            <Rows items={data.sessions.filter(({ current }) => current)} keyOf={({ id }) => id}>
              {row}
            </Rows>
          </Section>
          <Section title={t("panel.sessions.others")}>
            <Rows
              items={data.sessions.filter(({ current }) => !current)}
              keyOf={({ id }) => id}
              empty={t("panel.sessions.none")}
            >
              {row}
            </Rows>
          </Section>
        </>
      )}
    </QueryScreen>
  );
}
