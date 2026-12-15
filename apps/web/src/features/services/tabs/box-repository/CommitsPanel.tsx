import { type BoxRepositoryLink, type BoxWorkingCopy, pushBoxRepositoryRequest } from "@opsifier/contract";
import { Upload } from "lucide-react";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatDateTime, formatRelativeTime } from "../../../../lib/format";
import { schemaErrors, useForm } from "../../../../lib/forms";
import { Button, Field, FormBanner } from "../../../../ui";
import { Combobox } from "../source/Combobox";
import { boxRepositoryApi } from "./api";
import { FailureBanner, type Operations, useOperation, whyNotExchange } from "./operations";

export interface CommitsPanelProps {
  copy: BoxWorkingCopy;
  link: BoxRepositoryLink;
  operations: Operations;
  /** Why nothing can be asked for now, whatever it is. */
  busyReason: string | undefined;
}

/** The branch of the repository the commits go to. It can be another than the one they were made on. */
function PushForm({
  copy,
  branch,
  head,
  link,
  operations,
  busyReason,
}: CommitsPanelProps & { branch: string; head: string }) {
  const { t } = useTranslation("service-box-repository");
  const { project, service, openLog } = operations;
  const { perform, failure } = useOperation(operations);
  const reason = whyNotExchange(copy, link, true);
  const there = copy.branches.filter(({ remote }) => remote).map(({ name }) => name);

  const form = useForm({
    t,
    initialValues: { to: branch },
    validate: ({ to }) =>
      schemaErrors<"to">(
        pushBoxRepositoryRequest.pick({ to: true }),
        { to },
        { to: t(to.trim() === "" ? "branchRequired" : "branchInvalid") },
      ),
    onSubmit: async ({ to }) => {
      const target = to.trim();
      await perform(() => boxRepositoryApi.push(project, service, { to: target, commit: head }), {
        title: t("push.done", { branch: target }),
      });
    },
  });
  const target = form.values.to.trim();
  // The repository would refuse: it never loses a commit to one that is pushed from here.
  const behind = target === copy.follows && copy.behind > 0;
  const hint = () => {
    if (!there.includes(target)) {
      return t("push.branchNew");
    }
    return t(behind ? "push.branchAhead" : "push.branchThere");
  };
  const missing = reason ?? (behind ? "behind" : null);

  return (
    <form onSubmit={form.handleSubmit} noValidate className="grid max-w-[530px] gap-4">
      <FailureBanner title={t("push.failed")} failure={failure} onLog={openLog} />
      {behind && <FormBanner tone="warning">{t("push.behind", { count: copy.behind })}</FormBanner>}
      <Field label={t("push.branch")} hint={hint()} error={form.errors.to}>
        <Combobox
          name="to"
          value={form.values.to}
          onValueChange={(value) => form.set("to", value)}
          options={there}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
        />
      </Field>
      <div>
        <Button
          type="submit"
          variant="primary"
          icon={<Upload aria-hidden="true" className="size-4" />}
          pending={form.pending}
          disabledReason={
            form.pending
              ? undefined
              : (busyReason ?? (missing === null ? undefined : t(`reasons.${missing}`)))
          }
        >
          {t("push.submit")}
        </Button>
      </div>
    </form>
  );
}

/** The commits the repository doesn't have yet, and where to send them. */
export function CommitsPanel({ copy, link, operations, busyReason }: CommitsPanelProps) {
  const { t, i18n } = useTranslation("service-box-repository");
  const [elsewhere, setElsewhere] = useState(false);
  const titleId = useId();
  const { branch, head, commits, commitsOmitted } = copy;
  const waiting = commits.length + commitsOmitted;
  // Without one of its name on the repository, the branch itself is what's left to send.
  const sendable = waiting > 0 || copy.ahead > 0 || copy.follows === null;
  // The rest of what its branch there lacks, as after a merge: another branch of the repository has it.
  const onAnother = copy.follows === null ? 0 : Math.max(0, copy.ahead - waiting);

  if (head === null) {
    return null;
  }
  const summary = [
    waiting > 0 ? t("push.count", { count: waiting }) : null,
    onAnother > 0 ? t("push.onAnother", { count: onAnother }) : null,
  ].filter((part) => part !== null);

  return (
    <section aria-labelledby={titleId} className="grid gap-4">
      <div className="grid gap-1 border-b pb-3">
        <h3 id={titleId} className="font-medium">
          {t("push.title")}
        </h3>
        <p className="text-sm text-muted tabular-nums">
          {summary.length > 0
            ? summary.join(" ")
            : t(copy.follows === null ? "push.branchOnly" : "push.none")}
        </p>
      </div>

      {commits.length > 0 && (
        <ol aria-labelledby={titleId} className="-mt-2">
          {commits.map(({ sha, subject, author, committedAt }) => (
            <li key={sha} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 border-b py-2 text-sm">
              <code className="font-mono text-xs text-muted">{sha.slice(0, 7)}</code>
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{subject}</span>
              <span className="text-xs text-muted max-sm:basis-full">
                {author}
                {" · "}
                <span title={formatDateTime(committedAt, i18n.language)}>
                  {formatRelativeTime(committedAt, i18n.language)}
                </span>
              </span>
            </li>
          ))}
        </ol>
      )}
      {commitsOmitted > 0 && (
        <p className="text-sm text-muted">{t("push.omitted", { count: commitsOmitted })}</p>
      )}

      {branch !== null &&
        (sendable || elsewhere ? (
          <PushForm
            copy={copy}
            branch={branch}
            head={head}
            link={link}
            operations={operations}
            busyReason={busyReason}
          />
        ) : (
          <div>
            <Button size="sm" variant="ghost" className="-ml-2.5" onClick={() => setElsewhere(true)}>
              {t("push.elsewhere")}
            </Button>
          </div>
        ))}
    </section>
  );
}
