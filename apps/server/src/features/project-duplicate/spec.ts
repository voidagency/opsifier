import type { SandboxLimits } from "@opsifier/contract";
import { withoutRepositoryAccess } from "../box/spec";
import { stackPorts } from "../compose/inspect";
import type { StoredRegistry } from "../registry/spec";
import type { ServiceRecord } from "../services/repo";
import type { AppServiceSpec } from "../services/spec";
import { isImageOfADatabase } from "./outside";

/** What the copy of a service has in place of what the source has, made before anything is written. */
export interface OwnParts {
  /** Null for what is not a database. */
  databaseVolume: string | null;
  /** Opened by the panel alone, with another password. Null for what is not a registry. */
  registry: StoredRegistry | null;
}

/**
 * A service's settings as its copy gets them. Everything that makes it work is kept, variables,
 * passwords and keys included, sealed as they are. What would let one service act for another, or
 * collide with it on the server, is left out:
 * - the deploy token and webhooks, which name one service: the copy issues its own;
 * - published ports, which the source holds on the server;
 * - the people and tools a database was opened to, a registry's accesses and a box's IDE token, which were
 *   given for the source;
 * - the key and the token a box sends its commits with: the copy keeps the address of its repository;
 * - the template install it came from, which belongs to the source's project;
 * - the basic auth exceptions that name one of the source's domains, so the copy asks for the password;
 * - the folders the Studio has it read from a repository, which a project of the Studio changes for the source;
 * - what was built, which the copy builds again.
 *
 * It remembers what it was copied from, whose names it answers to on its own project's network.
 */
export function copiedSpec(
  { projectName, name, spec }: Pick<ServiceRecord, "projectName" | "name" | "spec">,
  { databaseVolume, registry }: OwnParts,
): AppServiceSpec {
  const source = spec.source?.type === "github" ? { ...spec.source, webhookId: null } : spec.source;
  return {
    ...spec,
    source,
    build: { ...spec.build, deployToken: null, webhook: null },
    ports: [],
    basicAuthExceptions: spec.basicAuthExceptions.filter((exception) => exception.kind !== "domain"),
    database:
      spec.database === null
        ? null
        : {
            ...spec.database,
            volume: databaseVolume ?? spec.database.volume,
            exposedPort: 0,
            companions: {},
            rotation: null,
            awake: null,
          },
    registry,
    box:
      spec.box === null
        ? null
        : {
            ...spec.box,
            ide: { ...spec.box.ide, token: null },
            repository: withoutRepositoryAccess(spec.box.repository),
            built: null,
            history: [],
          },
    compose: spec.compose === null ? null : { ...spec.compose, pendingAccess: [], completedChildren: [] },
    copyOf: [...spec.copyOf, { project: projectName, service: name }],
    studio: null,
    template: null,
  };
}

/** A limit of 0 is none. */
const atMost = (own: number, most: number): number => (own === 0 ? most : Math.min(own, most));

/**
 * Several of them run at once, of what a program tries: none takes the memory or the processors of all that is
 * beside it. Its scripts are there to be run, and none by itself.
 */
export function holdToSandbox(spec: AppServiceSpec, { memoryMb, cpus }: SandboxLimits): void {
  const { memoryLimit, memoryReservation, cpuLimit, cpuReservation } = spec.resources;
  const memory = atMost(memoryLimit, memoryMb);
  const cores = atMost(cpuLimit, cpus);
  spec.resources = {
    memoryLimit: memory,
    memoryReservation: Math.min(memoryReservation, memory),
    cpuLimit: cores,
    cpuReservation: Math.min(cpuReservation, cores),
  };
  // The limits are those of one container.
  spec.deploy = { ...spec.deploy, replicas: Math.min(spec.deploy.replicas, 1) };
  spec.scripts = spec.scripts.map((script) => ({ ...script, schedule: null }));
}

/** Whether the copy leaves something out that the source publishes on the server. */
export const publishesPorts = (spec: AppServiceSpec): boolean =>
  spec.ports.length > 0 || (spec.database?.exposedPort ?? 0) > 0;

/**
 * The ports of the server that lead to a database, whether it is one of the panel's, an app that runs the image of
 * one, or in a stack, whose file is `stack`.
 */
export function databasePorts({ database, ports, source }: AppServiceSpec, stack: string | null): number[] {
  const isDatabase = database !== null || (source?.type === "image" && isImageOfADatabase(source.image));
  return [
    ...(isDatabase ? ports.map(({ published }) => published) : []),
    ...(database !== null && database.exposedPort > 0 ? [database.exposedPort] : []),
    ...stackPorts(stack ?? "").flatMap(({ image, port }) => (isImageOfADatabase(image) ? [port] : [])),
  ];
}
