import { useQuery, useQueryClient } from "@tanstack/react-query";
import { getRouteApi, useLocation, useNavigate } from "@tanstack/react-router";
import { type ReactNode, type RefObject, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { errorMessage } from "../../lib/forms";
import {
  Button,
  ConfirmDialog,
  CopyButton,
  ErrorState,
  FormBanner,
  MonoValue,
  PageHeader,
  Pictogram,
  type PictogramName,
  RetentionSummary,
  SectionIntro,
  Skeleton,
  toast,
  useDocumentTitle,
} from "../../ui";
import { useCurrentUser } from "../auth/session";
import { Checks } from "../checks/Checks";
import { TrackedDependencies } from "../dependency-watch/TrackedDependencies";
import { Events } from "../events/Events";
import { Maintenance } from "../maintenance/Maintenance";
import { LeftOutOfProject } from "../nodes/LeftOut";
import { useServers } from "../nodes/servers";
import { ProjectPipeline } from "../pipeline/ProjectPipeline";
import { ProjectNetwork } from "../private-network/ProjectNetwork";
import { DuplicateSection } from "../project-duplicate/DuplicateSection";
import { ExpirySettings } from "../project-expiry/ExpirySettings";
import { MoveSection } from "../project-move/MoveSection";
import { ProjectProfile } from "../project-profile/ProjectProfile";
import { Publication } from "../publication/Publication";
import { Executions } from "../scenarios/Executions";
import { VariablesEditor } from "../services/tabs/environment/VariablesEditor";
import { projectEnvQuery, projectQuery, projectSchemaQuery, projectsApi, projectsKey } from "./api";
import { ProjectAccess } from "./ProjectAccess";

const route = getRouteApi("/app/projects/$project/settings");

/** What a person does to move a page, after which it is theirs. */
const MOVES = ["wheel", "touchstart", "pointerdown", "keydown"] as const;

/**
 * Keeps the section a link leads to in view while those above it are still being read: each of them pushes it
 * down as it arrives. It ends with the first thing somebody does on the page.
 */
function useLedTo(place: RefObject<HTMLElement | null>, id: string | undefined) {
  const { hash } = useLocation();
  useEffect(() => {
    const section = place.current;
    const page = section?.parentElement;
    if (id === undefined || hash !== id || !section || !page) {
      return;
    }
    const follow = new ResizeObserver(() => section.scrollIntoView({ block: "start" }));
    for (const other of page.children) {
      follow.observe(other);
    }
    const stop = () => follow.disconnect();
    for (const move of MOVES) {
      window.addEventListener(move, stop, { once: true, passive: true });
    }
    return () => {
      stop();
      for (const move of MOVES) {
        window.removeEventListener(move, stop);
      }
    };
  }, [place, hash, id]);
}

function Section({
  pictogram,
  title,
  description,
  mainOnlyOf,
  id,
  children,
}: {
  pictogram: PictogramName;
  title: ReactNode;
  description?: ReactNode;
  /** The project, for a section that only knows its services on the panel's own server. */
  mainOnlyOf?: string;
  /** For a link that leads straight to it. */
  id?: string;
  children: ReactNode;
}) {
  const place = useRef<HTMLElement>(null);
  useLedTo(place, id);

  return (
    <section
      ref={place}
      id={id}
      className="grid scroll-mt-4 gap-x-10 gap-y-4 border-b px-4 py-6 last:border-b-0 md:px-6 lg:grid-cols-[minmax(0,260px)_minmax(0,640px)] lg:px-8"
    >
      <SectionIntro pictogram={pictogram} title={title} description={description} />
      <div className="grid min-w-0 content-start gap-4">
        {mainOnlyOf !== undefined && <LeftOutOfProject project={mainOnlyOf} />}
        <div className="min-w-0">{children}</div>
      </div>
    </section>
  );
}

function EnvironmentSection({ project }: { project: string }) {
  const { t } = useTranslation(["projects", "common"]);
  const queryClient = useQueryClient();
  const { data, isPending, isError, error, refetch } = useQuery(projectEnvQuery(project));

  if (isPending || isError) {
    return (
      <Section
        pictogram="environment"
        title={t("settings.env.title")}
        description={t("settings.env.description")}
      >
        {isPending ? (
          <Skeleton className="h-32" />
        ) : (
          <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
        )}
      </Section>
    );
  }
  return (
    <Section
      pictogram="environment"
      title={t("settings.env.title")}
      description={t("settings.env.description")}
    >
      <VariablesEditor
        key={project}
        names={data.names}
        label={t("settings.env.title")}
        submitLabel={t("settings.env.submit")}
        savedTitle={t("settings.env.saved")}
        savedHint={t("settings.env.savedHint")}
        reveal={() => projectsApi.revealEnv(project)}
        save={(env) => projectsApi.saveEnv(project, env)}
        onSaved={() => {
          void queryClient.invalidateQueries({ queryKey: ["projects", project, "env"] });
        }}
      />
    </Section>
  );
}

function SchemaSection({ project }: { project: string }) {
  const { t } = useTranslation(["projects", "common"]);
  const { data, isPending, isError, error, refetch } = useQuery(projectSchemaQuery(project));
  const text = data === undefined ? "" : JSON.stringify(data, null, 2);

  return (
    <Section
      pictogram="template"
      title={t("settings.schema.title")}
      description={t("settings.schema.description")}
      mainOnlyOf={project}
    >
      {isPending ? (
        <Skeleton className="h-24" />
      ) : isError ? (
        <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
      ) : (
        <div className="relative">
          <pre
            data-testid="project-schema"
            // biome-ignore lint/a11y/noNoninteractiveTabindex: it scrolls, so the keyboard has to reach it
            tabIndex={0}
            className="max-h-[450px] overflow-auto rounded-sm border bg-raised p-3 pr-10 font-mono text-xs"
          >
            {text}
          </pre>
          <span className="absolute top-1.5 right-1.5">
            <CopyButton value={text} label={t("settings.schema.copy")} />
          </span>
        </div>
      )}
    </Section>
  );
}

function ExpirySection({ project, administrator }: { project: string; administrator: boolean }) {
  const { t } = useTranslation(["project-expiry", "common"]);
  const { data, isPending, isError, error, refetch } = useQuery(projectQuery(project));
  return (
    <Section pictogram="schedule" title={t("settings.title")} description={t("settings.description")}>
      {isPending ? (
        <Skeleton className="h-16" />
      ) : isError ? (
        <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
      ) : (
        <ExpirySettings project={data} administrator={administrator} />
      )}
    </Section>
  );
}

function DangerSection({ project }: { project: string }) {
  const { t } = useTranslation(["projects", "common"]);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { data } = useQuery(projectQuery(project));
  const [open, setOpen] = useState(false);
  const serviceCount = data?.services.length ?? 0;

  const destroy = async () => {
    await projectsApi.destroy(project, project);
    await queryClient.invalidateQueries({ queryKey: projectsKey });
    toast({ title: t("settings.danger.destroying", { name: project }) });
    await navigate({ to: "/" });
  };

  return (
    <Section pictogram="maintenance" title={t("settings.danger.title")}>
      <div className="grid justify-items-start gap-3">
        <p className="max-w-[60ch] text-sm text-muted">{t("settings.danger.description")}</p>
        {serviceCount > 0 && (
          <FormBanner tone="warning">{t("settings.danger.warning", { count: serviceCount })}</FormBanner>
        )}
        <Button
          variant="danger"
          disabled={data === undefined || serviceCount > 0}
          onClick={() => setOpen(true)}
        >
          {t("settings.danger.destroy")}
        </Button>
      </div>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title={t("settings.danger.dialogTitle")}
        description={
          <>
            {t("settings.danger.dialogDescription")}{" "}
            <MonoValue value={project} copy copyLabel={t("settings.danger.copyName")} />
          </>
        }
        confirmLabel={t("settings.danger.confirm")}
        confirmText={project}
        onConfirm={destroy}
      >
        <RetentionSummary removed={t("settings.danger.removed")} kept={t("settings.danger.kept")} />
      </ConfirmDialog>
    </Section>
  );
}

export function ProjectSettingsPage() {
  const { t } = useTranslation([
    "projects",
    "pipeline",
    "project-duplicate",
    "project-move",
    "private-network",
  ]);
  const { project } = route.useParams();
  const severalServers = useServers().length > 1;
  // Who reaches a project is account administration, which only administrators can see or change.
  const administrator = useCurrentUser()?.role === "admin";
  useDocumentTitle(t("settings.pageTitle", { name: project }));

  return (
    <>
      <PageHeader
        leading={<Pictogram name="settings" size={24} className="mt-1 text-muted" />}
        title={t("settings.pageTitle", { name: project })}
        description={t("settings.pageDescription")}
      />
      <EnvironmentSection project={project} />
      <ExpirySection project={project} administrator={administrator} />
      <Section
        pictogram="vulnerability"
        title={t("tracked.title")}
        description={t("tracked.description")}
        mainOnlyOf={project}
      >
        <TrackedDependencies key={project} project={project} />
      </Section>
      {administrator && (
        <Section pictogram="settings" title={t("profile.title")} description={t("profile.description")}>
          <ProjectProfile project={project} />
        </Section>
      )}
      <Section
        id="pipeline"
        pictogram="deployment"
        title={t("pipeline:project.title")}
        description={t("pipeline:project.description")}
      >
        <ProjectPipeline project={project} administrator={administrator} key={project} />
      </Section>
      {administrator && (
        <Section
          pictogram="settings"
          title={t("publication.title")}
          description={t("publication.description")}
          mainOnlyOf={project}
        >
          <Publication project={project} key={project} />
        </Section>
      )}
      {administrator && (
        <Section
          pictogram="settings"
          title={t("maintenance.title")}
          description={t("maintenance.description")}
          mainOnlyOf={project}
        >
          <Maintenance project={project} key={project} />
        </Section>
      )}
      {administrator && (
        <Section
          pictogram="settings"
          title={t("checks.title")}
          description={t("checks.description")}
          mainOnlyOf={project}
        >
          <Checks project={project} key={project} />
        </Section>
      )}
      {administrator && (
        <Section
          pictogram="settings"
          title={t("events.title")}
          description={t("events.description")}
          mainOnlyOf={project}
        >
          <Events project={project} key={project} />
        </Section>
      )}
      <Section
        pictogram="activity"
        title={t("runs.title")}
        description={t("runs.description")}
        mainOnlyOf={project}
      >
        <Executions project={project} key={project} />
      </Section>
      <SchemaSection project={project} />
      {administrator && (
        <Section
          pictogram="access"
          title={t("settings.access.title")}
          description={t("settings.access.description")}
        >
          <ProjectAccess project={project} />
        </Section>
      )}
      {administrator && (
        <Section
          pictogram="duplicate"
          title={t("project-duplicate:section.title")}
          description={t("project-duplicate:section.description")}
          mainOnlyOf={project}
        >
          <DuplicateSection project={project} />
        </Section>
      )}
      {administrator && severalServers && (
        <Section
          pictogram="node"
          title={t("project-move:section.title")}
          description={t("project-move:section.description")}
        >
          <MoveSection project={project} />
        </Section>
      )}
      {administrator && severalServers && (
        <Section
          id="private-network"
          pictogram="network"
          title={t("private-network:title")}
          description={t("private-network:project.description")}
        >
          <ProjectNetwork project={project} />
        </Section>
      )}
      <DangerSection project={project} />
    </>
  );
}
