import { createHash } from "node:crypto";

/**
 * What the panel asks a registry, whichever it is, in the words every one of them shares: which image a name
 * leads to, that it leads to another from now on, and whether an account may write. Always over HTTPS.
 */

/** A registry's address, and the account to use there. Without one, it is asked what it tells anybody. */
export interface RegistryAccount {
  address: string;
  username?: string;
  password?: string;
}

/**
 * `access`: it refused the account, or the account may not do this there. `missing`: it has no such image.
 * `silent`: it didn't answer, or not in a way that says anything. `refused`: it said no for a reason of its own.
 */
export type RegistryFailure = "access" | "missing" | "silent" | "refused";

export class RegistryError extends Error {
  override readonly name = "RegistryError";

  constructor(
    readonly kind: RegistryFailure,
    readonly address: string,
    message: string,
  ) {
    super(message);
  }
}

/** What an image is made of, byte for byte: its digest is that of exactly these bytes. */
export interface Manifest {
  digest: string;
  mediaType: string;
  bytes: Buffer;
}

export const INDEX_TYPES: readonly string[] = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
];
const MANIFEST_TYPES: readonly string[] = [
  ...INDEX_TYPES,
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
];

/** The standard has registries take manifests of at least this much, and nothing needs more. */
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
const MAX_ANSWER_BYTES = 1024 * 1024;
const TIMEOUT_MS = 30_000;
/** Docker Hub is called one way and reached at another. */
const HOSTS: Readonly<Record<string, string>> = { "docker.io": "registry-1.docker.io" };

export const isDigest = (value: string): boolean => /^sha256:[0-9a-f]{64}$/.test(value);
export const digestOf = (bytes: Buffer): string =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

type Rights = "pull" | "pull,push";

interface Ask {
  method: "GET" | "HEAD" | "PUT" | "POST" | "DELETE";
  /** Under the registry's `/v2/`, or a whole address it gave itself. */
  path: string;
  headers?: Record<string, string>;
  body?: Buffer;
  repository?: string;
  rights?: Rights;
}

interface Challenge {
  scheme: "basic" | "bearer";
  params: Record<string, string>;
}

/** What a registry wants before it answers, as it writes it in `WWW-Authenticate`. */
function readChallenge(header: string | null): Challenge | null {
  const [, scheme, rest = ""] = /^\s*(basic|bearer)\b(.*)$/is.exec(header ?? "") ?? [];
  if (scheme === undefined) {
    return null;
  }
  const params: Record<string, string> = {};
  for (const [, name = "", quoted, plain] of rest.matchAll(/([a-z_]+)=(?:"([^"]*)"|([^\s,]+))/gi)) {
    params[name.toLowerCase()] = quoted ?? plain ?? "";
  }
  return { scheme: scheme.toLowerCase() as Challenge["scheme"], params };
}

async function bytesOf(response: Response, limit: number): Promise<Buffer | null> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of (response.body ?? []) as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > limit) {
      return null;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** The reason a registry gives, in the form the standard asks of it. Never more than a line. */
async function reasonOf(response: Response): Promise<string | null> {
  const bytes = await bytesOf(response, MAX_ANSWER_BYTES).catch(() => null);
  try {
    const { errors } = JSON.parse(bytes?.toString("utf8") ?? "") as {
      errors?: Array<{ code?: unknown; message?: unknown }>;
    };
    const said = errors?.[0]?.message ?? errors?.[0]?.code;
    return typeof said === "string" && said !== "" ? said.replace(/\s+/g, " ").slice(0, 200) : null;
  } catch {
    return null;
  }
}

/**
 * One account at one registry, for as long as one piece of work takes: the passes the registry hands out are
 * kept here and nowhere else.
 */
export class RegistrySession {
  private readonly passes = new Map<string, string>();
  private readonly origin: string;

  constructor(
    private readonly account: RegistryAccount,
    private readonly fetch: Fetch,
    private readonly signal?: AbortSignal,
  ) {
    this.origin = `https://${HOSTS[account.address] ?? account.address}`;
  }

  private failure(kind: RegistryFailure, message: string): RegistryError {
    return new RegistryError(kind, this.account.address, message);
  }

  private async send(url: string, init: RequestInit): Promise<Response> {
    const limit = AbortSignal.timeout(TIMEOUT_MS);
    try {
      return await this.fetch(url, {
        ...init,
        headers: { "user-agent": "opsifier", ...(init.headers as Record<string, string>) },
        // What was meant for this registry goes to no other place it might name.
        redirect: "error",
        signal: this.signal === undefined ? limit : AbortSignal.any([this.signal, limit]),
      });
    } catch (error) {
      this.signal?.throwIfAborted();
      const cause = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
      const detail = typeof cause === "string" ? ` (${cause})` : "";
      throw this.failure("silent", `${this.account.address} did not answer${detail}.`);
    }
  }

  private basic(): string | null {
    const { username, password } = this.account;
    return username === undefined || password === undefined
      ? null
      : `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`;
  }

  /** Answers the registry's challenge, with a pass from the place it names when it wants one. */
  private async authorize(challenge: Challenge, repository: string | undefined, rights: Rights) {
    const own = this.basic();
    if (challenge.scheme === "basic") {
      if (own === null) {
        throw this.failure("access", `${this.account.address} only answers to those who have an account.`);
      }
      return own;
    }
    const { realm = "", service } = challenge.params;
    if (!URL.canParse(realm) || new URL(realm).protocol !== "https:") {
      throw this.failure(
        "refused",
        `${this.account.address} sends its passwords to an address that isn't safe.`,
      );
    }
    const url = new URL(realm);
    if (service !== undefined) {
      url.searchParams.set("service", service);
    }
    if (repository !== undefined) {
      url.searchParams.set("scope", `repository:${repository}:${rights}`);
    }
    const answer = await this.send(url.toString(), {
      method: "GET",
      headers: { accept: "application/json", ...(own === null ? {} : { authorization: own }) },
    });
    if (answer.status === 401 || answer.status === 403) {
      throw this.failure("access", `${this.account.address} refused this account.`);
    }
    if (!answer.ok) {
      throw this.failure("silent", `${this.account.address} answered ${answer.status} to the account.`);
    }
    const bytes = await bytesOf(answer, MAX_ANSWER_BYTES);
    let said: { token?: unknown; access_token?: unknown } = {};
    try {
      said = JSON.parse(bytes?.toString("utf8") ?? "") as typeof said;
    } catch {}
    const token = said.token ?? said.access_token;
    if (typeof token !== "string" || token === "") {
      throw this.failure("silent", `${this.account.address} gave no pass to the account.`);
    }
    return `Bearer ${token}`;
  }

  private async ask({ method, path, headers, body, repository, rights = "pull" }: Ask): Promise<Response> {
    const url = path.startsWith("https://") ? path : `${this.origin}/v2/${path}`;
    const key = `${repository ?? ""}:${rights}`;
    const attempt = () => {
      const pass = this.passes.get(key);
      return this.send(url, {
        method,
        ...(body === undefined ? {} : { body: new Uint8Array(body) }),
        headers: { ...headers, ...(pass === undefined ? {} : { authorization: pass }) },
      });
    };
    const first = await attempt();
    if (first.status !== 401) {
      return first;
    }
    // Either nothing was shown yet, or a pass that has run out since.
    const challenge = readChallenge(first.headers.get("www-authenticate"));
    if (challenge === null) {
      return first;
    }
    await first.body?.cancel().catch(() => {});
    this.passes.set(key, await this.authorize(challenge, repository, rights));
    return attempt();
  }

  /** What an answer that isn't the one hoped for means. */
  private async refusal(response: Response, what: string): Promise<RegistryError> {
    const { status } = response;
    const reason = await reasonOf(response);
    const said = reason === null ? "" : `: ${reason}`;
    if (status === 401 || status === 403) {
      return this.failure("access", `${this.account.address} does not let this account ${what}${said}.`);
    }
    if (status === 404) {
      return this.failure("missing", `${this.account.address} has nothing by that name${said}.`);
    }
    if (status === 429 || status >= 500) {
      return this.failure("silent", `${this.account.address} answered ${status}${said}.`);
    }
    return this.failure("refused", `${this.account.address} refused to ${what} (${status})${said}.`);
  }

  /** Signs in, and that is all: throws when the registry doesn't want this account. */
  async signIn(): Promise<void> {
    const response = await this.ask({ method: "GET", path: "" });
    if (!response.ok) {
      const refusal = await this.refusal(response, "sign in");
      // An address where something else answers is no registry.
      throw refusal.kind === "missing" || refusal.kind === "refused"
        ? this.failure("refused", `There is no registry at ${this.account.address}.`)
        : refusal;
    }
    await response.body?.cancel().catch(() => {});
  }

  /**
   * Asks to send something and takes it back before sending anything: the only way every registry has of
   * telling whether the account may.
   */
  async checkWrite(repository: string): Promise<void> {
    const asked = { repository, rights: "pull,push" as const };
    const response = await this.ask({ method: "POST", path: `${repository}/blobs/uploads/`, ...asked });
    if (!response.ok) {
      const refusal = await this.refusal(response, `write to ${repository}`);
      // Some have the repository made before anything is sent to it, and say so in this way.
      throw refusal.kind === "missing"
        ? this.failure("access", `${this.account.address} has no repository named ${repository}.`)
        : refusal;
    }
    await response.body?.cancel().catch(() => {});
    const location = response.headers.get("location");
    const opened = location === null ? null : new URL(location, `${this.origin}/v2/`);
    if (opened?.origin === this.origin) {
      const closed = await this.ask({ method: "DELETE", path: opened.toString(), ...asked }).catch(
        () => null,
      );
      await closed?.body?.cancel().catch(() => {});
    }
  }

  /** The digest a name leads to now. Null when the registry says it has none, and only then. */
  async resolve(repository: string, reference: string, rights: Rights = "pull"): Promise<string | null> {
    const response = await this.ask({
      method: "HEAD",
      path: `${repository}/manifests/${reference}`,
      headers: { accept: MANIFEST_TYPES.join(", ") },
      repository,
      rights,
    });
    await response.body?.cancel().catch(() => {});
    if (response.status === 404) {
      return null;
    }
    if (!response.ok) {
      throw await this.refusal(response, `read ${repository}`);
    }
    const said = response.headers.get("docker-content-digest");
    if (said !== null && isDigest(said)) {
      return said;
    }
    // Saying it is only recommended to registries: the bytes always tell.
    return (await this.read(repository, reference, rights))?.digest ?? null;
  }

  /** Null when the registry says it has no such image. */
  async read(repository: string, reference: string, rights: Rights = "pull"): Promise<Manifest | null> {
    const response = await this.ask({
      method: "GET",
      path: `${repository}/manifests/${reference}`,
      headers: { accept: MANIFEST_TYPES.join(", ") },
      repository,
      rights,
    });
    if (response.status === 404) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    if (!response.ok) {
      throw await this.refusal(response, `read ${repository}`);
    }
    const mediaType = (response.headers.get("content-type") ?? "").split(";")[0]?.trim() ?? "";
    const bytes = await bytesOf(response, MAX_MANIFEST_BYTES);
    if (bytes === null || !MANIFEST_TYPES.includes(mediaType)) {
      throw this.failure("refused", `${this.account.address} answered with something that is no image.`);
    }
    const digest = digestOf(bytes);
    if (isDigest(reference) && digest !== reference) {
      throw this.failure(
        "refused",
        `${this.account.address} answered with another image than the one asked.`,
      );
    }
    return { digest, mediaType, bytes };
  }

  /** Has a name lead to an image the repository already holds. The very same bytes keep the same digest. */
  async tag(repository: string, name: string, manifest: Manifest): Promise<void> {
    const response = await this.ask({
      method: "PUT",
      path: `${repository}/manifests/${name}`,
      headers: { "content-type": manifest.mediaType },
      body: manifest.bytes,
      repository,
      rights: "pull,push",
    });
    if (!response.ok) {
      throw await this.refusal(response, `write to ${repository}`);
    }
    await response.body?.cancel().catch(() => {});
    const said = response.headers.get("docker-content-digest");
    if (said !== null && isDigest(said) && said !== manifest.digest) {
      throw this.failure("refused", `${this.account.address} kept another image than the one it was sent.`);
    }
  }

  /** What a server downloads of the image, for one processor. Null when that can't be told. */
  async sizeOf(repository: string, manifest: Manifest, platform: string): Promise<number | null> {
    const parsed = JSON.parse(manifest.bytes.toString("utf8")) as {
      config?: { size?: number };
      layers?: Array<{ size?: number }>;
      manifests?: Array<{ digest?: string; platform?: { os?: string; architecture?: string } }>;
    };
    if (INDEX_TYPES.includes(manifest.mediaType)) {
      const one = parsed.manifests?.find(
        (entry) => `${entry.platform?.os}/${entry.platform?.architecture}` === platform,
      );
      const inner = one?.digest === undefined ? null : await this.read(repository, one.digest);
      return inner === null || INDEX_TYPES.includes(inner.mediaType)
        ? null
        : this.sizeOf(repository, inner, platform);
    }
    const sizes = [parsed.config?.size, ...(parsed.layers ?? []).map((layer) => layer.size)];
    return sizes.every((size) => typeof size === "number" && size >= 0)
      ? (sizes as number[]).reduce((total, size) => total + size, 0)
      : null;
  }
}
