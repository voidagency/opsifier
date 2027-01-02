import {
  MAX_TEST_PATHS,
  type ReadyCheck,
  readyCheckName,
  readyChecks,
  type ServiceTests,
  type StartReadyRunRequest,
  startReadyRunRequest,
} from "@opsifier/contract";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { schemaErrors, useForm } from "../../../../lib/forms";
import {
  Button,
  Dialog,
  Field,
  FormBanner,
  Input,
  PasswordInput,
  Select,
  Switch,
  Textarea,
} from "../../../../ui";
import { useReadyLanguage } from "./ReadyResults";
import { linesOf } from "./TestSettings";

/** Which policy the site is looked at with: its own, the one it only reports on, or another one. */
const HELD_TO = ["own", "reported", "other"] as const;

interface ReadyForm extends Record<string, unknown> {
  paths: string;
  allow: string;
  accept: string;
  refuse: string;
  path: string;
  page: string;
  user: string;
  password: string;
  secret: string;
  shows: string;
  refusal: string;
  userField: string;
  passwordField: string;
  codeField: string;
  submitField: string;
  heldTo: (typeof HELD_TO)[number];
  policy: string;
  keepUnaccepted: boolean;
}

type Name = keyof ReadyForm & string;

/** The parts of the page that somebody can name, when the panel doesn't find them by itself. */
const PARTS = ["userField", "passwordField", "codeField", "submitField"] as const;
const MAX_PART = 200;

/** What is left empty is not sent: the panel then finds it by itself. */
const given = <K extends string>(values: Record<K, string>): Partial<Record<K, string>> =>
  Object.fromEntries(
    Object.entries<string>(values).flatMap(([name, value]) => (value.trim() === "" ? [] : [[name, value]])),
  ) as Partial<Record<K, string>>;

function requestOf(check: ReadyCheck, form: ReadyForm): StartReadyRunRequest {
  const paths = linesOf(form.paths);
  switch (check) {
    case "first-visit": {
      const allow = linesOf(form.allow);
      return {
        kind: check,
        paths,
        ...given({ accept: form.accept, refuse: form.refuse }),
        ...(allow.length === 0 ? {} : { allow }),
      };
    }
    case "sign-in": {
      const fields = given({
        user: form.userField,
        password: form.passwordField,
        code: form.codeField,
        submit: form.submitField,
      });
      return {
        kind: check,
        path: form.path,
        page: form.page,
        user: form.user,
        password: form.password,
        ...given({ secret: form.secret, shows: form.shows, refusal: form.refusal }),
        ...(Object.keys(fields).length === 0 ? {} : { fields }),
      };
    }
    case "content-policy":
      return {
        kind: check,
        paths,
        // One written on several lines, as in a server's configuration, is one policy all the same.
        ...(form.heldTo === "other" ? { policy: linesOf(form.policy).join(" ") } : {}),
        ...(form.heldTo === "reported" ? { enforce: true } : {}),
        ...(form.keepUnaccepted ? { keepUnaccepted: true } : given({ accept: form.accept })),
      };
  }
}

/** What most sites don't need. It opens by itself on what has to be corrected in it. */
function More({ label, wrong, children }: { label: string; wrong: boolean; children: ReactNode }) {
  return (
    <details open={wrong ? true : undefined}>
      <summary className="cursor-pointer text-sm font-medium">{label}</summary>
      <div className="mt-3 grid gap-4">{children}</div>
    </details>
  );
}

function ReadyFormFields({
  tests,
  onRun,
  onCancel,
}: {
  tests: ServiceTests;
  onRun: (request: StartReadyRunRequest) => Promise<void>;
  onCancel: () => void;
}) {
  const { t } = useTranslation(["service-tests", "common"]);
  const language = useReadyLanguage();
  const [check, setCheck] = useState<ReadyCheck>(readyChecks[0]);
  const form = useForm<ReadyForm>({
    t,
    initialValues: {
      paths: tests.settings.paths.join("\n"),
      allow: "",
      accept: "",
      refuse: "",
      path: "",
      page: "",
      user: "",
      password: "",
      secret: "",
      shows: "",
      refusal: "",
      userField: "",
      passwordField: "",
      codeField: "",
      submitField: "",
      heldTo: "own",
      policy: "",
      keepUnaccepted: false,
    },
    validate: (values) => {
      const pageError = t("ready.pageError");
      const required = t("ready.required");
      const tooLong = t("ready.tooLong");
      const { fields, ...errors } = schemaErrors<Name | "fields">(
        startReadyRunRequest,
        requestOf(check, values),
        {
          paths: t("settings.pathsError", { count: MAX_TEST_PATHS }),
          path: pageError,
          page: pageError,
          user: values.user.trim() === "" ? required : tooLong,
          password: values.password === "" ? required : tooLong,
          secret: t("ready.secretError"),
          policy: values.policy.trim() === "" ? required : tooLong,
          allow: t("ready.allowError"),
          accept: tooLong,
          refuse: tooLong,
          shows: tooLong,
          refusal: tooLong,
        },
      );
      const long = PARTS.filter((name) => fields !== undefined && values[name].trim().length > MAX_PART);
      return { ...errors, ...Object.fromEntries(long.map((name) => [name, tooLong])) };
    },
    onSubmit: (values) => onRun(requestOf(check, values)),
  });
  const isWrong = (...names: Name[]) => names.some((name) => form.errors[name] !== undefined);
  const text = (name: Name) => ({ ...form.field(name), autoComplete: "off", spellCheck: false });

  const pages = (
    <Field
      label={t("settings.paths")}
      hint={t("settings.pathsHint", { count: MAX_TEST_PATHS })}
      error={form.errors.paths}
    >
      <Textarea {...form.field("paths")} mono rows={3} spellCheck={false} autoCapitalize="off" />
    </Field>
  );
  const accept = (
    <Field label={t("ready.accept")} hint={t("ready.buttonHint")} optional error={form.errors.accept}>
      <Input {...text("accept")} />
    </Field>
  );

  return (
    <form onSubmit={form.handleSubmit} noValidate className="grid gap-4">
      {form.banner && <FormBanner>{form.banner}</FormBanner>}
      <Field label={t("ready.check")} hint={t(`ready.about.${check}`)}>
        <Select
          value={check}
          onValueChange={(next) => setCheck(next as ReadyCheck)}
          options={readyChecks.map((value) => ({ value, label: readyCheckName(value, language) }))}
        />
      </Field>

      {check === "first-visit" && (
        <>
          {pages}
          <Field label={t("ready.allow")} hint={t("ready.allowHint")} optional error={form.errors.allow}>
            <Textarea {...form.field("allow")} rows={2} spellCheck={false} />
          </Field>
          <More label={t("ready.buttons")} wrong={isWrong("accept", "refuse")}>
            {accept}
            <Field label={t("ready.refuse")} hint={t("ready.buttonHint")} optional error={form.errors.refuse}>
              <Input {...text("refuse")} />
            </Field>
          </More>
        </>
      )}

      {check === "sign-in" && (
        <>
          <Field label={t("ready.path")} hint={t("ready.pathHint")} error={form.errors.path}>
            <Input {...text("path")} mono placeholder="/login" />
          </Field>
          <Field label={t("ready.page")} hint={t("ready.pageHint")} error={form.errors.page}>
            <Input {...text("page")} mono placeholder="/account" />
          </Field>
          <Field label={t("ready.user")} hint={t("ready.userHint")} error={form.errors.user}>
            <Input {...text("user")} />
          </Field>
          <Field label={t("ready.password")} hint={t("ready.passwordHint")} error={form.errors.password}>
            <PasswordInput {...form.field("password")} autoComplete="new-password" />
          </Field>
          <Field label={t("ready.secret")} hint={t("ready.secretHint")} optional error={form.errors.secret}>
            <PasswordInput {...form.field("secret")} autoComplete="new-password" />
          </Field>
          <More label={t("ready.details")} wrong={isWrong("shows", "refusal", ...PARTS)}>
            <Field label={t("ready.shows")} hint={t("ready.showsHint")} optional error={form.errors.shows}>
              <Input {...text("shows")} />
            </Field>
            <Field
              label={t("ready.refusal")}
              hint={t("ready.refusalHint")}
              optional
              error={form.errors.refusal}
            >
              <Input {...text("refusal")} />
            </Field>
            {PARTS.map((name) => (
              <Field
                key={name}
                label={t(`ready.${name}`)}
                hint={t("ready.fieldHint")}
                optional
                error={form.errors[name]}
              >
                <Input {...text(name)} mono />
              </Field>
            ))}
          </More>
        </>
      )}

      {check === "content-policy" && (
        <>
          {pages}
          <Field label={t("ready.heldTo")} hint={t(`ready.heldToHint.${form.values.heldTo}`)}>
            <Select
              value={form.values.heldTo}
              onValueChange={(next) => form.set("heldTo", next as ReadyForm["heldTo"])}
              options={HELD_TO.map((value) => ({ value, label: t(`ready.heldToOf.${value}`) }))}
            />
          </Field>
          {form.values.heldTo === "other" && (
            <Field label={t("ready.policy")} hint={t("ready.policyHint")} error={form.errors.policy}>
              <Textarea
                {...form.field("policy")}
                mono
                rows={5}
                spellCheck={false}
                placeholder="default-src 'self'; script-src 'self'"
              />
            </Field>
          )}
          <Switch
            label={t("ready.keepUnaccepted")}
            hint={t("ready.keepUnacceptedHint")}
            checked={form.values.keepUnaccepted}
            onCheckedChange={(checked) => form.set("keepUnaccepted", checked)}
          />
          {!form.values.keepUnaccepted && (
            <More label={t("ready.buttons")} wrong={isWrong("accept")}>
              {accept}
            </More>
          )}
        </>
      )}

      <div className="flex flex-wrap justify-end gap-2">
        <Button onClick={onCancel}>{t("common:actions.cancel")}</Button>
        <Button type="submit" variant="primary" pending={form.pending}>
          {t("ready.run")}
        </Button>
      </div>
    </form>
  );
}

/** Starts one of the checks that are ready to use: nothing to write, only which one and on which pages. */
export function ReadyCheckButton({
  tests,
  disabledReason,
  onRun,
}: {
  tests: ServiceTests;
  disabledReason: string | undefined;
  onRun: (request: StartReadyRunRequest) => Promise<void>;
}) {
  const { t } = useTranslation("service-tests");
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button disabledReason={disabledReason} onClick={() => setOpen(true)}>
        {t("runReady")}
      </Button>
      <Dialog
        open={open}
        onOpenChange={setOpen}
        size="sm"
        title={t("ready.title")}
        description={t("ready.description")}
      >
        {/* Mounted with the dialog: a password that was typed goes away with it. */}
        <ReadyFormFields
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
