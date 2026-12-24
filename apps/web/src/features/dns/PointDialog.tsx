import { type DnsNameDetail, dnsRecordName, dnsTarget, MAIN_NODE } from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { errorMessage, useForm } from "../../lib/forms";
import { Button, Dialog, Field, FormBanner, Input, Select, Skeleton } from "../../ui";
import { useServerName } from "../nodes/servers";
import { dnsApi, dnsNameQuery } from "./api";
import { LeadsTo } from "./DnsLead";
import { delayOf } from "./delay";

/** Not the name of a node: those have no space. */
const OTHER = "another address";
const SHOWN_FOLLOWERS = 8;

export interface PointDialogProps {
  /** The name to send somewhere, or null to have one typed first. */
  name: string | null;
  onClose: () => void;
  /** Given the Action that does it. */
  onStarted: (actionId: string) => void;
}

/** The servers that can take the name: the panel's own, which passes visitors on, or the one with the site. */
const serversFor = ({ name, services, servers }: DnsNameDetail) =>
  servers.filter(
    ({ node }) =>
      node === MAIN_NODE || name.startsWith("*.") || services.some((service) => service.node === node),
  );

function Outcome({ looked, target }: { looked: DnsNameDetail; target: string }) {
  const { t, i18n } = useTranslation("dns");
  const { followers } = looked;
  const more = followers.length - SHOWN_FOLLOWERS;
  return (
    <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-sm">
      <dt className="text-muted">{t("dialog.now")}</dt>
      <dd className="m-0">
        <LeadsTo name={looked} />
      </dd>
      <dt className="text-muted">{t("dialog.then")}</dt>
      <dd className="m-0 font-mono break-all">{target === "" ? "–" : target}</dd>
      <dt className="text-muted">{t("dialog.when")}</dt>
      <dd className="m-0">{t("dialog.delay", { delay: delayOf(looked.keptFor, i18n.language) })}</dd>
      {followers.length > 0 && (
        <>
          <dt className="text-muted">{t("dialog.followers")}</dt>
          <dd className="m-0">
            <span className="font-mono break-words">{followers.slice(0, SHOWN_FOLLOWERS).join(", ")}</span>
            {more > 0 && ` ${t("dialog.more", { count: more })}`}
          </dd>
        </>
      )}
    </dl>
  );
}

/** Sends a name to a server of the panel, or to an address outside it, once it is seen where it leads. */
export function PointDialog({ name, onClose, onStarted }: PointDialogProps) {
  const { t } = useTranslation(["dns", "common"]);
  const nameOf = useServerName();
  const [asked, setAsked] = useState(name);
  const { data: looked, error } = useQuery({ ...dnsNameQuery(asked ?? ""), enabled: asked !== null });
  const addressOf = (server: string) => looked?.servers.find(({ node }) => node === server)?.address ?? "";

  const form = useForm({
    t,
    initialValues: { name: "", server: MAIN_NODE as string, address: "" },
    validate: (values): Partial<Record<"name" | "address", string>> => {
      if (asked === null) {
        return dnsRecordName.safeParse(values.name).success ? {} : { name: t("errors.name") };
      }
      return values.server !== OTHER || dnsTarget.safeParse({ address: values.address.trim() }).success
        ? {}
        : { address: t("errors.address") };
    },
    onSubmit: async (values) => {
      if (asked === null) {
        setAsked(dnsRecordName.parse(values.name));
        return;
      }
      const { id } = await dnsApi.point(asked, {
        to: values.server === OTHER ? { address: values.address.trim() } : { node: values.server },
        ...(looked === undefined ? {} : { seen: looked.seen }),
      });
      onStarted(id);
      onClose();
    },
  });

  const { server, address } = form.values;
  const target = server === OTHER ? address.trim() : addressOf(server);
  const isThere = looked?.state === "here" && looked.leadsTo.length === 1 && looked.leadsTo[0] === target;
  const body = () => {
    if (asked === null) {
      return (
        <Field label={t("fields.record")} hint={t("fields.recordHint")} error={form.errors.name}>
          <Input
            {...form.field("name")}
            mono
            autoFocus
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            placeholder="shop.example.com"
          />
        </Field>
      );
    }
    if (looked === undefined) {
      return error === null ? (
        <Skeleton className="h-28" />
      ) : (
        <FormBanner>{errorMessage(error, t)}</FormBanner>
      );
    }
    return (
      <>
        {looked.locked !== null && (
          <FormBanner tone="warning">{t(`locked.${looked.locked}`, { zone: looked.zone })}</FormBanner>
        )}
        <Field label={t("fields.target")} hint={t("fields.targetHint")}>
          <Select
            value={server}
            onValueChange={(value) => form.set("server", value)}
            options={[
              ...serversFor(looked).map(({ node, address: ip }) => ({
                value: node,
                label: `${nameOf(node)} · ${ip}`,
              })),
              { value: OTHER, label: t("fields.other") },
            ]}
          />
        </Field>
        {server === OTHER && (
          <Field label={t("fields.address")} hint={t("fields.addressHint")} error={form.errors.address}>
            <Input
              {...form.field("address")}
              mono
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder="203.0.113.10"
            />
          </Field>
        )}
        <Outcome looked={looked} target={target} />
        {server !== OTHER && !looked.answered && looked.followers.length === 0 && (
          <FormBanner tone="warning">{t("dialog.notAnswered")}</FormBanner>
        )}
        {isThere && <FormBanner tone="info">{t("dialog.already")}</FormBanner>}
      </>
    );
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !form.pending && onClose()}
      size="md"
      title={asked === null ? t("dialog.titleAny") : t("dialog.title", { name: asked })}
      description={t("dialog.description")}
      onSubmit={form.handleSubmit}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={form.pending}>
            {t("common:actions.cancel")}
          </Button>
          <Button
            type="submit"
            variant="primary"
            pending={form.pending}
            disabled={asked !== null && (looked === undefined || looked.locked !== null)}
          >
            {t(asked === null ? "dialog.look" : isThere ? "dialog.again" : "dialog.confirm")}
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        {form.banner && <FormBanner>{form.banner}</FormBanner>}
        {body()}
      </div>
    </Dialog>
  );
}
