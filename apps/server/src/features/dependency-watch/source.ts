import type { BranchSpec, DependencyRoot } from "@opsifier/contract";
import { z } from "zod";

const locks = {
  composer: "composer.lock",
  npm: "package-lock.json",
  yarn: "yarn.lock",
  pnpm: "pnpm-lock.yaml",
};
export const filesFor = (root: DependencyRoot) =>
  [root.manager === "composer" ? "composer.json" : "package.json", locks[root.manager]] as const;
export interface LockPair {
  root: DependencyRoot;
  manifest: string;
  lock: string;
}
const MAX_INPUT = 32 * 1024 * 1024;
const commitId = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/);

export async function readLimited(response: Response, limit: number): Promise<Buffer> {
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel();
    throw new Error("Missing, oversized or inaccessible response.");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > limit) throw new Error("Response exceeds its size limit.");
      chunks.push(part.value);
    }
    return Buffer.concat(chunks, bytes);
  } finally {
    await reader.cancel();
  }
}

/** Only use the provider's own API. Resolve the head once so the manifest and lock cannot come from different commits. */
async function reader(
  spec: BranchSpec,
  token: string | null,
  signal: AbortSignal,
  request: typeof fetch = fetch,
) {
  const github = spec.provider === "github";
  const base =
    (github ? "https://api.github.com/repos/" : "https://api.bitbucket.org/2.0/repositories/") +
    spec.repository;
  const branch = encodeURIComponent(spec.branch);
  let remaining = MAX_INPUT;
  async function get(path: string, raw: boolean, limit: number) {
    signal.throwIfAborted();
    const response = await request(base + path, {
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      headers: {
        accept: raw ? (github ? "application/vnd.github.raw+json" : "*/*") : "application/json",
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      },
    });
    const bytes = await readLimited(response, Math.min(remaining, limit));
    remaining -= bytes.length;
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  }
  const head = JSON.parse(
    await get(github ? `/branches/${branch}` : `/refs/branches/${branch}`, false, 1024 * 1024),
  );
  const commit = commitId.parse(github ? head?.commit?.sha : head?.target?.hash);
  return {
    commit,
    file: (path: string, limit: number) =>
      get(github ? `/contents/${path}?ref=${commit}` : `/src/${commit}/${path}`, true, limit),
  };
}
export async function readManifest(
  spec: BranchSpec,
  token: string | null,
  signal: AbortSignal,
  request: typeof fetch = fetch,
) {
  const { commit, file } = await reader(spec, token, signal, request);
  return { commit, raw: await file(".opsifier.yml", 128 * 1024) };
}

export async function readBranch(
  spec: BranchSpec,
  token: string | null,
  signal: AbortSignal,
  request: typeof fetch = fetch,
) {
  const { commit, file: read } = await reader(spec, token, signal, request);
  const pairs: LockPair[] = [];
  for (const root of spec.roots) {
    const file = (name: string, limit: number) => {
      const path = root.directory === "." ? name : `${root.directory}/${name}`;
      return read(path, limit);
    };
    const [manifest, lock] = filesFor(root);
    pairs.push({
      root,
      manifest: await file(manifest, 1024 * 1024),
      lock: await file(lock, 16 * 1024 * 1024),
    });
  }
  return { commit, pairs };
}
