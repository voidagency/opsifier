import type { Certificate } from "@opsifier/contract";
import { useI18n } from "../../i18n/I18nProvider";
import { formatDate } from "../../lib/format";
import { useServerQuery } from "../../state/use-server-query";
import { Muted, Row, Section, StatusDot } from "../../ui/components";
import { QueryPart } from "../../ui/kit/QueryPart";
import { PulledScreen } from "../../ui/kit/QueryScreen";
import { Rows } from "../../ui/kit/Rows";
import type { Tone } from "../../ui/theme";
import { useOneServer } from "./one-server";

const TONES: Record<Certificate["state"], Tone> = {
  valid: "ok",
  expiring: "busy",
  expired: "bad",
  unreadable: "bad",
};

/** The certificates a server's proxy holds, the first to end on top. */
export function CertificatesPage() {
  const { t, language } = useI18n();
  const { key, on, choice } = useOneServer();
  const list = useServerQuery([...key, "certificates"], (api) => on(api).certificates());
  return (
    <PulledScreen queries={[list]}>
      {choice}
      <Muted>{t("panel.certificates.lead")}</Muted>
      <QueryPart query={list}>
        {({ certificates }) => (
          <Section>
            <Rows
              items={[...certificates].sort((a, b) => (a.notAfter ?? "").localeCompare(b.notAfter ?? ""))}
              keyOf={(one) => one.id}
              empty={t("panel.certificates.none")}
            >
              {(one) => {
                const others = one.sans.filter((name) => name !== one.domain).length;
                return (
                  <Row
                    title={one.domain}
                    subtitle={[
                      others === 0 ? null : t("panel.certificates.more", { count: others }),
                      t(`panel.certificates.state.${one.state}`),
                      one.notAfter === null
                        ? null
                        : t(
                            one.state === "expired" ? "panel.certificates.ended" : "panel.certificates.until",
                            { date: formatDate(one.notAfter, language) },
                          ),
                      one.imported ? t("panel.certificates.imported") : null,
                    ]
                      .filter((part) => part !== null)
                      .join(" · ")}
                    left={<StatusDot tone={TONES[one.state]} />}
                  />
                );
              }}
            </Rows>
          </Section>
        )}
      </QueryPart>
    </PulledScreen>
  );
}
