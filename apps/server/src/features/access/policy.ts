/**
 * Which rights each API route needs, decided from the method and path alone. Authorization lives
 * here in one table so that a route added later is denied until someone decides otherwise, instead
 * of being open because someone forgot a check. Handlers still filter what they list.
 */

export type ProjectLevel = "viewer" | "operator" | "maintainer" | "admin";

export type Requirement =
  /** Public routes, and lists whose handlers filter by project access. */
  | { kind: "open" }
  /** Reached with a credential of its own, not an account's: its route checks that, and no account can. */
  | { kind: "own_credential" }
  /** Only a person at a browser. */
  | { kind: "session" }
  /** Global administration. `session` keeps API keys out as well. */
  | { kind: "admin"; session: boolean }
  /** The server itself: its shell, its disk and a reboot. A right of its own, never reachable with a key. */
  | { kind: "host" }
  /** The sandboxes: an administrator, or a key made for them, whose routes keep to those it asked for. */
  | { kind: "sandboxes" }
  /**
   * Inside one project. Out of reach looks the same as missing. `writer` keeps out a key that only reads, where
   * reading gives more than the state of things.
   */
  | { kind: "project"; project: string; level: ProjectLevel; session: boolean; writer?: true }
  /**
   * A Studio project, named by its preview's service: an administrator, or an account it is shared
   * with, at a browser. Out of reach looks the same as missing.
   */
  | { kind: "studio"; project: string; service: string };

const OPEN: Requirement = { kind: "open" };
const OWN_CREDENTIAL: Requirement = { kind: "own_credential" };
const SESSION: Requirement = { kind: "session" };
const ADMIN: Requirement = { kind: "admin", session: false };
/** Account administration, server settings and other keys: never reachable with an API key. */
const SERVER_ADMIN: Requirement = { kind: "admin", session: true };
const HOST_ADMIN: Requirement = { kind: "host" };

const isSafeMethod = (method: string) => method === "GET" || method === "HEAD";

/** Global sections that are server settings, closed to API keys. */
const SERVER_SETTINGS_ROOTS = new Set([
  "users",
  "settings",
  "server",
  "notifications",
  "certificates",
  "server-purpose",
  "attack-watch",
  "storage-providers",
  "maintenance",
]);

/**
 * What a viewer may read inside a project: the inventory and the state of things. Anything not listed
 * needs at least an operator, which is what keeps sources, notes, logs and secrets out of reach.
 */
function isViewerReadable(rest: readonly string[]): boolean {
  if (rest.length === 0) {
    return true;
  }
  if (rest[0] === "images-to-pull") {
    return true;
  }
  if (rest[0] !== "services") {
    return false;
  }
  const [, service, section, leaf, ...more] = rest;
  if (service === undefined || more.length > 0) {
    return false;
  }
  if (section === undefined) {
    return true;
  }
  if (section === "metrics") {
    return leaf === undefined || leaf === "history";
  }
  if (section === "domains") {
    return leaf === undefined || leaf === "exposed-ports";
  }
  if (section === "vulnerabilities") {
    return true;
  }
  // What its package managers last said, which is the same kind of reading. Asking them again is not.
  return section === "box" && leaf === "dependencies";
}

function projectRequirement(method: string, project: string, rest: readonly string[]): Requirement {
  const safe = isSafeMethod(method);
  if (rest.length === 0 && method === "DELETE") {
    return { kind: "project", project, level: "admin", session: false };
  }
  if (rest[0] === "executions") {
    if (safe || rest[2] === "decision")
      return { kind: "project", project, level: "operator", session: !safe };
    return SERVER_ADMIN;
  }
  if (rest[0] === "events") return SERVER_ADMIN;
  if (rest[0] === "maintenance") return SERVER_ADMIN;
  if (rest[0] === "checks") return SERVER_ADMIN;
  if (rest[0] === "publication") return SERVER_ADMIN;
  if (rest[0] === "profile") return safe ? ADMIN : SERVER_ADMIN;
  if (rest[0] === "tracked-branches") {
    if (!safe && (rest.length === 1 || (method === "DELETE" && rest.length === 2))) return SERVER_ADMIN;
    return { kind: "project", project, level: safe ? "viewer" : "operator", session: false };
  }
  if (rest[0] === "pipeline") {
    // What a program may deploy there, and what it never may, is said by an administrator and by no program.
    return safe ? { kind: "project", project, level: "viewer", session: false } : SERVER_ADMIN;
  }
  if (rest[0] === "duplicate") {
    // A new project, with everything this one holds: what creating a project takes.
    return ADMIN;
  }
  if (rest[0] === "move") {
    // To another server of the panel, which decides who else is served there: an administrator's.
    return ADMIN;
  }
  if (rest[0] === "private-network") {
    // Where its services answer is for whoever works on them. Opening it from one server to another isn't.
    return safe ? { kind: "project", project, level: "operator", session: false } : ADMIN;
  }
  if (rest[0] === "expiry") {
    // A date on which the project is removed, its volumes perhaps with it: as much as deleting it now.
    return { kind: "project", project, level: safe ? "viewer" : "admin", session: false };
  }
  if (rest[0] === "members") {
    // Who reaches a project is account administration: an administrator at a browser, never a key.
    return { kind: "project", project, level: "admin", session: true };
  }
  if (rest[0] === "images") {
    return imageRequirement(method, project, rest);
  }
  if (rest[2] === "console") {
    // A shell in the project's services: a maintainer of the project, or an administrator.
    return { kind: "project", project, level: "maintainer", session: false };
  }
  if (rest[2] === "studio") {
    return studioRequirement(method, project, rest);
  }
  if (rest[2] === "deployments" && (rest[3] === "trigger" || rest[3] === "webhook")) {
    // A trigger or webhook is its own credential, separate from sessions and API keys.
    return { kind: "project", project, level: "operator", session: true };
  }
  if (rest[2] === "box" && rest[3] === "ide") {
    // So is the token that opens a box's IDE, which is written to files on the server.
    return { kind: "project", project, level: "operator", session: true };
  }
  if (rest[2] === "box" && rest[3] === "repository") {
    return boxRepositoryRequirement(method, project, rest[4]);
  }
  if (rest[2] === "mailbox" && rest[3] === "messages") {
    // Who a site writes to and what it says, with the links that open an account. A key made to watch a project
    // is told when messages came and how large they are, which is another route.
    return { kind: "project", project, level: "operator", session: false, writer: true };
  }
  if (rest[2] === "registry") {
    return registryRequirement(method, project, rest[3], rest[4]);
  }
  if (rest[2] === "file-sources" && !safe && rest[4] === undefined) {
    // Which other server a service takes its files from. Whoever works on it then compares and copies.
    return { kind: "project", project, level: "maintainer", session: false };
  }
  return {
    kind: "project",
    project,
    level: safe && isViewerReadable(rest) ? "viewer" : "operator",
    session: false,
  };
}

/**
 * Which images a project has, what became of their builds and what they are called is for whoever sees the
 * project. Whoever works on it reads their settings and starts builds, and a maintainer decides which image
 * has a name, since that is what a server is told to run. What an image is made of is for administrators:
 * its repository is read with the panel's GitHub account and it is sent with the panel's registry accounts,
 * which know nothing of projects.
 */
function imageRequirement(method: string, project: string, rest: readonly string[]): Requirement {
  const [, image, section] = rest;
  const level = (needed: ProjectLevel): Requirement => ({
    kind: "project",
    project,
    level: needed,
    session: false,
  });
  if (isSafeMethod(method)) {
    return level(section === undefined || section === "builds" || section === "tags" ? "viewer" : "operator");
  }
  if (image !== undefined && (section === "builds" || section === "look")) {
    return level("operator");
  }
  if (image !== undefined && section === "tags") {
    return level("maintainer");
  }
  return ADMIN;
}

/**
 * A box's copy of its repository is worked on by whoever works on its files. What the box is linked to,
 * and the credential that goes with it, can write to somewhere that isn't this server for as long as it
 * is kept: a maintainer of the project decides that, at a browser. Sending commits there is done by
 * somebody signed in as well, so that no key held by a program publishes code.
 */
function boxRepositoryRequirement(method: string, project: string, part: string | undefined): Requirement {
  const isSetting = part === undefined || part === "ssh-key" || part === "token";
  if (isSetting && !isSafeMethod(method)) {
    return { kind: "project", project, level: "maintainer", session: true };
  }
  return { kind: "project", project, level: "operator", session: part === "push" };
}

/**
 * Which images a registry has is for whoever sees the project, and deleting one for whoever works on it. An
 * access lets a program in from anywhere, whatever becomes of the account that made it: a maintainer of the
 * project gives those out and takes them back, at a browser, so that no key held by a program makes another.
 * So is it with the rules versions leave by and with agreeing to what they take away, which is thousands at
 * once. Asking what they would take away deletes nothing. A copy of a registry fills another server's disk, and
 * then takes over everybody the first one lets in, so making one and putting it in its place is theirs as well.
 * And so is opening the registry to other projects of this panel, whose services then need no password.
 */
function registryRequirement(
  method: string,
  project: string,
  part: string | undefined,
  detail: string | undefined,
): Requirement {
  const safe = isSafeMethod(method);
  if (part === "cleanup" && !safe) {
    return { kind: "project", project, level: "maintainer", session: detail !== "preview" };
  }
  if (part === "accesses") {
    return { kind: "project", project, level: "maintainer", session: !safe };
  }
  if (part === "projects" && !safe) {
    return { kind: "project", project, level: "maintainer", session: true };
  }
  if ((part === "copies" || part === "copy") && !safe) {
    // Comparing a copy with its original again changes neither.
    const isLook = detail === "check";
    return { kind: "project", project, level: isLook ? "operator" : "maintainer", session: !isLook };
  }
  return { kind: "project", project, level: safe ? "viewer" : "operator", session: false };
}

/**
 * A Studio project's conversations and the files attached to them, its preview and its versions, bringing its folder up to date with GitHub, having its
 * changes shown on its site, resuming it after a pause, its links for clients and their remarks are open to the accounts it is shared with. Linking it,
 * saying what its preview runs or shows, putting it on pause, taking it out and sharing it are administration.
 */
function studioRequirement(method: string, project: string, rest: readonly string[]): Requirement {
  const [, service, , section] = rest;
  if (service === undefined) {
    return ADMIN;
  }
  if (section === undefined) {
    return isSafeMethod(method) ? { kind: "studio", project, service } : ADMIN;
  }
  if (
    section === "conversations" ||
    section === "attachments" ||
    section === "versions" ||
    section === "preview" ||
    section === "sync" ||
    section === "refresh" ||
    section === "resume" ||
    section === "links" ||
    section === "remarks"
  ) {
    return { kind: "studio", project, service };
  }
  if (section === "members") {
    // Who reaches a project is account administration: an administrator at a browser, never a key.
    return SERVER_ADMIN;
  }
  return ADMIN;
}

/** Under `server`, what each server has of its own: not the panel's address, nor its versions. */
const SERVER_SECTIONS = new Set([
  "overview",
  "docker",
  "disk",
  "daily-cleanup",
  "releases-kept",
  "reboot",
  "proxy",
  "service-domain",
  "capacity-gate",
  "backup",
]);

/** What a key can ask a person for, instead of only being refused it. */
export type Askable =
  | "exemption"
  | "exemption-removal"
  | "proxy-restart"
  | "direct-server"
  | "direct-site"
  | "outside-delivery"
  | "outside-return";

export interface AskableCall {
  kind: Askable;
  /** The node whose page it is. Null for the panel's own server. */
  server: string | null;
  /** The parts of its path that name something, in their order. */
  names: string[];
}

/**
 * Among what only a person can do, what a program can ask one for. A closed list, of what the panel can put
 * into plain words for them. Nothing that gives access belongs here, now or later: not an account, a key, a
 * password, a certificate or a credential, nor anything that is answered with a secret.
 */
export function askable(method: string, path: string): AskableCall | null {
  const prefix = "/api/v1/";
  if (!path.startsWith(prefix)) {
    return null;
  }
  const segments = path.slice(prefix.length).split("/");
  const [root, second = "", third = "", fourth = ""] = segments;
  if (root === "nodes") {
    const page = segments.slice(2);
    const own = second !== "" && isServerPage(page) ? askable(method, `${prefix}${page.join("/")}`) : null;
    return own === null ? null : { ...own, server: second };
  }
  const call = (kind: Askable, ...names: string[]): AskableCall | null =>
    names.includes("") ? null : { kind, server: null, names };
  switch (`${method} ${root}/${segments.length}`) {
    case "POST server-purpose/2":
      return second === "allowlist" ? call("exemption") : null;
    case "DELETE server-purpose/3":
      return second === "allowlist" ? call("exemption-removal", third) : null;
    case "POST server/3":
      return second === "proxy" && third === "restart" ? call("proxy-restart") : null;
    case "PUT direct-visitors/2":
      return call("direct-server", second);
    case "PUT direct-visitors/4":
      return third === "names" ? call("direct-site", second, fourth) : null;
    case "POST outside-sites/3":
      return third === "deliveries" ? call("outside-delivery", second) : null;
    case "POST outside-sites/5":
      return third === "deliveries" && segments[4] === "back" ? call("outside-return", second, fourth) : null;
    default:
      return null;
  }
}

/** The routes about one server, which a panel also has for each of its nodes, under `nodes/{node}/`. */
export function isServerPage([root, section]: readonly string[]): boolean {
  switch (root) {
    case "attack-watch":
    case "monitor":
    case "certificates":
    case "domains":
    case "retained-volumes":
      return true;
    case "server":
      return section !== undefined && SERVER_SECTIONS.has(section);
    case "server-purpose":
      return section !== "open";
    case "settings":
      return section === "monitoring";
    case "system":
      return section === "info" || section === "storage" || section === "update";
    default:
      return false;
  }
}

export function requirementFor(method: string, path: string): Requirement {
  const prefix = "/api/v1/";
  if (!path.startsWith(prefix)) {
    return OPEN;
  }
  const [root, second, ...rest] = path.slice(prefix.length).split("/");
  // An OAuth provider sends the browser back here, signed in or not: the state it carries is the
  // check, as for the sign-in callbacks under auth/. Listed as what they are (#70754).
  const tail = rest.join("/");
  if (
    (root === "settings" && second === "github" && tail === "oauth/callback") ||
    (root === "storage-providers" && second === "oauth" && tail === "callback")
  ) {
    return OPEN;
  }
  switch (root) {
    case "auth":
    case "health":
    case "openapi.json":
    case "deploy":
    case "ws":
    case "terminal":
      return OPEN;
    case "ide":
      return OWN_CREDENTIAL;
    case "node-join":
      // A server that joins signs each message with the code of the command it was given.
      return OWN_CREDENTIAL;
    case "link":
      // Between the panel and the engine of a node, through the socket only the panel's key opens.
      return OWN_CREDENTIAL;
    case "nodes":
      // The pages of a node take what the same pages of the panel's own server take.
      if (isServerPage(rest)) {
        return requirementFor(method, `${prefix}${tail}`);
      }
      // Anyone signed in may know where their services run; the handler keeps to those.
      return rest.length === 0 && isSafeMethod(method) ? OPEN : SERVER_ADMIN;
    case "direct-visitors":
    case "private-network":
    // The registries of the panel and their accounts, and the servers that lend it their processor.
    case "image-builders":
    case "image-destinations":
      return isSafeMethod(method) ? ADMIN : SERVER_ADMIN;
    case "images":
      // A Git host's word that something was pushed, which is signed.
      if (second === "hook") {
        return OPEN;
      }
      // Those of the projects the caller reaches: the handler keeps to them.
      return second === undefined && isSafeMethod(method) ? OPEN : ADMIN;
    case "pipeline":
      // Whether pipelines act at all is for whoever holds one to know. The handler keeps to the caller's projects.
      return (second === undefined || second === "projects") && isSafeMethod(method) ? OPEN : SERVER_ADMIN;
    case "sandboxes":
      // What programs may have copied, and how many times over, is said by an administrator and by no program.
      return second === "settings" || second === "models" ? SERVER_ADMIN : { kind: "sandboxes" };
    case "outside-sites":
      // Which servers of somebody else's the panel knocks on is said by an administrator, and by no key. So is
      // what puts a version online there, which holds commands, and each version that is. Counting changes nothing.
      // A version that somebody else is to install is written by a program as well, and given to them by a person.
      if (rest[0] === "handovers") {
        return method === "DELETE" || rest[2] === "handed" ? SERVER_ADMIN : ADMIN;
      }
      return (isSafeMethod(method) && rest[0] !== "program") ||
        rest[0] === "readings" ||
        rest[0] === "log-counts"
        ? ADMIN
        : SERVER_ADMIN;
    case "outside-handovers":
      return second === "settings" ? SERVER_ADMIN : ADMIN;
    case "outside-programs":
      // The program on the server of such a site asks what there is to do, with a key made for it alone.
      return OWN_CREDENTIAL;
    case "me":
      return SESSION;
    case "actions":
      return OPEN;
    case "approvals":
      // Who may ask for a call, and who may answer, is what this table says of that call: its routes look.
      return OPEN;
    case "templates":
      // The catalogue is public knowledge: installing one is what needs rights, inside a project.
      return OPEN;
    case "server":
      // A backup of the server holds every secret on it: the same people as its shell and disk.
      return second === "reboot" || second === "disk" || second === "backup" ? HOST_ADMIN : SERVER_ADMIN;
    case "server-purpose":
      // The hop that opens a site answers signed out too, and checks who may pass its gate itself.
      if ((second === undefined || second === "open") && isSafeMethod(method)) {
        return OPEN;
      }
      // What is open without the password says nothing a key could use, and one that asks a person to open
      // or close something has to know.
      return second === "allowlist" && isSafeMethod(method) ? ADMIN : SERVER_ADMIN;
    case "system":
      // Updating or rolling back the panel is server administration, as much as its settings are.
      return (second === "info" || second === "storage" || second === "about") && isSafeMethod(method)
        ? OPEN
        : SERVER_ADMIN;
    case "dns":
      // The accounts hold credentials for a server of somebody else's. What is done with them is an
      // administrator's, and what a key may ask for is narrower: its route says so.
      return second === "accounts" ? SERVER_ADMIN : ADMIN;
    case "domains":
      return second === undefined && isSafeMethod(method) ? OPEN : SERVER_ADMIN;
    case "image-users":
      // The services that use an image: the handler names those of the caller's projects, and counts the others.
      return second === undefined && isSafeMethod(method) ? OPEN : ADMIN;
    case "studio":
      // The list and the models are for anyone signed in: the list holds the projects shared with
      // the caller. Adding a project is administration.
      // The hop of a preview's sign-in answers signed out too, and checks who may open what itself.
      if (second === "preview-signin" && isSafeMethod(method)) {
        return OPEN;
      }
      // Each project's agent server reaches its git relay with a token of its own, never an account.
      if (second === "git") {
        return OWN_CREDENTIAL;
      }
      return (second === undefined || second === "models") && isSafeMethod(method) ? OPEN : ADMIN;
    case "projects":
      if (second === undefined) {
        return isSafeMethod(method) ? OPEN : ADMIN;
      }
      return projectRequirement(method, second, rest);
    default:
      return root !== undefined && SERVER_SETTINGS_ROOTS.has(root) ? SERVER_ADMIN : ADMIN;
  }
}
