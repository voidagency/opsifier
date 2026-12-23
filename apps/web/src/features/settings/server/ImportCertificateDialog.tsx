import {
  type CertificateCheck,
  type ImportCertificateRequest,
  MAX_CERTIFICATE_CHARS,
  MAX_CERTIFICATE_KEY_CHARS,
} from "@opsifier/contract";
import { useQueryClient } from "@tanstack/react-query";
import { FileInput } from "lucide-react";
import { type ComponentProps, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatBytes, formatDateTime, NO_VALUE } from "../../../lib/format";
import { errorMessage, useForm } from "../../../lib/forms";
import { Button, Dialog, Field, FormBanner, Textarea, toast } from "../../../ui";
import { keyOn } from "../../nodes/chosen";
import { useServerName, useServers } from "../../nodes/servers";
import { checkCertificate, importCertificate } from "./api";

const MAX_CHARS = { certificate: MAX_CERTIFICATE_CHARS, key: MAX_CERTIFICATE_KEY_CHARS } as const;

interface PemFieldProps extends Pick<ComponentProps<"textarea">, "placeholder" | "rows"> {
  name: keyof ImportCertificateRequest;
  value: string;
  error: string | undefined;
  onText: (text: string) => void;
}

/** A text to paste, or to take from its file, which the browser reads by itself. */
function PemField({ name, error, onText, ...control }: PemFieldProps) {
  const { t } = useTranslation("settings-certificates");
  const input = useRef<HTMLInputElement>(null);
  const [fileProblem, setFileProblem] = useState<string | null>(null);

  const fill = (text: string) => {
    setFileProblem(null);
    onText(text);
  };

  const read = async (files: readonly File[]) => {
    if (files.reduce((total, { size }) => total + size, 0) > MAX_CHARS[name]) {
      setFileProblem(t("import.tooLong", { limit: formatBytes(MAX_CHARS[name]) }));
      return;
    }
    try {
      fill((await Promise.all(files.map((file) => file.text()))).join("\n"));
    } catch {
      setFileProblem(t("import.fileUnreadable"));
    }
  };

  return (
    <Field label={t(`import.${name}`)} hint={t(`import.${name}Hint`)} error={fileProblem ?? error}>
      <Textarea
        {...control}
        name={name}
        onChange={(event) => fill(event.currentTarget.value)}
        mono
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
      />
      <input
        ref={input}
        type="file"
        // An authority often hands over the certificate and those that lead to it in two files.
        multiple={name === "certificate"}
        className="sr-only"
        tabIndex={-1}
        aria-label={t(`import.${name}File`)}
        onChange={(event) => {
          const files = [...(event.currentTarget.files ?? [])];
          event.currentTarget.value = "";
          if (files.length > 0) {
            void read(files);
          }
        }}
      />
      <Button
        size="sm"
        className="justify-self-start"
        icon={<FileInput aria-hidden="true" className="size-3.5" />}
        onClick={() => input.current?.click()}
      >
        {t(`import.${name}File`)}
      </Button>
    </Field>
  );
}

const bringIntoView = (element: HTMLElement | null) => element?.scrollIntoView({ block: "nearest" });

/** What was read in the two texts, and what importing them would do. */
function Found({ found }: { found: CertificateCheck }) {
  const { t, i18n } = useTranslation("settings-certificates");
  const date = (at: string | null) => (at === null ? NO_VALUE : formatDateTime(at, i18n.language));
  const namesOf = ({ domain, sans }: { domain: string; sans: string[] }) => [domain, ...sans].join(", ");
  const from = date(found.notBefore);

  const changes = [
    ...found.replaces.map((one) => ({
      id: one.id,
      text: t("import.replaces", { names: namesOf(one), date: date(one.notAfter) }),
    })),
    ...found.takesOver.map((one) => ({
      id: one.id,
      text: [
        t("import.takesOver", { names: namesOf(one) }),
        ...(one.left.length === 0 ? [] : [t("import.left", { names: one.left.join(", ") })]),
      ].join(" "),
    })),
  ];

  return (
    <section ref={bringIntoView} className="grid scroll-my-4 gap-3 border-t pt-4 text-sm">
      <h3 className="eyebrow">{t("import.found")}</h3>
      <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1">
        <dt className="text-muted">{t("import.names")}</dt>
        <dd className="m-0 break-words font-mono">{found.names.join(", ")}</dd>
        <dt className="text-muted">{t("import.issuer")}</dt>
        <dd className="m-0 break-words">{found.issuer ?? t("unknownIssuer")}</dd>
        <dt className="text-muted">{t("import.starts")}</dt>
        <dd className="m-0">{from}</dd>
        <dt className="text-muted">{t("import.ends")}</dt>
        <dd className="m-0">{date(found.notAfter)}</dd>
      </dl>
      {found.warnings.map((warning) => (
        <FormBanner key={warning} tone="warning" title={t(`import.warnings.${warning}.title`)}>
          {t(`import.warnings.${warning}.hint`, { date: from })}
        </FormBanner>
      ))}
      {found.overlaps.map((one) => (
        <FormBanner key={one.id} tone="warning" title={t("import.overlaps.title")}>
          {t("import.overlaps.hint", { names: namesOf(one), common: one.common.join(", ") })}
        </FormBanner>
      ))}
      {changes.length > 0 && (
        <ul className="grid gap-2">
          {changes.map(({ id, text }) => (
            <li key={id} className="break-words">
              {text}
            </li>
          ))}
        </ul>
      )}
      {found.restartsProxy ? (
        <FormBanner tone="warning" title={t("import.restart")}>
          {t("import.restartHint")}
        </FormBanner>
      ) : (
        <p className="text-muted">{t("import.noRestart")}</p>
      )}
    </section>
  );
}

/**
 * Brings a certificate and its key to the proxy of a server. What they are, and what changes with them,
 * is shown before anything can be imported. Neither outlives the dialog.
 */
export function ImportCertificateDialog({ node, onClose }: { node: string | null; onClose: () => void }) {
  const { t } = useTranslation(["settings-certificates", "common"]);
  const queryClient = useQueryClient();
  const severalServers = useServers().length > 0;
  const server = useServerName()(node);
  const [checked, setChecked] = useState<{ values: object; found: CertificateCheck } | null>(null);
  const [importing, setImporting] = useState(false);

  const problemOf = (text: string, max: number): string | undefined =>
    text.trim() === ""
      ? t("import.required")
      : text.length > max
        ? t("import.tooLong", { limit: formatBytes(max) })
        : undefined;

  const form = useForm({
    t,
    initialValues: { certificate: "", key: "" },
    validate: ({ certificate, key }) => ({
      certificate: problemOf(certificate, MAX_CHARS.certificate),
      key: problemOf(key, MAX_CHARS.key),
    }),
    onSubmit: async (values) => setChecked({ values, found: await checkCertificate(node, values) }),
  });
  const { values, errors } = form;
  // What was read says nothing of a text that changed since.
  const found = checked?.values === values ? checked.found : null;
  const pending = form.pending || importing;

  const submit = async () => {
    setImporting(true);
    form.setBanner(null);
    try {
      const { restart } = await importCertificate(node, values);
      void queryClient.invalidateQueries({ queryKey: keyOn(node, ["certificates"]) });
      void queryClient.invalidateQueries({ queryKey: ["domains"] });
      toast.success(t(restart === null ? "import.done" : "import.doneRestarting"));
      onClose();
    } catch (error) {
      form.setBanner(errorMessage(error, t));
      setImporting(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !importing && onClose()}
      title={t("import.title")}
      description={t("import.description")}
      onSubmit={form.handleSubmit}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={importing}>
            {t("common:actions.cancel")}
          </Button>
          <Button type="submit" pending={form.pending} disabled={importing}>
            {t("import.check")}
          </Button>
          <Button
            variant="primary"
            pending={importing}
            disabledReason={found === null ? t("import.checkFirst") : undefined}
            onClick={() => void submit()}
          >
            {t("import.submit")}
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        {form.banner && <FormBanner>{form.banner}</FormBanner>}
        {severalServers && <p className="text-sm text-muted">{t("import.server", { server })}</p>}
        <fieldset disabled={pending} className="m-0 grid min-w-0 gap-4 border-0 p-0">
          <PemField
            name="certificate"
            value={values.certificate}
            error={errors.certificate}
            onText={(text) => form.set("certificate", text)}
            rows={7}
            placeholder="-----BEGIN CERTIFICATE-----"
          />
          <PemField
            name="key"
            value={values.key}
            error={errors.key}
            onText={(text) => form.set("key", text)}
            rows={5}
            placeholder="-----BEGIN PRIVATE KEY-----"
          />
        </fieldset>
        <div aria-live="polite">{found !== null && <Found found={found} />}</div>
      </div>
    </Dialog>
  );
}
