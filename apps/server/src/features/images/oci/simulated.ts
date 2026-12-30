import { digestOf, type Fetch, isDigest } from "./client";

const MANIFEST = "application/vnd.oci.image.manifest.v1+json";
const INDEX = "application/vnd.oci.image.index.v1+json";
/** Where Docker Hub is reached, for whoever calls it by its name. */
const REACHED_AT: Readonly<Record<string, string>> = { "docker.io": "registry-1.docker.io" };
/** The one password a simulated registry never takes, to see what a refusal looks like. */
export const REFUSED_PASSWORD = "refused";

interface Held {
  mediaType: string;
  bytes: Buffer;
}

interface Repository {
  manifests: Map<string, Held>;
  tags: Map<string, string>;
}

export interface SimulatedImage {
  /** The size of each layer, in bytes. */
  layers: readonly number[];
  /** Whatever makes it another image than one with the same layers. */
  content?: string;
}

const manifestOf = ({ layers, content = "" }: SimulatedImage): Buffer =>
  Buffer.from(
    JSON.stringify({
      schemaVersion: 2,
      mediaType: MANIFEST,
      config: {
        mediaType: "application/vnd.oci.image.config.v1+json",
        digest: digestOf(Buffer.from(`config ${content}`)),
        size: 1000,
      },
      layers: layers.map((size, index) => ({
        mediaType: "application/vnd.oci.image.layer.v1.tar+gzip",
        digest: digestOf(Buffer.from(`layer ${index} ${size} ${content}`)),
        size,
      })),
    }),
  );

const said = (status: number, code: string, message: string, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ errors: [{ code, message }] }), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

/**
 * A registry that lives in memory, for tests and for a panel without Docker. It answers the calls of the
 * standard protocol as the real ones do, so that what talks to it is what talks to them.
 */
export class SimulatedRegistry {
  private readonly held = new Map<string, Repository>();
  private readonly passes = new Map<string, { repository: string; rights: string[] }>();
  /** The accounts it knows, by name, with their passwords. Null lets in anybody but {@link REFUSED_PASSWORD}. */
  accounts: Map<string, string> | null = null;
  /** `basic` takes the password on every call. `bearer` has it traded for a pass first, somewhere else. */
  scheme: "bearer" | "basic" = "bearer";
  /** Where passes are handed out, as the registry says. */
  realm: string;
  /** Repositories nobody may write to. */
  readonly readOnly = new Set<string>();
  /** Repositories anybody can read without an account. */
  readonly open = new Set<string>();
  /** Says the digest of what it answers with, which registries only should. */
  saysDigests = true;
  /** Answers instead of the registry when it returns something. */
  handler: ((method: string, path: string) => Response | undefined) | undefined;
  /** Every call that reached it, as `METHOD path`. */
  readonly calls: string[] = [];
  /** How often a password was shown to it, and to the place that hands out passes. */
  readonly passwordsSeen = { registry: 0, passes: 0 };

  constructor(readonly address: string) {
    this.realm = `https://auth.${address}/token`;
  }

  private repository(name: string): Repository {
    const known = this.held.get(name) ?? { manifests: new Map(), tags: new Map() };
    this.held.set(name, known);
    return known;
  }

  /** Takes in an image as a build would send it, by its digest alone, and returns that. */
  push(repository: string, image: SimulatedImage): string {
    const bytes = manifestOf(image);
    const digest = digestOf(bytes);
    this.repository(repository).manifests.set(digest, { mediaType: MANIFEST, bytes });
    return digest;
  }

  /** The same for one made for several processors, or with what says how it was built next to it. */
  pushIndex(repository: string, images: Readonly<Record<string, SimulatedImage>>): string {
    const manifests = Object.entries(images).map(([platform, image]) => {
      const [os, architecture] = platform.split("/");
      const bytes = manifestOf(image);
      return {
        mediaType: MANIFEST,
        digest: this.push(repository, image),
        size: bytes.length,
        platform: { os, architecture },
      };
    });
    const bytes = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: INDEX, manifests }));
    const digest = digestOf(bytes);
    this.repository(repository).manifests.set(digest, { mediaType: INDEX, bytes });
    return digest;
  }

  /** Has a name lead to an image it holds, as somebody else could have done. */
  name(repository: string, tag: string, digest: string): void {
    this.repository(repository).tags.set(tag, digest);
  }

  /** What each name leads to. */
  tags(repository: string): Record<string, string> {
    return Object.fromEntries(this.held.get(repository)?.tags ?? []);
  }

  private accountOf(authorization: string | null): string | null {
    const [, encoded] = /^Basic (.+)$/.exec(authorization ?? "") ?? [];
    if (encoded === undefined) {
      return null;
    }
    const text = Buffer.from(encoded, "base64").toString("utf8");
    const name = text.slice(0, text.indexOf(":"));
    const password = text.slice(name.length + 1);
    const known =
      this.accounts === null ? password !== REFUSED_PASSWORD : this.accounts.get(name) === password;
    return known ? name : null;
  }

  /** The place that trades a password for a pass, which opens one repository for a while. */
  handOut(url: URL, headers: Headers): Response {
    const [, repository = "", rights = ""] = (url.searchParams.get("scope") ?? "").split(":");
    const authorization = headers.get("authorization");
    this.passwordsSeen.passes += authorization === null ? 0 : 1;
    if (authorization !== null && this.accountOf(authorization) === null) {
      return said(401, "UNAUTHORIZED", "incorrect username or password");
    }
    const token = `pass-${this.passes.size + 1}`;
    this.passes.set(token, {
      repository,
      // Anybody gets a pass, which opens nothing but what anybody may read.
      rights: rights
        .split(",")
        .filter((right) =>
          authorization === null
            ? right === "pull" && this.open.has(repository)
            : right === "pull" || !this.readOnly.has(repository),
        ),
    });
    return Response.json({ token });
  }

  private refusal(authorization: string | null, repository: string, right: "pull" | "push"): Response | null {
    const wanted = repository === "" ? "" : `,scope="repository:${repository}:${right}"`;
    if (this.scheme === "basic") {
      if (authorization !== null) {
        this.passwordsSeen.registry += 1;
      }
      if (this.accountOf(authorization) === null) {
        return said(401, "UNAUTHORIZED", "authentication required", {
          "www-authenticate": `Basic realm="${this.address}"`,
        });
      }
      return right === "push" && this.readOnly.has(repository)
        ? said(403, "DENIED", "requested access to the resource is denied")
        : null;
    }
    const [, token = ""] = /^Bearer (.+)$/.exec(authorization ?? "") ?? [];
    const pass = this.passes.get(token);
    const opens =
      pass !== undefined &&
      (repository === "" || (pass.repository === repository && pass.rights.includes(right)));
    return opens
      ? null
      : said(401, "UNAUTHORIZED", "authentication required", {
          "www-authenticate": `Bearer realm="${this.realm}",service="${this.address}"${wanted}`,
        });
  }

  /** Forgets the passes it gave, as if their time had run out. */
  expirePasses(): void {
    this.passes.clear();
  }

  async answer(url: URL, init: RequestInit): Promise<Response> {
    const method = init.method ?? "GET";
    const headers = new Headers(init.headers);
    const path = url.pathname.replace(/^\/v2\//, "");
    this.calls.push(`${method} ${path}`);
    const instead = this.handler?.(method, path);
    if (instead !== undefined) {
      return instead;
    }
    const [, repository = "", rest = ""] =
      /^(.+?)\/((?:manifests|blobs)\/.+)$/.exec(path === "" ? "" : path) ?? [];
    const writes = method !== "GET" && method !== "HEAD";
    const refused = this.refusal(headers.get("authorization"), repository, writes ? "push" : "pull");
    if (refused !== null) {
      return refused;
    }
    if (path === "") {
      return Response.json({});
    }
    if (rest === "blobs/uploads/" && method === "POST") {
      return new Response(null, {
        status: 202,
        headers: { location: `/v2/${repository}/blobs/uploads/session-${this.calls.length}` },
      });
    }
    if (rest.startsWith("blobs/uploads/session-") && method === "DELETE") {
      return new Response(null, { status: 204 });
    }
    const reference = /^manifests\/(.+)$/.exec(rest)?.[1];
    if (reference === undefined) {
      return said(404, "NAME_UNKNOWN", "repository name not known to registry");
    }
    if (method === "PUT") {
      const bytes = Buffer.from(await new Response(init.body).arrayBuffer());
      const digest = digestOf(bytes);
      const known = this.repository(repository);
      known.manifests.set(digest, { mediaType: headers.get("content-type") ?? "", bytes });
      if (!isDigest(reference)) {
        known.tags.set(reference, digest);
      }
      return new Response(null, {
        status: 201,
        headers: this.saysDigests ? { "docker-content-digest": digest } : {},
      });
    }
    const known = this.held.get(repository);
    const digest = isDigest(reference) ? reference : known?.tags.get(reference);
    const found = digest === undefined ? undefined : known?.manifests.get(digest);
    if (digest === undefined || found === undefined) {
      return said(404, "MANIFEST_UNKNOWN", "manifest unknown");
    }
    return new Response(method === "HEAD" ? null : new Uint8Array(found.bytes), {
      headers: {
        "content-type": found.mediaType,
        ...(this.saysDigests ? { "docker-content-digest": digest } : {}),
      },
    });
  }
}

/** Every registry there could be, each made the first time somebody calls it. */
export class SimulatedRegistries {
  private readonly known = new Map<string, SimulatedRegistry>();

  at(address: string): SimulatedRegistry {
    const registry = this.known.get(address) ?? new SimulatedRegistry(address);
    this.known.set(address, registry);
    return registry;
  }

  readonly fetch: Fetch = async (address, init) => {
    init.signal?.throwIfAborted();
    const url = new URL(address);
    const reached = Object.entries(REACHED_AT).find(([, host]) => host === url.host)?.[0] ?? url.host;
    const handsOut = [...this.known.values()].find(
      ({ realm }) => address.startsWith(`${realm}?`) || address === realm,
    );
    return handsOut === undefined
      ? this.at(reached).answer(url, init)
      : handsOut.handOut(url, new Headers(init.headers));
  };
}
