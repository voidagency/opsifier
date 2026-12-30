import {
  type ActionEntry,
  type CheckedDeploySettings,
  type CheckedDeploysDocument,
  MAX_CHECKED_DATABASES,
  MAX_CHECKED_FRONTS,
  type ServiceSource,
  startCheckedDeployRequest,
} from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { errorMessage, schemaErrors, useForm } from "../../lib/forms";
import {
  Button,
  Checkbox,
  Dialog,
  ErrorState,
  Field,
  FormBanner,
  Input,
  MonoValue,
  Pictogram,
  Segmented,
  Skeleton,
} from "../../ui";
import { readImage } from "../registry/projects/reference";
import { serviceQuery } from "../services/api";
import { PanelVersions, usePanelImages } from "../services/tabs/source/panel-images";
import { checkedDeploysApi, checkedDeploysQuery } from "./api";

interface CheckForm extends Record<string, unknown> {
  tag: string;
  /** Null for the databases the service is seen to use. */
  databases: string[] | null;
  /** Null for as long as nobody changes which sites are looked at. */
  fronts: string[] | null;
}

const toForm = ({ settings, databases }: CheckedDeploysDocument): CheckForm => ({
  tag: "",
  // What is no longer in the project is let go of here, and saved so with the next deployment.
  databases: settings.databases?.filter((name) => databases.some(({ service }) => service === name)) ?? null,
  fronts: null,
});

/** The other sites that were chosen and are still there. */
const chosenSites = ({ settings, sites }: CheckedDeploysDocument): string[] =>
  settings.fronts.filter((name) => sites.some(({ service }) => service === name));

/** The other sites that are looked at as things are: some stand in for those that nobody chose. */
const sitesInUse = ({ settings, sites }: CheckedDeploysDocument): string[] =>
  sites
    .filter(({ service, used }) => used ?? settings.fronts.includes(service))
    .map(({ service }) => service);

/** A service without a page of its own needs another site that runs to say whether it is well. */
const isJudged = (data: CheckedDeploysDocument, fronts: readonly string[]): boolean =>
  data.address !== null || data.sites.some(({ service, running }) => running && fronts.includes(service));

const sameNames = (one: readonly string[] | null, other: readonly string[] | null) =>
  JSON.stringify(one === null ? null : [...one].sort()) ===
  JSON.stringify(other === null ? null : [...other].sort());

const sameSettings = (one: CheckedDeploySettings, other: CheckedDeploySettings) =>
  sameNames(one.databases, other.databases) && sameNames(one.fronts, other.fronts);

const toggled = (names: readonly string[], name: string, on: boolean) =>
  on ? [...names, name] : names.filter((one) => one !== name);

/** The tag of an image's name, for what an empty field deploys again. */
const tagOf = (image: string): string => readImage(image).tag ?? "latest";

/** The image as it would be deployed: the saved one until a tag is written, then that version of it. */
const withTag = (image: string, tag: string): string =>
  startCheckedDeployRequest.safeParse({ tag }).success ? `${readImage(image).name}:${tag}` : image;

/** An image by its name and its tag. What it may be pinned to tells nobody anything here. */
const nameOf = (image: string): string => image.replace(/@.*$/, "");

const imageOf = (source: ServiceSource | null | undefined): string | null =>
  source?.type === "image" ? source.image : null;

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="grid grid-cols-1 gap-1.5">
      <h3 className="text-sm font-medium">{title}</h3>
      {children}
    </section>
  );
}

function DatabasePart({
  databases,
  value,
  onChange,
}: {
  databases: CheckedDeploysDocument["databases"];
  value: string[] | null;
  onChange: (value: string[] | null) => void;
}) {
  const { t } = useTranslation("service-checked-deploys");
  const used = databases.filter((database) => database.used);
  const shown = value === null ? used : databases;
  const none = value === null ? "dialog.autoNone" : "dialog.chosenNone";
  const isShared = ({ copied, stopped, sharedWith }: (typeof databases)[number]) =>
    copied && !stopped && sharedWith.length > 0;
  return (
    <Part title={t("dialog.databases")}>
      {databases.length > 0 && (
        <Segmented
          label={t("dialog.databasesLabel")}
          value={value === null ? "auto" : "chosen"}
          onChange={(choice) =>
            onChange(
              choice === "auto"
                ? null
                : (value ?? used.filter(({ copied }) => copied).map(({ service }) => service)),
            )
          }
          options={[
            { value: "auto", label: t("dialog.auto") },
            { value: "chosen", label: t("dialog.chosen") },
          ]}
        />
      )}
      {shown.length === 0 ? (
        <p className="text-sm text-muted">{t(none)}</p>
      ) : (
        <ul className="grid grid-cols-1 gap-1.5">
          {shown.map((database) => {
            const { service, engine, copied, stopped, sharedWith } = database;
            const left = copied ? (stopped ? t("dialog.stopped") : undefined) : t("dialog.noCopies");
            const about = isShared(database) ? t("dialog.shared", { names: sharedWith.join(", ") }) : left;
            return (
              <li key={service}>
                {value === null ? (
                  <span className="flex flex-wrap items-center gap-x-2 text-sm">
                    <Pictogram name={engine} className="text-muted" />
                    <MonoValue value={service} />
                    {about !== undefined && <span className="text-xs text-muted">{about}</span>}
                  </span>
                ) : (
                  <Checkbox
                    label={<MonoValue value={service} />}
                    hint={about}
                    checked={value.includes(service)}
                    disabled={!value.includes(service) && (!copied || value.length >= MAX_CHECKED_DATABASES)}
                    onChange={(event) => onChange(toggled(value, service, event.currentTarget.checked))}
                  />
                )}
              </li>
            );
          })}
        </ul>
      )}
      {shown.some(isShared) && <p className="text-xs text-muted">{t("dialog.sharedHint")}</p>}
    </Part>
  );
}

/**
 * Deploys a service with a check. Says first what is looked at, what is copied, what runs, and what never
 * goes back, because nobody should learn that from a deployment that was undone.
 */
export function CheckDeployDialog({
  project,
  service,
  onClose,
  onStarted,
}: {
  project: string;
  service: string;
  onClose: () => void;
  onStarted: (action: ActionEntry) => unknown;
}) {
  const { t } = useTranslation(["service-checked-deploys", "common"]);
  const { data, isError, error, refetch } = useQuery(checkedDeploysQuery(project, service));
  const image = imageOf(useQuery(serviceQuery(project, service)).data?.source);
  const [filled, setFilled] = useState(false);
  const form = useForm<CheckForm>({
    t,
    initialValues: { tag: "", databases: null, fronts: null },
    validate: ({ tag, fronts }) => ({
      ...(tag.trim() === ""
        ? {}
        : schemaErrors<"tag">(startCheckedDeployRequest, { tag }, { tag: t("dialog.tagError") })),
      ...(data === undefined || isJudged(data, fronts ?? sitesInUse(data))
        ? {}
        : { fronts: t("dialog.sitesRequired") }),
    }),
    onSubmit: async ({ tag, databases, fronts }) => {
      if (data !== undefined) {
        // Those that only stand in are no choice, and are not saved as one.
        const settings = { databases, fronts: fronts ?? chosenSites(data) };
        if (!sameSettings(settings, data.settings)) {
          await checkedDeploysApi.save(project, service, settings);
        }
      }
      const request = tag.trim() === "" ? {} : { tag: tag.trim() };
      onStarted(await checkedDeploysApi.start(project, service, request));
      onClose();
    },
  });
  const { reset } = form;
  const panel = usePanelImages(project, image === null ? "" : withTag(image, form.values.tag.trim()));
  // An image taken with a password of its own is not one of those a project can list, and that is no fault.
  const hasVersions = panel.state === "open" || panel.state === "asking";

  // Once, when it is first known: what is read again later must not undo what was chosen since.
  useEffect(() => {
    if (data !== undefined && !filled) {
      reset(toForm(data));
      setFilled(true);
    }
  }, [data, filled, reset]);

  const reason = data?.unavailable == null ? undefined : t(`unavailable.${data.unavailable}`);

  const body = () => {
    if (data === undefined || !filled) {
      return isError ? (
        <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
      ) : (
        <Skeleton className="h-56" />
      );
    }
    if (reason !== undefined) {
      return <FormBanner tone="info">{reason}</FormBanner>;
    }
    const { databases } = form.values;
    const fronts = form.values.fronts ?? sitesInUse(data);
    const hasSite = data.address !== null;
    return (
      <div className="grid grid-cols-1 gap-5">
        {form.banner && <FormBanner>{form.banner}</FormBanner>}
        {data.takesTag ? (
          <div className="grid grid-cols-1 gap-3">
            <Field
              label={t("dialog.tag")}
              hint={
                // The name of an image can be longer than the window is wide.
                <span className="[overflow-wrap:anywhere]">
                  {t("dialog.tagHint", { image: nameOf(image ?? "") })}
                </span>
              }
              optional
              error={form.errors.tag}
            >
              <Input
                {...form.field("tag")}
                mono
                placeholder={image === null ? undefined : tagOf(image)}
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
              />
            </Field>
            {hasVersions && !panel.isSilent && (
              <PanelVersions
                panel={panel}
                isRefused={false}
                onChoose={(chosen) => form.set("tag", tagOf(chosen))}
              />
            )}
          </div>
        ) : (
          <p className="text-sm text-muted">{t("dialog.noTag")}</p>
        )}
        {hasSite && (
          <Part title={t("dialog.pages")}>
            <ul className="flex flex-wrap gap-x-3 gap-y-1 text-sm">
              {data.paths.map((path) => (
                <li key={path} className="min-w-0">
                  <MonoValue value={path} className="[overflow-wrap:anywhere]" />
                </li>
              ))}
            </ul>
            <Link
              to="/projects/$project/app/$service/tests"
              params={{ project, service }}
              onClick={onClose}
              className="justify-self-start text-sm text-muted underline underline-offset-4 hover:text-ink"
            >
              {t("dialog.choosePages")}
            </Link>
          </Part>
        )}
        {data.sites.length > 0 && (
          <Part title={t(hasSite ? "dialog.sites" : "dialog.onlySites")}>
            <p className="text-xs text-muted">
              {t(hasSite ? "dialog.sitesHint" : "dialog.onlySitesHint", { count: MAX_CHECKED_FRONTS })}
            </p>
            {form.errors.fronts && <FormBanner>{form.errors.fronts}</FormBanner>}
            <ul className="grid grid-cols-1 gap-1.5">
              {data.sites.map((site) => (
                <li key={site.service}>
                  <Checkbox
                    label={<MonoValue value={site.service} />}
                    hint={site.running ? site.address : t("dialog.siteStopped", { address: site.address })}
                    checked={fronts.includes(site.service)}
                    disabled={!fronts.includes(site.service) && fronts.length >= MAX_CHECKED_FRONTS}
                    onChange={(event) =>
                      form.set("fronts", toggled(fronts, site.service, event.currentTarget.checked))
                    }
                  />
                </li>
              ))}
            </ul>
          </Part>
        )}
        <DatabasePart
          databases={data.databases}
          value={databases}
          onChange={(value) => form.set("databases", value)}
        />
        <Part title={t("dialog.scripts")}>
          <p className="text-sm text-muted">
            {data.scripts.length === 0 ? t("dialog.scriptsNone") : data.scripts.join(" · ")}
          </p>
        </Part>
        <FormBanner tone="info" title={t("dialog.notBack")}>
          {t("dialog.notBackBody")}
        </FormBanner>
        {data.sites.length + data.databases.length > 0 && (
          <p className="text-xs text-muted">{t("dialog.remembered")}</p>
        )}
      </div>
    );
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !form.pending) {
          onClose();
        }
      }}
      title={t("dialog.title")}
      description={t("dialog.description")}
      onSubmit={form.handleSubmit}
      footer={
        <>
          <Button variant="ghost" disabled={form.pending} onClick={onClose}>
            {t("common:actions.cancel")}
          </Button>
          <Button
            type="submit"
            variant="primary"
            pending={form.pending}
            disabled={!filled}
            disabledReason={reason}
          >
            {t("dialog.submit")}
          </Button>
        </>
      }
    >
      {body()}
    </Dialog>
  );
}
