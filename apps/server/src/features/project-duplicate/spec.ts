import { withoutRepositoryAccess } from "../box/spec";
import type { ServiceRecord } from "../services/repo";
import type { AppServiceSpec } from "../services/spec";

/**
 * A service's settings as its copy gets them. Everything that makes it work is kept, variables,
 * passwords and keys included, sealed as they are. What would let one service act for another, or
 * collide with it on the server, is left out:
 * - the deploy token and webhooks, which name one service: the copy issues its own;
 * - published ports, which the source holds on the server;
 * - the people and tools a database was opened to, and a box's IDE token, which were given for the source;
 * - the key and the token a box sends its commits with: the copy keeps the address of its repository;
 * - the template install it came from, which belongs to the source's project;
 * - the basic auth exceptions that name one of the source's domains, so the copy asks for the password;
 * - what was built, which the copy builds again.
 *
 * It remembers what it was copied from, whose names it answers to on its own project's network.
 */
export function copiedSpec(
  { projectName, name, spec }: Pick<ServiceRecord, "projectName" | "name" | "spec">,
  databaseVolume: string | null,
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
          },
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
    template: null,
  };
}

/** Whether the copy leaves something out that the source publishes on the server. */
export const publishesPorts = (spec: AppServiceSpec): boolean =>
  spec.ports.length > 0 || (spec.database?.exposedPort ?? 0) > 0;
