import {
  backupActionTypes,
  duplicateActionType,
  fileSourceActionTypes,
  imageBuildActionType,
} from "@opsifier/contract";

/** A method and a path under `/api/v1/`, where `*` stands for one part that names something. */
export type Pattern = `${"GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "ANY"} ${string}`;

const PREFIX = "/api/v1/";

/** The parts of a path of the API. Null for any other. */
export const partsOf = (path: string): string[] | null =>
  path.startsWith(PREFIX) ? path.slice(PREFIX.length).split("/") : null;

export function isOneOf(patterns: readonly Pattern[], method: string, parts: readonly string[]): boolean {
  const asked = method === "HEAD" ? "GET" : method;
  return patterns.some((pattern) => {
    const [verb = "", path = ""] = pattern.split(" ");
    const wanted = path.split("/");
    return (
      (verb === "ANY" || verb === asked) &&
      wanted.length === parts.length &&
      wanted.every((part, index) => (part === "*" ? parts[index] !== "" : part === parts[index]))
    );
  });
}

/** Puts another version of a service in place, and looks at its site before and after. */
const CHECKED_DEPLOY: Pattern = "POST projects/*/services/*/checked-deploys";
const CHECKED_REVERT: Pattern = "POST projects/*/services/*/checked-deploys/*/revert";
const IMAGE_BUILD: Pattern = "POST projects/*/images/*/builds";

/**
 * All that the key of a delivery pipeline can call. It is a closed list: what is added to the API later stays
 * out of its reach until somebody writes it here. What it may do in a project is then looked at as for any key.
 */
const PIPELINE_CALLS: readonly Pattern[] = [
  "GET health",
  "GET auth/identity",
  "GET pipeline",
  "GET pipeline/projects",
  "GET projects/*/pipeline",
  "GET projects/*/vulnerabilities",
  "GET images",
  "GET projects/*/images/*",
  "GET projects/*/images/*/refs",
  "GET projects/*/images/*/builds",
  "GET projects/*/images/*/builds/*",
  IMAGE_BUILD,
  "GET projects/*/services/*/checked-deploys",
  "GET projects/*/services/*/checked-deploys/*",
  "GET projects/*/services/*/checked-deploys/*/files/*",
  CHECKED_DEPLOY,
  CHECKED_REVERT,
  "GET actions/*",
];

export function isPipelineCall(method: string, path: string): boolean {
  const parts = partsOf(path);
  return parts !== null && isOneOf(PIPELINE_CALLS, method, parts);
}

export type PipelineAct = "build" | "deploy" | "revert";

/** What a pipeline is about to do, among what it can. Null when it only reads. */
export function pipelineAct(method: string, parts: readonly string[]): PipelineAct | null {
  return isOneOf([CHECKED_DEPLOY], method, parts)
    ? "deploy"
    : isOneOf([CHECKED_REVERT], method, parts)
      ? "revert"
      : isOneOf([IMAGE_BUILD], method, parts)
        ? "build"
        : null;
}

/**
 * What a program can still ask of a service in production, or of a project that has one: it reads something, or
 * keeps a copy of it, and leaves what runs as it is, and what its images are made from and called.
 */
const HARMLESS: readonly Pattern[] = [
  "POST projects/*/services/*/credentials/check",
  "POST projects/*/services/*/vulnerabilities",
  "POST projects/*/services/*/backups/configs/*/run",
  "POST projects/*/services/*/file-sources/*/compare",
  "POST projects/*/duplicate",
  "POST projects/*/security/surveys",
  "POST projects/*/tracked-branches/*/audit",
  "POST projects/*/images/preview",
  "POST projects/*/images/*/look",
  "POST projects/*/images/*/builds/*/cancel",
];

/** The Actions these become, and the builds the panel makes by itself of what somebody pushed. */
const HARMLESS_ACTIONS: ReadonlySet<string> = new Set([
  backupActionTypes.database,
  backupActionTypes.volume,
  duplicateActionType,
  fileSourceActionTypes.compare,
  imageBuildActionType,
  "dependencies.audit",
  "security.survey",
  "service.scan",
]);

export const isHarmlessAction = (type: string): boolean => HARMLESS_ACTIONS.has(type);

/**
 * Shows a secret. The command line shows it to the person it is of, and no key is shown one of a service in
 * production. A copy of its project holds the same ones, and is not in production.
 */
const REVEALS: readonly Pattern[] = [
  "POST projects/*/services/*/environment/reveal",
  "POST projects/*/services/*/environment/build/reveal",
  "POST projects/*/services/*/credentials/reveal",
  "POST projects/*/services/*/companions/*/reveal",
  "POST projects/*/services/*/basic-auth/*/reveal",
  "POST projects/*/env/reveal",
  "POST projects/*/templates/*/secrets/reveal",
  "POST projects/*/images/*/arguments/reveal",
];

/** Asked of a service, or named like one, and about the project: a service it makes. */
const MAKES_A_SERVICE: readonly Pattern[] = [
  "POST projects/*/services/definition",
  "POST projects/*/services/*/registry/copies",
];

/** Changes a project as a whole, and is asked somewhere else than under its name. */
const ABOUT_A_PROJECT: readonly Pattern[] = ["PUT security/projects/*"];

const SETTINGS: readonly Pattern[] = [
  "PUT pipeline",
  "PUT projects/*/pipeline",
  "PUT projects/*/pipeline/services/*",
  "PUT sandboxes/settings",
  "PUT sandboxes/models/*",
  "DELETE sandboxes/models/*",
];

/** Says what pipelines may do, and what is in production: what holds every program back, whatever its credential. */
export const isPipelineSetting = (method: string, parts: readonly string[]): boolean =>
  isOneOf(SETTINGS, method, parts);

/**
 * Goes round what holds programs back rather than through it: an account a program would then be a person with, what
 * a server or an address is for, what the proxy does before it looks at any service, and an earlier version of the
 * panel, which holds nothing back.
 */
const WAYS_ROUND: readonly Pattern[] = [
  "POST users",
  "PUT users/*",
  "POST users/*/active",
  "POST users/invitations",
  "POST users/invitations/*/resend",
  "PUT projects/*/members/*",
  "PUT projects/*/profile",
  "PUT server-purpose",
  "PUT nodes/*/server-purpose",
  "PUT server/proxy/custom-config",
  "PUT server/proxy/environment",
  "PUT nodes/*/server/proxy/custom-config",
  "PUT nodes/*/server/proxy/environment",
  "POST system/update/rollback",
  "POST nodes/*/system/update/rollback",
];

/**
 * Changes what visitors go through before anything looks at which service they came for, stops all that runs on a
 * server at once, says past which load its surveys wait and no project with a date to go is taken in, or has the panel
 * look for a server somewhere else. What is in production is part of it, and the call doesn't say so.
 */
const TOUCHES_ALL: readonly Pattern[] = [
  "POST domains/custom",
  "PUT domains/custom/*",
  "DELETE domains/custom/*",
  "POST certificates",
  "DELETE certificates/*",
  "PUT attack-watch",
  "PUT server/capacity-gate",
  "PUT server/service-domain",
  "PUT server/proxy/trusted-proxies",
  "POST server/proxy/restart",
  "POST server/reboot",
  "POST server-purpose/users",
  "PUT server-purpose/users/*",
  "DELETE server-purpose/users/*",
  "POST nodes/*/domains/custom",
  "PUT nodes/*/domains/custom/*",
  "DELETE nodes/*/domains/custom/*",
  "POST nodes/*/certificates",
  "DELETE nodes/*/certificates/*",
  "PUT nodes/*/attack-watch",
  "PUT nodes/*/server/capacity-gate",
  "PUT nodes/*/server/service-domain",
  "PUT nodes/*/server/proxy/trusted-proxies",
  "POST nodes/*/server/proxy/restart",
  "POST nodes/*/server/reboot",
  "POST nodes/*/server-purpose/users",
  "PUT nodes/*/server-purpose/users/*",
  "DELETE nodes/*/server-purpose/users/*",
  "PUT server/panel-domain",
  "PUT server/panel/ip",
  "POST server/panel/refresh-ip",
  "POST server/opsifier-address/request",
  "DELETE server/opsifier-address",
  "PUT direct-visitors/*",
  "PUT direct-visitors/*/names/*",
  "PUT private-network/servers/*",
  "PATCH nodes/*",
  "POST nodes/*/join",
  "DELETE nodes/*",
];

/** What is watched for vulnerabilities on the whole panel, or on a server: what is in production is part of it. */
const WATCHES: readonly Pattern[] = ["PUT security/settings", "PUT security/nodes/*"];

export const setsWatch = (method: string, parts: readonly string[]): boolean =>
  isOneOf(WATCHES, method, parts);

export const isWayRound = (method: string, parts: readonly string[]): boolean =>
  isOneOf(WAYS_ROUND, method, parts);

export const touchesAll = (method: string, parts: readonly string[]): boolean =>
  isOneOf(TOUCHES_ALL, method, parts);

/** Every call this file names. Each has to be one the API answers: a name with a slip in it opens nothing. */
export const LISTS: readonly string[] = [
  ...PIPELINE_CALLS,
  ...HARMLESS,
  ...REVEALS,
  ...MAKES_A_SERVICE,
  ...ABOUT_A_PROJECT,
  ...SETTINGS,
  ...WAYS_ROUND,
  ...TOUCHES_ALL,
  ...WATCHES,
];

const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);

/** Whoever can't be told from a program: the holder of a key, and the command line, whose session one can use. */
export type Program = "key" | "command-line";

/** What a call could change: a service of a project, or the project as a whole, its images included, for none. */
export interface Changed {
  projectName: string;
  serviceName: string | null;
}

/** What a call of a program could change among what is in production. Null for one that changes nothing there. */
export function changedBy(program: Program, method: string, parts: readonly string[]): Changed | null {
  if (isOneOf(ABOUT_A_PROJECT, method, parts)) {
    return { projectName: parts.at(-1) ?? "", serviceName: null };
  }
  const [root, projectName, section, name] = parts;
  if (
    SAFE.has(method) ||
    root !== "projects" ||
    projectName === undefined ||
    isOneOf(program === "key" ? HARMLESS : [...HARMLESS, ...REVEALS], method, parts)
  ) {
    return null;
  }
  const isService = section === "services" && name !== undefined && !isOneOf(MAKES_A_SERVICE, method, parts);
  return { projectName, serviceName: isService ? name : null };
}
