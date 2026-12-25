import type { DomainsOverview } from "@opsifier/contract";
import type { ChangeEventHandler } from "react";
import { useTranslation } from "react-i18next";
import { Field, Input, Switch, Textarea } from "../../ui";
import { addressOf, isShut, passedOnBy } from "./api";

/** What has to be true outside the panel before an address answers. */
export function DomainPrerequisites({
  host,
  wildcard,
  https,
  overview,
  node,
}: {
  host: string;
  wildcard: boolean;
  https: boolean;
  /** What is known of the servers. Undefined until it is read. */
  overview: DomainsOverview | undefined;
  /** The one that answers for the domain: a node, or the panel's own with null. */
  node: string | null;
}) {
  const { t } = useTranslation("domains");
  const serverIp = addressOf(overview, node);
  const other = passedOnBy(overview, node);
  const name = `${wildcard ? "*." : ""}${host.trim() === "" ? t("prerequisites.thisHost") : host.trim()}`;
  const dns =
    serverIp === null
      ? t("prerequisites.dnsUnknown", { name })
      : t("prerequisites.dnsRecord", { type: serverIp.includes(":") ? "AAAA" : "A", name, ip: serverIp });
  const certificate = wildcard ? t("prerequisites.certificateWildcard") : t("prerequisites.certificateAuto");

  return (
    <div className="grid gap-1.5">
      <p className="eyebrow">{t("prerequisites.title")}</p>
      <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs text-muted">
        <dt>{t("prerequisites.dns")}</dt>
        <dd className="m-0 grid min-w-0 gap-0.5">
          <span className="break-words font-mono">{dns}</span>
          {other !== null && <span>{t("prerequisites.dnsPassedOn", { ip: other })}</span>}
          {isShut(overview, node) && <span>{t("dnsThroughPanel", { node })}</span>}
        </dd>
        <dt>{t("prerequisites.ports")}</dt>
        <dd className="m-0">{https ? t("prerequisites.portsHttps") : t("prerequisites.portsHttp")}</dd>
        {https && (
          <>
            <dt>{t("prerequisites.certificate")}</dt>
            <dd className="m-0">{certificate}</dd>
          </>
        )}
      </dl>
    </div>
  );
}

/** Sends the visitors of a domain on to another hostname, instead of to its service. */
export function SendOnFields({
  value,
  onChange,
  primary,
  error,
}: {
  /** Where they are sent on to. Null for a domain that leads to its service. */
  value: string | null;
  onChange: (value: string | null) => void;
  /** The service's main domain, which has to open it. */
  primary: boolean;
  error?: string | undefined;
}) {
  const { t } = useTranslation("domains");
  return (
    <>
      <Switch
        label={t("form.sendOn")}
        hint={t(primary ? "form.sendOnPrimary" : "form.sendOnHint")}
        checked={value !== null}
        disabled={primary}
        onCheckedChange={(checked) => onChange(checked ? "" : null)}
      />
      {value !== null && (
        <Field label={t("form.redirectTo")} hint={t("form.redirectToHint")} error={error}>
          <Input
            name="redirectTo"
            value={value}
            onChange={(event) => onChange(event.currentTarget.value)}
            mono
            placeholder="shop.example.com"
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="none"
          />
        </Field>
      )}
    </>
  );
}

interface TextControl {
  name: string;
  value: string;
  onChange: ChangeEventHandler<HTMLInputElement | HTMLTextAreaElement>;
}

/** With an HTTPS upstream: what its certificate is checked against. It is never accepted unseen. */
export function UpstreamCertificateFields({
  serverName,
  certificates,
  serverNameError,
  certificatesError,
}: {
  serverName: TextControl;
  certificates: TextControl;
  serverNameError?: string;
  certificatesError?: string;
}) {
  const { t } = useTranslation("domains");
  return (
    <>
      <Field
        label={t("form.upstreamName")}
        hint={t("form.upstreamNameHint")}
        optional
        error={serverNameError}
      >
        <Input {...serverName} mono autoComplete="off" spellCheck={false} autoCapitalize="none" />
      </Field>
      <Field label={t("form.upstreamCa")} hint={t("form.upstreamCaHint")} optional error={certificatesError}>
        <Textarea
          {...certificates}
          mono
          rows={4}
          spellCheck={false}
          placeholder="-----BEGIN CERTIFICATE-----"
        />
      </Field>
    </>
  );
}
