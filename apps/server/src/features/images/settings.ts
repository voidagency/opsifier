import {
  type createImageRequest,
  type ImageArguments,
  type ImageSettings,
  MAIN_NODE,
  MAX_BUILD_SECRETS,
  MAX_IMAGES_PER_PROJECT,
  type saveImageRule,
  type saveImageSecretRequest,
  type updateImageRequest,
} from "@opsifier/contract";
import { nanoid } from "nanoid";
import type { z } from "zod";
import type { AppDeps } from "../../core/context";
import type { StoredImageRule } from "../../core/db/schema";
import { badRequest, conflict, notFound } from "../../core/errors";
import { type Access, hasProjectLevel } from "../access/rules";
import { isGithubConfigured } from "../github/service";
import { requireNode } from "../nodes/service";
import { isReservedBuildVariable } from "../service-tabs/source/build/environment";
import { generateSshKeyPair, sshFingerprint } from "../service-tabs/source/build/ssh-key";
import { SSH_KEY_CONTEXT } from "../service-tabs/source/stored";
import { envNames, openEnv, sealEnv } from "../services/env-store";
import { requireProject } from "../services/service";
import { serverOfBuilder } from "./builders";
import { replanWaiting } from "./builds";
import { fitsRegistry } from "./destinations";
import { targetsOf } from "./plan";
import { queueOf } from "./queue";
import { recordImage } from "./record";
import {
  countImages,
  deleteImageRow,
  findBuilder,
  findDestination,
  findImage,
  findImageById,
  type ImageRow,
  insertImage,
  listImages,
  listOpenBuildsOf,
  updateImageRow,
} from "./repo";
import { IMAGE_SECRET_CONTEXT } from "./sealing";
import { takeOffGithub, toSignal } from "./signal";
import { assertReadable, sourceKey } from "./source";
import { isFollowed } from "./watch";

type Fields = z.output<typeof updateImageRequest>;

const refuse = (code: string, message: string, field: string, said: string): never => {
  throw badRequest(code, message, { [field]: said });
};
const refuseField = (field: string, said: string): never =>
  refuse("validation_failed", "Some fields need attention.", field, said);

export function requireImage(deps: Pick<AppDeps, "db">, project: string, name: string): ImageRow {
  const row = findImage(deps.db, project, name);
  if (row === undefined) {
    throw notFound("No such image.");
  }
  return row;
}

/** Whose settings are written, and by whom. */
interface Writing {
  /** Null for an image that is being made. */
  image: Pick<ImageRow, "id"> | null;
  access: Access;
}

/** Two images in one place would each take the names of the other. Says which one it is to whoever may see it. */
function assertNobodyGoes(deps: AppDeps, key: string, field: string, { image, access }: Writing): void {
  const other = listImages(deps.db).find(
    (each) => each.id !== image?.id && targetsOf(deps, each).some((target) => target.key === key),
  );
  if (other === undefined) {
    return;
  }
  const said = "Another image already goes there";
  if (!hasProjectLevel(access, other.projectName, "viewer")) {
    refuse("repository_taken", "Another image of this panel already goes there.", field, said);
  }
  const name = `${other.projectName}/${other.name}`;
  throw badRequest("repository_taken_by", `${name} already goes there.`, { [field]: said }, { image: name });
}

/** The registries an image goes to and reads from, each known and reached with one account at most. */
function checkRegistries(
  deps: AppDeps,
  targets: Fields["targets"],
  reads: Fields["reads"],
  writing: Writing,
) {
  const accounts = new Map<string, string>();
  const goesTo = new Set<string>();
  const stored = targets.map(({ destination: id, repository }, index) => {
    const destination = findDestination(deps.db, id);
    const field = `targets.${index}`;
    if (destination === undefined) {
      return refuse(
        "no_such_destination",
        "This registry is not one of the panel's.",
        `${field}.destination`,
        "Choose one of the registries",
      );
    }
    const { address } = destination;
    if (!fitsRegistry(address, repository)) {
      return refuseField(`${field}.repository`, "Docker Hub wants an account and a name, such as team/app");
    }
    if (goesTo.has(`${address}/${repository}`)) {
      return refuseField(`${field}.repository`, "The image already goes there");
    }
    if ((accounts.get(address) ?? id) !== id) {
      return refuse(
        "account_twice",
        `A build has one account for ${address}. Send the image there with one of them only.`,
        `${field}.destination`,
        "Another account of this registry is already used above",
      );
    }
    assertNobodyGoes(deps, `${address}/${repository}`, `${field}.repository`, writing);
    goesTo.add(`${address}/${repository}`);
    accounts.set(address, id);
    return { destinationId: id, repository };
  });
  const readFrom = [...new Set(reads)].filter((id) => !targets.some(({ destination }) => destination === id));
  for (const id of readFrom) {
    const destination = findDestination(deps.db, id);
    if (destination === undefined) {
      return refuse(
        "no_such_destination",
        "This registry is not one of the panel's.",
        "reads",
        "Choose among the registries",
      );
    }
    if (accounts.has(destination.address)) {
      return refuse(
        "account_twice",
        `A build has one account for ${destination.address}. Let the one it already uses read these images.`,
        "reads",
        `Another account of ${destination.address} is already used`,
      );
    }
    accounts.set(destination.address, id);
  }
  return { targets: stored, reads: readFrom };
}

function checkServer(deps: AppDeps, server: string | null): string | null {
  if (server === null) {
    return null;
  }
  const id = server === MAIN_NODE ? MAIN_NODE : requireNode(deps, server).id;
  return findBuilder(deps.db, id) === undefined
    ? refuse(
        "server_does_not_build",
        "This server does not build images. An administrator can let it, in the settings.",
        "server",
        "This server does not build images",
      )
    : id;
}

function checkArguments(text: string, secrets: ImageRow["secrets"], field: string): void {
  for (const name of envNames(text)) {
    if (isReservedBuildVariable(name)) {
      refuseField(field, `${name} steers the build tools and can't be set here`);
    }
    if (secrets[name] !== undefined) {
      refuseField(field, `${name} is already a build secret`);
    }
  }
}

/**
 * The rules as they are kept. One that says which it takes the place of, or that takes the very same branches
 * or tags, goes on being that rule: it keeps the arguments nobody sent again.
 */
function storeRules(
  deps: AppDeps,
  before: readonly StoredImageRule[],
  rules: ReadonlyArray<z.output<typeof saveImageRule>>,
  secrets: ImageRow["secrets"],
): StoredImageRule[] {
  const left = [...before];
  const take = (is: (rule: StoredImageRule) => boolean) => {
    const at = left.findIndex(is);
    return at === -1 ? undefined : left.splice(at, 1)[0];
  };
  const byId = rules.map(({ id }) => (id === undefined ? undefined : take((rule) => rule.id === id)));
  return rules.map((rule, index) => {
    const known =
      byId[index] ?? take((other) => other.on === rule.on && other.pattern === rule.pattern) ?? undefined;
    if (rule.arguments !== undefined) {
      checkArguments(rule.arguments, secrets, `rules.${index}.arguments`);
    }
    return {
      id: known?.id ?? nanoid(10),
      on: rule.on,
      pattern: rule.pattern,
      tags: rule.tags,
      dockerfile: rule.dockerfile,
      context: rule.context,
      stage: rule.stage,
      sealedArguments:
        rule.arguments === undefined ? (known?.sealedArguments ?? "") : sealEnv(deps, rule.arguments),
    };
  });
}

/** What of a request is kept, once it is known to hold together. */
function prepare(
  deps: AppDeps,
  before: Pick<ImageRow, "sshKey" | "sealedArguments" | "secrets" | "rules" | "builderId" | "lostServer">,
  fields: Fields,
  writing: Writing,
) {
  assertReadable(deps, { source: fields.source, sshKey: before.sshKey });
  if (fields.arguments !== undefined) {
    checkArguments(fields.arguments, before.secrets, "arguments");
  }
  return {
    source: fields.source,
    dockerfile: fields.dockerfile,
    context: fields.context,
    stage: fields.stage,
    sealedArguments:
      fields.arguments === undefined ? before.sealedArguments : sealEnv(deps, fields.arguments),
    platform: fields.platform,
    ...(fields.server === undefined
      ? { builderId: before.builderId, lostServer: before.lostServer }
      : { builderId: checkServer(deps, fields.server), lostServer: null }),
    ...checkRegistries(deps, fields.targets, fields.reads, writing),
    rules: storeRules(deps, before.rules, fields.rules, before.secrets),
    watch: fields.watch,
  };
}

export function createImage(
  deps: AppDeps,
  project: string,
  { name, ...fields }: z.output<typeof createImageRequest>,
  access: Access,
): ImageRow {
  requireProject(deps, project);
  if (findImage(deps.db, project, name) !== undefined) {
    throw conflict("image_exists", "This project already has an image with this name.", {
      name: "This name is taken",
    });
  }
  if (countImages(deps.db, project) >= MAX_IMAGES_PER_PROJECT) {
    throw conflict("too_many_images", `A project holds at most ${MAX_IMAGES_PER_PROJECT} images.`);
  }
  const now = new Date(deps.now());
  const row = insertImage(deps.db, {
    id: nanoid(),
    projectName: project,
    name,
    ...prepare(
      deps,
      { sshKey: null, sealedArguments: "", secrets: {}, rules: [], builderId: null, lostServer: null },
      fields,
      { image: null, access },
    ),
    createdAt: now,
    updatedAt: now,
  });
  recordImage(deps, row, "image.create", "Create image");
  return row;
}

export function updateImage(deps: AppDeps, image: ImageRow, fields: Fields, access: Access): ImageRow {
  const moved = sourceKey(fields.source) !== sourceKey(image.source);
  // GitHub has no more to call for. A signal somebody put there by hand is refused until it is made again.
  const leftGithub = moved && image.signal !== null && image.signal.githubId !== null;
  const kept = {
    ...prepare(deps, image, fields, { image, access }),
    ...(leftGithub ? { signalId: null, signal: null } : {}),
  };
  const updated = updateImageRow(deps.db, image.id, {
    ...kept,
    // What was last read there says nothing of another repository.
    ...(moved ? { watchedAt: null, repositoryProblem: null } : {}),
    // What was pushed while nobody looked is no news.
    ...(isFollowed({ ...image, ...kept }) && !isFollowed(image)
      ? { knownRepository: null, watchedAt: null }
      : {}),
    updatedAt: new Date(deps.now()),
  });
  if (leftGithub) {
    void takeOffGithub(deps, image);
  }
  if (updated === undefined) {
    throw notFound("No such image.");
  }
  recordImage(deps, updated, "image.settings", "Change the settings of image");
  replanWaiting(deps, updated, moved);
  queueOf(deps).kick();
  return updated;
}

/** Its builds go with it, those that wait included. What the registries hold stays there. */
export function removeImage(deps: AppDeps, image: ImageRow, confirm: string): void {
  if (confirm !== image.name) {
    throw conflict("confirmation_mismatch", "Type the image's exact name to confirm.", {
      confirm: "Does not match the image's name",
    });
  }
  if (listOpenBuildsOf(deps.db, image.id).some(({ status }) => status === "running")) {
    throw conflict("image_busy", "This image is being built. Wait for it to finish or cancel it.");
  }
  forget(deps, image);
  queueOf(deps).kick();
}

function forget(deps: AppDeps, image: ImageRow): void {
  deleteImageRow(deps.db, image.id);
  recordImage(deps, image, "image.delete", "Delete image");
  void takeOffGithub(deps, image);
}

/**
 * For a project whose date has come: what is being built is told to stop, and the images go once nothing of
 * them runs. Says whether any is left.
 */
export function dropImagesOf(deps: AppDeps, project: string): boolean {
  let left = false;
  for (const image of listImages(deps.db, [project])) {
    const running = listOpenBuildsOf(deps.db, image.id).filter(({ status }) => status === "running");
    if (running.length === 0) {
      forget(deps, image);
      continue;
    }
    left = true;
    for (const { actionId } of running) {
      if (actionId !== null) {
        try {
          deps.actions.cancel(actionId);
        } catch {
          // Already ending: the next pass finds it gone.
        }
      }
    }
  }
  return left;
}

// Secrets of the build.

/** Sets a value, who is given it, or both. What nobody says stays as it was. */
export function saveSecret(
  deps: AppDeps,
  image: ImageRow,
  name: string,
  { value, tagsOnly }: z.output<typeof saveImageSecretRequest>,
): ImageRow {
  if (isReservedBuildVariable(name)) {
    refuseField("name", `${name} steers the build tools and can't be set here`);
  }
  const held = [image.sealedArguments, ...image.rules.map(({ sealedArguments }) => sealedArguments)];
  if (held.some((sealed) => envNames(openEnv(deps, sealed)).includes(name))) {
    refuseField("name", `${name} is already a build argument`);
  }
  const before = image.secrets[name];
  if (before === undefined && Object.keys(image.secrets).length >= MAX_BUILD_SECRETS) {
    throw conflict("too_many_build_secrets", "This image holds as many build secrets as it can.");
  }
  const now = new Date(deps.now());
  const kept =
    value === undefined
      ? before
      : { sealed: deps.secrets.seal(value, IMAGE_SECRET_CONTEXT), updatedAt: now.toISOString() };
  if (kept === undefined) {
    return refuseField("value", "Required");
  }
  const updated = updateImageRow(deps.db, image.id, {
    secrets: {
      ...image.secrets,
      [name]: { ...kept, tagsOnly: tagsOnly ?? before?.tagsOnly ?? false },
    },
    updatedAt: now,
  });
  recordImage(deps, image, "image.secret", `Set the build secret ${name} of image`);
  return updated ?? image;
}

export function deleteSecret(deps: AppDeps, image: ImageRow, name: string): ImageRow {
  const { [name]: gone, ...secrets } = image.secrets;
  if (gone === undefined) {
    throw notFound("This image has no such build secret.");
  }
  const updated = updateImageRow(deps.db, image.id, { secrets, updatedAt: new Date(deps.now()) });
  recordImage(deps, image, "image.secret", `Remove the build secret ${name} of image`);
  return updated ?? image;
}

/** Says who asked, like every value of the panel that is shown back. */
export function revealArguments(deps: AppDeps, image: ImageRow): ImageArguments {
  const shown = {
    arguments: openEnv(deps, image.sealedArguments),
    rules: Object.fromEntries(
      image.rules
        .filter(({ sealedArguments }) => sealedArguments !== "")
        .map(({ id, sealedArguments }) => [id, openEnv(deps, sealedArguments)]),
    ),
  };
  recordImage(deps, image, "image.reveal", "Reveal the build arguments of image");
  return shown;
}

// Its deploy key.

/** Making another one takes the place of the first, and stays tied to the same repository. */
export function generateKey(deps: AppDeps, image: ImageRow): ImageRow {
  const pair = generateSshKeyPair(`opsifier-image-${image.projectName}-${image.name}`);
  const updated = updateImageRow(deps.db, image.id, {
    sshKey: {
      sealedPrivateKey: deps.secrets.seal(pair.privateKey, SSH_KEY_CONTEXT),
      publicKey: pair.publicKey,
      boundTo: image.sshKey?.boundTo ?? null,
      createdAt: new Date(deps.now()).toISOString(),
    },
  });
  recordImage(deps, image, "image.key", "Generate a deploy key for image");
  return updated ?? image;
}

export function deleteKey(deps: AppDeps, image: ImageRow): ImageRow {
  if (image.sshKey === null) {
    throw notFound("This image has no deploy key.");
  }
  const updated = updateImageRow(deps.db, image.id, { sshKey: null });
  recordImage(deps, image, "image.key", "Delete the deploy key of image");
  return updated ?? image;
}

// As the page of its settings shows it.

const summaryOf = (deps: Pick<AppDeps, "db">, id: string) => {
  const row = findDestination(deps.db, id);
  return row === undefined ? [] : [{ id, name: row.name, address: row.address }];
};

export function describeSettings(deps: AppDeps, { id }: Pick<ImageRow, "id">): ImageSettings {
  const image = findImageById(deps.db, id);
  if (image === undefined) {
    throw notFound("No such image.");
  }
  const { sshKey } = image;
  const builder = image.builderId === null ? undefined : findBuilder(deps.db, image.builderId);
  return {
    projectName: image.projectName,
    name: image.name,
    source: image.source,
    deployKey:
      sshKey === null
        ? null
        : {
            publicKey: sshKey.publicKey,
            fingerprint: sshFingerprint(sshKey.publicKey),
            boundTo: sshKey.boundTo,
            createdAt: sshKey.createdAt,
          },
    dockerfile: image.dockerfile,
    context: image.context,
    stage: image.stage,
    arguments: envNames(openEnv(deps, image.sealedArguments)),
    secrets: Object.entries(image.secrets)
      .map(([name, { updatedAt, tagsOnly }]) => ({ name, updatedAt, tagsOnly }))
      .sort((one, other) => one.name.localeCompare(other.name)),
    platform: image.platform,
    server: builder === undefined ? null : serverOfBuilder(deps, builder),
    lostServer: image.lostServer,
    targets: targetsOf(deps, image).map(({ destination, repository }) => ({
      destination: { id: destination.id, name: destination.name, address: destination.address },
      repository,
    })),
    reads: image.reads.flatMap((each) => summaryOf(deps, each)),
    rules: image.rules.map(({ sealedArguments, ...rule }) => ({
      ...rule,
      arguments: envNames(openEnv(deps, sealedArguments)),
    })),
    watch: image.watch,
    signal: toSignal(image),
    githubConfigured: isGithubConfigured(deps),
  };
}
