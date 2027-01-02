import { join } from "node:path";
import { MAILBOX_TYPE, REGISTRY_TYPE } from "@opsifier/contract";
import type { SwarmServiceSpec } from "../../../core/docker";
import type { AppServiceSpec } from "../spec";
import { databaseFolder } from "./database-folder";
import { compileDeploy } from "./deploy";
import { type CompiledDomains, compileDomains, type DomainInput } from "./domains";
import { compileEnv } from "./env";
import { exceptionConditions, exemptDomainIds } from "./exceptions";
import { compileMailbox } from "./mailbox";
import { compileMiddlewares } from "./middlewares";
import { compileMounts, MANAGER_ONLY, type MountFile, type MountVolume } from "./mounts";
import { appNetworks, builtImageName, idLabel, qualifiedName } from "./names";
import { compilePorts } from "./ports";
import { REGISTRY_START_MARK, registrySettingsMount, START_SETTINGS_LABEL } from "./registry";
import { compileResources } from "./resources";
import { compileStudioFolders } from "./studio";

const DEFAULT_PORT = 80;

/** Two tasks can't hold the same port of the server, and two database servers on the same files damage them. */
const runsOneAtATime = (spec: AppServiceSpec): boolean =>
  spec.ports.length > 0 || databaseFolder(spec) !== null;

export interface CompileDomain extends DomainInput {
  primary: boolean;
  /** The domain's id, which a basic auth exception names it by. */
  id?: string;
}

export interface CompileInput {
  project: { name: string; closedNetwork?: boolean };
  service: { name: string; spec: AppServiceSpec; id?: string | null };
  /** The unsealed variables of the project and the service. Only a deploy needs them, so only it passes them. */
  env?: { project: string; service: string };
  domains: readonly CompileDomain[];
  dataDir: string;
  /** Raise it to make Swarm replace the tasks even when nothing else changed. */
  forceUpdate: number;
  /** The commit a build came from, exposed to the container as `GIT_SHA`. */
  gitSha?: string | null;
  /** Unsealed values for the `$(secret.x)` and `$(db.x.y)` references of this service's environment. */
  references?: Readonly<Record<string, string>>;
}

export interface ProxyConfig {
  http: Pick<CompiledDomains, "routers" | "services"> & {
    middlewares?: Record<string, unknown>;
    serversTransports?: Record<string, unknown>;
  };
}

export interface CompiledService {
  /** Null while the service has no source: there is nothing to run yet. */
  swarmSpec: SwarmServiceSpec | null;
  proxyConfig: ProxyConfig;
  /** Content that `file` mounts expect on disk. */
  files: MountFile[];
  /** Named volumes that have to exist before the tasks start. */
  volumes?: MountVolume[];
}

/** What a service is, as the panel reads it back from Docker. */
const typeLabel = ({ box, mailbox, registry }: AppServiceSpec): string =>
  registry !== null ? REGISTRY_TYPE : mailbox !== null ? MAILBOX_TYPE : box !== null ? "box" : "app";

/** The configuration of one service as a Swarm spec and Traefik routes. Pure: no I/O. */
export function compileService(input: CompileInput): CompiledService {
  const { project, service, domains } = input;
  const { spec } = service;
  const name = qualifiedName(project.name, service.name);
  const primary = domains.find((domain) => domain.primary);

  const middlewares = compileMiddlewares({
    qualifiedName: name,
    project: project.name,
    service: service.name,
    redirects: spec.redirects,
    basicAuth: spec.basicAuth,
    maintenance: spec.maintenance,
  });
  const exemptDomains = exemptDomainIds(spec.basicAuthExceptions);
  const compiledDomains = compileDomains({
    qualifiedName: name,
    domains: domains.map((domain) =>
      domain.id !== undefined && exemptDomains.has(domain.id) ? { ...domain, skipBasicAuth: true } : domain,
    ),
    stopped: spec.stopped,
    middlewares,
    exceptions: exceptionConditions(spec.basicAuthExceptions),
    registry: spec.registry !== null,
  });
  const definitions = { ...middlewares.definitions, ...compiledDomains.middlewares };
  const proxyConfig: ProxyConfig = {
    http: {
      routers: compiledDomains.routers,
      services: compiledDomains.services,
      ...(Object.keys(definitions).length > 0 ? { middlewares: definitions } : {}),
      ...(Object.keys(compiledDomains.transports).length > 0
        ? { serversTransports: compiledDomains.transports }
        : {}),
    },
  };

  if (spec.source === null) {
    return { swarmSpec: null, proxyConfig, files: [], volumes: [] };
  }

  const ownEnv = compileEnv({
    project: project.name,
    service: service.name,
    projectEnv: input.env?.project ?? "",
    serviceEnv: input.env?.service ?? "",
    primaryHost: primary?.host ?? "",
    port: primary?.port ?? DEFAULT_PORT,
    gitSha: input.gitSha,
    references: input.references,
    interpolate: spec.envInterpolation,
  });
  const mounts = compileMounts({
    mounts: spec.mounts,
    project: project.name,
    service: service.name,
    dataDir: input.dataDir,
    id: service.id,
  });
  const directory = join(input.dataDir, "projects", project.name, service.name);
  const mailbox = compileMailbox(spec.mailbox, directory);
  const folders = compileStudioFolders(spec.studio, { env: [...ownEnv, ...mailbox.env], directory });
  const constraints = folders.mounts.length > 0 ? [MANAGER_ONLY] : mounts.constraints;
  const containerMounts = [
    ...mounts.mounts,
    ...folders.mounts,
    ...mailbox.mounts,
    ...(spec.registry === null ? [] : [registrySettingsMount(input.dataDir, project.name, service.name)]),
  ];
  const deploy = compileDeploy({
    settings: spec.deploy,
    stopped: spec.stopped,
    forceUpdate: input.forceUpdate,
    oneAtATime: runsOneAtATime(spec),
    closedNetwork: project.closedNetwork,
  });

  const swarmSpec: SwarmServiceSpec = {
    Name: name,
    Labels: {
      "opsifier.project": project.name,
      "opsifier.service": service.name,
      "opsifier.type": typeLabel(spec),
      ...idLabel(service.id),
    },
    TaskTemplate: {
      ContainerSpec: {
        Image: spec.source.type === "image" ? spec.source.image : builtImageName(project.name, service.name),
        Env: folders.env,
        ...(spec.registry === null ? {} : { Labels: { [START_SETTINGS_LABEL]: REGISTRY_START_MARK } }),
        ...deploy.container,
        ...mailbox.container,
        ...(containerMounts.length > 0 ? { Mounts: containerMounts } : {}),
      },
      Resources: compileResources(spec.resources),
      Placement: constraints.length > 0 ? { Constraints: constraints } : {},
      Networks: appNetworks(project.name, service.name, spec.copyOf, mailbox.aliases),
      ...deploy.task,
    },
    Mode: deploy.Mode,
    UpdateConfig: deploy.UpdateConfig,
    RollbackConfig: deploy.RollbackConfig,
    EndpointSpec: compilePorts(spec.ports),
  };

  return {
    swarmSpec,
    proxyConfig,
    files: [...mounts.files, ...folders.files, ...mailbox.files],
    volumes: mounts.volumes,
  };
}

export { internalUrl } from "./domains";
export {
  composeChildAddress,
  projectNetworkName,
  projectProxyNetworkName,
  qualifiedName,
  SHARED_NETWORK,
} from "./names";
