import { useQuery } from "@tanstack/react-query";
import { useSearch } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { isApiError } from "../../lib/api";
import { cn } from "../../lib/cn";
import { formatRelativeTime } from "../../lib/format";
import { errorMessage, useForm } from "../../lib/forms";
import { Button, buttonClass, ErrorState, Field, FormBanner, Input, PasswordInput, Skeleton } from "../../ui";
import { AuthLayout } from "./AuthLayout";
import { APP_RETURN_URL, returnToApp } from "./app-return";
import { authApi, useCurrentUser } from "./session";

type Outcome = "waiting" | "approved" | "denied";

/**
 * Where a person approves `opsifier login --web`, or the Opsifier app signing in the same way.
 * Approving hands the command line a session of this account for a day, the app one for 30 days, so
 * the page says what asks, from where, and wants the code or the password again. Once answered, the
 * app gets the person back.
 */
export function CliLoginPage() {
  const { t, i18n } = useTranslation(["auth", "common"]);
  const { code = "" } = useSearch({ strict: false }) as { code?: string };
  const user = useCurrentUser();
  const withCode = user?.twoFactorEnabled ?? false;
  const [outcome, setOutcome] = useState<Outcome>("waiting");
  const [denying, setDenying] = useState(false);
  const request = useQuery({
    queryKey: ["auth", "cli-login", code] as const,
    queryFn: () => authApi.cliLoginRequest(code),
    enabled: code !== "" && outcome === "waiting",
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const app = request.data?.kind === "mobile";
  /** The app's own wording where it differs from the command line's. */
  const text = (key: string, options: Record<string, string> = {}) =>
    t(`cliLogin.${app ? `app${key[0]?.toUpperCase()}${key.slice(1)}` : key}`, options);

  useEffect(() => {
    if (app && outcome !== "waiting") {
      returnToApp();
    }
  }, [app, outcome]);

  const form = useForm({
    t,
    initialValues: { secret: "" },
    validate: (values) => (values.secret.trim() === "" ? { secret: t("cliLogin.required") } : {}),
    onSubmit: async (values) => {
      await authApi.approveCliLogin(
        code,
        withCode ? { code: values.secret.trim() } : { currentPassword: values.secret },
      );
      setOutcome("approved");
    },
  });

  const deny = async () => {
    setDenying(true);
    try {
      await authApi.denyCliLogin(code);
      setOutcome("denied");
    } finally {
      setDenying(false);
    }
  };

  if (outcome !== "waiting") {
    const done = outcome === "approved";
    return (
      <AuthLayout
        title={done ? text("approvedTitle") : t("cliLogin.deniedTitle")}
        description={done ? text("approvedDescription") : text("deniedDescription")}
      >
        {app ? (
          // In case the browser did not follow the address on its own: a tap always does.
          <a href={APP_RETURN_URL} className={cn(buttonClass("primary", "lg"), "w-full")}>
            {t("cliLogin.backToApp")}
          </a>
        ) : null}
      </AuthLayout>
    );
  }
  if (code === "") {
    return (
      <AuthLayout title={t("cliLogin.missingTitle")} description={t("cliLogin.missingDescription")}>
        {null}
      </AuthLayout>
    );
  }
  if (request.isPending) {
    return (
      <AuthLayout title={t("cliLogin.title")} description={null}>
        <Skeleton className="h-40" />
      </AuthLayout>
    );
  }
  if (request.isError) {
    if (isApiError(request.error) && request.error.status === 404) {
      return (
        <AuthLayout title={t("cliLogin.goneTitle")} description={t("cliLogin.goneDescription")}>
          {null}
        </AuthLayout>
      );
    }
    return (
      <AuthLayout title={t("cliLogin.title")} description={null}>
        <ErrorState message={errorMessage(request.error, t)} onRetry={() => request.refetch()} />
      </AuthLayout>
    );
  }

  const asked = request.data;
  const warning = asked.sameAddress
    ? null
    : asked.address === null
      ? text("unknownAddress")
      : text("otherAddress", { address: asked.address });
  return (
    <AuthLayout title={text("title")} description={text("description", { client: asked.client })}>
      <form onSubmit={form.handleSubmit} noValidate className="grid gap-4">
        {form.banner && <FormBanner>{form.banner}</FormBanner>}
        <div className="grid gap-1">
          <p className="text-sm text-muted">{text("codeLabel")}</p>
          <p className="font-mono text-2xl tracking-widest">{asked.userCode}</p>
          <p className="text-xs text-muted">
            {t("cliLogin.requested", { when: formatRelativeTime(asked.requestedAt, i18n.language) })}
          </p>
        </div>
        {warning && <FormBanner>{warning}</FormBanner>}
        <Field
          label={withCode ? t("twoFactor.code") : t("fields.password")}
          hint={withCode ? t("cliLogin.confirmWithCode") : t("cliLogin.confirmWithPassword")}
          error={form.errors.secret}
        >
          {withCode ? (
            <Input
              {...form.field("secret")}
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              autoFocus
            />
          ) : (
            <PasswordInput {...form.field("secret")} autoComplete="current-password" autoFocus />
          )}
        </Field>
        <Button type="submit" variant="primary" size="lg" pending={form.pending} className="w-full">
          {text("approve")}
        </Button>
        <Button
          type="button"
          variant="ghost"
          className="w-full"
          pending={denying}
          onClick={() => void deny()}
        >
          {t("cliLogin.deny")}
        </Button>
      </form>
    </AuthLayout>
  );
}
