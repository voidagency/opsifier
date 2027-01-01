import type { AppDeps } from "../../../core/context";
import { AppError, conflict } from "../../../core/errors";
import type { Access } from "../../access/rules";
import { assertSameVersion } from "../../nodes/exchange";
import { findNode } from "../../nodes/repo";
import { assertProgramMayChange, mayChangeNow } from "../../pipeline/barrier";
import { findProject } from "../../projects/repo";
import type { ServerId } from "../copies/servers";
import { openSwitchOf } from "../copies/switches";
import { registrySwitching } from "../record";
import { registryKeeperOf } from "./keeper";
import { covers, hostsOf, isFor, type KnownRegistry, knownRegistries } from "./known";
import { assertRoom, type ImageUse } from "./operations";
import { askOf } from "./servers";
import { recordShare } from "./service";

/** What a registry opens to a project by its name, for a copy of it to be given as well. */
export interface OpenToSource {
  registry: KnownRegistry;
  images: string[];
}

/** An image a service of this project takes there, which nothing else opens to it. */
async function neededFrom(
  deps: AppDeps,
  project: string,
  { addresses, shares }: KnownRegistry,
  images: readonly string[],
  servers: readonly ServerId[],
): Promise<ImageUse | undefined> {
  const hosts = addresses.map(({ host }) => host);
  const answers = await Promise.all(servers.map((server) => askOf(deps, server, "uses", { hosts })));
  const uses = answers.flatMap((answer) => answer.uses);
  const openToAll = shares.flatMap((share) => (share.project === null ? share.images : []));
  return uses.find(
    (use) =>
      use.project === project && !use.own && covers(images, use.image) && !covers(openToAll, use.image),
  );
}

/** Refuses what would keep a registry from being opened to one more project. */
async function assertCanOpen(deps: AppDeps, { id, project, service, node }: KnownRegistry): Promise<void> {
  const taking = openSwitchOf(deps.db, id);
  if (taking !== undefined && taking.step !== "fill") {
    throw registrySwitching(project, service);
  }
  const row = node === null ? undefined : findNode(deps.db, node);
  if (row !== undefined) {
    assertSameVersion(deps, row);
  }
  const { registries } = await askOf(deps, node, "tell", {});
  assertRoom([...(registries.find((one) => one.id === id)?.shares ?? []), project]);
}

/**
 * What is open to a project by its name, for a copy of it that is about to be made. Whoever copies a project
 * deploys its images already, so the copy gets the same, as a share of its own that is taken back by itself. A
 * new right takes somebody signed in, though, and never a key. In production, whom the registry is open to is for
 * people to say, so no program at all. Whatever would leave a service of the copy without its image is refused
 * here, before anything is made. `servers` are those whose services are copied. `agreed` when somebody said
 * beforehand that programs may have this very project copied: that is the word of a person.
 */
export async function openToSource(
  deps: AppDeps,
  project: string,
  access: Access | null,
  servers: readonly ServerId[],
  { agreed = false }: { agreed?: boolean } = {},
): Promise<OpenToSource[]> {
  const row = findProject(deps.db, project);
  const open: OpenToSource[] = [];
  for (const registry of knownRegistries(deps)) {
    const share = registry.shares.find((one) => one.project !== null && isFor(one, row));
    if (share === undefined) {
      continue;
    }
    const needed = await neededFrom(deps, project, registry, share.images, servers);
    if (!agreed && access?.principal.kind !== "session") {
      if (needed !== undefined) {
        throw conflict(
          "copy_needs_person",
          `${needed.service} takes its image from ${needed.host}, a registry of this panel that is open to ${project} by its name. It has to be opened to the copy as well, which takes somebody signed in to the panel. Copy the project from there, or first open the registry to every project, on its Accesses tab, under Projects of this panel.`,
          undefined,
          { service: needed.service, registry: needed.host, project },
        );
      }
      continue;
    }
    const itself = { projectName: registry.project, serviceName: registry.service };
    if (needed === undefined && !mayChangeNow(deps, itself)) {
      continue;
    }
    if (needed !== undefined && !agreed) {
      assertProgramMayChange(deps, itself);
    }
    try {
      await assertCanOpen(deps, registry);
      open.push({ registry, images: share.images });
    } catch (error) {
      // Without a service that counts on it, the copy does as well without.
      if (needed !== undefined || !(error instanceof AppError)) {
        throw error;
      }
    }
  }
  return open;
}

/** Opens to a copy, made by now, what is open to its original, and says what that is. */
export async function openToCopy(
  deps: AppDeps,
  open: readonly OpenToSource[],
  copy: string,
  actorEmail: string | undefined,
): Promise<string[]> {
  const said: string[] = [];
  for (const { registry, images } of open) {
    const { id, node, project, service } = registry;
    const since = new Date(deps.now()).toISOString();
    const changed = await registryKeeperOf(deps).change(node, () =>
      askOf(deps, node, "share", { id, project: copy, images, since }),
    );
    if (changed.registry !== null) {
      const address = hostsOf(registry)[0] ?? "a registry of this panel";
      const target = { projectName: project, serviceName: service };
      recordShare(deps, target, address, { project: copy, images }, actorEmail);
      said.push(`${images.join(", ")} of ${address} is open to the copy as well`);
    }
  }
  return said;
}
