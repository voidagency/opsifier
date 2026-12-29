import { useRouter } from "expo-router";
import { useState } from "react";
import { useI18n } from "../../i18n/I18nProvider";
import { useServer } from "../../state/ServerContext";
import { useServerQuery } from "../../state/use-server-query";
import { EmptyRow, Row, Section, StatusDot } from "../../ui/components";
import { SearchField } from "../../ui/kit/fields";
import { QueryPart } from "../../ui/kit/QueryPart";
import { PulledScreen } from "../../ui/kit/QueryScreen";
import { Rows } from "../../ui/kit/Rows";
import { routes } from "../../ui/navigation";
import type { Tone } from "../../ui/theme";
import { destinationOf, isInTrouble, type OverviewDomain, searchDomains } from "./domain-list";

/** Past this many, searching is faster than scrolling. */
const SHOWN = 60;

const TONES: Record<OverviewDomain["tls"], Tone> = {
  none: "off",
  issued: "ok",
  expiring: "busy",
  expired: "bad",
  pending: "busy",
  unreadable: "bad",
  unverified: "off",
};

/** Every name the panel's servers answer to, those with a certificate to look at first. */
export function DomainsPage() {
  const { t } = useI18n();
  const [words, setWords] = useState("");
  const overview = useServerQuery(["all-domains"], (api) => api.server.domains());
  return (
    <PulledScreen queries={[overview]}>
      <SearchField value={words} onChange={setWords} placeholder={t("panel.domains.search")} />
      <QueryPart query={overview}>
        {({ domains }) => {
          const found = searchDomains(domains, words);
          const trouble = found.filter(isInTrouble);
          const others = found.filter((domain) => !isInTrouble(domain));
          const shown = others.slice(0, SHOWN);
          return found.length === 0 ? (
            <EmptyRow text={t("panel.domains.none")} />
          ) : (
            <>
              {trouble.length === 0 ? null : (
                <Section title={t("panel.domains.attention")}>
                  <Domains domains={trouble} />
                </Section>
              )}
              {shown.length === 0 ? null : (
                <Section
                  title={t("panel.domains.all")}
                  footer={
                    others.length > shown.length
                      ? t("panel.domains.shown", { shown: shown.length, total: others.length })
                      : undefined
                  }
                >
                  <Domains domains={shown} />
                </Section>
              )}
            </>
          );
        }}
      </QueryPart>
    </PulledScreen>
  );
}

function Domains({ domains }: { domains: readonly OverviewDomain[] }) {
  const { t } = useI18n();
  const { server } = useServer();
  const router = useRouter();
  return (
    <Rows items={domains} keyOf={(domain) => domain.id}>
      {(domain) => (
        <Row
          title={domain.path === "/" ? domain.host : `${domain.host}${domain.path}`}
          subtitle={[
            domain.destination === "custom"
              ? t("panel.domains.custom", { to: destinationOf(domain) })
              : destinationOf(domain),
            t(`panel.domains.tls.${domain.tls}`),
          ].join(" · ")}
          left={<StatusDot tone={TONES[domain.tls]} />}
          onPress={
            domain.destination === "service"
              ? () =>
                  router.push(
                    routes.servicePage(server.id, domain.projectName, domain.serviceName, "domains"),
                  )
              : undefined
          }
        />
      )}
    </Rows>
  );
}
