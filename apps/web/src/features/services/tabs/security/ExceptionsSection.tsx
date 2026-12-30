import {
  type BasicAuthException,
  type BasicAuthExceptionKind,
  basicAuthExceptionKinds,
  createBasicAuthExceptionRequest,
  type DomainEntry,
  exemptionRisk,
  exemptMethods,
} from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { errorMessage, schemaErrors, useForm } from "../../../../lib/forms";
import {
  Button,
  ConfirmDialog,
  ErrorState,
  Field,
  FormBanner,
  Input,
  Lamp,
  MonoValue,
  SectionIntro,
  Segmented,
  Select,
  Skeleton,
  Tooltip,
  toast,
} from "../../../../ui";
import { useCurrentUser } from "../../../auth/session";
import { purposeQuery } from "../../../server-purpose/api";
import { domainsQuery } from "../../api";
import { useServiceNode } from "../../detail";
import { basicAuthApi, basicAuthExceptionsQuery } from "./api";

interface Values extends Record<string, unknown> {
  kind: BasicAuthExceptionKind;
  value: string;
  /** The path a method is let through on. */
  path: string;
}

/** A method is picked from a short list, so the form starts on the one a sent form uses. */
const startingValue = (kind: BasicAuthExceptionKind): string => (kind === "method" ? "POST" : "");
const INITIAL: Values = { kind: "method", value: startingValue("method"), path: "" };

/** What an exception lets through, as the list shows it: a method with its path, such as `POST /webform/*`. */
const exceptionText = (exception: BasicAuthException): string | null =>
  exception.kind === "domain"
    ? exception.domain
    : exception.path === undefined
      ? exception.value
      : `${exception.value} ${exception.path}`;

function ExceptionRow({ exception, onRemove }: { exception: BasicAuthException; onRemove: () => void }) {
  const { t } = useTranslation("service-security");
  const shown = exceptionText(exception);
  return (
    <li className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 border-b py-2 last:border-b-0">
      <Lamp state="degraded" size="sm" still label={t("exceptions.warning")} />
      <span className="flex min-w-0 items-center gap-2">
        {shown === null ? (
          <span className="text-sm text-muted">{t("exceptions.domainGone")}</span>
        ) : (
          <MonoValue value={shown} truncate className="text-sm" />
        )}
        <span className="shrink-0 text-xs text-muted">{t(`exceptions.kinds.${exception.kind}`)}</span>
      </span>
      <Tooltip content={t("exceptions.remove")}>
        <Button size="icon" variant="ghost" aria-label={t("exceptions.remove")} onClick={onRemove}>
          <Trash2 aria-hidden="true" className="size-4" />
        </Button>
      </Tooltip>
    </li>
  );
}

function ExceptionForm({
  project,
  service,
  domains,
  onSaved,
}: {
  project: string;
  service: string;
  /** The service's domains no exception names yet. */
  domains: readonly DomainEntry[];
  onSaved: () => Promise<unknown>;
}) {
  const { t } = useTranslation(["service-security", "server-purpose", "common"]);
  const form = useForm({
    t,
    initialValues: INITIAL,
    validate: (values) =>
      schemaErrors<"value" | "path">(createBasicAuthExceptionRequest, values, {
        value: t(`errors.${values.kind}`),
        path: t("errors.methodPath"),
      }),
    onSubmit: async (values) => {
      await basicAuthApi.addException(project, service, createBasicAuthExceptionRequest.parse(values));
      await onSaved();
      form.reset(INITIAL);
      toast.success(t("exceptions.added"));
    },
  });
  const kind = form.values.kind;
  const risk = kind === "domain" ? null : exemptionRisk({ ...form.values, kind });

  const valueControl = () => {
    if (kind === "method") {
      return (
        <Select
          value={form.values.value}
          onValueChange={(value) => form.set("value", value)}
          options={exemptMethods.map((method) => ({ value: method, label: method }))}
        />
      );
    }
    if (kind === "domain") {
      return (
        <Select
          value={form.values.value === "" ? undefined : form.values.value}
          onValueChange={(value) => form.set("value", value)}
          placeholder={domains.length === 0 ? t("exceptions.noDomains") : t("exceptions.domainPlaceholder")}
          disabled={domains.length === 0}
          options={domains.map((domain) => ({ value: domain.id, label: domain.url }))}
        />
      );
    }
    return <Input {...form.field("value")} mono autoComplete="off" spellCheck={false} />;
  };

  return (
    <form onSubmit={form.handleSubmit} noValidate className="grid gap-3">
      {form.banner && <FormBanner>{form.banner}</FormBanner>}
      <Field label={t("exceptions.kind")} hint={t("exceptions.kindHint")}>
        <Segmented
          label={t("exceptions.kind")}
          value={kind}
          onChange={(next) => {
            form.set("kind", next);
            form.set("value", startingValue(next));
          }}
          options={basicAuthExceptionKinds.map((option) => ({
            value: option,
            label: t(`exceptions.kinds.${option}`),
          }))}
        />
      </Field>
      <Field
        label={t(`exceptions.kinds.${kind}`)}
        hint={t(`exceptions.hints.${kind}`)}
        error={form.errors.value}
      >
        {valueControl()}
      </Field>
      {kind === "method" && (
        <Field
          label={t("exceptions.methodPath")}
          hint={t("exceptions.methodPathHint")}
          error={form.errors.path}
        >
          <Input
            {...form.field("path")}
            mono
            autoComplete="off"
            spellCheck={false}
            placeholder="/webform/*"
          />
        </Field>
      )}
      {risk !== null && <FormBanner tone="warning">{t(`server-purpose:allowlist.risks.${risk}`)}</FormBanner>}
      <div>
        <Button type="submit" pending={form.pending} icon={<Plus aria-hidden="true" className="size-4" />}>
          {t("exceptions.add")}
        </Button>
      </div>
    </form>
  );
}

/**
 * The requests that reach the service without its basic auth. Shown once the service has users, or
 * while it keeps exceptions from when it had some.
 */
export function ExceptionsSection({
  project,
  service,
  hasUsers,
  className,
  onChanged,
}: {
  project: string;
  service: string;
  hasUsers: boolean;
  className: string;
  onChanged: () => Promise<unknown>;
}) {
  const { t } = useTranslation(["service-security", "common"]);
  const { data, isPending, isError, error, refetch } = useQuery(basicAuthExceptionsQuery(project, service));
  const domains = useQuery(domainsQuery(project, service));
  const purpose = useQuery(purposeQuery(useServiceNode(project, service)));
  const admin = useCurrentUser()?.role === "admin";
  const [removing, setRemoving] = useState<BasicAuthException | null>(null);

  const body = () => {
    if (isPending) {
      return <Skeleton className="h-6" />;
    }
    if (isError) {
      return <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />;
    }
    const named = new Set(data.exceptions.filter(({ kind }) => kind === "domain").map(({ value }) => value));
    return (
      <div className="grid gap-4">
        {!hasUsers && <FormBanner tone="warning">{t("exceptions.idle")}</FormBanner>}
        {data.exceptions.length === 0 ? (
          <p className="text-sm text-muted">{t("exceptions.empty")}</p>
        ) : (
          <ul className="border-y">
            {data.exceptions.map((exception) => (
              <ExceptionRow
                key={exception.id}
                exception={exception}
                onRemove={() => setRemoving(exception)}
              />
            ))}
          </ul>
        )}
        {purpose.data?.protection === true && (
          <p className="text-xs text-muted">
            {t("exceptions.gateNote")}{" "}
            {admin && (
              <Link to="/settings/server/purpose" className="underline underline-offset-2 hover:text-ink">
                {t("exceptions.gateLink")}
              </Link>
            )}
          </p>
        )}
        <ExceptionForm
          project={project}
          service={service}
          domains={(domains.data?.domains ?? []).filter((domain) => !named.has(domain.id))}
          onSaved={onChanged}
        />
      </div>
    );
  };

  const shownValue = (exception: BasicAuthException | null) =>
    exception === null ? undefined : (exceptionText(exception) ?? t("exceptions.domainGone"));

  return (
    <section className={className}>
      <SectionIntro
        pictogram="webhook"
        title={t("exceptions.title")}
        description={t("exceptions.description")}
      />
      {body()}
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => !open && setRemoving(null)}
        title={t("exceptions.removeTitle")}
        description={t("exceptions.removeDescription", { value: shownValue(removing) })}
        confirmLabel={t("exceptions.removeConfirm")}
        tone="primary"
        onConfirm={async () => {
          if (removing !== null) {
            await basicAuthApi.removeException(project, service, removing.id);
            await onChanged();
            toast.success(t("exceptions.removed"));
          }
        }}
      />
    </section>
  );
}
