import { type OutsideProgram, type OutsideSite, outsideProgramSetup } from "@opsifier/contract";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatDateTime } from "../../lib/format";
import { errorMessage } from "../../lib/forms";
import {
  Button,
  buttonClass,
  ConfirmDialog,
  CopyButton,
  Dialog,
  FormBanner,
  Lamp,
  SectionIntro,
  toast,
} from "../../ui";
import { refreshOutsideSites } from "../outside-sites/api";
import { outsideDeliveriesApi } from "./api";
import { standingLamps, useAskingReason } from "./states";
import { useAsked } from "./useAsked";

/** A command to type on the server of the site, whole, with a button that copies it alone. */
function Command({ value }: { value: string }) {
  const { t } = useTranslation("outside-deliveries");
  return (
    <div className="flex items-start gap-1 rounded-sm bg-wash py-1.5 pr-1.5 pl-3">
      <code className="min-w-0 flex-1 py-1 font-mono text-xs wrap-anywhere select-all">{value}</code>
      <CopyButton value={value} label={t("setup.copy", { what: value })} />
    </div>
  );
}

/** What only its maker ever sees of a key, and whether it took the place of another. */
interface MadeKey {
  file: string;
  replaces: boolean;
}

/**
 * Shows a key file, once. With it, the two commands that wait for it: copied from the page afterwards, they would
 * take its place in the clipboard, and it can't be shown again.
 */
function KeyDialog({
  name,
  made: { file, replaces },
  commands,
  onClose,
}: {
  name: string;
  made: MadeKey;
  commands: readonly string[];
  onClose: () => void;
}) {
  const { t } = useTranslation("outside-deliveries");
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={t("key.title", { name })}
      footer={
        <Button variant="primary" onClick={onClose}>
          {t("key.done")}
        </Button>
      }
    >
      <div className="grid grid-cols-1 gap-4">
        <FormBanner tone="warning" title={t("key.once")}>
          {replaces && t("key.former")}
        </FormBanner>
        <div className="grid grid-cols-1 gap-1.5">
          <p className="text-sm">{t("key.commands")}</p>
          {commands.map((command) => (
            <Command key={command} value={command} />
          ))}
        </div>
        <div className="grid grid-cols-1 gap-1.5">
          <p className="text-sm">{t("key.file")}</p>
          <div className="flex items-start gap-1 rounded-sm bg-wash py-1.5 pr-1.5 pl-3">
            <pre className="min-w-0 flex-1 py-1 font-mono text-xs whitespace-pre-wrap wrap-anywhere select-all">
              {file}
            </pre>
            <CopyButton value={file} label={t("key.copy")} />
          </div>
        </div>
      </div>
    </Dialog>
  );
}

/** Makes the key of a program. What it is stays in here, and is gone once its dialog is closed. */
function Key({
  site: { id, name },
  current,
  commands,
  disabledReason,
}: {
  site: OutsideSite;
  current: OutsideProgram["key"];
  commands: readonly string[];
  disabledReason: string | undefined;
}) {
  const { t, i18n } = useTranslation(["outside-deliveries", "common"]);
  const queryClient = useQueryClient();
  const [asking, setAsking] = useState(false);
  const [made, setMade] = useState<MadeKey | null>(null);
  const make = async () => {
    const { text } = await outsideDeliveriesApi.makeKey(id);
    setAsking(false);
    setMade({ file: text, replaces: current !== null });
    void refreshOutsideSites(queryClient);
  };
  const makeFirst = () => make().catch((failure) => toast.error(name, errorMessage(failure, t)));
  return (
    <>
      <p className="text-xs text-muted">
        {current === null
          ? t("setup.keyHint")
          : t("setup.keyMade", {
              when: formatDateTime(current.madeAt, i18n.language),
              who: current.madeBy,
            })}
      </p>
      <div>
        <Button
          size="sm"
          disabledReason={disabledReason}
          onClick={current === null ? makeFirst : () => setAsking(true)}
        >
          {t(current === null ? "key.make" : "key.again")}
        </Button>
      </div>
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title={t("key.againTitle")}
        description={t("key.againHint")}
        confirmLabel={t("key.again")}
        onConfirm={make}
      />
      {made !== null && (
        <KeyDialog name={name} made={made} commands={commands} onClose={() => setMade(null)} />
      )}
    </>
  );
}

/** How a program gets to the server of its site, step by step, and whether it is there yet. */
export function Setup({
  site,
  program,
  disabledReason,
}: {
  site: OutsideSite;
  program: OutsideProgram;
  disabledReason: string | undefined;
}) {
  const { t } = useTranslation("outside-deliveries");
  const { askVersion } = useAsked(site);
  const askingReason = useAskingReason()(site, program.state);
  const { folder, key, fetch, read, put, cron } = outsideProgramSetup(program);
  const { standing, delivers } = program.state;
  const hint =
    standing === "ready"
      ? t(delivers ? "setup.ready" : "setup.readyToCount")
      : // Still on its way there. Otherwise something is wrong with it.
        standingLamps[standing] === "stopped"
        ? t("setup.waiting")
        : t(`standing.${standing}.todo`);
  const steps: ReadonlyArray<{ title: string; hint?: string; body: ReactNode }> = [
    {
      title: t("setup.key"),
      body: (
        <Key site={site} current={program.key} commands={[folder, key]} disabledReason={disabledReason} />
      ),
    },
    {
      title: t("setup.fetch"),
      hint: t("setup.fetchHint"),
      body: [folder, key, fetch].map((command) => <Command key={command} value={command} />),
    },
    {
      title: t("setup.read"),
      hint: t("setup.readHint"),
      body: [read, put].map((command) => <Command key={command} value={command} />),
    },
    { title: t("setup.cron"), hint: t("setup.cronHint"), body: <Command value={cron} /> },
  ];
  return (
    <section className="grid grid-cols-1 gap-4" aria-label={t("setup.title")}>
      <SectionIntro pictogram="console" title={t("setup.title")} />
      <p className="text-sm text-muted">{t("setup.about")}</p>
      {standing === "other_program" && (
        <FormBanner tone="warning" title={t("setup.other")}>
          {t("setup.otherHint")}
        </FormBanner>
      )}
      <ol className="grid grid-cols-1 gap-5">
        {steps.map(({ title, hint, body }, index) => (
          <li key={title} className="grid grid-cols-[1.25rem_minmax(0,1fr)] gap-x-2 text-sm">
            <span aria-hidden="true" className="font-mono text-muted">
              {index + 1}
            </span>
            <div className="grid min-w-0 gap-1.5">
              <p className="font-medium">{title}</p>
              {hint !== undefined && <p className="text-xs text-muted">{hint}</p>}
              {body}
            </div>
          </li>
        ))}
      </ol>
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 border-t pt-4">
        <div className="grid min-w-0 flex-1 basis-72 justify-items-start gap-1">
          <Lamp state={standingLamps[standing]} label={t(`standing.${standing}.state`)} showLabel />
          <p className="text-xs text-muted">{hint}</p>
        </div>
        {delivers ? (
          <Button disabledReason={askingReason} onClick={askVersion}>
            {t("ask.label")}
          </Button>
        ) : (
          <Link
            to="/settings/outside-sites/$site"
            params={{ site: site.id }}
            className={buttonClass("secondary")}
          >
            {t("setup.toSite")}
          </Link>
        )}
      </div>
    </section>
  );
}
