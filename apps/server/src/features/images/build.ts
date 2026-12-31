import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { AppDeps } from "../../core/context";
import { Redactor, ToolTimeoutError } from "../../core/tools";
import type { WorkContext } from "../nodes/work";
import { readDockerfileText } from "../service-tabs/source/build/base-images";
import {
  type BuildVariable,
  declaredBuildArgs,
  OCI_REVISION_LABEL,
  pinnedFrontend,
} from "../service-tabs/source/build/builders";
import {
  dockerCliEnv,
  isReservedBuildVariable,
  writeBuildDockerConfig,
} from "../service-tabs/source/build/environment";
import {
  assertDirectory,
  assertFile,
  resolveInside,
  SourcePathError,
} from "../service-tabs/source/build/paths";
import { imageRepositoryOf } from "../service-tabs/source/identity";
import { imageNotAllowed, readDockerfileImages, refusalsOf } from "../services/foreign-images";
import { BUILDER, builderOf } from "./builder";
import { withWorkFolder } from "./code";
import { lackBehind, lostNetwork } from "./needs";
import { isDigest, RegistryError } from "./oci/client";
import { registrySession } from "./oci/reach";
import { builderStopped, failure, OUT_OF_MEMORY } from "./problems";
import type { BuildOrder, BuiltImage } from "./wire";

/** What stands in for the address of an image or of a registry, and for a file, in {@link ownWords}. */
const ADDRESS = "<address>";
const FILE = "<file>";

/** What BuildKit says of a failure of its own, in the order a person can do something about it. */
const KNOWN_FAILURES: ReadonlyArray<readonly [RegExp, string, string]> = [
  [/no space left on device/i, "build_disk_full", "The build filled the server's disk."],
  [/cannot allocate memory|out of memory/i, "build_out_of_memory", OUT_OF_MEMORY],
  [
    /failed to push|error from registry.*push|unexpected status from (?:POST|PUT|PATCH) request/i,
    "image_not_sent",
    "The image was built, and a registry refused it.",
  ],
  [
    /no match for platform in manifest|no matching manifest for/i,
    "base_image_platform",
    "An image this one is built on is not made for the processor chosen.",
  ],
  [
    /manifest unknown|not found: manifest|<address>: not found|failed to resolve source metadata.*not found/i,
    "base_image_missing",
    "An image this one is built on does not exist, or is private.",
  ],
  [
    /pull access denied|failed to authorize|unauthorized|authentication required|insufficient_scope/i,
    "base_image_refused",
    "A registry refused an image this one is built on.",
  ],
  [
    /dockerfile parse error|unknown instruction|target stage .* could not be found/i,
    "dockerfile_invalid",
    "The Dockerfile can't be read as one.",
  ],
];

/** How a step ended, for one that was stopped for want of memory. */
const KILLED = /^(?:exit code: 137\b|signal: killed|cannot allocate memory)/i;
/** What stands in for a step whose program this server can't run. */
const WRONG_PROCESSOR = /(?:^|\s)exec \S+: exec format error$/;
/** Said by the CLI, first thing, of a BuildKit that hung up on it, or that ended its builds as it stopped. */
const HUNG_UP = /^(?:failed to receive status: )?(?:rpc error: code = )?(?:Unavailable|Canceled)\b/;
/** Not a step of any Dockerfile: the CLI starting the container of the builder. */
const BOOTING = /^\s*> \[internal\] booting buildkit:?\s*$/;
/** A registry's answer to somebody who has asked too much of it. */
const LIMITED = /(?:^|\s)toomanyrequests: |\b429 Too Many Requests\b|pull rate limit/i;
/** What BuildKit calls a step of its own that asks a registry for an image. */
const IMAGE_STEP =
  /^\s*> (?:\[[^\]]*\] )?(?:load metadata for |FROM |resolve image config for docker-image:\/\/)(\S+?):?\s*$/;
/** What BuildKit quotes comes from the Dockerfile, or from the repository. */
const QUOTED = /"(?:[^"\\]|\\.)*"/g;

/**
 * BuildKit's words without those it repeats, which somebody else chose: what it quotes, addresses, files, and
 * the images of the Dockerfile. One of them can be called `busybox:toomanyrequests`.
 */
const ownWords = (text: string, images: ReadonlySet<string>): string =>
  text
    .replaceAll(QUOTED, '""')
    .replaceAll(/\S+/g, (word) => {
      const bare = word.replace(/[:,]+$/, "");
      const stands = bare.startsWith("/") ? FILE : bare.includes("/") || images.has(bare) ? ADDRESS : bare;
      return `${stands}${word.slice(bare.length)}`;
    })
    .replace(/\S+(?=: failed to resolve source metadata for )/, ADDRESS);

/** The address of the registry an image is in, as it is written in a Dockerfile. */
const registryOf = (image: string): string => imageRepositoryOf(image).split("/", 1)[0] ?? "";

/** The registry whose answer ended a build: where it was sending the image, or was asking for one. */
function registryBehind(tail: readonly string[], reason: string): string | null {
  const image =
    /\bfailed to push (\S+?):?(?:\s|$)/.exec(reason)?.[1] ??
    tail.map((line) => IMAGE_STEP.exec(line)?.[1]).findLast((found) => found !== undefined) ??
    /\bfailed to resolve source metadata for (\S+?):?(?:\s|$)/.exec(reason)?.[1];
  return image === undefined ? null : registryOf(image);
}

/**
 * Why a build failed, out of what BuildKit prints last: ` > [runtime 4/7] RUN npm run build:`, what the step
 * printed, then a line of its own, `ERROR: failed to solve: process "..." did not complete successfully: exit
 * code: 1`. Only that line is BuildKit's word. A step prints what it likes, `429 Too Many Requests` or `out of
 * memory` among the results of its tests, and all that counts of one is how it ended. `images` are those the
 * Dockerfile names, as it names them.
 */
export function explainFailure(
  tail: readonly string[],
  images: readonly string[] = [],
): ReturnType<typeof failure> {
  const at = tail.findLastIndex((line) => line.startsWith("ERROR: "));
  const own = at === -1 ? "" : tail.slice(at).join("\n");
  const [, reason] = /^ERROR: (?:failed to build: )?(?:failed to solve: )?(.+)/.exec(own) ?? [];
  if (tail.some((line) => BOOTING.test(line))) {
    const said = (reason ?? "").slice(0, 400);
    return failure("builder_failed", `This server's builder did not start: ${said}`, { reason: said });
  }
  const [, ended] =
    /did not complete successfully: (?!.*did not complete successfully: )(.+)/.exec(reason ?? "") ?? [];
  const [, exitCode] = /^exit code: (\d+)/.exec(ended ?? "") ?? [];
  const step = tail.map((line) => /^\s*> \[[^\]]*\] (.+?):?\s*$/.exec(line)?.[1]).findLast((found) => found);
  const params = {
    ...(step === undefined ? {} : { step: step.slice(0, 300) }),
    ...(exitCode === undefined ? {} : { exitCode: Number(exitCode) }),
    ...(reason === undefined ? {} : { reason: reason.slice(0, 400) }),
  };
  if (ended !== undefined) {
    if (KILLED.test(ended)) {
      return failure("build_out_of_memory", OUT_OF_MEMORY, params);
    }
    if (tail.some((line) => WRONG_PROCESSOR.test(line))) {
      return failure(
        "build_wrong_processor",
        "The build ran a program made for a processor this server can't stand in for.",
        params,
      );
    }
  } else if (reason !== undefined) {
    if (HUNG_UP.test(reason)) {
      return builderStopped();
    }
    const said = ownWords(own, new Set(images));
    // Every image that needs that registry waits: it has to be known, and to have said so itself.
    const registry = LIMITED.test(said) ? registryBehind(tail, reason) : null;
    if (registry !== null) {
      return failure("registry_limited", `${registry} takes no more requests from this server for now.`, {
        ...params,
        registry,
      });
    }
    const known = KNOWN_FAILURES.find(([pattern]) => pattern.test(said));
    if (known !== undefined) {
      return failure(known[1], known[2], params);
    }
  }
  return step === undefined
    ? failure(
        "build_failed",
        reason === undefined ? "The build failed." : `The build failed: ${params.reason}`,
        params,
      )
    : failure("build_failed", `This step of the Dockerfile failed: ${params.step}`, params);
}

/** A path of the repository a build is about to use, or the reason it can't. */
async function inside<T>(code: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw error instanceof SourcePathError ? failure(code, error.message, { reason: error.message }) : error;
  }
}

/**
 * A base image named by its digest is only given to a build whose accounts may read it: the builder may hold
 * it already, from another project's build, and would hand it over without asking anybody.
 */
async function checkPinnedImages(
  deps: AppDeps,
  order: BuildOrder,
  images: readonly string[],
  ctx: WorkContext,
): Promise<void> {
  for (const image of new Set(images)) {
    const digest = image.split("@")[1] ?? "";
    if (!isDigest(digest)) {
      continue;
    }
    const address = registryOf(image);
    const repository = imageRepositoryOf(image).slice(address.length + 1);
    const { mirror } = order.builder;
    const places = address === "docker.io" && mirror !== null ? [mirror, address] : [address];
    let refusal: unknown = null;
    let found = false;
    for (const place of places) {
      try {
        const account = order.accounts.find((each) => each.address === place) ?? { address: place };
        found = (await registrySession(deps, account, ctx.signal).resolve(repository, digest)) !== null;
      } catch (error) {
        if (!(error instanceof RegistryError)) {
          throw error;
        }
        refusal = error;
      }
      if (found) {
        break;
      }
    }
    if (!found) {
      throw refusal === null
        ? failure("base_image_missing", `The registry has no ${image}.`, { image })
        : failure(
            "base_image_refused",
            `The registry would not say that this build may use ${image}: ${(refusal as Error).message}`,
            { image },
          );
    }
  }
}

/**
 * The registries a build is about to take images from. None when its Dockerfile can't be read, which the
 * build itself says better.
 */
export async function basesOf(
  tree: string,
  { dockerfile, arguments: given }: Pick<BuildOrder, "dockerfile" | "arguments">,
): Promise<string[]> {
  try {
    const path = await resolveInside(tree, dockerfile, "The Dockerfile");
    const values = given.filter(({ key }) => !isReservedBuildVariable(key));
    const { images } = readDockerfileImages(
      await readDockerfileText(path, dockerfile),
      new Map(values.map(({ key, value }) => [key, value])),
    );
    return [...new Set(images.map(registryOf))];
  } catch {
    return [];
  }
}

/** One field of BuildKit's `--output`, which is read as CSV. */
const quoted = (field: string): string => `"${field.replaceAll('"', '""')}"`;

/**
 * What the build runs. No value is in it: arguments and secrets are named, and read from the environment of
 * the process. The image goes to each registry by its digest alone: its names are given by the panel, once it
 * has looked at what they lead to.
 */
export function buildArguments(
  order: BuildOrder,
  paths: { dockerfile: string; context: string; metadata: string },
  names: { arguments: readonly string[]; secrets: readonly string[] },
): string[] {
  const repositories = order.targets.map(({ address, repository }) => `${address}/${repository}`);
  // A version is not built with what a branch left behind, nor one project's images with what another's did.
  const apart = order.ref.kind === "tag" ? `${order.project}:tag` : order.project;
  return [
    "buildx",
    "build",
    `--builder=${BUILDER}`,
    "--progress=plain",
    `--platform=${order.platform}`,
    `--file=${paths.dockerfile}`,
    ...(order.stage === "" ? [] : [`--target=${order.stage}`]),
    "--pull",
    ...(order.fresh ? ["--no-cache"] : []),
    // One image, and not a list that also holds how it was made: some registries and servers show or refuse
    // the rest as an image of an unknown processor. The panel keeps the trace itself.
    "--provenance=false",
    "--sbom=false",
    `--label=${OCI_REVISION_LABEL}=${order.commit}`,
    ...pinnedFrontend(apart),
    // Which cache a step was given counts for nothing when that cache has a name of its own: what the step
    // left is used again all the same. The hosts a step knows do count, by name.
    `--add-host=${apart.replace(":", ".")}.steps.invalid:127.0.0.1`,
    ...names.arguments.flatMap((name) => ["--build-arg", name]),
    ...names.secrets.flatMap((name) => ["--secret", `id=${name},env=${name}`]),
    `--metadata-file=${paths.metadata}`,
    `--output=type=image,${quoted(`name=${repositories.join(",")}`)},push-by-digest=true,name-canonical=true,push=true,oci-mediatypes=true`,
    "--",
    paths.context,
  ];
}

const metadataDigest = (text: string): string | null => {
  const said = (JSON.parse(text) as Record<string, unknown>)["containerimage.digest"];
  return typeof said === "string" && isDigest(said) ? said : null;
};

/** Leaves out the names that would steer the tools rather than reach the Dockerfile, and says so. */
function usable(values: readonly BuildVariable[], log: (line: string) => void): BuildVariable[] {
  const steering = values.filter(({ key }) => isReservedBuildVariable(key));
  if (steering.length > 0) {
    log(
      `Not passing to the build, these names steer the build tools: ${steering.map(({ key }) => key).join(", ")}`,
    );
  }
  return values.filter(({ key }) => !isReservedBuildVariable(key));
}

/**
 * Builds an image on this server from the files in `tree`, and sends it to its registries, where nothing leads
 * to it yet. The accounts it needed are gone from the server's disk when it ends.
 */
export function performBuild(
  deps: AppDeps,
  order: BuildOrder,
  tree: string,
  asked: WorkContext,
): Promise<BuiltImage> {
  return builderOf(deps).use(order.builder, order.platform, order.accounts, asked, async (builder, ctx) => ({
    digest: await withWorkFolder(deps, (work) => buildIn(deps, order, { tree, work }, ctx)),
    builder,
  }));
}

async function buildIn(
  deps: AppDeps,
  order: BuildOrder,
  { tree, work }: { tree: string; work: string },
  ctx: WorkContext,
): Promise<string> {
  const dockerfile = await inside("dockerfile_missing", async () => {
    const path = await resolveInside(tree, order.dockerfile, "The Dockerfile");
    await assertFile(path, "The Dockerfile", order.dockerfile);
    return path;
  });
  const context = await inside("context_missing", async () => {
    const path = await resolveInside(tree, order.context, "The build folder");
    await assertDirectory(path, "The build folder", order.context);
    return path;
  });

  const given = usable(order.arguments, ctx.log);
  const secrets = usable(order.secrets, ctx.log);
  const text = await readDockerfileText(dockerfile, order.dockerfile);
  const read = readDockerfileImages(text, new Map(given.map(({ key, value }) => [key, value])));
  const [refusal] = refusalsOf(read, order.project, false);
  if (refusal !== undefined) {
    const { code, message } = imageNotAllowed(refusal);
    throw failure(code, message, { reason: message });
  }
  await checkPinnedImages(deps, order, read.images, ctx);
  const declared = declaredBuildArgs(text);
  const unknown = given.filter(({ key }) => !declared.has(key));
  if (unknown.length > 0) {
    ctx.log(
      `This Dockerfile has no ARG named ${unknown.map(({ key }) => key).join(", ")}: they have no effect`,
    );
  }

  const dockerConfig = join(work, "docker-config");
  await writeBuildDockerConfig(dockerConfig, dockerCliEnv(deps).HOME ?? deps.config.dataDir, order.accounts);
  const redact = new Redactor();
  for (const { password, username } of order.accounts) {
    redact.addToken(password, username);
  }
  for (const { key, value } of secrets) {
    redact.addVariable(key, value);
  }
  const metadata = join(work, "metadata.json");
  ctx.log(
    `Building ${order.dockerfile} in ${order.context} for ${order.platform}${order.stage === "" ? "" : `, stage ${order.stage}`}${order.fresh ? ", with nothing kept from before" : ""}`,
  );
  if (given.length > 0) {
    ctx.log(`Arguments: ${given.map(({ key }) => key).join(", ")}`);
  }
  if (secrets.length > 0) {
    ctx.log(`Secrets: ${secrets.map(({ key }) => key).join(", ")}`);
  }
  const startedAt = deps.now();
  const endsAt = startedAt + deps.config.buildTimeoutMs;
  const attempt = async () => {
    const { exitCode, tail } = await deps.tools
      .run({
        command: "docker",
        args: buildArguments(
          order,
          { dockerfile, context, metadata },
          { arguments: given.map(({ key }) => key), secrets: secrets.map(({ key }) => key) },
        ),
        cwd: context,
        env: {
          ...Object.fromEntries([...given, ...secrets].map(({ key, value }) => [key, value])),
          // Last, so that nothing a build is given can set them.
          ...builderOf(deps).env(dockerConfig),
          EXPERIMENTAL_BUILDKIT_SOURCE_POLICY: "",
        },
        signal: ctx.signal,
        timeoutMs: endsAt - deps.now(),
        redact,
        onLine: ctx.log,
      })
      .catch((error: unknown) => {
        if (error instanceof ToolTimeoutError) {
          const minutes = Math.round(deps.config.buildTimeoutMs / 60_000);
          throw failure("build_timeout", `The build was stopped after ${minutes} minutes.`, { minutes });
        }
        throw error;
      });
    const isDone = exitCode === 0;
    return { isDone, tail, lack: isDone ? null : await lackBehind(deps, order, tail, ctx.signal) };
  };
  let ended = await attempt();
  // With less time left than it took, the second try would only end as one that takes too long.
  const hasTime = endsAt - deps.now() > deps.now() - startedAt;
  // A cut that passes would otherwise fail it for good, and leave somebody to start it again by hand.
  if (!ended.isDone && ended.lack === null && hasTime && lostNetwork(ended.tail)) {
    ctx.log("The network failed this build: trying again, once");
    ended = await attempt();
  }
  if (!ended.isDone) {
    throw ended.lack ?? explainFailure(ended.tail, [...read.images, ...read.frontends]);
  }
  const digest = metadataDigest(await readFile(metadata, "utf8"));
  if (digest === null) {
    throw failure("builder_failed", "The builder did not say which image it sent.");
  }
  ctx.log(`Built and sent ${digest}`);
  return digest;
}
