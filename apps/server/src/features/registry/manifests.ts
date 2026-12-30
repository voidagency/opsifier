import { createHash } from "node:crypto";
import { z } from "zod";
import { type AskRegistry, DIGEST } from "./client";
import type { HttpAnswer } from "./http";
import { type AskOptions, type RegistryRequest, RegistryUnreachableError } from "./transport";

/** What a list can name that is a manifest itself. Anything else it names is a file, as a layer is. */
const MANIFEST_TYPES = [
  "application/vnd.docker.distribution.manifest.v2+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.oci.image.index.v1+json",
];
/** To say that any will do. Without it a registry gives an image for several processors as one of them. */
export const MANIFESTS = MANIFEST_TYPES.join(", ");

const descriptor = z.object({
  mediaType: z.string().optional().catch(undefined),
  digest: z.string().regex(DIGEST),
  size: z.number().int().min(0).catch(0),
});
const content = z.object({
  config: descriptor.nullish(),
  layers: z.array(descriptor).nullish(),
  manifests: z.array(descriptor).nullish(),
  subject: descriptor.nullish(),
});

/** What a manifest names, each by its digest. */
export interface Cited {
  /** The images of a list, and the lists there are in it. */
  manifests: string[];
  /** The settings and the layers of an image, and what each takes. */
  files: Map<string, number>;
  /** What it says something about, as a signature does. */
  subject: string | null;
}

/** Something of one image, by its digest. */
export interface Named {
  image: string;
  digest: string;
}

export const keyOfNamed = ({ image, digest }: Named): string => `${image}@${digest}`;

export const distinct = (several: readonly Named[]): Named[] => [
  ...new Map(several.map((one) => [keyOfNamed(one), one])).values(),
];

function isWhatItsNameSays(digest: string, bytes: Buffer): boolean {
  const [algorithm = "", hex] = digest.split(":");
  return DIGEST.test(digest) && createHash(algorithm).update(bytes).digest("hex") === hex;
}

/** What a manifest names, going by its text. Null for one that is cut short, or is not the one it is taken for. */
export function readManifest(digest: string, bytes: Buffer): Cited | null {
  if (!isWhatItsNameSays(digest, bytes)) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    return null;
  }
  const read = content.safeParse(parsed);
  if (!read.success) {
    return null;
  }
  const { config, layers, manifests, subject } = read.data;
  const listed = manifests ?? [];
  const isManifest = ({ mediaType }: { mediaType?: string | undefined }): boolean =>
    mediaType === undefined || MANIFEST_TYPES.includes(mediaType);
  const files = [
    ...(config == null ? [] : [config]),
    ...(layers ?? []),
    ...listed.filter((one) => !isManifest(one)),
  ];
  return {
    manifests: listed.filter(isManifest).map((one) => one.digest),
    files: new Map(files.map((one) => [one.digest, one.size])),
    subject: subject?.digest ?? null,
  };
}

/** How many requests go over one connection. Each connection takes a program of its own to open. */
const REQUESTS_AT_ONCE = 100;

/** Asks as many things as there are, some at a time, and answers with all the answers in their order. */
export async function askInTurn(
  ask: AskRegistry,
  requests: readonly RegistryRequest[],
  options?: AskOptions,
): Promise<HttpAnswer[]> {
  const answers: HttpAnswer[] = [];
  for (let at = 0; at < requests.length; at += REQUESTS_AT_ONCE) {
    answers.push(...(await ask(requests.slice(at, at + REQUESTS_AT_ONCE), options)));
  }
  return answers;
}

/** A file of an image as it is on the registry's disk. Reading one is no download, even when it is a manifest. */
export const fileOf = ({ image, digest }: Named, method: "GET" | "HEAD"): RegistryRequest => ({
  method,
  path: `/v2/${image}/blobs/${digest}`,
  accept: "*/*",
});

/** Whether a file is there. A registry that says neither has said nothing. */
export function isThere({ status }: HttpAnswer): boolean {
  if (status !== 200 && status !== 404) {
    throw new RegistryUnreachableError(`The registry answered ${status} when it was asked for a file.`);
  }
  return status === 200;
}

/**
 * Reads manifests, and all that they name in their turn, however deep lists are in one another. By name, each
 * after what names it, and null for one that is not there or can't be read.
 */
export async function readCited(
  ask: AskRegistry,
  first: readonly Named[],
  options?: AskOptions,
): Promise<Map<string, Named & { cited: Cited | null }>> {
  const read = new Map<string, Named & { cited: Cited | null }>();
  let next = distinct(first);
  while (next.length > 0) {
    const answers = await askInTurn(
      ask,
      next.map((one) => fileOf(one, "GET")),
      options,
    );
    const found = next.map((one, index) => {
      const answer = answers[index];
      const cited = answer !== undefined && isThere(answer) ? readManifest(one.digest, answer.body) : null;
      return { ...one, cited };
    });
    for (const one of found) {
      read.set(keyOfNamed(one), one);
    }
    next = distinct(
      found.flatMap(({ image, cited }) => (cited?.manifests ?? []).map((digest) => ({ image, digest }))),
    ).filter((one) => !read.has(keyOfNamed(one)));
  }
  return read;
}
