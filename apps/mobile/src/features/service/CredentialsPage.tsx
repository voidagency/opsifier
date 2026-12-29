import type { ServiceRef } from "@opsifier/client";
import type { DatabaseSecretName } from "@opsifier/contract";
import { useI18n } from "../../i18n/I18nProvider";
import { useCall, useMay, useServerQuery } from "../../state/use-server-query";
import { Banner, Muted, Row, Section, Separator } from "../../ui/components";
import { CopyRow, copySecret } from "../../ui/kit/controls";
import { Icon } from "../../ui/kit/Icon";
import { QueryScreen } from "../../ui/kit/QueryScreen";
import { usePalette } from "../../ui/theme";
import { serviceKey } from "./keys";

/** How to connect to a database: a secret is only read when it is asked for, and copied at once. */
export function CredentialsPage({ target }: { target: ServiceRef }) {
  const { t } = useI18n();
  const palette = usePalette();
  const may = useMay();
  const credentials = useServerQuery(serviceKey("credentials", target), (api) => api.credentials(target));
  const reveal = useCall((api, secret: DatabaseSecretName) => api.revealCredential(target, secret), {
    onDone: ({ value }) => copySecret(value, t("pages.credentials.revealed")),
  });
  const secret = (name: DatabaseSecretName, title: string, masked = "••••••••") => (
    <>
      <Separator />
      <Row
        title={title}
        subtitle={masked}
        right={<Icon name="copy-outline" size={18} color={palette.accent} />}
        onPress={
          may("revealCredential", target.project) && !reveal.isPending ? () => reveal.mutate(name) : undefined
        }
        chevron={false}
        accessibilityLabel={`${title}, ${t("pages.credentials.reveal")}`}
      />
    </>
  );
  return (
    <QueryScreen query={credentials}>
      {(data) => (
        <>
          <Muted>{t("pages.credentials.lead")}</Muted>
          {data.rotationUnresolved ? <Banner tone="bad" text={t("pages.credentials.unresolved")} /> : null}
          <Section title={t("pages.credentials.inside")}>
            <CopyRow title={t("pages.credentials.host")} value={data.internal.host} mono />
            <Separator />
            <CopyRow title={t("pages.credentials.port")} value={String(data.internal.port)} mono />
            <Separator />
            <CopyRow title={t("pages.credentials.user")} value={data.user} mono />
            {data.databaseName === null ? null : (
              <>
                <Separator />
                <CopyRow title={t("pages.credentials.database")} value={data.databaseName} mono />
              </>
            )}
            {secret("password", t("pages.credentials.password"))}
            {data.hasRootPassword ? secret("rootPassword", t("pages.credentials.rootPassword")) : null}
            {secret("internalUrl", t("pages.credentials.internalUrl"), data.internal.maskedUrl)}
          </Section>
          <Section title={t("pages.credentials.outside")}>
            {data.external === null ? (
              <Row title={t("pages.credentials.notExposed")} />
            ) : (
              <>
                <CopyRow
                  title={t("pages.credentials.host")}
                  value={`${data.external.host}:${data.external.port}`}
                  mono
                />
                {secret("externalUrl", t("pages.credentials.externalUrl"), data.external.maskedUrl)}
              </>
            )}
          </Section>
        </>
      )}
    </QueryScreen>
  );
}
