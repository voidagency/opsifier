import type { ServiceTests, StartSuiteRunRequest, SuiteAddress } from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { errorMessage, useForm } from "../../../../lib/forms";
import {
  Button,
  Dialog,
  ErrorState,
  Field,
  FormBanner,
  Input,
  Select,
  Skeleton,
  Switch,
} from "../../../../ui";
import { suitesQuery } from "./api";

interface SuiteForm extends Record<string, unknown> {
  folder: string;
  address: SuiteAddress;
  grep: string;
  trace: boolean;
}

function SuiteFormFields({
  folders,
  tests,
  onRun,
  onCancel,
}: {
  folders: readonly string[];
  tests: ServiceTests;
  onRun: (request: StartSuiteRunRequest) => Promise<void>;
  onCancel: () => void;
}) {
  const { t } = useTranslation(["service-tests", "common"]);
  const preferred = tests.settings.suiteFolder;
  const form = useForm<SuiteForm>({
    t,
    initialValues: {
      folder: preferred !== null && folders.includes(preferred) ? preferred : (folders[0] ?? "."),
      address: "internal",
      grep: "",
      trace: false,
    },
    onSubmit: ({ folder, address, grep, trace }) =>
      onRun({
        kind: "suite",
        folder,
        address,
        trace,
        ...(grep.trim() === "" ? {} : { grep: grep.trim() }),
      }),
  });
  return (
    <form onSubmit={form.handleSubmit} noValidate className="grid gap-4">
      {form.banner && <FormBanner>{form.banner}</FormBanner>}
      <Field label={t("suite.folder")} hint={t("suite.folderHint")} error={form.errors.folder}>
        <Select
          value={form.values.folder}
          onValueChange={(folder) => form.set("folder", folder)}
          options={folders.map((folder) => ({
            value: folder,
            label: folder === "." ? t("facts.workspace") : <span className="font-mono">{folder}</span>,
          }))}
        />
      </Field>
      <Field
        label={t("suite.address")}
        hint={t(`suite.addressHint.${form.values.address}`)}
        error={form.errors.address}
      >
        <Select
          value={form.values.address}
          onValueChange={(address) => form.set("address", address as SuiteAddress)}
          options={[
            { value: "internal", label: t("suite.addresses.internal") },
            {
              value: "public",
              label: t("suite.addresses.public"),
              disabled: tests.pagesUnavailable !== null,
            },
          ]}
        />
      </Field>
      <Field label={t("suite.grep")} hint={t("suite.grepHint")} optional error={form.errors.grep}>
        <Input {...form.field("grep")} autoComplete="off" spellCheck={false} />
      </Field>
      <Switch
        label={t("suite.trace")}
        hint={t("suite.traceHint")}
        checked={form.values.trace}
        onCheckedChange={(trace) => form.set("trace", trace)}
      />
      <div className="flex flex-wrap justify-end gap-2">
        <Button onClick={onCancel}>{t("common:actions.cancel")}</Button>
        <Button type="submit" variant="primary" pending={form.pending}>
          {t("suite.run")}
        </Button>
      </div>
    </form>
  );
}

function SuiteChoice(props: {
  project: string;
  service: string;
  tests: ServiceTests;
  onRun: (request: StartSuiteRunRequest) => Promise<void>;
  onCancel: () => void;
}) {
  const { t } = useTranslation(["service-tests", "common"]);
  const { project, service, tests, onRun, onCancel } = props;
  const { data, isPending, isError, error, refetch } = useQuery(suitesQuery(project, service));
  if (isPending) {
    return <Skeleton className="h-40" />;
  }
  if (isError) {
    return <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />;
  }
  if (data.suites.length === 0) {
    return (
      <FormBanner tone="info" title={t("suite.none.title")}>
        {t("suite.none.description")}
      </FormBanner>
    );
  }
  const folders = [...new Set(data.suites.map(({ folder }) => folder))];
  return <SuiteFormFields folders={folders} tests={tests} onRun={onRun} onCancel={onCancel} />;
}

/** Runs a Playwright suite of the box's workspace: which one, against which address, and which tests. */
export function RunSuiteButton({
  project,
  service,
  tests,
  variant,
  disabledReason,
  onRun,
}: {
  project: string;
  service: string;
  tests: ServiceTests;
  variant: "primary" | "secondary";
  disabledReason: string | undefined;
  onRun: (request: StartSuiteRunRequest) => Promise<void>;
}) {
  const { t } = useTranslation("service-tests");
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant={variant} disabledReason={disabledReason} onClick={() => setOpen(true)}>
        {t("runSuite")}
      </Button>
      <Dialog
        open={open}
        onOpenChange={setOpen}
        size="sm"
        title={t("suite.title")}
        description={t("suite.description")}
      >
        {/* Mounted with the dialog, so that the workspace is read when it is asked for. */}
        <SuiteChoice
          project={project}
          service={service}
          tests={tests}
          onCancel={() => setOpen(false)}
          onRun={async (request) => {
            await onRun(request);
            setOpen(false);
          }}
        />
      </Dialog>
    </>
  );
}
