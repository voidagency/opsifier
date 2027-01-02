import { parseArgs } from "node:util";
import {
  BARE_NOT_FOUND,
  ClientError,
  type Connection,
  connectionFromEnv,
  errorDocument,
  hintFor,
  isExposedOnTheWire,
  type Locale,
  PanelClient,
  panelApi,
} from "@opsifier/client";
import { versionJump } from "@opsifier/contract";
import pkg from "../package.json" with { type: "json" };
import { sessionConnection, sessionIsLive } from "./accounts";
import {
  COMMANDS,
  type Command,
  type CommandContext,
  type CommandResult,
  type GLOBAL_FLAGS,
  type OptionSpec,
} from "./commands";
import { credentialsFile, readCredentials } from "./credentials";
import { createStyles } from "./format";
import { findLink } from "./link";
import { localeFrom, type MessageKey, type Translate, translator } from "./messages";

export interface CliRuntime {
  env: Record<string, string | undefined>;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  /** Whether stdout is a terminal: text for a person, JSON for everything else. */
  isTTY: boolean;
  signal: AbortSignal;
  /** Where the command runs, and where a folder's link is looked for. The process's own by default. */
  cwd?: string;
  /** Everything between the CLI and the panel goes through this. Replaceable in tests only. */
  fetch?: typeof fetch;
  readStdin?: () => Promise<string>;
  /** Asks for a secret without showing it as it is typed. Reads standard input when not given. */
  readSecret?: (prompt: string) => Promise<string>;
  /** Where `opsifier login` keeps keys. The user's configuration folder by default. */
  credentialsFile?: string;
}

/** Keyed by GLOBAL_FLAGS, so that the completion scripts offer exactly these. */
const GLOBAL_OPTIONS: Record<(typeof GLOBAL_FLAGS)[number], OptionSpec> = {
  json: { type: "boolean", description: "flag.json" },
  text: { type: "boolean", description: "flag.text" },
  help: { type: "boolean", short: "h", description: "flag.help" },
};

/** One command in the list of them all: what it acts on, its options left to its own help. */
const usageLine = (command: Command, t: Translate) => {
  const words = `${command.name} ${command.args}`.replace(/ \[--.*$/, "").trim();
  return `  ${words.padEnd(46)} ${t(`cmd.${command.name}` as Parameters<Translate>[0])}`;
};

function generalHelp(t: Translate): string {
  const group = (name: Command["group"]) =>
    COMMANDS.filter((command) => command.group === name).map((command) => usageLine(command, t));
  return [
    t("help.title"),
    "",
    t("help.usage"),
    "",
    `${t("help.setup")}:`,
    ...group("setup"),
    "",
    `${t("help.everyday")}:`,
    ...group("everyday"),
    "",
    `${t("help.longTail")}:`,
    ...group("other"),
    "",
    `${t("help.environment")}:`,
    `  OPSIFIER_URL      ${t("help.env.url")}`,
    `  OPSIFIER_API_KEY  ${t("help.env.key")}`,
    `  OPSIFIER_SERVICE  ${t("help.env.service")}`,
    t("help.login"),
    "",
    t("help.target"),
    "",
    t("help.outputNote"),
    t("help.exitCodes"),
    t("help.more"),
  ].join("\n");
}

function commandHelp(command: Command, t: Translate): string {
  const lines = [
    `opsifier ${command.name} ${command.args}`.trim(),
    ...(command.more ?? []).map((form) => `opsifier ${form}`),
    t(`cmd.${command.name}` as Parameters<Translate>[0]),
    "",
    `${t("help.options")}:`,
  ];
  const options = Object.entries({ ...command.options, ...GLOBAL_OPTIONS }).map(([name, option]) => ({
    flag: `${option.short === undefined ? "    " : `-${option.short}, `}--${name}${option.type === "string" ? " <value>" : ""}`,
    description: t(option.description),
  }));
  const width = Math.max(...options.map(({ flag }) => flag.length));
  return [
    ...lines,
    ...options.map(({ flag, description }) => `  ${flag.padEnd(width)}  ${description}`),
  ].join("\n");
}

/**
 * An id the server made that starts with a dash, as one in 64 does. Next to all of them have a capital, a
 * digit or an underscore, which none of our options has: a mistyped option is still refused.
 */
const DASHED_ID = /^-(?=.*[A-Z\d_])[\w-]{20}$/;

/** What keeps the parser from taking such an id for an option. No argument can have this character. */
const ID_MARK = "\0";
const unmarked = <T>(word: T) => (typeof word === "string" ? word.replace(ID_MARK, "") : word);

/** Fails loudly on a mistyped flag: an agent or a script needs to find out at once, not silently. */
function parseCommandArgs(command: Command, args: string[], t: Translate) {
  const options: Record<string, OptionSpec> = { ...command.options, ...GLOBAL_OPTIONS };
  try {
    const { values, positionals, tokens } = parseArgs({
      args: args.map((word) => (DASHED_ID.test(word) ? ID_MARK + word : word)),
      allowPositionals: true,
      strict: true,
      tokens: true,
      options: Object.fromEntries(
        Object.entries(options).map(([name, { type, short, multiple }]) => [
          name,
          { type, ...(short === undefined ? {} : { short }), ...(multiple === true ? { multiple } : {}) },
        ]),
      ),
    });
    // The parser keeps the last value of an option that takes one, and says nothing of the others.
    const single = tokens.flatMap((token) =>
      token.kind === "option" && token.value !== undefined && options[token.name]?.multiple !== true
        ? [token.name]
        : [],
    );
    const repeated = single.find((name, index) => single.indexOf(name) !== index);
    if (repeated !== undefined) {
      throw new ClientError("usage", t("usage.repeatedFlag", { flag: repeated }));
    }
    return {
      positionals: positionals.map(unmarked),
      values: Object.fromEntries(
        Object.entries(values).map(([name, value]) => [
          name,
          Array.isArray(value) ? value.map(unmarked) : unmarked(value),
        ]),
      ),
    };
  } catch (error) {
    if (error instanceof ClientError) {
      throw error;
    }
    const message = (error as Error).message.split(". ")[0] ?? "";
    if (/--(api-?key|key|token|secret)\b/i.test(message)) {
      throw new ClientError("usage", t("usage.keyFlag"));
    }
    throw new ClientError("usage", `${message}. opsifier ${command.name} --help`);
  }
}

/**
 * The panel answered every call: what it was asked to do ran, and failed there, or the tests it ran did, or the
 * version it put in place did not stay, or a build made no image, or no sandbox could be made, or a site elsewhere
 * was not seen to be as expected, or its log could not be counted, or a series found something wrong. Or something failed on this machine, such as a
 * file that can't be read: asking the panel again would change nothing.
 */
const FAILED_THERE = new Set([
  "action_failed",
  "tests_failed",
  "checked_deploy_not_kept",
  "image_not_built",
  "sandbox_not_made",
  "outside_not_held",
  "outside_not_counted",
  "series_not_passed",
  "mail_not_come",
  "internal_error",
]);

export function exitCodeFor(error: ClientError): number {
  if (error.code === "cancelled") {
    return 130;
  }
  if (FAILED_THERE.has(error.code)) {
    return 1;
  }
  if (error.code === "usage" || error.code === "confirmation_required" || error.code === "invalid_path") {
    return 2;
  }
  // Nobody is signed in with login --web for something only a person can do. When the panel is the one
  // to say so, it has read a key and refused it, which is the 403 below.
  if (
    error.code === "not_configured" ||
    error.status === 401 ||
    (error.code === "session_required" && error.status === undefined)
  ) {
    return 3;
  }
  if (error.status === 403) {
    return 4;
  }
  if (error.status === 404) {
    return 5;
  }
  if (error.status === 409) {
    return 6;
  }
  if (error.status === 400 || error.code === "invalid_url") {
    return 2;
  }
  if (error.status === undefined || error.code === "not_json") {
    return 7;
  }
  return 1;
}

/** `ownHint` is the command line's, where it knows better than the shared client. */
function report(
  error: ClientError,
  ownHint: string | undefined,
  mode: "json" | "text",
  runtime: CliRuntime,
  locale: Locale,
  t: Translate,
): void {
  if (mode === "json") {
    const document = errorDocument(error, locale);
    if (ownHint !== undefined) {
      document.error.hint = ownHint;
    }
    runtime.stderr(`${JSON.stringify(document)}\n`);
    return;
  }
  const lines = [`${t("error.prefix")} ${error.message}`];
  for (const [field, message] of Object.entries(error.fields ?? {})) {
    lines.push(`  ${field}: ${message.replaceAll("\n", "\n    ")}`);
  }
  const hint = ownHint ?? hintFor(error, locale);
  if (hint !== undefined) {
    lines.push(`${t("error.hint")} ${hint}`);
  }
  runtime.stderr(`${lines.join("\n")}\n`);
}

/** The command line can also log in, and make what a command was looking for. */
const CLI_HINTS: Partial<Record<string, MessageKey>> = {
  not_configured: "hint.notConfigured",
  session_required: "hint.sessionRequired",
  not_a_box: "hint.notABox",
  node_not_found: "hint.nodeNotFound",
  node_unreachable: "hint.nodeUnreachable",
  image_not_shared: "hint.imageNotShared",
};

/** What a panel says of a field it has never heard of. */
const UNKNOWN_FIELD = "Not a field this request accepts";

/** Whether a panel could answer this for want of something that only a later version has. */
const mayBeOlder = ({ code, message, fields }: ClientError): boolean =>
  (code === "not_found" && message === BARE_NOT_FOUND) || Object.values(fields ?? {}).includes(UNKNOWN_FIELD);

/**
 * A panel older than this command line answers what it does not have yet as it answers what is out of
 * reach, or a field with a slip in it. Its version is asked for before that is given as the only reason.
 */
async function cliHint(
  error: ClientError,
  client: PanelClient | undefined,
  t: Translate,
): Promise<string | undefined> {
  const key = error.params?.askable === "yes" ? "hint.askable" : CLI_HINTS[error.code];
  if (key !== undefined) {
    return t(key);
  }
  if (client === undefined || !mayBeOlder(error)) {
    return undefined;
  }
  const panel = await panelApi(client)
    .systemInfo()
    .catch(() => undefined);
  return panel === undefined || versionJump(panel.version, pkg.version) === null
    ? undefined
    : t(error.code === "not_found" ? "hint.olderPanel" : "hint.unknownField", {
        panel: panel.version,
        cli: pkg.version,
      });
}

const originOf = (address: string): string | undefined => {
  try {
    return new URL(address).origin;
  } catch {
    return undefined;
  }
};

/**
 * The panel and key a command talks to: OPSIFIER_URL with OPSIFIER_API_KEY when both are set, else a key
 * kept by `opsifier login`: for OPSIFIER_URL's panel, then for the panel this folder is linked to, then
 * for the panel logged in to last.
 */
async function connectionFor(
  runtime: CliRuntime,
  file: string,
  cwd: string,
  t: Translate,
): Promise<Connection> {
  const address = runtime.env.OPSIFIER_URL?.trim();
  const key = runtime.env.OPSIFIER_API_KEY?.trim();
  if (address && key) {
    return connectionFromEnv(runtime.env);
  }
  if (key) {
    // A key alone could end up sent to whichever panel was logged in to last.
    throw new ClientError("not_configured", t("auth.keyWithoutUrl"));
  }
  const { credentials, exposed } = await readCredentials(file);
  if (exposed) {
    runtime.stderr(`${t("warn.credentialsExposed", { file })}\n`);
  }
  let panel: string | undefined;
  if (address) {
    // Says what is wrong with the address itself before anything is looked up for it.
    panel = connectionFromEnv({ OPSIFIER_URL: address, OPSIFIER_API_KEY: "-" }).url.origin;
  } else {
    const link = await findLink(cwd);
    const linked = link === undefined ? undefined : originOf(link.link.panel);
    panel =
      linked !== undefined && credentials.panels[linked] !== undefined
        ? linked
        : (credentials.current ?? undefined);
  }
  if (panel === undefined) {
    throw new ClientError("not_configured", t("auth.none"));
  }
  const stored = credentials.panels[panel];
  if (stored === undefined) {
    throw new ClientError("not_configured", t("auth.noKeyFor", { panel }));
  }
  if (stored.apiKey !== undefined) {
    return connectionFromEnv({ OPSIFIER_URL: address || panel, OPSIFIER_API_KEY: stored.apiKey });
  }
  // Signed in with `login --web` alone: the person's session does the rest as well.
  if (stored.session !== undefined && sessionIsLive(stored.session)) {
    return sessionConnection(address || panel, stored.session.token);
  }
  throw new ClientError("not_configured", t("auth.sessionEnded", { panel }));
}

/** Stands in for the panel in a command that needs none: reaching for it anyway is a bug, said loudly. */
function noPanel<T extends object>(): T {
  return new Proxy({} as T, {
    get() {
      throw new ClientError(
        "internal_error",
        "This command was declared offline, and still asked for the panel.",
      );
    },
  });
}

/** Runs one command line and says how it ended. Everything it touches comes in through `runtime`. */
export async function runCli(argv: readonly string[], runtime: CliRuntime): Promise<number> {
  const locale = localeFrom(runtime.env);
  const t = translator(locale);
  // Read before parsing, so that even a usage error comes out in the requested format.
  const mode: "json" | "text" = argv.includes("--json")
    ? "json"
    : argv.includes("--text")
      ? "text"
      : runtime.isTTY
        ? "text"
        : "json";
  let client: PanelClient | undefined;

  try {
    const [name, ...rest] = argv;
    if (name === undefined || name === "help" || name === "--help" || name === "-h") {
      const command = name === "help" ? COMMANDS.find((candidate) => candidate.name === rest[0]) : undefined;
      runtime.stdout(`${command === undefined ? generalHelp(t) : commandHelp(command, t)}\n`);
      return 0;
    }
    if (name === "--version" || name === "-v") {
      runtime.stdout(`${pkg.version}\n`);
      return 0;
    }

    const command = COMMANDS.find((candidate) => candidate.name === name);
    if (command === undefined) {
      throw new ClientError("usage", t("usage.unknownCommand", { name }));
    }

    const parsed = parseCommandArgs(command, rest, t);
    if (parsed.values.help === true) {
      runtime.stdout(`${commandHelp(command, t)}\n`);
      return 0;
    }

    const cwd = runtime.cwd ?? process.cwd();
    const file = runtime.credentialsFile ?? credentialsFile(runtime.env);
    const localManifest =
      command.name === "manifest" && parsed.positionals[0] === "validate" && parsed.positionals.length === 2;
    if (command.offline !== true && !localManifest) {
      const connection = await connectionFor(runtime, file, cwd, t);
      if (isExposedOnTheWire(connection.url) && mode === "text") {
        runtime.stderr(`${t("warn.plainHttp", { host: connection.url.host })}\n`);
      }
      client = new PanelClient(connection, runtime.fetch);
    }
    const readStdin = runtime.readStdin ?? (async () => "");
    const styles = createStyles(mode === "text" && runtime.isTTY && runtime.env.NO_COLOR === undefined);
    const context: CommandContext = {
      api: client === undefined ? noPanel<CommandContext["api"]>() : panelApi(client),
      client: client ?? noPanel<PanelClient>(),
      positionals: parsed.positionals,
      flags: parsed.values as CommandContext["flags"],
      t,
      styles,
      mode,
      env: runtime.env,
      cwd,
      credentialsFile: file,
      connect: (connection) => {
        const other = new PanelClient(connection, runtime.fetch);
        return { client: other, api: panelApi(other) };
      },
      print: (text) => runtime.stdout(`${text}\n`),
      write: (text) => runtime.stdout(text),
      warn: (text) => runtime.stderr(`${text}\n`),
      signal: runtime.signal,
      readStdin,
      readSecret: runtime.readSecret ?? (async () => (await readStdin()).split(/\r?\n/)[0] ?? ""),
    };

    const result: CommandResult | undefined = await command.run(context);
    if (result !== undefined) {
      runtime.stdout(`${mode === "json" ? JSON.stringify(result.data, null, 2) : result.text()}\n`);
    }
    return 0;
  } catch (error) {
    const known =
      error instanceof ClientError
        ? error
        : new ClientError("internal_error", error instanceof Error ? error.message : String(error));
    report(known, await cliHint(known, client, t), mode, runtime, locale, t);
    return exitCodeFor(known);
  }
}
