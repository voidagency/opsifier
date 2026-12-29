import { createHash } from "node:crypto";
import bcrypt from "bcryptjs";

/**
 * A stand-in for Zot 2.1, for tests and for `OPSIFIER_DRIVER=fake`. It goes by the real `config.json` and
 * `htpasswd` the panel wrote, and gives the answers that were read from a real one: what the panel gets
 * wrong about its rules or its answers has to show here as well.
 */

interface Policy {
  users: string[];
  actions: string[];
}

interface ZotConfig {
  http: {
    compat?: string[];
    accessControl: {
      repositories: Record<string, { policies: Policy[] }>;
      adminPolicy: Policy;
    };
  };
  extensions: { search: { enable: boolean }; ui: { enable: boolean } };
}

const escaped = (text: string): string => text.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&");

/**
 * Whether a name matches a pattern the way Zot reads one: `*` stops at a `/`, `**` alone between two of them
 * does not, `x/**` takes in `x` as well, and brackets stand for one of the characters they hold.
 */
export function globMatches(pattern: string, name: string): boolean {
  let source = "";
  let at = 0;
  while (at < pattern.length) {
    const rest = pattern.slice(at);
    const startsPart = at === 0 || pattern[at - 1] === "/";
    if (rest === "/**") {
      source += "(?:/.*)?";
      at += 3;
    } else if (startsPart && rest === "**") {
      source += ".*";
      at += 2;
    } else if (startsPart && rest.startsWith("**/")) {
      source += "(?:.*/)?";
      at += 3;
    } else if (rest.startsWith("*")) {
      source += "[^/]*";
      at += /^\*+/.exec(rest)?.[0].length ?? 1;
    } else if (rest.startsWith("[")) {
      const choice = /^\[([^\]]+)\]/.exec(rest)?.[1];
      if (choice === undefined) {
        throw new Error(`Zot would refuse the pattern ${pattern}`);
      }
      source += `[${escaped(choice)}]`;
      at += choice.length + 2;
    } else if (/^[?{}\\]/.test(rest)) {
      throw new Error(`The pattern ${pattern} holds something this stand-in doesn't know`);
    } else {
      source += escaped(rest[0] ?? "");
      at += 1;
    }
  }
  return new RegExp(`^${source}$`).test(name);
}

const allows = (policies: readonly Policy[], user: string, action: string): boolean =>
  policies.some(({ users, actions }) => users.includes(user) && actions.includes(action));

/**
 * Whether an account may do something to an image. The longest pattern that matches decides, without a look
 * at the others. Zot goes through them in no given order, so between two as long that disagree the answer
 * would change from one start to the next: that is a mistake in what the panel wrote, and fails here.
 */
export function mayDo(config: ZotConfig, user: string, action: string, image: string): boolean {
  const { repositories, adminPolicy } = config.http.accessControl;
  const matching = Object.keys(repositories).filter((pattern) => globMatches(pattern, image));
  const longest = Math.max(0, ...matching.map((pattern) => pattern.length));
  const deciding = matching.filter((pattern) => pattern.length === longest);
  const answers = new Set(
    deciding.map((pattern) => allows(repositories[pattern]?.policies ?? [], user, action)),
  );
  if (answers.size > 1) {
    throw new Error(`For ${image}, Zot would pick one of ${deciding.join(" and ")} at random`);
  }
  return answers.has(true) || allows([adminPolicy], user, action);
}

export interface SimulatedTag {
  tag: string;
  digest: string;
  bytes: number;
  pushedAt: string;
  builtAt: string;
  downloads: number;
  platforms: ReadonlyArray<{ os: string; arch: string }>;
}

export interface ZotRequest {
  method: string;
  path: string;
  headers: Readonly<Record<string, string>>;
  body: string;
}

export interface ZotAnswer {
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
}

const refused = (status: 401 | 403 | 404, code: string): ZotAnswer => ({
  status,
  ...(status === 401 ? { headers: { "Www-Authenticate": 'Basic realm="Authorization Required"' } } : {}),
  body: { errors: [{ code, message: code.toLowerCase().replaceAll("_", " "), detail: {} }] },
});

const digestOf = (text: string): string => `sha256:${createHash("sha256").update(text).digest("hex")}`;

const sumOf = (values: readonly number[]): number => values.reduce((sum, value) => sum + value, 0);

/** Tags of one image have most of their layers in common, which are kept once. */
const sizeTogether = (tags: readonly SimulatedTag[]): number => {
  const sizes = tags.map(({ bytes }) => bytes);
  const largest = Math.max(0, ...sizes);
  return Math.round(largest + (sumOf(sizes) - largest) * 0.35);
};

const latestFirst = (tags: readonly SimulatedTag[]): SimulatedTag[] =>
  [...tags].sort((a, b) => b.pushedAt.localeCompare(a.pushedAt));

export class SimulatedZot {
  readonly images = new Map<string, SimulatedTag[]>();

  /** What it goes by is read again for each request, as a real one does within a second or two of a change. */
  constructor(private readonly settings: () => { config: string; passwords: string } | null) {}

  /** What a push leaves behind. Sent again, a tag is another image and the one before has no name left. */
  push(
    image: string,
    tag: string,
    at: { pushedAt: string; builtAt?: string; bytes?: number; downloads?: number; arch?: readonly string[] },
  ): SimulatedTag {
    const pushed: SimulatedTag = {
      tag,
      digest: digestOf(`${image}:${tag}@${at.pushedAt}`),
      bytes: at.bytes ?? 100_000_000,
      pushedAt: at.pushedAt,
      builtAt: at.builtAt ?? at.pushedAt,
      downloads: at.downloads ?? 0,
      platforms: (at.arch ?? ["amd64"]).map((arch) => ({ os: "linux", arch })),
    };
    const others = (this.images.get(image) ?? []).filter((existing) => existing.tag !== tag);
    this.images.set(image, [...others, pushed]);
    return pushed;
  }

  answer(request: ZotRequest): ZotAnswer {
    const settings = this.settings();
    if (settings === null) {
      throw new Error("Zot would not start: it has no settings to read");
    }
    const config = JSON.parse(settings.config) as ZotConfig;
    const user = this.identify(settings.passwords, request.headers.authorization);
    if (user === null) {
      return refused(401, "UNAUTHORIZED");
    }
    const may = (action: string, image: string) => mayDo(config, user, action, image);
    const [path = ""] = request.path.split("?", 1);
    if (request.method === "GET" && path === "/v2/") {
      return { status: 200, body: {} };
    }
    if (request.method === "GET" && path === "/v2/_catalog") {
      return {
        status: 200,
        body: { repositories: [...this.images.keys()].filter((name) => may("read", name)) },
      };
    }
    if (request.method === "POST" && path === "/v2/_zot/ext/search") {
      return config.extensions.search.enable
        ? { status: 200, body: this.search(request.body, (image) => may("read", image)) }
        : refused(404, "NOT_FOUND");
    }
    const tags = /^\/v2\/(.+)\/tags\/list$/.exec(path)?.[1];
    if (request.method === "GET" && tags !== undefined) {
      return this.listTags(tags, may);
    }
    const [, image, reference] = /^\/v2\/(.+)\/manifests\/([^/]+)$/.exec(path) ?? [];
    if (image !== undefined && reference !== undefined) {
      return this.manifest(request.method, image, reference, may);
    }
    const upload = /^\/v2\/(.+)\/blobs\/uploads\/$/.exec(path)?.[1];
    if (request.method === "POST" && upload !== undefined) {
      return may("create", upload) ? { status: 202 } : refused(403, "DENIED");
    }
    return refused(404, "NOT_FOUND");
  }

  private identify(passwords: string, authorization = ""): string | null {
    const [scheme, encoded = ""] = authorization.split(" ");
    const [, name = "", password = ""] =
      /^([^:]*):(.*)$/s.exec(Buffer.from(encoded, "base64").toString("utf8")) ?? [];
    const line = passwords.split("\n").find((entry) => entry.startsWith(`${name}:`));
    if (scheme !== "Basic" || name === "" || line === undefined) {
      return null;
    }
    return bcrypt.compareSync(password, line.slice(name.length + 1)) ? name : null;
  }

  private listTags(image: string, may: (action: string, image: string) => boolean): ZotAnswer {
    if (!may("read", image)) {
      return refused(403, "DENIED");
    }
    const tags = this.images.get(image);
    return tags === undefined
      ? refused(404, "NAME_UNKNOWN")
      : { status: 200, body: { name: image, tags: tags.map(({ tag }) => tag).sort() } };
  }

  private manifest(
    method: string,
    image: string,
    reference: string,
    may: (action: string, image: string) => boolean,
  ): ZotAnswer {
    if (!may(method === "DELETE" ? "delete" : "read", image)) {
      return refused(403, "DENIED");
    }
    const tags = this.images.get(image) ?? [];
    const found = tags.find(({ tag, digest }) => tag === reference || digest === reference);
    if (found === undefined) {
      return refused(404, "MANIFEST_UNKNOWN");
    }
    if (method !== "DELETE") {
      return { status: 200, headers: { "Docker-Content-Digest": found.digest }, body: { schemaVersion: 2 } };
    }
    const left = tags.filter(({ tag }) => tag !== found.tag);
    if (left.length === 0) {
      this.images.delete(image);
    } else {
      this.images.set(image, left);
    }
    return { status: 202 };
  }

  /** The two questions the panel asks, and an error for any other, as from a query that names what isn't there. */
  private search(body: string, mayRead: (image: string) => boolean): unknown {
    const { query } = JSON.parse(body) as { query: string };
    const list =
      /^\{RepoListWithNewestImage\(requestedPage:\{limit:(\d+),offset:(\d+),sortBy:UPDATE_TIME\}\)/.exec(
        query,
      );
    if (list !== null) {
      const images = [...this.images]
        .filter(([name]) => mayRead(name))
        .map(([name, tags]) => ({ name, tags: latestFirst(tags) }))
        .sort((a, b) => (b.tags[0]?.pushedAt ?? "").localeCompare(a.tags[0]?.pushedAt ?? ""));
      const offset = Number(list[2]);
      return {
        data: {
          RepoListWithNewestImage: {
            Page: { TotalCount: images.length },
            Results: images.slice(offset, offset + Number(list[1])).map(({ name, tags }) => ({
              Name: name,
              LastUpdated: tags[0]?.pushedAt,
              Size: String(sizeTogether(tags)),
              DownloadCount: sumOf(tags.map(({ downloads }) => downloads)),
              NewestImage: { Tag: tags[0]?.tag },
            })),
          },
        },
      };
    }
    const image = /^\{ImageList\(repo:"([^"]+)"\)/.exec(query)?.[1];
    if (image !== undefined) {
      const tags = mayRead(image) ? latestFirst(this.images.get(image) ?? []) : [];
      return {
        data: {
          ImageList: {
            Results: tags.map((tag) => ({
              Tag: tag.tag,
              Digest: tag.digest,
              Size: String(tag.bytes),
              PushTimestamp: tag.pushedAt,
              TaggedTimestamp: tag.pushedAt,
              LastUpdated: tag.builtAt,
              DownloadCount: tag.downloads,
              Manifests: tag.platforms.map(({ os, arch }) => ({ Platform: { Os: os, Arch: arch } })),
            })),
          },
        },
      };
    }
    return { errors: [{ message: "Cannot query field", extensions: { code: "GRAPHQL_VALIDATION_FAILED" } }] };
  }
}
