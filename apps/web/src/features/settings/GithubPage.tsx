import { type GithubStatus, saveGithubTokenRequest } from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { api } from "../../lib/api";
import { formatDateTime } from "../../lib/format";
import { errorMessage, useForm } from "../../lib/forms";
import { Button, Field, FormBanner, PasswordInput, Skeleton, toast } from "../../ui";
import { githubStatusQuery } from "../services/tabs/source/api";
import { GithubOauthSection } from "./GithubOauthSection";

const TOKEN_PAGE = "https://github.com/settings/tokens/new?scopes=repo,admin:repo_hook&description=Opsifier";
/** The panel tells of a token this long before its end. */
const SOON_MS = 14 * 24 * 60 * 60_000;

/** Whose account the panel uses, and until when: GitHub ends most tokens on the day chosen when they were made. */
function Connected({ status: { login, method, expiresAt, refused } }: { status: GithubStatus }) {
  const { t, i18n } = useTranslation("github");
  const connected = t(method === "oauth" ? "connectedOauth" : "connected", { login });
  const remedy = t(method === "oauth" ? "connectAgain" : "replaceIt");
  if (refused) {
    return <FormBanner title={t("refused", { login })}>{remedy}</FormBanner>;
  }
  if (expiresAt === null) {
    return <FormBanner tone="success">{connected}</FormBanner>;
  }
  const left = Date.parse(expiresAt) - Date.now();
  const date = formatDateTime(expiresAt, i18n.language);
  return left <= 0 ? (
    <FormBanner title={t("ended", { login, date })}>{remedy}</FormBanner>
  ) : left <= SOON_MS ? (
    <FormBanner tone="warning" title={connected}>
      {t("ends", { date })} {remedy}
    </FormBanner>
  ) : (
    <FormBanner tone="success" title={connected}>
      {t("ends", { date })}
    </FormBanner>
  );
}

/** The token that opens private repositories and adds webhooks. It is checked before being stored. */
export function GithubPage() {
  const { t } = useTranslation(["github", "common"]);
  const queryClient = useQueryClient();
  const { data: status, isPending, isError, error, refetch } = useQuery(githubStatusQuery);

  const form = useForm({
    t,
    initialValues: { token: "" },
    validate: ({ token }) =>
      saveGithubTokenRequest.safeParse({ token }).success ? {} : { token: t("errors.tokenRequired") },
    onSubmit: async ({ token }) => {
      await api.put("/settings/github", { body: { token } });
      await queryClient.invalidateQueries({ queryKey: ["github"] });
      form.reset({ token: "" });
      toast.success(t("saved"));
    },
  });

  const remove = async () => {
    try {
      await api.delete("/settings/github");
      await queryClient.invalidateQueries({ queryKey: ["github"] });
      toast.success(t("removed"));
    } catch (failure) {
      form.setBanner(errorMessage(failure, t));
    }
  };

  return (
    <>
      <section className="grid gap-x-10 gap-y-4 px-4 py-6 md:px-6 lg:grid-cols-[minmax(0,260px)_minmax(0,520px)] lg:px-8">
        <div>
          <h2 className="text-md font-medium">{t("title")}</h2>
          <p className="mt-1 text-sm text-muted">{t("description")}</p>
        </div>
        {isPending ? (
          <Skeleton className="h-32" />
        ) : isError ? (
          <div className="grid justify-items-start gap-3">
            <FormBanner>{errorMessage(error, t)}</FormBanner>
            <Button onClick={() => refetch()}>{t("common:actions.retry")}</Button>
          </div>
        ) : (
          <form onSubmit={form.handleSubmit} noValidate className="grid max-w-[650px] gap-4">
            {form.banner && <FormBanner>{form.banner}</FormBanner>}
            {status.configured && <Connected status={status} />}
            <Field
              label={t("token")}
              hint={
                <>
                  {t("tokenHint")}{" "}
                  <a
                    href={TOKEN_PAGE}
                    target="_blank"
                    rel="noreferrer noopener"
                    className="underline underline-offset-2"
                  >
                    {t("create")}
                  </a>
                </>
              }
              error={form.errors.token}
            >
              <PasswordInput
                {...form.field("token")}
                autoComplete="off"
                placeholder={status.configured ? t("placeholder") : undefined}
              />
            </Field>
            <div className="flex gap-2">
              <Button type="submit" variant="primary" pending={form.pending}>
                {t("save")}
              </Button>
              {status.configured && <Button onClick={remove}>{t("remove")}</Button>}
            </div>
          </form>
        )}
      </section>
      {status !== undefined && <GithubOauthSection status={status} />}
    </>
  );
}
