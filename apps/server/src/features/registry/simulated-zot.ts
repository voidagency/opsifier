import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
  extensions: {
    search: { enable: boolean };
    ui: { enable: boolean };
    sync?: {
      enable: boolean;
      credentialsFile: string;
      registries: Array<{ urls: string[]; onDemand: boolean; pollInterval?: string; tlsVerify?: boolean }>;
    };
  };
}

/** The files it finds in its settings folder. The last is there for one that copies another. */
export interface ZotFiles {
  config: string;
  passwords: string;
  source: string | null;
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

export interface SimulatedLayer {
  digest: string;
  bytes: number;
}

export interface SimulatedTag {
  tag: string;
  digest: string;
  bytes: number;
  /** When what it names was first there. */
  pushedAt: string;
  /** When its image first had a tag of that name. */
  taggedAt: string;
  builtAt: string;
  downloads: number;
  downloadedAt: string | null;
}

interface SimulatedManifest {
  type: string;
  /** As it was sent: its digest is that of this very text. */
  text: string;
  sentAt: string;
  /** What an image takes, its layers included. A list of images takes nothing worth a word. */
  bytes: number;
}

interface SimulatedFile {
  bytes: number;
  /** What is in it, for the settings of an image. Of a layer only the size is known. */
  text?: string;
}

/** What its disk holds of one image: all it was ever sent, whatever its tags name today. */
interface Contents {
  /** Images and lists of images, by digest. */
  manifests: Map<string, SimulatedManifest>;
  /** The settings and the layers of the images, by digest. */
  files: Map<string, SimulatedFile>;
}

interface Platform {
  os: string;
  architecture: string;
}

interface Descriptor {
  mediaType: string;
  digest: string;
  size: number;
  platform?: Platform;
}

interface Written {
  config?: Descriptor;
  layers?: Descriptor[];
  manifests?: Descriptor[];
}

const IMAGE = "application/vnd.oci.image.manifest.v1+json";
export const LIST_OF_IMAGES = "application/vnd.oci.image.index.v1+json";
const SETTINGS = "application/vnd.oci.image.config.v1+json";
const LAYER = "application/vnd.oci.image.layer.v1.tar+gzip";

const written = (text: string): Written => JSON.parse(text) as Written;
/** What an image is made of. A list has none of it: what it names are images. */
const filesOf = ({ config, layers = [] }: Written): Descriptor[] =>
  config === undefined ? layers : [config, ...layers];

/** What it says of a version nobody downloaded. */
const NEVER = "0001-01-01T00:00:00Z";
/** The settings of an image and the list of its layers. */
const OWN_BYTES = 1000;
const BASE_BYTES = 30_000_000;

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
  /** Something it was sent, given back as it is. */
  text?: string;
}

const refused = (status: 401 | 403 | 404 | 405, code: string): ZotAnswer => ({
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

/** Images start from the same base, and have the rest to themselves. */
function layersOf(name: string, bytes: number): SimulatedLayer[] {
  const base = Math.min(Math.floor(bytes / 2), BASE_BYTES);
  return [
    { digest: digestOf(`base of ${base}`), bytes: base },
    { digest: digestOf(`rest of ${name}`), bytes: Math.max(0, bytes - base - OWN_BYTES) },
  ];
}

const listOf = (manifests: readonly Descriptor[]): string =>
  JSON.stringify({ schemaVersion: 2, mediaType: LIST_OF_IMAGES, manifests });

type Selection = Map<string, Selection | null>;

/** `{Page{TotalCount} Results{Name}}`, as what a question asks for. */
function readSelection(text: string): Selection {
  const tokens = text.match(/[{}]|\w+/g) ?? [];
  let at = 1;
  const read = (): Selection => {
    const fields: Selection = new Map();
    for (let token = tokens[at]; token !== "}"; token = tokens[at]) {
      if (token === undefined || token === "{") {
        throw new Error(`Zot would not read this question: ${text}`);
      }
      at += 1;
      const goesOn = tokens[at] === "{";
      at += goesOn ? 1 : 0;
      fields.set(token, goesOn ? read() : null);
    }
    at += 1;
    return fields;
  };
  return read();
}

class UnknownField extends Error {}

/** What was asked for of an answer and nothing else, or a refusal of what there is none of. */
function pick(value: unknown, fields: Selection): unknown {
  if (Array.isArray(value)) {
    return value.map((one) => pick(one, fields));
  }
  const known = value as Record<string, unknown>;
  return Object.fromEntries(
    [...fields].map(([name, inner]) => {
      if (!(name in known)) {
        throw new UnknownField(name);
      }
      return [name, inner === null ? known[name] : pick(known[name], inner)];
    }),
  );
}

interface FoundImage extends Platform {
  digest: string;
  bytes: number;
  layers: readonly SimulatedLayer[];
}

const describeTag = (
  image: string,
  tag: SimulatedTag,
  found: readonly FoundImage[],
): Record<string, unknown> => ({
  RepoName: image,
  Tag: tag.tag,
  Digest: tag.digest,
  Size: String(sumOf(found.map(({ bytes }) => bytes))),
  PushTimestamp: tag.pushedAt,
  TaggedTimestamp: tag.taggedAt,
  LastUpdated: tag.builtAt,
  LastPullTimestamp: tag.downloadedAt ?? NEVER,
  DownloadCount: tag.downloads,
  Manifests: found.map(({ os, architecture, digest, bytes, layers }) => ({
    Digest: digest,
    Size: String(bytes),
    Platform: { Os: os, Arch: architecture },
    Layers: layers.map((layer) => ({ Digest: layer.digest, Size: String(layer.bytes) })),
  })),
});

export class SimulatedZot {
  private folder: string | null = null;
  readonly images = new Map<string, SimulatedTag[]>();
  readonly contents = new Map<string, Contents>();
  /** The password of each hash, once it was found to be right. */
  private readonly known = new Map<string, string>();

  /** What it goes by is read again for each request, as a real one does within a second or two of a change. */
  constructor(
    private readonly settings: () => ZotFiles | null,
    private readonly now: () => number = Date.now,
    /** The registry that answers on an address, for one that copies it. Null when none does. */
    private readonly reach: (url: string) => SimulatedZot | null = () => null,
  ) {}

  /** From now on its manifests are in this folder too, where a real one has them. */
  keepOn(folder: string): void {
    if (this.folder !== folder) {
      this.folder = folder;
      this.write();
    }
  }

  private write(): void {
    for (const [image, { manifests }] of this.folder === null ? [] : this.contents) {
      const place = join(this.folder ?? "", ...image.split("/"));
      const blobs = join(place, "blobs", "sha256");
      mkdirSync(blobs, { recursive: true });
      const nameOf = (digest: string) => digest.slice("sha256:".length);
      for (const [digest, { text, sentAt }] of manifests) {
        const file = join(blobs, nameOf(digest));
        if (!existsSync(file)) {
          writeFileSync(file, text);
          utimesSync(file, new Date(sentAt), new Date(sentAt));
        }
      }
      const kept = new Set([...manifests.keys()].map(nameOf));
      for (const name of readdirSync(blobs).filter((one) => !kept.has(one))) {
        rmSync(join(blobs, name));
      }
      const entryOf = (digest: string) => {
        const { type = "", text = "" } = manifests.get(digest) ?? {};
        return { mediaType: type, digest, size: text.length };
      };
      const tags = this.images.get(image) ?? [];
      const named = new Set(tags.map(({ digest }) => digest));
      const entries = [
        ...tags.map(({ tag, digest }) => ({
          ...entryOf(digest),
          annotations: { "org.opencontainers.image.ref.name": tag },
        })),
        ...[...manifests.keys()].filter((digest) => !named.has(digest)).map(entryOf),
      ];
      writeFileSync(join(place, "index.json"), JSON.stringify({ schemaVersion: 2, manifests: entries }));
    }
  }

  /** What a push leaves behind. Sent again, a tag is another image and the one before has no name left. */
  push(
    image: string,
    tag: string,
    at: {
      pushedAt: string;
      builtAt?: string;
      bytes?: number;
      downloads?: number;
      downloadedAt?: string;
      arch?: readonly string[];
      /** By name and size. What another version has under the same name is the same layer. */
      layers?: Readonly<Record<string, number>>;
      /** With how it was built, which Docker sends along as one more image: so even one image is a list. */
      attested?: boolean;
    },
  ): SimulatedTag {
    const name = `${image}:${tag}@${at.pushedAt}`;
    const archs = at.arch ?? ["amd64"];
    const given =
      at.layers === undefined
        ? undefined
        : Object.entries(at.layers).map(([layer, bytes]) => ({ digest: digestOf(layer), bytes }));
    const bytes =
      at.bytes ?? (given === undefined ? 100_000_000 : sumOf(given.map((layer) => layer.bytes)) + OWN_BYTES);
    const share = Math.round(bytes / archs.length);
    const put = (platform: Platform, layers: readonly SimulatedLayer[], size: number): Descriptor => {
      const { files } = this.contentsOf(image);
      const text = JSON.stringify({ ...platform, created: at.builtAt ?? at.pushedAt, comment: name });
      const config = { mediaType: SETTINGS, digest: digestOf(text), size: text.length };
      files.set(config.digest, { bytes: config.size, text });
      for (const layer of layers) {
        files.set(layer.digest, { bytes: layer.bytes });
      }
      const content = {
        schemaVersion: 2,
        mediaType: IMAGE,
        config,
        layers: layers.map((layer) => ({ mediaType: LAYER, digest: layer.digest, size: layer.bytes })),
      };
      const manifest = { type: IMAGE, text: JSON.stringify(content), sentAt: at.pushedAt, bytes: size };
      return { ...this.keep(image, manifest), platform };
    };
    const made = archs.map((architecture) =>
      put({ os: "linux", architecture }, given ?? layersOf(`${name} ${architecture}`, share), share),
    );
    if (at.attested === true) {
      const how = [{ digest: digestOf(`how ${name} was built`), bytes: 9 * OWN_BYTES }];
      made.push(put({ os: "unknown", architecture: "unknown" }, how, 10 * OWN_BYTES));
    }
    const [only, ...others] = made;
    // One image alone is its own manifest. Several are a list of them, which has a digest of its own.
    const digest =
      only !== undefined && others.length === 0
        ? only.digest
        : this.put(image, null, { type: LIST_OF_IMAGES, text: listOf(made) }, at.pushedAt);
    return this.name(image, tag, digest, {
      pushedAt: at.pushedAt,
      builtAt: at.builtAt ?? at.pushedAt,
      downloads: at.downloads ?? 0,
      downloadedAt: at.downloadedAt ?? null,
    });
  }

  /** Takes in a manifest as it was sent, by its digest, and under a tag when it was sent to one. */
  put(
    image: string,
    tag: string | null,
    { type, text }: Pick<SimulatedManifest, "type" | "text">,
    sentAt: string,
  ): string {
    const content = written(text);
    const bytes = content.manifests === undefined ? sumOf(filesOf(content).map(({ size }) => size)) : 0;
    const { digest } = this.keep(image, { type, text, sentAt, bytes });
    this.write();
    if (tag !== null) {
      const pushedAt = this.contentsOf(image).manifests.get(digest)?.sentAt ?? sentAt;
      this.name(image, tag, digest, { pushedAt, builtAt: sentAt, downloads: 0, downloadedAt: null }, sentAt);
    }
    return digest;
  }

  /** Sends what is there under one tag as another that isn't. */
  tag(image: string, from: string, to: string, taggedAt: string): void {
    const tags = this.images.get(image) ?? [];
    const known = tags.find(({ tag }) => tag === from);
    if (known === undefined) {
      throw new Error(`There is no ${image}:${from}`);
    }
    this.images.set(image, [...tags, { ...known, tag: to, taggedAt }]);
    this.write();
  }

  /**
   * What it does every hour: a file that no manifest of the image names goes. Its settings have it leave every
   * manifest alone, whether a tag names it or not, and with it all that it names.
   */
  collect(): void {
    for (const { manifests, files } of this.contents.values()) {
      const named = new Set(
        [...manifests.values()].flatMap(({ text }) => filesOf(written(text)).map(({ digest }) => digest)),
      );
      for (const digest of [...files.keys()]) {
        if (!named.has(digest)) {
          files.delete(digest);
        }
      }
    }
  }

  contentsOf(image: string): Contents {
    const known = this.contents.get(image) ?? { manifests: new Map(), files: new Map() };
    this.contents.set(image, known);
    return known;
  }

  private keep(image: string, manifest: SimulatedManifest): Descriptor {
    const { manifests } = this.contentsOf(image);
    const digest = digestOf(manifest.text);
    manifests.set(digest, manifests.get(digest) ?? manifest);
    return { mediaType: manifest.type, digest, size: manifest.text.length };
  }

  private name(
    image: string,
    tag: string,
    digest: string,
    about: Pick<SimulatedTag, "pushedAt" | "builtAt" | "downloads" | "downloadedAt">,
    now = about.pushedAt,
  ): SimulatedTag {
    const tags = this.images.get(image) ?? [];
    const named: SimulatedTag = {
      ...about,
      tag,
      digest,
      bytes: sumOf(this.imagesIn(image, digest).map(({ bytes }) => bytes)),
      taggedAt: tags.find((existing) => existing.tag === tag)?.taggedAt ?? now,
    };
    this.images.set(image, [...tags.filter((existing) => existing.tag !== tag), named]);
    this.write();
    return named;
  }

  /** The images behind a digest, those that are there, however deep in lists they are. */
  private imagesIn(image: string, digest: string, platform?: Platform): FoundImage[] {
    const { manifests, files } = this.contentsOf(image);
    const manifest = manifests.get(digest);
    if (manifest === undefined) {
      return [];
    }
    const { config, layers = [], manifests: listed } = written(manifest.text);
    if (listed !== undefined) {
      return listed.flatMap((one) => this.imagesIn(image, one.digest, one.platform));
    }
    const settings = files.get(config?.digest ?? "")?.text ?? "{}";
    const { os = "", architecture = "" } = platform ?? (JSON.parse(settings) as Partial<Platform>);
    return [
      {
        os,
        architecture,
        digest,
        bytes: manifest.bytes,
        layers: layers.map((layer) => ({ digest: layer.digest, bytes: layer.size })),
      },
    ];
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
      if (request.method !== "DELETE" && may("read", image)) {
        this.sync(config, settings.source, image, reference);
      }
      return this.manifest(request.method, image, reference, may);
    }
    const [, holder, file] = /^\/v2\/(.+)\/blobs\/(sha256:[0-9a-f]{64})$/.exec(path) ?? [];
    if (holder !== undefined && file !== undefined && request.method !== "DELETE") {
      return may("read", holder) ? this.file(holder, file) : refused(403, "DENIED");
    }
    const upload = /^\/v2\/(.+)\/blobs\/uploads\/$/.exec(path)?.[1];
    if (request.method === "POST" && upload !== undefined) {
      return may("create", upload) ? { status: 202 } : refused(403, "DENIED");
    }
    return refused(404, "NOT_FOUND");
  }

  /** Any file of an image by its digest, its manifests among them. It only looks at its own disk for it. */
  private file(image: string, digest: string): ZotAnswer {
    const { manifests, files } = this.contentsOf(image);
    const found = manifests.get(digest) ?? files.get(digest);
    return found === undefined
      ? refused(404, "BLOB_UNKNOWN")
      : { status: 200, headers: { "Docker-Content-Digest": digest }, text: found.text ?? "" };
  }

  /**
   * One that copies another looks there first for a tag it is asked for, and takes it when it is not what it
   * has. A digest it has it never looks for. While the other does not answer, or does not know it, it goes by
   * what it has.
   */
  private sync(config: ZotConfig, source: string | null, image: string, reference: string): void {
    const { sync } = config.extensions;
    if (sync?.enable !== true) {
      return;
    }
    if (source === null || sync.credentialsFile !== "/etc/zot/source.json") {
      throw new Error("Zot would not start: it can't read the file its settings name");
    }
    const { manifests } = this.contentsOf(image);
    const isDigest = reference.startsWith("sha256:");
    if (isDigest && manifests.has(reference)) {
      return;
    }
    const accounts = JSON.parse(source) as Record<string, { username: string; password: string }>;
    for (const { urls, onDemand } of sync.registries) {
      const [url = ""] = urls;
      const place = url.replace(/^https?:\/\//, "");
      const account = accounts[place];
      // It reads the name of a registry as Docker does, for which one with a `_` is none.
      const other = onDemand && !place.includes("_") ? this.reach(url) : null;
      if (other === null) {
        continue;
      }
      const encoded =
        account === undefined
          ? null
          : Buffer.from(`${account.username}:${account.password}`).toString("base64");
      const headers: Record<string, string> = encoded === null ? {} : { authorization: `Basic ${encoded}` };
      const path = `/v2/${image}/manifests/${reference}`;
      const own = this.images.get(image) ?? [];
      const known = other.answer({ method: "HEAD", path, headers, body: "" });
      const digest = known.headers?.["Docker-Content-Digest"];
      if (digest === undefined || own.some((one) => one.tag === reference && one.digest === digest)) {
        continue;
      }
      const at = new Date(this.now()).toISOString();
      if (!manifests.has(digest)) {
        // What it has nothing of yet it reads whole, which the other counts as a download.
        other.answer({ method: "GET", path, headers, body: "" });
        this.take(other, image, digest, at);
      }
      const found = other.images.get(image)?.find((one) => one.tag === reference);
      if (found !== undefined && manifests.has(digest)) {
        const same = own.find((one) => one.digest === digest);
        this.name(
          image,
          reference,
          digest,
          {
            pushedAt: manifests.get(digest)?.sentAt ?? at,
            builtAt: found.builtAt,
            downloads: same?.downloads ?? 0,
            downloadedAt: same?.downloadedAt ?? null,
          },
          at,
        );
      }
    }
  }

  /** Copies one manifest of another registry. An image comes with all its files, and a list of images alone. */
  private take(other: SimulatedZot, image: string, digest: string, at: string): void {
    const theirs = other.contentsOf(image);
    const manifest = theirs.manifests.get(digest);
    if (manifest === undefined) {
      return;
    }
    const files = filesOf(written(manifest.text)).map((file) => [file.digest, theirs.files.get(file.digest)]);
    if (files.some(([, file]) => file === undefined)) {
      return;
    }
    const own = this.contentsOf(image);
    for (const [name, file] of files as Array<[string, SimulatedFile]>) {
      own.files.set(name, file);
    }
    this.keep(image, { ...manifest, sentAt: at });
  }

  private identify(passwords: string, authorization = ""): string | null {
    const [scheme, encoded = ""] = authorization.split(" ");
    const [, name = "", password = ""] =
      /^([^:]*):(.*)$/s.exec(Buffer.from(encoded, "base64").toString("utf8")) ?? [];
    const line = passwords.split("\n").find((entry) => entry.startsWith(`${name}:`));
    if (scheme !== "Basic" || name === "" || line === undefined) {
      return null;
    }
    const hash = line.slice(name.length + 1);
    // Each time it is worked out takes about a millisecond, and a copy asks hundreds of questions.
    if (this.known.get(hash) !== password) {
      if (!bcrypt.compareSync(password, hash)) {
        return null;
      }
      this.known.set(hash, password);
    }
    return name;
  }

  private listTags(image: string, may: (action: string, image: string) => boolean): ZotAnswer {
    if (!may("read", image)) {
      return refused(403, "DENIED");
    }
    const tags = this.images.get(image) ?? [];
    // An image that has lost its last tag is still there, for as long as it has anything.
    return tags.length === 0 && this.contentsOf(image).manifests.size === 0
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
    const { manifests } = this.contentsOf(image);
    const tags = this.images.get(image) ?? [];
    const digest = tags.find(({ tag }) => tag === reference)?.digest ?? reference;
    const found = manifests.get(digest);
    if (found === undefined) {
      return refused(404, "MANIFEST_UNKNOWN");
    }
    if (method !== "DELETE") {
      if (method === "GET") {
        // Reading a manifest is a download to it, whoever reads it and whatever for. It counts by digest.
        for (const one of tags.filter((tag) => tag.digest === digest)) {
          one.downloads += 1;
          one.downloadedAt = new Date(this.now()).toISOString();
        }
      }
      const headers = { "Content-Type": found.type, "Docker-Content-Digest": digest };
      return { status: 200, headers, text: found.text };
    }
    const isCited = [...manifests.values()].some(({ text }) =>
      written(text).manifests?.some((one) => one.digest === digest),
    );
    if (reference === digest && isCited) {
      return refused(405, "DENIED");
    }
    if (reference === digest) {
      manifests.delete(digest);
    }
    // By its tag, only the name goes. By its digest, it goes with every name it has.
    const left = tags.filter(
      (one) => one.tag !== reference && (reference !== digest || one.digest !== digest),
    );
    if (left.length === 0) {
      this.images.delete(image);
    } else {
      this.images.set(image, left);
    }
    this.write();
    return { status: 202 };
  }

  /** The questions the panel asks, and an error for any other, as from one that names what isn't there. */
  private search(body: string, mayRead: (image: string) => boolean): unknown {
    const { query } = JSON.parse(body) as { query: string };
    const [, question = "", about = "", asked = ""] = /^\{(\w+)\(([^()]*)\)(\{.*\})\}$/s.exec(query) ?? [];
    const answer =
      question === "RepoListWithNewestImage"
        ? this.listImages(about, mayRead)
        : question === "ImageList"
          ? this.listVersions(about, mayRead)
          : null;
    try {
      if (answer !== null) {
        return { data: { [question]: pick(answer, readSelection(asked)) } };
      }
    } catch (error) {
      if (!(error instanceof UnknownField)) {
        throw error;
      }
    }
    return { errors: [{ message: "Cannot query field", extensions: { code: "GRAPHQL_VALIDATION_FAILED" } }] };
  }

  private listImages(about: string, mayRead: (image: string) => boolean): unknown {
    const page = /^requestedPage:\{limit:(\d+),offset:(\d+),sortBy:UPDATE_TIME\}$/.exec(about);
    if (page === null) {
      return null;
    }
    const images = [...this.images]
      .filter(([name]) => mayRead(name))
      .map(([name, tags]) => ({ name, tags: latestFirst(tags) }))
      .sort((a, b) => (b.tags[0]?.pushedAt ?? "").localeCompare(a.tags[0]?.pushedAt ?? ""));
    const offset = Number(page[2]);
    return {
      Page: { TotalCount: images.length },
      Results: images.slice(offset, offset + Number(page[1])).map(({ name, tags }) => ({
        Name: name,
        LastUpdated: tags[0]?.pushedAt,
        Size: String(sizeTogether(tags)),
        DownloadCount: sumOf(tags.map(({ downloads }) => downloads)),
        NewestImage: { Tag: tags[0]?.tag },
      })),
    };
  }

  private listVersions(about: string, mayRead: (image: string) => boolean): unknown {
    const [, image, limit, offset] =
      /^repo:"([^"]+)"(?:,requestedPage:\{limit:(\d+),offset:(\d+),sortBy:ALPHABETIC_ASC\})?$/.exec(about) ??
      [];
    if (image === undefined) {
      return null;
    }
    // One whose images are all missing is left out, although its tag is there.
    const tags = (mayRead(image) ? (this.images.get(image) ?? []) : []).filter(
      ({ digest }) => this.imagesIn(image, digest).length > 0,
    );
    const page =
      limit === undefined
        ? latestFirst(tags)
        : [...tags]
            .sort((a, b) => (a.tag < b.tag ? -1 : 1))
            .slice(Number(offset), Number(offset) + Number(limit));
    return {
      Page: { TotalCount: tags.length, ItemCount: page.length },
      Results: page.map((tag) => describeTag(image, tag, this.imagesIn(image, tag.digest))),
    };
  }
}
