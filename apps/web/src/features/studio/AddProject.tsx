import {
  type AddStudioProjectRequest,
  addStudioProjectRequest,
  gitHostLabel,
  offeredBranch,
  type StudioLook,
  type StudioPlace,
  type StudioPlaceFound,
  type StudioServerFound,
} from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { type FieldErrors, useForm } from "../../lib/forms";
import { Button, Dialog, Field, FormBanner, Input, Select, Skeleton, Textarea, toast } from "../../ui";
import { studioApi, studioAppName, studioKey, studioSettingsQuery } from "./api";
import { readSetup, SetupFields, type SetupValues, setupValues } from "./SetupFields";
import { readSite, SiteFields, type SiteValues, siteValues } from "./SiteFields";

/**
 * Adds a project from its Git repository. With an agent server for each project, the panel looks at the
 * repository first: whoever adds it then sees what its preview will run and which branch its changes go
 * to, before anything is made. On the shared agent server there is nothing to choose.
 */
export function AddProjectDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation(["studio", "common"]);
  const settings = useQuery(studioSettingsQuery);
  const [address, setAddress] = useState({ repository: "", branch: "" });
  const [found, setFound] = useState<StudioLook | null>(null);

  if (settings.isPending) {
    return (
      <Dialog open onOpenChange={(open) => !open && onClose()} title={t("add.title")}>
        <Skeleton className="h-32" />
      </Dialog>
    );
  }
  const own = settings.data?.agentPerProject === true;
  return found === null ? (
    <AddressStep
      own={own}
      address={address}
      onClose={onClose}
      onFound={(given, look) => {
        setAddress(given);
        setFound(look);
      }}
    />
  ) : (
    <ProjectStep
      repository={address.repository}
      found={found}
      onBack={() => setFound(null)}
      onClose={onClose}
    />
  );
}

/** Tells what was added, and opens it. */
function useAdded(onClose: () => void) {
  const { t } = useTranslation("studio");
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  return async (body: AddStudioProjectRequest) => {
    const added = await studioApi.addProject(body);
    await queryClient.invalidateQueries({ queryKey: studioKey });
    const name = studioAppName(added);
    toast.success(
      added.site === null
        ? t("add.done", { name })
        : t("add.doneSite", { name, site: `${added.site.project}/${added.site.service}` }),
    );
    onClose();
    await navigate({
      to: "/studio/$project/$service",
      params: { project: added.project, service: added.service },
      search: {},
    });
  };
}

function AddressStep({
  own,
  address,
  onClose,
  onFound,
}: {
  own: boolean;
  address: { repository: string; branch: string };
  onClose: () => void;
  onFound: (address: { repository: string; branch: string }, look: StudioLook) => void;
}) {
  const { t } = useTranslation(["studio", "common"]);
  const add = useAdded(onClose);
  const form = useForm({
    t,
    initialValues: address,
    validate: (values) => ({
      ...(values.repository.trim() === "" ? { repository: t("add.repositoryRequired") } : {}),
    }),
    onSubmit: async (values) => {
      const branch = values.branch.trim();
      const request = {
        repository: values.repository.trim(),
        ...(branch === "" ? {} : { branch }),
      };
      if (own) {
        onFound({ repository: request.repository, branch }, await studioApi.lookAtRepository(request));
      } else {
        await add(request);
      }
    },
  });

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !form.pending && onClose()}
      size="sm"
      title={t("add.title")}
      description={t(own ? "add.description" : "add.descriptionShared")}
      onSubmit={form.handleSubmit}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={form.pending}>
            {t("common:actions.cancel")}
          </Button>
          <Button type="submit" variant="primary" pending={form.pending}>
            {t(own ? "add.look" : "add.submit")}
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        {form.banner && <FormBanner>{form.banner}</FormBanner>}
        <Field
          label={t("add.repository")}
          hint={t(own ? "add.repositoryHint" : "add.repositoryHintShared")}
          error={form.errors.repository}
        >
          <Input
            {...form.field("repository")}
            mono
            placeholder={own ? "https://git.example.com/team/site" : "https://github.com/owner/name"}
            autoComplete="off"
            spellCheck={false}
          />
        </Field>
        <Field
          label={t("add.branch")}
          hint={t(own ? "add.branchHint" : "add.branchHintShared")}
          error={form.errors.branch}
          optional
        >
          <Input {...form.field("branch")} mono placeholder="main" autoComplete="off" spellCheck={false} />
        </Field>
        {form.pending && (
          <p role="status" className="text-sm text-muted">
            {t(own ? "add.looking" : "add.working")}
          </p>
        )}
      </div>
    </Dialog>
  );
}

function Choice({
  name,
  checked,
  onChange,
  title,
  children,
}: {
  name: string;
  checked: boolean;
  onChange: () => void;
  title: ReactNode;
  children: ReactNode;
}) {
  return (
    <label className="flex cursor-pointer items-start gap-2.5 rounded-sm px-2 py-1.5 hover:bg-wash">
      <input
        type="radio"
        name={name}
        className="mt-[3px] size-3.5 shrink-0 accent-accent"
        checked={checked}
        onChange={onChange}
      />
      <span className="grid min-w-0 gap-0.5">
        <span className="text-sm font-medium">{title}</span>
        <span className="wrap-anywhere text-xs text-muted">{children}</span>
      </span>
    </label>
  );
}

/** The same rules as the API's for what is typed here. */
const asked = addStudioProjectRequest.shape;

/** What is chosen among the servers found: one of them by its place in the list, or a command of one's own. */
type Chosen = number | "other";

/**
 * Where the project's preview runs: in an Opsifier project of its own, in place of a service of a copied
 * project, or on a site of such a copy, which keeps its own image.
 */
type Where = "own" | "inPlaceOf" | "site";

type ProjectValues = SetupValues &
  SiteValues &
  Record<"name" | "pushTo" | "env" | "inPlaceOf" | "site", string>;

/** The Studio's own way for Vite at the repository's root, which asks for no setting. */
const isStudios = (server: StudioServerFound | undefined): boolean => server?.setup === null;

const placeName = ({ project, service }: StudioPlace): string => `${project}/${service}`;

/** The services a project can work in, in the copies people made with « Duplicate ». */
function PlaceField({
  places,
  value,
  onChange,
  error,
  hint,
}: {
  places: readonly StudioPlaceFound[];
  value: string;
  onChange: (place: string) => void;
  error: string | undefined;
  hint: string;
}) {
  const { t } = useTranslation("studio");
  const chosen = places.find((place) => placeName(place) === value);
  return (
    <Field
      className="mb-1 ml-8"
      label={t("add.place")}
      hint={chosen?.stopped ? t("add.placeStopped", { place: value }) : hint}
      error={error}
    >
      <Select
        value={value}
        onValueChange={onChange}
        placeholder={t("add.placeChoose")}
        options={places.map((place) => ({ value: placeName(place), label: placeName(place) }))}
      />
    </Field>
  );
}

function ProjectStep({
  repository,
  found,
  onBack,
  onClose,
}: {
  repository: string;
  found: StudioLook;
  onBack: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation(["studio", "common"]);
  const add = useAdded(onClose);
  const { servers, places } = found;
  // Without a server to run, what a copy is for is to show the site the repository is a part of.
  const [where, setWhere] = useState<Where>(servers.length === 0 && places.length > 0 ? "site" : "own");
  const [chosen, setChosen] = useState<Chosen>(servers.length === 0 ? "other" : 0);
  const server = chosen === "other" ? undefined : servers[chosen];
  // What the panel found is rarely to change: it is said in one line until someone asks.
  const [adjusting, setAdjusting] = useState(false);
  const [direct, setDirect] = useState(offeredBranch(found, servers[0]) === null);
  const host = gitHostLabel(found.repository.host);
  const onlyPlace = places.length === 1 && places[0] !== undefined ? placeName(places[0]) : "";

  const form = useForm<ProjectValues>({
    t,
    initialValues: {
      ...setupValues(servers[0]?.setup ?? null),
      ...siteValues(null),
      inPlaceOf: onlyPlace,
      site: onlyPlace,
      name: found.name,
      pushTo: `studio/${found.name}`,
      env: "",
    },
    validate: (values) => {
      const errors: FieldErrors<keyof ProjectValues> = {
        ...(where === "site"
          ? readSite(values, t).errors
          : isStudios(server)
            ? {}
            : readSetup(values, t).errors),
      };
      if (where !== "own" && values[where] === "") {
        errors[where] = t("add.placeRequired");
      }
      if (!asked.name.unwrap().safeParse(values.name).success) {
        errors.name = t("add.nameInvalid");
      }
      if (!direct && !asked.pushTo.safeParse(values.pushTo).success) {
        errors.pushTo = t("add.ownBranchInvalid");
      }
      return errors;
    },
    onSubmit: (values) => {
      const place = where === "own" ? undefined : places.find((one) => placeName(one) === values[where]);
      const target = place === undefined ? null : { project: place.project, service: place.service };
      const { site } = where === "site" ? readSite(values, t) : { site: null };
      return add({
        repository,
        branch: found.branch,
        name: values.name.trim(),
        pushTo: direct ? null : values.pushTo.trim(),
        ...(where === "site"
          ? {}
          : { setup: isStudios(server) ? null : readSetup(values, t).setup, env: values.env }),
        ...(where === "inPlaceOf" ? { inPlaceOf: target } : {}),
        ...(target === null || site === null ? {} : { site: { ...target, ...site } }),
      });
    },
  });
  /** The rest of the copy a site is in, which people may see it through. */
  const besideSite = places.filter(
    ({ project, service }) =>
      form.values.site.startsWith(`${project}/`) && placeName({ project, service }) !== form.values.site,
  );

  const choose = (next: Chosen) => {
    setChosen(next);
    for (const [name, value] of Object.entries(
      setupValues(next === "other" ? null : (servers[next]?.setup ?? null)),
    )) {
      form.set(name as keyof SetupValues, value);
    }
  };
  // The branch goes by the project's name until someone gives it another.
  const rename = (name: string) => {
    if (form.values.pushTo === `studio/${form.values.name.trim()}`) {
      form.set("pushTo", `studio/${name.trim()}`);
    }
    form.set("name", name);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !form.pending && onClose()}
      title={t("add.titleOf", { name: found.repository.label })}
      description={t("add.foundOn", { branch: found.branch, host })}
      onSubmit={form.handleSubmit}
      footer={
        <>
          <Button
            variant="ghost"
            className="mr-auto"
            icon={<ArrowLeft aria-hidden="true" className="size-4" />}
            onClick={onBack}
            disabled={form.pending}
          >
            {t("add.back")}
          </Button>
          <Button variant="ghost" onClick={onClose} disabled={form.pending}>
            {t("common:actions.cancel")}
          </Button>
          <Button type="submit" variant="primary" pending={form.pending}>
            {t("add.submit")}
          </Button>
        </>
      }
    >
      <div className="grid gap-5">
        {form.banner && <FormBanner>{form.banner}</FormBanner>}
        {places.length === 0 ? (
          <p className="text-sm text-muted">{t("add.noPlace")}</p>
        ) : (
          <fieldset className="relative m-0 grid gap-1 border-0 p-0">
            <legend className="mb-1 text-sm font-medium">{t("add.where")}</legend>
            <Choice
              name="where"
              checked={where === "own"}
              onChange={() => setWhere("own")}
              title={t("add.whereOwn")}
            >
              {t("add.whereOwnHint")}
            </Choice>
            <Choice
              name="where"
              checked={where === "inPlaceOf"}
              onChange={() => setWhere("inPlaceOf")}
              title={t("add.whereInPlace")}
            >
              {t("add.whereInPlaceHint")}
            </Choice>
            {where === "inPlaceOf" && (
              <PlaceField
                places={places}
                value={form.values.inPlaceOf}
                onChange={(place) => form.set("inPlaceOf", place)}
                error={form.errors.inPlaceOf}
                hint={t("add.placeInPlaceHint")}
              />
            )}
            <Choice
              name="where"
              checked={where === "site"}
              onChange={() => setWhere("site")}
              title={t("add.whereSite")}
            >
              {t("add.whereSiteHint")}
            </Choice>
            {where === "site" && (
              <PlaceField
                places={places}
                value={form.values.site}
                onChange={(place) => {
                  form.set("site", place);
                  // Another copy has other services.
                  form.set("site.shows", siteValues(null)["site.shows"]);
                }}
                error={form.errors.site}
                hint={t("add.placeSiteHint")}
              />
            )}
          </fieldset>
        )}
        {where === "site" ? (
          <SiteFields values={form.values} errors={form.errors} set={form.set} beside={besideSite} />
        ) : (
          <>
            <fieldset className="relative m-0 grid gap-1 border-0 p-0">
              <legend className="mb-1 text-sm font-medium">{t("add.runs")}</legend>
              {servers.length === 0 && <p className="px-2 text-sm text-muted">{t("add.noServer")}</p>}
              {servers.map((one, index) => (
                <Choice
                  key={one.directory}
                  name="server"
                  checked={chosen === index}
                  onChange={() => choose(index)}
                  title={one.framework ?? t("add.script", { command: one.setup?.command ?? "" })}
                >
                  {one.directory === "" ? (
                    t("add.atRoot")
                  ) : (
                    <span className="font-mono">{one.directory}</span>
                  )}
                </Choice>
              ))}
              <Choice
                name="server"
                checked={chosen === "other"}
                onChange={() => choose("other")}
                title={t("add.otherServer")}
              >
                {t("add.otherServerHint")}
              </Choice>
            </fieldset>
            {isStudios(server) ? null : adjusting ||
              chosen === "other" ||
              Object.keys(form.errors).some((name) => name.startsWith("setup.")) ? (
              <SetupFields values={form.values} errors={form.errors} set={form.set} />
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-sm border px-3 py-1.5">
                <p className="min-w-0 wrap-anywhere text-sm">
                  {t("add.runsWith", {
                    command: form.values["setup.command"],
                    node: form.values["setup.node"],
                    port: form.values["setup.port"],
                  })}
                </p>
                <Button size="sm" variant="ghost" onClick={() => setAdjusting(true)}>
                  {t("add.adjust")}
                </Button>
              </div>
            )}
            <Field
              label={t("add.env")}
              hint={t(where === "inPlaceOf" ? "add.envInPlaceHint" : "add.envHint")}
              error={form.errors.env}
              optional
            >
              <Textarea
                {...form.field("env")}
                mono
                rows={3}
                placeholder={"API_URL=https://api.example.com"}
                autoComplete="off"
                spellCheck={false}
              />
            </Field>
          </>
        )}
        <Field label={t("add.name")} hint={t("add.nameHint")} error={form.errors.name}>
          <Input
            name="name"
            value={form.values.name}
            onChange={(event) => rename(event.currentTarget.value)}
            mono
            autoComplete="off"
            spellCheck={false}
          />
        </Field>
        <fieldset className="relative m-0 grid gap-1 border-0 p-0">
          <legend className="mb-1 text-sm font-medium">{t("add.changes")}</legend>
          <Choice
            name="changes"
            checked={!direct}
            onChange={() => setDirect(false)}
            title={t("add.ownBranch")}
          >
            {t("add.ownBranchHint", { branch: found.branch, host })}
          </Choice>
          {!direct && (
            <Field
              className="mb-1 ml-8"
              label={t("add.ownBranchName")}
              hint={t("add.ownBranchNameHint")}
              error={form.errors.pushTo}
            >
              <Input {...form.field("pushTo")} mono autoComplete="off" spellCheck={false} />
            </Field>
          )}
          <Choice
            name="changes"
            checked={direct}
            onChange={() => setDirect(true)}
            title={t("add.direct", { branch: found.branch })}
          >
            {t("add.directHint")}
          </Choice>
        </fieldset>
        {form.pending && (
          <p role="status" className="text-sm text-muted">
            {t("add.working")}
          </p>
        )}
      </div>
    </Dialog>
  );
}
