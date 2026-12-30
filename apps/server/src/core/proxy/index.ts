import { randomBytes } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isValidHostname, resourceName } from "@opsifier/contract";
import { parse } from "yaml";
import { toYaml, toYamlWithoutTemplates } from "../yaml";

export const BASE_FILE = "_base.yaml";
const DEFAULT_PANEL_UPSTREAM = "http://opsifier:3000";
const DEFAULT_CERT_RESOLVER = "letsencrypt";
const DEFAULT_FILE_MODE = 0o640;
/** Time left to Traefik to list its directory before a file there is replaced. */
const LISTING_MS = 200;
/** How long after that others can be replaced at once: Traefik takes one change every 2 s, the last it read. */
const LISTED_FOR_MS = 1000;
/** The certificates an administrator brought, with their private keys. */
export const CERTIFICATES_FILE = "_certificates.yaml";

/** Those another server's proxy asked for, handed to this one with their private keys. */
export const HANDED_CERTIFICATES_FILE = "_handed-certificates.yaml";
const KEY_FILES: ReadonlySet<string> = new Set([CERTIFICATES_FILE, HANDED_CERTIFICATES_FILE]);

/** However it comes to be written, what holds those keys is for the panel and the proxy alone. */
const modeOf = (path: string): number => (KEY_FILES.has(basename(path)) ? 0o600 : DEFAULT_FILE_MODE);

/** Where the panel answers with the pages the proxy shows in place of a site. Public, no session. */
export const PROXY_PAGES_PREFIX = "/api/proxy-pages";
/**
 * A route behind the panel's own sign-in, as the Studio's previews are: the server's gate, a password
 * shared by every site, leaves such a route alone.
 */
export const STUDIO_SIGNIN_PREFIX = "opsifier-studio-signin-";
/**
 * A route on a Studio preview's own address that the panel answers, for the people a link lets in:
 * not one of the site's domains, and behind the panel's own checks.
 */
export const STUDIO_GUEST_ROUTER_PREFIX = "opsifier-studio-guest-";
/** Where Traefik reaches the panel, unless the configuration says otherwise. */
export const DEFAULT_PANEL_UPSTREAM_URL = DEFAULT_PANEL_UPSTREAM;
/** A service's own basic auth, under its Security tab: the middleware is this, then the service's name. */
export const SERVICE_AUTH_PREFIX = "opsifier-auth-";
/**
 * On a panel, for a site of a node whose visitors it passes on: the users that one of its routes asks for
 * there. This, then the route's name. No route goes through it: the node asks, and this server's gate reads
 * here whom to let through to it.
 */
export const ASKED_THERE_PREFIX = "opsifier-asked-there-";
/**
 * A route's twin for the requests the service's exceptions let through without its own basic auth:
 * one twin per route, whatever the number of exceptions. Named after the route it was made from.
 */
export const EXCEPTION_ROUTER_PREFIX = "opsifier-except-";

export const exceptionRouterName = (route: string): string => `${EXCEPTION_ROUTER_PREFIX}${route}`;

/** The route an exception's twin was made from, by its name. Null for any other route. */
export function exceptionOrigin(name: string): string | null {
  const origin = name.startsWith(EXCEPTION_ROUTER_PREFIX) ? name.slice(EXCEPTION_ROUTER_PREFIX.length) : "";
  return origin === "" ? null : origin;
}

/**
 * Takes off the headers through which Symfony, Laravel, Rails and others let a POST stand for
 * another method, on the routes that let a method through without a password: a POST let through
 * on one path must not be read there as a GET.
 */
export const NO_METHOD_OVERRIDE_MIDDLEWARE = "opsifier-no-method-override";

export const PANEL_SERVICE = "opsifier-panel";
export const REDIRECT_HTTPS_MIDDLEWARE = "opsifier-redirect-https";
/** What sends the visitors of one domain on to another hostname, and the domain it does so for. */
export const SEND_ON_PREFIX = "opsifier-send-on-";
export const BAD_GATEWAY_MIDDLEWARE = "opsifier-error-bad-gateway";
export const STOPPED_MIDDLEWARE = "opsifier-error-stopped";
const NOT_FOUND_MIDDLEWARE = "opsifier-error-not-found";
/** Backends speaking HTTPS on the private network: their certificates can't name the service. */
export const BACKEND_TLS_TRANSPORT = "opsifier-backend-tls";

export type ProxyPageName = "bad-gateway" | "not-found" | "stopped";

export const proxyPagePath = (name: ProxyPageName): string => `${PROXY_PAGES_PREFIX}/${name}`;

/**
 * Whether the first thing a route does is to send whoever asks somewhere else: to HTTPS, or on to
 * another hostname. It has nothing of the site to show, so it does so before asking for a password.
 */
export function sendsElsewhere(middlewares: readonly string[] | undefined): boolean {
  const first = middlewares?.[0];
  return first === REDIRECT_HTTPS_MIDDLEWARE || first?.startsWith(SEND_ON_PREFIX) === true;
}

/** The page shown for one service while it is in maintenance. */
export const maintenancePagePath = (project: string, service: string): string =>
  `${PROXY_PAGES_PREFIX}/maintenance/${project}/${service}`;

const HOST_MATCHERS = /(?:HostRegexp|Host)\(`[^`]*`\)/g;

/** The host part of a route's rule, every host it names, or null for a route on no host in particular. */
export function hostMatcher(rule: string): string | null {
  const matchers = rule.match(HOST_MATCHERS);
  if (matchers === null) {
    return null;
  }
  return matchers.length === 1 ? (matchers[0] as string) : `(${matchers.join(" || ")})`;
}

/**
 * The panel's own routers, and the proxy's dashboard, rank above any rule's own length, which is what
 * Traefik ranks a service's route by, and below the routes that answer `/robots.txt` on every host.
 */
export const PANEL_ROUTER_PRIORITY = 900_000;

export class InvalidProxyInputError extends Error {
  override readonly name = "InvalidProxyInputError";
}

/** Hostnames end up inside a Traefik rule, so only plain DNS names are let through. */
export function assertHostname(host: string): void {
  if (!isValidHostname(host)) {
    throw new InvalidProxyInputError(`Invalid hostname: ${JSON.stringify(host)}.`);
  }
}

export interface BaseProxyConfig {
  /** The hostname the panel answers on. Omit it until one has been configured. */
  panelHost?: string;
  /** More hostnames the panel answers on. */
  panelHosts?: readonly string[];
  /** Panel hostnames served by a wildcard certificate, which need a router of their own. */
  wildcardCertificateHosts?: readonly string[];
  /** Where Traefik reaches the panel on the shared network. */
  panelUpstream?: string;
  certResolver?: string;
}

/** Pages only the panel can produce, shown in place of a site the proxy can't reach or doesn't know. */
function errorPageMiddlewares(): Record<string, unknown> {
  const page = (name: ProxyPageName) => proxyPagePath(name);
  return {
    [BAD_GATEWAY_MIDDLEWARE]: {
      errors: { status: ["502"], service: PANEL_SERVICE, query: page("bad-gateway") },
    },
    [STOPPED_MIDDLEWARE]: {
      errors: { status: ["503"], service: PANEL_SERVICE, query: page("stopped") },
    },
    [NOT_FOUND_MIDDLEWARE]: { replacePath: { path: page("not-found") } },
  };
}

/** The lowest priority, so anything with a real route wins. HTTP goes through the redirect first. */
function catchAllRouters(): Record<string, unknown> {
  const rule = "HostRegexp(`.+`)";
  return {
    "opsifier-not-found-http": {
      rule,
      priority: 1,
      entryPoints: ["web"],
      middlewares: [REDIRECT_HTTPS_MIDDLEWARE],
      service: PANEL_SERVICE,
    },
    "opsifier-not-found-https": {
      rule,
      priority: 1,
      entryPoints: ["websecure"],
      middlewares: [NOT_FOUND_MIDDLEWARE],
      service: PANEL_SERVICE,
      tls: {},
    },
  };
}

function assertUpstream(upstream: string): void {
  let url: URL;
  try {
    url = new URL(upstream);
  } catch {
    throw new InvalidProxyInputError(`Invalid upstream: ${JSON.stringify(upstream)}.`);
  }
  if (url.protocol !== "http:" || url.username !== "" || url.pathname !== "/" || url.search !== "") {
    throw new InvalidProxyInputError(`Invalid upstream: ${JSON.stringify(upstream)}.`);
  }
}

/**
 * On a node: where its proxy takes in the visitors its panel's own proxy passes on. Only the proxy itself
 * gets there, for a connection that showed the panel's certificate.
 */
export const RELAYED_ENTRY_POINT = "relayed";
export const RELAYED_ADDRESS = "127.0.0.1:8081";
/** The file that lets the panel's proxy in, and nothing else. */
export const RELAY_FILE = "_relay.yaml";

/** The panel's own routes and the middlewares shared by every service. Pure: no I/O. */
export function renderBaseConfig(input: BaseProxyConfig = {}): string {
  const panelUpstream = input.panelUpstream ?? DEFAULT_PANEL_UPSTREAM;
  assertUpstream(panelUpstream);

  const middlewares = {
    [REDIRECT_HTTPS_MIDDLEWARE]: { redirectScheme: { scheme: "https", permanent: true } },
    "opsifier-compress": { compress: {} },
    [NO_METHOD_OVERRIDE_MIDDLEWARE]: {
      headers: {
        customRequestHeaders: { "X-HTTP-Method-Override": "", "X-HTTP-Method": "", "X-Method-Override": "" },
      },
    },
    ...errorPageMiddlewares(),
  };
  const routers = catchAllRouters();
  const services = {
    [PANEL_SERVICE]: { loadBalancer: { passHostHeader: true, servers: [{ url: panelUpstream }] } },
  };
  const serversTransports = { [BACKEND_TLS_TRANSPORT]: { insecureSkipVerify: true } };

  const hosts = [
    ...new Set([...(input.panelHost === undefined ? [] : [input.panelHost]), ...(input.panelHosts ?? [])]),
  ];
  const wildcardHosts = [...new Set(input.wildcardCertificateHosts ?? [])];
  if (hosts.length === 0 && wildcardHosts.length === 0) {
    return toYaml({ http: { middlewares, routers, services, serversTransports } });
  }

  [...hosts, ...wildcardHosts].forEach(assertHostname);
  // Above every service's route on the same name, whenever that name became the panel's: a service may
  // have claimed it before, while it was not yet one of the panel's names.
  const panelRouters = (name: string, group: readonly string[]) => {
    if (group.length === 0) {
      return {};
    }
    const rule = group.map((host) => `Host(\`${host}\`)`).join(" || ");
    return {
      [`${name}-http`]: {
        rule,
        priority: PANEL_ROUTER_PRIORITY,
        entryPoints: ["web"],
        middlewares: [REDIRECT_HTTPS_MIDDLEWARE],
        service: PANEL_SERVICE,
      },
      [name]: {
        rule,
        priority: PANEL_ROUTER_PRIORITY,
        entryPoints: ["websecure"],
        service: PANEL_SERVICE,
        // A certificate for each name. With one for them all, a name whose certificate was imported would
        // be asked for again along with the others, and that one could be served in its place.
        tls: {
          certResolver: input.certResolver ?? DEFAULT_CERT_RESOLVER,
          domains: group.map((main) => ({ main })),
        },
      },
    };
  };
  return toYaml({
    http: {
      middlewares,
      routers: {
        ...routers,
        ...panelRouters("opsifier-panel", hosts),
        ...panelRouters("opsifier-panel-address", wildcardHosts),
      },
      services,
      serversTransports,
    },
  });
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Writes a complete, flushed file under a name Traefik ignores. Nobody sees it until it is renamed. */
async function writeTemporary(path: string, contents: string, mode = modeOf(path)): Promise<string> {
  // Traefik's file provider ignores names that do not end in .yaml, .yml or .toml.
  const temporary = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    const handle = await open(temporary, "wx", mode);
    try {
      await handle.chmod(mode);
      await handle.writeFile(contents, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    return temporary;
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/**
 * Writes to a temporary file, then renames, so a reader only ever sees a complete file, and a disk
 * that fills up partway leaves the old one exactly as it was.
 */
export async function writeFileAtomic(
  path: string,
  contents: string,
  mode = modeOf(path),
  beforeRename?: () => Promise<void>,
): Promise<void> {
  const temporary = await writeTemporary(path, contents, mode);
  try {
    await beforeRename?.();
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  await syncDirectory(dirname(path));
}

/** What an administrator writes for the proxy itself: the one file where Traefik's templates still work. */
export const CUSTOM_FILE = "_custom.yaml";

/** A routing file's text. Whatever people typed in it, such as where a redirect leads, is only ever text. */
const routingText = (file: string, config: object): string =>
  file === CUSTOM_FILE ? toYaml(config) : toYamlWithoutTemplates(config);

/** Decides what each routing file may contain. Every file reaches the disk through it. */
export interface ProxyGuard {
  /** What may be written for one routing file. Throwing refuses the write. */
  apply(file: string, config: unknown): object;
  /** A routing file has been removed, along with whatever the guard kept for it. */
  forget?(file: string): void;
}

/** One change to every routing file together, and the state those files reflect. */
export interface RewritePlan {
  /** What one file should become. Pure. Throwing abandons the whole change before anything moved. */
  render(file: string, config: unknown): object;
  /** Stores the state the new files reflect. */
  commit(): void;
  /** Puts that state back, when the files could not follow it. */
  revert(): void;
  /**
   * Protection is being added: the state is stored before the files change, so a crash midway comes
   * back protected, and `_base.yaml` goes first, so nothing points at a middleware not there yet.
   * Otherwise the state is stored last and `_base.yaml` changes last, for the same two reasons.
   */
  protecting: boolean;
}

export interface RoutingFile {
  file: string;
  /** Null when the file could not be read or is not valid YAML. */
  config: unknown;
}

interface StagedFile {
  file: string;
  before: string;
  temporary: string;
}

function hasNoRoutes(config: object): boolean {
  const { http } = config as { http?: { routers?: object } };
  return http !== undefined && Object.keys(http.routers ?? {}).length === 0;
}

export class ProxyFiles {
  /** One operation at a time across every file, so a rewrite of all of them can't be overtaken. */
  private tail: Promise<unknown> = Promise.resolve();
  private listedAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly dynamicDir: string,
    private readonly guard: ProxyGuard,
    /** Nothing to wait for where no proxy reads the directory. */
    private readonly listingMs = LISTING_MS,
  ) {}

  async writeBase(input: BaseProxyConfig = {}): Promise<void> {
    return this.enqueue(BASE_FILE, renderBaseConfig(input));
  }

  /**
   * Stores a service's compiled Traefik configuration. Traefik refuses a whole directory over one
   * empty `routers:`, and then keeps its old routes, so a service with no routes has no file at all.
   */
  async writeService(project: string, service: string, config: object): Promise<void> {
    if (hasNoRoutes(config)) {
      return this.removeService(project, service);
    }
    return this.enqueue(serviceFileName(project, service), toYaml(config));
  }

  /** Writes one of the panel's own routing files, whose name starts with an underscore. */
  async writeOwnFile(name: string, config: object | string): Promise<void> {
    // What somebody typed can name files of theirs: saving it again has Traefik read those again.
    return typeof config === "string"
      ? this.enqueue(ownFileName(name), config, { evenSame: true })
      : this.enqueue(ownFileName(name), toYaml(config));
  }

  /** Removing a file that does not exist is not an error. */
  async removeOwnFile(name: string): Promise<void> {
    const file = ownFileName(name);
    return this.serialize(() => rm(join(this.dynamicDir, file), { force: true }));
  }

  /** Removing a file that does not exist is not an error. */
  async removeService(project: string, service: string): Promise<void> {
    const name = serviceFileName(project, service);
    return this.serialize(async () => {
      await rm(join(this.dynamicDir, name), { force: true });
      this.guard.forget?.(name);
    });
  }

  /** Every routing file as it stands on disk, for reporting what the proxy was really given. */
  async readAll(): Promise<RoutingFile[]> {
    const files = await this.routingFiles();
    return Promise.all(
      files.map(async (file) => {
        try {
          return {
            file,
            config: (parse(await readFile(join(this.dynamicDir, file), "utf8")) ?? {}) as unknown,
          };
        } catch {
          return { file, config: null };
        }
      }),
    );
  }

  /**
   * Changes every routing file together. All that can fail slowly happens first, into files Traefik
   * ignores, so by the time a real file changes, only one rename per file is left to do. A failure at
   * any point leaves the previous files, and the previous state, in place.
   */
  async rewriteAll(makePlan: () => RewritePlan | Promise<RewritePlan>): Promise<void> {
    return this.serialize(async () => {
      const plan = await makePlan();
      await this.swap(await this.stage(plan), plan);
    });
  }

  /**
   * Brings each file in line with `render` on its own, for startup, when there is no earlier state
   * to go back to. Returns the files it could not bring in line.
   */
  async reconcile(render: (file: string, config: unknown) => object): Promise<string[]> {
    return this.serialize(async () => {
      const failed: string[] = [];
      for (const file of await this.routingFiles()) {
        const path = join(this.dynamicDir, file);
        try {
          const before = await readFile(path, "utf8");
          const after = routingText(file, render(file, parse(before)));
          if (after !== before) {
            await this.replace(path, after);
          }
        } catch {
          failed.push(file);
        }
      }
      return failed;
    });
  }

  /** Removes a routing file only if it still is what `matches` looks for: another may have taken its place. */
  async discardWhen(file: string, matches: (config: unknown) => boolean): Promise<void> {
    return this.serialize(async () => {
      const path = join(this.dynamicDir, file);
      const text = await readFile(path, "utf8").catch(() => null);
      if (text !== null && matches(parse(text))) {
        await rm(path, { force: true });
      }
    });
  }

  /** Removes a routing file, for one that can't be made safe. A route that does not exist is closed. */
  async discard(file: string): Promise<void> {
    return this.serialize(() => rm(join(this.dynamicDir, file), { force: true }));
  }

  private async routingFiles(): Promise<string[]> {
    const names = await readdir(this.dynamicDir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") {
        return [] as string[];
      }
      throw error;
    });
    return names.filter((name) => !name.startsWith(".") && /\.ya?ml$/.test(name)).sort();
  }

  private async stage(plan: RewritePlan): Promise<StagedFile[]> {
    const staged: StagedFile[] = [];
    try {
      for (const file of await this.routingFiles()) {
        const path = join(this.dynamicDir, file);
        const before = await readFile(path, "utf8");
        const after = routingText(file, plan.render(file, parse(before)));
        if (after !== before) {
          staged.push({ file, before, temporary: await writeTemporary(path, after) });
        }
      }
    } catch (error) {
      await Promise.all(staged.map(({ temporary }) => rm(temporary, { force: true })));
      throw error;
    }
    return staged;
  }

  private async swap(staged: readonly StagedFile[], plan: RewritePlan): Promise<void> {
    const base = staged.filter(({ file }) => file === BASE_FILE);
    const others = staged.filter(({ file }) => file !== BASE_FILE);
    const ordered = plan.protecting ? [...base, ...others] : [...others, ...base];

    const swapped: StagedFile[] = [];
    try {
      if (ordered.length > 0) {
        await this.listed();
      }
      if (plan.protecting) {
        plan.commit();
      }
      for (const entry of ordered) {
        await rename(entry.temporary, join(this.dynamicDir, entry.file));
        swapped.push(entry);
      }
      await syncDirectory(this.dynamicDir);
      if (!plan.protecting) {
        plan.commit();
      }
    } catch (error) {
      await Promise.all(ordered.map(({ temporary }) => rm(temporary, { force: true })));
      await this.restore(swapped, plan);
      plan.revert();
      throw error;
    }
  }

  /**
   * Puts swapped files back. While protection stands, a file that can't be put back is removed
   * instead: a missing route is closed, and an unprotected one would be open.
   */
  private async restore(swapped: readonly StagedFile[], plan: RewritePlan): Promise<void> {
    for (const entry of [...swapped].reverse()) {
      const path = join(this.dynamicDir, entry.file);
      try {
        await writeFileAtomic(path, entry.before);
      } catch (error) {
        if (plan.protecting) {
          throw error;
        }
        await rm(path, { force: true });
      }
    }
  }

  /**
   * The one way into the directory, which is what makes the guard unavoidable. A file that says the same
   * already is left alone.
   */
  private enqueue(name: string, contents: string, { evenSame = false } = {}): Promise<void> {
    return this.serialize(async () => {
      const path = join(this.dynamicDir, name);
      const guarded = routingText(name, this.guard.apply(name, parse(contents)));
      const before = await readFile(path, "utf8").catch(() => null);
      if (!evenSame && guarded === before) {
        return;
      }
      if (before !== null) {
        return this.replace(path, guarded);
      }
      await mkdir(this.dynamicDir, { recursive: true, mode: 0o755 });
      await writeFileAtomic(path, guarded);
    });
  }

  private replace(path: string, contents: string): Promise<void> {
    return writeFileAtomic(path, contents, modeOf(path), () => this.listed());
  }

  /**
   * Lets Traefik finish the listing that a temporary file's arrival sets off, before a file is replaced.
   * On Btrfs, one replaced between the opening of the directory and its reading, which can be 10 ms apart,
   * is missing from it, and Traefik would answer 404 for its sites until it takes the next change, two
   * seconds later. Only the last of what it lists in those two seconds counts, so a run of changes waits
   * once.
   */
  private async listed(): Promise<void> {
    if (this.listingMs > 0 && performance.now() - this.listedAt > LISTED_FOR_MS) {
      await delay(this.listingMs);
      this.listedAt = performance.now();
    }
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.tail.catch(() => undefined).then(operation);
    this.tail = next.catch(() => undefined);
    return next;
  }
}

const OWN_FILE = /^_[a-z0-9-]+\.yaml$/;

/** `_base.yaml` belongs to `writeBase`, and everything else needs the leading underscore. */
function ownFileName(name: string): string {
  if (!OWN_FILE.test(name) || name === BASE_FILE) {
    throw new InvalidProxyInputError(`Invalid name for a routing file: ${JSON.stringify(name)}.`);
  }
  return name;
}

/**
 * Names may contain `_`, so the `__` separator is only unambiguous if neither side contains
 * one: otherwise `a__b` + `c` and `a` + `b__c` would map to the same file.
 */
export function serviceFileName(project: string, service: string): string {
  for (const name of [project, service]) {
    if (!resourceName.safeParse(name).success || name.includes("__")) {
      throw new InvalidProxyInputError(`Invalid name for a routing file: ${JSON.stringify(name)}.`);
    }
  }
  return `${project}__${service}.yaml`;
}
