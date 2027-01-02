import { z } from "zod";
import { servicePath } from "../services";

const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const PATH_CHARACTERS = /^\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]*$/;
const BAD_PERCENT = /%(?![0-9A-Fa-f]{2})/;
const MIDDLEWARE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:@[a-z0-9-]+)?$/;
const RESOLVER_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const MAX_HOST_LENGTH = 253;
const MAX_PATH_LENGTH = 1024;
const MAX_MIDDLEWARES = 20;

/** Plain DNS names only. Whatever passes this can sit inside a Traefik rule. */
export function isValidHostname(host: string): boolean {
  const labels = host.split(".");
  return (
    host.length <= MAX_HOST_LENGTH &&
    labels.length >= 2 &&
    labels.every((label) => HOST_LABEL.test(label)) &&
    !/^\d+$/.test(labels.at(-1) ?? "")
  );
}

/** A URL path with no room for anything that could end a Traefik rule. */
export function isValidRoutePath(path: string): boolean {
  if (path.length > MAX_PATH_LENGTH || !PATH_CHARACTERS.test(path) || BAD_PERCENT.test(path)) {
    return false;
  }
  return path.split("/").every((segment, index) => {
    const dotSegment = segment === "." || segment === "..";
    const emptyInside = segment === "" && index > 0 && index < path.split("/").length - 1;
    return !dotSegment && !emptyInside;
  });
}

/** A resolver as named in Traefik's static configuration. */
export const isValidResolverName = (name: string): boolean => RESOLVER_NAME.test(name);

/** A Traefik middleware reference, with an optional `@provider`. */
export const isValidMiddlewareName = (name: string): boolean =>
  name.length <= 128 && MIDDLEWARE_NAME.test(name);

const withoutTrailingSlash = (path: string) => (path.length > 1 ? path.replace(/\/$/, "") : path);

/** Both places this runs have one. The package itself is compiled with neither DOM nor Node types. */
declare const URL: new (input: string) => { hostname: string };

const OUTSIDE_PRINTABLE_ASCII = /[^ -~]/;
const NOT_A_BARE_HOSTNAME = /[\s/\\?#@:%[\]]/;

/**
 * A name typed in any script becomes the one DNS and the proxy use. The URL parser applies the IDNA
 * rules in the browser and on the server alike, but it also trims and splits anything URL-shaped, so
 * it only sees a bare hostname, and whatever it returns still has to pass the strict check after it.
 */
function toAsciiHostname(host: string): string {
  if (!OUTSIDE_PRINTABLE_ASCII.test(host) || NOT_A_BARE_HOSTNAME.test(host)) {
    return host;
  }
  try {
    return new URL(`http://${host}/`).hostname;
  } catch {
    return host;
  }
}

export const domainHost = z
  .string()
  .trim()
  .toLowerCase()
  .overwrite(toAsciiHostname)
  .min(1, "Required")
  .max(MAX_HOST_LENGTH, "This is too long")
  .refine(isValidHostname, "Enter a full hostname such as app.example.com");

/** A public or internal path. `/api/` and `/api` route the same way, so only one is stored. */
export const routePath = z
  .string()
  .trim()
  .min(1, "Required")
  .max(MAX_PATH_LENGTH, "This is too long")
  .refine((value) => value.startsWith("/"), "Must start with /")
  .refine(isValidRoutePath, "Use only characters valid in a URL path, with no empty or dot segments")
  .overwrite(withoutTrailingSlash);

export const portNumber = z.number().int("Must be a whole number").min(1).max(65535);

export const destinationProtocol = z.enum(["http", "https"]);
export type DestinationProtocol = z.infer<typeof destinationProtocol>;

const certificateResolverName = z
  .string()
  .trim()
  .max(64, "This is too long")
  .refine(
    (value) => value === "" || RESOLVER_NAME.test(value),
    "Use letters, digits, dashes and underscores",
  );

/** Internal names are ours to attach, so a domain can't borrow them by name. */
const proxyMiddlewareName = z
  .string()
  .trim()
  .min(1, "Enter a middleware name, or remove this row")
  .max(128, "This is too long")
  .regex(MIDDLEWARE_NAME, "Use letters, digits, dots, dashes and underscores, then an optional @provider")
  .refine((value) => !value.startsWith("opsifier-"), "Names starting with opsifier- are reserved");

const UPSTREAM_NAME = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/;
const PEM_CERTIFICATES =
  /^(?:-----BEGIN CERTIFICATE-----\s+[A-Za-z0-9+/=\s]+?-----END CERTIFICATE-----\s*)+$/;
const MAX_UPSTREAM_CA_LENGTH = 32_768;

/** The name an HTTPS upstream's certificate has to carry. It only ever reaches the proxy's file. */
const upstreamServerName = z
  .string()
  .trim()
  .toLowerCase()
  .max(MAX_HOST_LENGTH, "This is too long")
  .refine(
    (value) => value === "" || UPSTREAM_NAME.test(value),
    "Enter the name on the upstream's certificate",
  );

/** What to trust instead of the public authorities: a private CA, or a self-signed certificate. */
const upstreamCa = z
  .string()
  .trim()
  .max(MAX_UPSTREAM_CA_LENGTH, "This is too long")
  .refine((value) => value === "" || PEM_CERTIFICATES.test(value), "Paste one or more PEM certificates");

const SENDS_TO_ITSELF = "Enter another hostname than this one";

/** A wildcard certificate needs a DNS challenge, which the default resolver cannot do. */
const WILDCARD_NEEDS_RESOLVER = "A wildcard certificate needs a DNS-challenge resolver: name one";

/** POST /api/v1/projects/{project}/services/{service}/domains, and PUT on one domain. */
export const saveDomainRequest = z
  .object({
    host: domainHost,
    path: routePath.default("/"),
    /** Takes `path` off the request before it reaches the service. */
    stripPath: z.boolean().default(false),
    https: z.boolean().default(true),
    port: portNumber.default(80),
    destinationProtocol: destinationProtocol.default("http"),
    destinationPath: routePath.default("/"),
    /** With an HTTPS upstream, the name its certificate carries. Empty means the public hostname. */
    upstreamServerName: upstreamServerName.nullable().default(null),
    /** With an HTTPS upstream, the certificates to trust. Empty means the public authorities. */
    upstreamCa: upstreamCa.nullable().default(null),
    /** Empty means the default resolver. */
    certificateResolver: certificateResolverName.nullable().default(null),
    wildcard: z.boolean().default(false),
    /**
     * Sends every visitor on to this hostname, on the same path and before any password, so that an old
     * name goes on working. Null for a domain that leads to the service. Leaving it out keeps what is there.
     */
    redirectTo: domainHost.nullable().optional(),
    /** On a Compose stack, which child this domain reaches. Leaving it out keeps what is there. */
    composeService: z
      .string()
      .trim()
      .max(63, "This is too long")
      .regex(/^(?:|[a-zA-Z0-9][a-zA-Z0-9_-]*)$/, "Use the name of a service in the Compose file")
      .optional(),
    middlewares: z
      .array(proxyMiddlewareName)
      .max(MAX_MIDDLEWARES, `At most ${MAX_MIDDLEWARES} middlewares`)
      .default([]),
  })
  .superRefine((value, context) => {
    if (value.wildcard && value.https && (value.certificateResolver ?? "") === "") {
      context.addIssue({
        code: "custom",
        path: ["certificateResolver"],
        message: WILDCARD_NEEDS_RESOLVER,
      });
    }
    if (value.redirectTo === value.host && !value.wildcard) {
      context.addIssue({ code: "custom", path: ["redirectTo"], message: SENDS_TO_ITSELF });
    }
  });
export type SaveDomainRequest = z.input<typeof saveDomainRequest>;
export type SaveDomainFields = z.output<typeof saveDomainRequest>;

/**
 * Who asks for a password before an address shows anything: its `server`, with the one that holds for all the sites
 * there, or the `service`, with one of its own.
 */
export const passwordAskedBy = z.enum(["server", "service"]);
export type PasswordAskedBy = z.infer<typeof passwordAskedBy>;

/** One place a service can be reached. */
export const domainEntry = z.object({
  id: z.string(),
  host: z.string(),
  path: z.string(),
  stripPath: z.boolean(),
  port: portNumber,
  https: z.boolean(),
  primary: z.boolean(),
  destinationProtocol,
  destinationPath: z.string(),
  upstreamServerName: z.string().nullable(),
  upstreamCa: z.string().nullable(),
  certificateResolver: z.string().nullable(),
  wildcard: z.boolean(),
  middlewares: z.array(z.string()),
  /** On a Compose stack, the child this reaches: empty until one is chosen, null on anything else. */
  composeService: z.string().nullable().default(null),
  /** The hostname its visitors are sent on to, instead of reaching the service. */
  redirectTo: z.string().nullable().default(null),
  /** Null when nobody is asked for one. Left out where it wasn't looked at, and by a server of an older version. */
  passwordAskedBy: passwordAskedBy.nullable().optional(),
  /** What a browser opens. */
  url: z.string(),
  /** Where the proxy sends the traffic. Identical to the upstream in the generated configuration. */
  internalUrl: z.string(),
});
export type DomainEntry = z.infer<typeof domainEntry>;

/** GET /api/v1/projects/{project}/services/{service}/domains */
export const domainList = z.object({ domains: z.array(domainEntry) });
export type DomainList = z.infer<typeof domainList>;

export const domainPath = servicePath.extend({ domain: z.string().min(1).max(64) });

/** DELETE on one domain. */
export const deletedDomain = z.object({ id: z.string() });
export type DeletedDomain = z.infer<typeof deletedDomain>;

/** A port that what runs listens on: by every address of its container, by one of them only, or from inside it only. */
export const listeningPort = z.object({
  port: portNumber,
  reach: z.enum(["everywhere", "one_address", "itself"]),
});
export type ListeningPort = z.infer<typeof listeningPort>;

/** GET .../domains/exposed-ports: what the service's image declares, empty until it has been pulled. */
export const exposedPorts = z.object({
  ports: z.array(portNumber),
  /** What it listens on at this moment. Null for what doesn't run, and when nothing in its image can tell. */
  listening: z.array(listeningPort).nullable().default(null),
  /** Whether it started less than two minutes ago, and may open others: its site is not always the first. */
  justStarted: z.boolean().default(false),
});
export type ExposedPorts = z.infer<typeof exposedPorts>;
