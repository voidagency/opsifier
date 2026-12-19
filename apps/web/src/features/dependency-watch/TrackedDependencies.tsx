import {
  actionEntry,
  branchExceptions,
  dependencyManagers,
  type InventoryMatch,
  inventoryMatches,
  type TrackedBranch,
  trackBranchRequest,
  trackedBranch,
  trackedBranches,
  trackedGitProviders,
} from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../../lib/api";
import { formatDateTime } from "../../lib/format";
import { errorMessage } from "../../lib/forms";
import { Button, Field, Input, Select, Skeleton, toast } from "../../ui";
import { useProjectRole } from "../auth/identity";
import { SeverityLabel } from "../services/tabs/vulnerabilities/Severity";

const card = "grid gap-3 rounded-sm border bg-raised p-4 text-sm";
const fields = "grid grid-cols-1 gap-3 sm:grid-cols-2";
const field = (form: FormData, key: string) => String(form.get(key) ?? "").trim();
const options = (values: readonly string[]) => values.map((value) => ({ value, label: value }));
const day = (n: number) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

function Inventory() {
  const { t } = useTranslation("projects");
  const [items, setItems] = useState<InventoryMatch[]>();
  const [busy, setBusy] = useState(false);
  async function find(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setItems(undefined);
    try {
      const result = await api.get("/inventory", {
        schema: inventoryMatches,
        query: {
          name: field(form, "name"),
          range: field(form, "range") || undefined,
          commit: field(form, "commit") || undefined,
        },
      });
      setItems(result.items);
    } catch (error) {
      toast.error(t("tracked.failed"), errorMessage(error, t));
    } finally {
      setBusy(false);
    }
  }
  return (
    <form onSubmit={find} className={card}>
      <strong>{t("tracked.search")}</strong>
      <div className={fields}>
        <Field label={t("tracked.package")} hint={t("tracked.packageHint")}>
          <Input mono name="name" placeholder="drupal/core" required />
        </Field>
        <Field label={t("tracked.range")} hint={t("tracked.rangeHint")}>
          <Input mono name="range" placeholder="<10.6.24" />
        </Field>
        <Field label={t("tracked.revision")} hint={t("tracked.revisionHint")}>
          <Input mono name="commit" pattern="[0-9a-f]{40}([0-9a-f]{24})?" />
        </Field>
      </div>
      <Button className="justify-self-start" type="submit" disabled={busy}>
        {t("tracked.find")}
      </Button>
      {items?.length === 0 && <p>{t("tracked.none")}</p>}
      {items?.map((row) => (
        <p className="break-words border-t pt-2" key={JSON.stringify(row)}>
          <strong>
            {row.projectName} · {row.name} {row.version}
          </strong>{" "}
          {row.stale && t("tracked.stale")}
          <br />
          <code className="break-all">
            {row.provider} · {row.repository}@{row.branch} · {row.directory} · {row.commit}
          </code>
        </p>
      ))}
    </form>
  );
}

function Branch({
  row,
  path,
  admin,
  canAudit,
  refresh,
}: {
  row: TrackedBranch;
  path: string;
  admin: boolean;
  canAudit: boolean;
  refresh: () => Promise<unknown>;
}) {
  const { t, i18n } = useTranslation("projects");
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState(false);
  const exceptions = useQuery({
    queryKey: ["tracked", row.id, "exceptions"],
    queryFn: ({ signal }) => api.get(`${path}/exceptions`, { schema: branchExceptions, signal }),
    enabled: row.findings.length > 0,
  });
  async function perform(task: () => Promise<unknown>) {
    setBusy(true);
    try {
      await task();
      await refresh();
    } catch (error) {
      toast.error(t("tracked.failed"), errorMessage(error, t));
    } finally {
      setBusy(false);
    }
  }
  async function audit() {
    let action = await api.post(`${path}/audit`, { schema: actionEntry });
    while (action.status === "running" || action.status === "queued") {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      action = await api.get(`/actions/${action.id}`, { schema: actionEntry });
    }
    if (action.status !== "succeeded") toast.error(t("tracked.failed"));
    else toast.success(t("tracked.done"));
  }
  const expired = Date.parse(row.expiresAt) <= Date.now();
  return (
    <article className={card}>
      <div className="break-words">
        <strong>
          {row.provider} · {row.repository} · {row.branch}
        </strong>{" "}
        · {t(`tracked.${row.role}`)}
        <br />
        {row.roots.map((r) => (
          <code className="mr-3" key={JSON.stringify(r)}>
            {r.manager} ({r.directory})
          </code>
        ))}
      </div>
      <div className="text-muted">
        {t(expired ? "tracked.expired" : "tracked.until")} {formatDateTime(row.expiresAt, i18n.language)}
      </div>
      {row.error && (
        <p className="text-bad" role="alert">
          {t("tracked.stale")} {row.error}
        </p>
      )}
      {row.commit && row.checkedAt ? (
        <p className="break-all">
          <code>{row.commit}</code> · {formatDateTime(row.checkedAt, i18n.language)} ·{" "}
          {t("tracked.summary", { packages: row.packageCount, findings: row.findings.length })}
        </p>
      ) : (
        <p>{t("tracked.never")}</p>
      )}
      <div className="flex flex-wrap gap-2">
        {canAudit && (
          <Button size="sm" disabled={expired || busy} onClick={() => perform(audit)}>
            {t(busy ? "tracked.busy" : "tracked.audit")}
          </Button>
        )}
        {admin && (
          <Button size="sm" disabled={busy} onClick={() => setRemoving(!removing)}>
            {t(removing ? "tracked.cancel" : "tracked.remove")}
          </Button>
        )}
      </div>
      {removing && (
        <div>
          <p>{t("tracked.warning")}</p>
          <Button variant="danger" disabled={busy} onClick={() => perform(() => api.delete(path))}>
            {t("tracked.confirm")}
          </Button>
        </div>
      )}
      {row.findings.map((p) => {
        const active = exceptions.data?.items.filter(
          (e) =>
            !e.endedAt &&
            Date.parse(e.endsAt) > Date.now() &&
            e.finding.name === p.name &&
            e.finding.version === p.version &&
            e.finding.directory === p.directory &&
            e.finding.advisory === p.advisory,
        );
        return (
          <div key={JSON.stringify(p)} className="grid gap-2 break-words border-t pt-3">
            <p>
              <SeverityLabel severity={p.severity} />{" "}
              <strong>
                {p.name} {p.version}
              </strong>{" "}
              · {p.advisory}
            </p>
            <p>
              {p.directory} · {t(`tracked.${p.kind}`)} · {t(`tracked.${p.decision}`)} {p.fix}
            </p>
            {active?.map((e) => (
              <p key={e.id}>
                {t("tracked.exception")} · {e.endsAt.slice(0, 10)} · {e.reason}{" "}
                {canAudit && (
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() =>
                      perform(async () => {
                        await api.delete(`${path}/exceptions/${e.id}`);
                        await exceptions.refetch();
                      })
                    }
                  >
                    {t("tracked.end")}
                  </Button>
                )}
              </p>
            ))}
            {canAudit && (
              <details>
                <summary className="cursor-pointer">{t("tracked.exception")}</summary>
                <form
                  className="grid gap-2 pt-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const form = event.currentTarget;
                    const data = new FormData(form);
                    void perform(async () => {
                      await api.post(`${path}/exceptions`, {
                        body: {
                          advisory: p.advisory,
                          packageName: p.name,
                          installedVersion: p.version,
                          location: p.directory,
                          kind: field(data, "kind"),
                          reason: field(data, "reason"),
                          endsAt: field(data, "endsAt"),
                        },
                        schema: branchExceptions,
                      });
                      form.reset();
                      await exceptions.refetch();
                    });
                  }}
                >
                  <Select
                    name="kind"
                    defaultValue="accepted_risk"
                    options={[
                      { label: t("tracked.risk"), value: "accepted_risk" },
                      { label: t("tracked.false"), value: "false_positive" },
                    ]}
                  />
                  <Field label={t("tracked.reason")} hint={t("tracked.reasonHint")}>
                    <Input name="reason" required maxLength={2000} />
                  </Field>
                  <Field label={t("tracked.endDate")} hint={t("tracked.endDateHint")}>
                    <Input name="endsAt" type="date" min={day(1)} max={day(364)} required />
                  </Field>
                  <Button type="submit" disabled={busy}>
                    {t("tracked.save")}
                  </Button>
                </form>
              </details>
            )}
          </div>
        );
      })}
    </article>
  );
}

export function TrackedDependencies({ project }: { project: string }) {
  const { t } = useTranslation("projects");
  const path = `/projects/${project}/tracked-branches`;
  const role = useProjectRole(project);
  const admin = role === "admin";
  const client = useQueryClient();
  const profile = () => client.invalidateQueries({ queryKey: ["projects", project, "profile"] });
  const result = useQuery({
    queryKey: ["projects", project, "tracked"],
    queryFn: ({ signal }) => api.get(path, { schema: trackedBranches, signal }),
  });
  const [busy, setBusy] = useState(false);
  const [roots, setRoots] = useState([0]);
  const [next, setNext] = useState(1);
  async function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const parsed = trackBranchRequest.safeParse({
      provider: field(data, "provider"),
      repository: field(data, "repository"),
      branch: field(data, "branch"),
      role: field(data, "role"),
      expiresAt: `${field(data, "expiresAt")}T23:59:59.000Z`,
      token: field(data, "token") || undefined,
      roots: roots.map((id) => ({
        manager: field(data, `manager${id}`),
        directory: field(data, `directory${id}`),
      })),
    });
    if (!parsed.success) {
      toast.error(t("tracked.invalid"));
      return;
    }
    setBusy(true);
    try {
      await api.post(path, { schema: trackedBranch, body: parsed.data });
      form.reset();
      setRoots([0]);
      await Promise.all([result.refetch(), profile()]);
    } catch {
      toast.error(t("tracked.invalid"));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="grid min-w-0 gap-4">
      {result.isPending ? (
        <Skeleton className="h-10" />
      ) : result.isError ? (
        <Button onClick={() => result.refetch()}>{t("tracked.retry")}</Button>
      ) : result.data.items.length === 0 ? (
        <p className="text-sm text-muted">{t("tracked.empty")}</p>
      ) : (
        result.data.items.map((row) => (
          <Branch
            key={row.id}
            row={row}
            path={`${path}/${row.id}`}
            admin={admin}
            canAudit={!!role && role !== "viewer"}
            refresh={() => Promise.all([result.refetch(), profile()])}
          />
        ))
      )}
      {admin && (
        <>
          <details className={card}>
            <summary className="cursor-pointer font-medium">{t("tracked.add")}</summary>
            <form onSubmit={add} className="mt-3 grid gap-3">
              <div className={fields}>
                <Field label={t("tracked.provider")} hint={t("tracked.providerHint")}>
                  <Select name="provider" defaultValue="github" options={options(trackedGitProviders)} />
                </Field>
                <Field label={t("tracked.repository")} hint={t("tracked.repositoryHint")}>
                  <Input name="repository" mono placeholder="owner/repo" required />
                </Field>
                <Field label={t("tracked.branch")} hint={t("tracked.branchHint")}>
                  <Input name="branch" mono required />
                </Field>
                <Field label={t("tracked.role")} hint={t("tracked.roleHint")}>
                  <Select
                    name="role"
                    defaultValue="production"
                    options={(["production", "staging", "development", "other"] as const).map((value) => ({
                      value,
                      label: t(`tracked.${value}`),
                    }))}
                  />
                </Field>
              </div>
              {roots.map((id) => (
                <div key={id} className="flex items-end gap-2">
                  <Field className="grow" label={t("tracked.manager")} hint={t("tracked.managerHint")}>
                    <Select
                      name={`manager${id}`}
                      defaultValue="composer"
                      options={options(dependencyManagers)}
                    />
                  </Field>
                  <Field className="grow" label={t("tracked.directory")} hint={t("tracked.directoryHint")}>
                    <Input defaultValue="." name={`directory${id}`} required mono />
                  </Field>
                  {id !== 0 && (
                    <Button type="button" size="sm" onClick={() => setRoots(roots.filter((r) => r !== id))}>
                      {t("tracked.remove")}
                    </Button>
                  )}
                </div>
              ))}
              {roots.length < 10 && (
                <Button
                  type="button"
                  onClick={() => {
                    setRoots([...roots, next]);
                    setNext(next + 1);
                  }}
                >
                  {t("tracked.more")}
                </Button>
              )}
              <Field label={t("tracked.token")} hint={t("tracked.tokenHint")}>
                <Input name="token" type="password" autoComplete="new-password" />
              </Field>
              <Field label={t("tracked.endDate")} hint={t("tracked.endDateHint")}>
                <Input
                  name="expiresAt"
                  type="date"
                  min={day(1)}
                  max={day(364)}
                  defaultValue={day(90)}
                  required
                />
              </Field>
              <Button variant="primary" disabled={busy} type="submit">
                {t("tracked.add")}
              </Button>
            </form>
          </details>
          <Inventory />
        </>
      )}
    </div>
  );
}
