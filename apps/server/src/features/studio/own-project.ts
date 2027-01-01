import { rmdir } from "node:fs/promises";
import { join } from "node:path";
import {
  parseEnvText,
  type ResourcesSpec,
  type StudioRepository,
  type StudioSetup,
} from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { conflict } from "../../core/errors";
import type { Access } from "../access/rules";
import { removeProjectNetwork } from "../projects/network";
import { deleteProject } from "../projects/repo";
import { createProject } from "../projects/service";
import { getPanelDomainSettings } from "../server/settings";
import { createFromDefinition } from "../service-definition/service";
import { deleteDomain } from "../service-tabs/domains/repo";
import { assignDefaultDomain, listDomainRows, primaryUrl } from "../service-tabs/domains/service";
import { saveServiceSource } from "../service-tabs/source/service";
import { addMount } from "../service-tabs/storage/service";
import { openEnv, sealEnv } from "../services/env-store";
import { enqueueDeploy } from "../services/lifecycle";
import { type ServiceRecord, saveServiceSpec } from "../services/repo";
import { requireService, type ServiceTarget } from "../services/service";
import { type AppServiceSpec, appServiceSpec } from "../services/spec";
import {
  createOwnAgent,
  discardServices,
  freeName,
  hashGitToken,
  type Model,
  newGitToken,
  OWN_AGENT,
  OWN_PREVIEW,
  ownProjectName,
  remoteAddresses,
} from "./agents";
import type { PlaceRecord } from "./places";
import { portsAskedFor, toldIn } from "./ports";
import {
  PREVIEW_PORT,
  PREVIEW_RESOURCES,
  type PreviewUser,
  previewDockerfile,
  previewEnv,
  SERVER_DEPLOY,
  SERVER_RESOURCES,
  WINDOW_RESOURCES,
  windowDockerfile,
  windowEnv,
  withPreviewEnv,
} from "./preview";

export interface OwnProjectOptions {
  model: Model;
  /** The project's folder name, which its Opsifier project is named after. */
  folder: string;
  /** The project's folder on the server, and where the agent servers see it. */
  hostDir: string;
  workspaceDir: string;
  /** The repository, and the remote its copy knows it by. */
  repository: StudioRepository;
  origin: string | null;
  /**
   * What its preview runs, null for the Studio's own Vite, and as whom: the agent server's user, so that
   * both write the same files.
   */
  preview: PreviewUser & {
    setup: StudioSetup | null;
    /** The project's own variables, as `NAME=value` lines. */
    env: string;
  };
  access: Access;
  actorEmail: string | undefined;
  isAdmin: boolean;
}

export interface OwnProject {
  project: string;
  preview: ServiceRecord & { id: string };
  agent: ServiceRecord & { id: string };
  gitTokenHash: string;
  /** What its preview runs, as it was settled: a port that was taken gave way. */
  setup: StudioSetup | null;
  /** Leaves everything as it was before, as long as nothing of it was deployed. */
  undo: () => Promise<void>;
}

const withId = (record: ServiceRecord): ServiceRecord & { id: string } => {
  if (record.id === null) {
    throw conflict("service_without_id", `${record.projectName}/${record.name} has no identifier.`);
  }
  return { ...record, id: record.id };
};

const targetOf = (record: Pick<ServiceRecord, "projectName" | "name">): ServiceTarget => ({
  projectName: record.projectName,
  serviceName: record.name,
});

/** The project's agent server, next to its preview, and what the panel knows it by. */
async function giveAgent(
  deps: AppDeps,
  options: OwnProjectOptions,
  preview: ServiceRecord & { id: string },
  { name, showsSite = false }: { name: string; showsSite?: boolean },
): Promise<Pick<OwnProject, "agent" | "gitTokenHash">> {
  const token = newGitToken();
  const agent = await createOwnAgent(deps, {
    project: preview.projectName,
    name,
    model: options.model,
    hostDir: options.hostDir,
    workspaceDir: options.workspaceDir,
    appId: preview.id,
    addresses: remoteAddresses(options.repository, options.origin),
    token,
    showsSite,
    actorEmail: options.actorEmail,
  });
  return { agent: withId(agent), gitTokenHash: hashGitToken(token) };
}

/**
 * A Studio project's own Opsifier project: `studio-<folder>`, with its preview and its agent server.
 * Their network keeps them away from every other project's services; they share the project's folder,
 * the only folder of the server either sees. Nothing is deployed: the caller links the Studio project
 * to the preview first, so that the preview never answers without the Studio's sign-in. When any part
 * fails, what was made is taken back.
 */
export async function createOwnProject(deps: AppDeps, options: OwnProjectOptions): Promise<OwnProject> {
  const project = ownProjectName(deps, options.folder);
  await createProject(deps, { name: project }, options.actorEmail);
  try {
    const previewTarget = { projectName: project, serviceName: OWN_PREVIEW };
    const panel = getPanelDomainSettings(deps).url;
    const { setup } = options.preview;
    await createFromDefinition(
      deps,
      project,
      {
        name: OWN_PREVIEW,
        source: {
          type: "dockerfile",
          dockerfile: previewDockerfile(options.preview, setup?.node ?? null),
        },
        env: withPreviewEnv(options.preview.env, previewEnv(panel, setup)),
        domains: [],
        mounts: [{ type: "bind", hostPath: options.hostDir, mountPath: "/app", acknowledgeRisk: false }],
        resources: setup === null ? PREVIEW_RESOURCES : SERVER_RESOURCES,
        deploy: false,
      },
      options.access,
      options.actorEmail,
      options.isAdmin,
    );
    if (setup !== null) {
      const made = requireService(deps, previewTarget);
      const deploy = { ...made.spec.deploy, ...SERVER_DEPLOY };
      saveServiceSpec(deps.db, project, OWN_PREVIEW, { ...made.spec, deploy }, new Date(deps.now()));
    }
    const preview = withId(requireService(deps, previewTarget));
    return {
      project,
      preview,
      setup,
      ...(await giveAgent(deps, options, preview, { name: OWN_AGENT })),
      undo: () => discardOwnProject(deps, project),
    };
  } catch (error) {
    await discardOwnProject(deps, project);
    throw error;
  }
}

/** A service's variables with others in their place: a name that is given again takes its new value. */
export function withVariables(before: string, given: string): string {
  const names = new Set(parseEnvText(given).map(({ key }) => key));
  if (names.size === 0) {
    return before;
  }
  const kept = before
    .split(/\r?\n/)
    .filter((line) => !parseEnvText(line).some(({ key }) => names.has(key)))
    .join("\n")
    .trimEnd();
  return `${kept === "" ? "" : `${kept}\n`}${given}`;
}

/** Room enough for a development server, and never less than the service had. */
const roomFor = ({ memoryLimit, cpuLimit }: ResourcesSpec): ResourcesSpec => ({
  ...SERVER_RESOURCES,
  memoryLimit: Math.max(memoryLimit, SERVER_RESOURCES.memoryLimit),
  cpuLimit: Math.max(cpuLimit, SERVER_RESOURCES.cpuLimit),
});

/**
 * What is left of a service once a project takes its place: its name, its addresses and its variables, so that the
 * rest of the copy works with it as it did. What made it run goes: its command, its files, its scripts and the
 * ports it published mean nothing to a development server.
 */
export function takenOver(
  deps: Pick<AppDeps, "secrets">,
  { spec }: PlaceRecord,
  given: string,
): AppServiceSpec {
  const fresh = appServiceSpec.parse({});
  return {
    ...spec,
    build: fresh.build,
    sealedEnv: sealEnv(deps, withVariables(openEnv(deps, spec.sealedEnv), given)),
    deploy: { ...fresh.deploy, ...SERVER_DEPLOY },
    resources: roomFor(spec.resources),
    mounts: [],
    ports: [],
    scripts: [],
  };
}

/** The port asked for, or the next one after it that is not taken. */
function freePort(asked: number, taken: readonly number[]): number {
  let port = asked;
  while (taken.includes(port)) {
    port = port === 65_535 ? 1_024 : port + 1;
  }
  return port;
}

/**
 * A project whose preview takes the place of a service of a copied project, which it is from then on. `place` is
 * that service as it is now: when any part fails, it is put back so.
 */
export async function createInPlace(
  deps: AppDeps,
  options: OwnProjectOptions & { preview: { setup: StudioSetup } },
  place: PlaceRecord,
): Promise<OwnProject> {
  const target = targetOf(place);
  // The rest of the copy goes on asking for it where it did.
  const told = await toldIn(deps, place.projectName);
  const listen = [...new Set([PREVIEW_PORT, ...portsAskedFor(deps, place, told)])];
  const asked = options.preview.setup;
  const setup = { ...asked, port: freePort(asked.port, listen) };
  const name = freeName(deps, place.projectName, OWN_AGENT);
  const had = new Set(listDomainRows(deps.db, target).map(({ id }) => id));
  const putBack = () => {
    saveServiceSpec(deps.db, place.projectName, place.name, place.spec, new Date(deps.now()));
    for (const { id } of listDomainRows(deps.db, target)) {
      if (!had.has(id)) {
        deleteDomain(deps.db, id);
      }
    }
  };
  try {
    await saveServiceSource(
      deps,
      target,
      { type: "dockerfile", dockerfile: previewDockerfile(options.preview, setup.node) },
      { actorEmail: options.actorEmail, isAdmin: options.isAdmin, access: options.access },
    );
    const { source } = requireService(deps, target).spec;
    const spec = takenOver(deps, place, options.preview.env);
    const looks = previewEnv(getPanelDomainSettings(deps).url, setup, listen);
    saveServiceSpec(
      deps.db,
      place.projectName,
      place.name,
      {
        ...spec,
        source,
        sealedEnv: sealEnv(deps, withPreviewEnv(openEnv(deps, spec.sealedEnv), looks)),
      },
      new Date(deps.now()),
    );
    addMount(
      deps,
      target,
      { type: "bind", hostPath: options.hostDir, mountPath: "/app", acknowledgeRisk: false },
      options.access,
    );
    const preview = withId(requireService(deps, target));
    const agent = await giveAgent(deps, options, preview, { name });
    // Last of all: its routes are written once it is linked, with the Studio's sign-in.
    if (primaryUrl(deps.db, target) === null) {
      assignDefaultDomain(deps, deps.db, target, new Date(deps.now()), { port: PREVIEW_PORT });
    }
    return {
      project: place.projectName,
      preview,
      setup,
      ...agent,
      undo: async () => {
        putBack();
        await discardServices(deps, place.projectName, [name]);
      },
    };
  } catch (error) {
    putBack();
    throw error;
  }
}

/**
 * A project whose preview shows a site of a copied project, which keeps its own image: the Studio's window on that
 * site, and the project's agent server, both next to it. The site itself is left to the caller.
 */
export async function createBesideSite(
  deps: AppDeps,
  options: OwnProjectOptions,
  project: string,
  shown: { target: string; host: string | null },
): Promise<OwnProject> {
  const [window, name] = [freeName(deps, project, OWN_PREVIEW), freeName(deps, project, OWN_AGENT)];
  await createFromDefinition(
    deps,
    project,
    {
      name: window,
      source: { type: "dockerfile", dockerfile: windowDockerfile() },
      env: windowEnv(getPanelDomainSettings(deps).url, shown),
      domains: [],
      mounts: [],
      resources: WINDOW_RESOURCES,
      deploy: false,
    },
    options.access,
    options.actorEmail,
    options.isAdmin,
  );
  try {
    const preview = withId(requireService(deps, { projectName: project, serviceName: window }));
    return {
      project,
      preview,
      setup: null,
      ...(await giveAgent(deps, options, preview, { name, showsSite: true })),
      undo: () => discardServices(deps, project, [name, window]),
    };
  } catch (error) {
    await discardServices(deps, project, [window]);
    throw error;
  }
}

/** Takes back a project whose making failed: nothing of it was deployed yet. */
async function discardOwnProject(deps: AppDeps, project: string): Promise<void> {
  try {
    await discardServices(deps, project, [OWN_AGENT, OWN_PREVIEW]);
    deleteProject(deps.db, project);
    await removeProjectNetwork(deps, project, () => undefined);
    // Only an empty folder can go, as when a project is deleted.
    await rmdir(join(deps.config.dataDir, "projects", project)).catch(() => undefined);
  } catch (error) {
    deps.logger.warn({ err: error, project }, "Could not take back a Studio project's own Opsifier project");
  }
}

/** The first deployment of a project's preview and agent server, once the Studio project is linked. */
export function deployOwnProject(
  deps: AppDeps,
  own: Pick<OwnProject, "preview" | "agent">,
  actorEmail: string | undefined,
): void {
  enqueueDeploy(deps, targetOf(own.preview), actorEmail);
  enqueueDeploy(deps, targetOf(own.agent), actorEmail);
}
