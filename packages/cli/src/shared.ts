import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Connection, PanelApi, PanelClient, ServiceRef } from "@opsifier/client";
import { ClientError } from "@opsifier/client";
import type { ActionEntry } from "@opsifier/contract";
import type { Styles } from "./format";
import { findLink } from "./link";
import type { MessageKey, Translate } from "./messages";
import { waitForAction, workText } from "./wait";

/**
 * What every command shares: its context, how it finds the service it acts on, how it asks for
 * confirmation, and how it reports work the panel has taken on.
 */

export interface OptionSpec {
  type: "boolean" | "string";
  short?: string;
  multiple?: boolean;
  description: MessageKey;
}

export interface CommandContext {
  api: PanelApi;
  client: PanelClient;
  positionals: string[];
  flags: Record<string, string | boolean | string[] | undefined>;
  t: Translate;
  styles: Styles;
  mode: "json" | "text";
  env: Record<string, string | undefined>;
  /** The folder the command runs in, where a link is looked for. */
  cwd: string;
  /** Where `opsifier login` keeps keys. */
  credentialsFile: string;
  /** A client for another panel or key than the command's own: what login checks a key with. */
  connect(connection: Connection): { client: PanelClient; api: PanelApi };
  /** Asks for a secret without showing it as it is typed, or reads it from standard input. */
  readSecret(prompt: string): Promise<string>;
  print(text: string): void;
  /** Prints without adding a line break: an action's output arrives in pieces. */
  write(text: string): void;
  warn(text: string): void;
  signal: AbortSignal;
  readStdin(): Promise<string>;
}

/** `data` is printed in JSON mode, as the API answered it. `text` is for a person. */
export interface CommandResult {
  data: unknown;
  text: () => string;
}

export interface Command {
  name: string;
  /** Where the general help lists it. Hidden commands serve the completion scripts only. */
  group: "setup" | "everyday" | "other" | "hidden";
  args: string;
  /** Other forms of the same command, shown under its usage. */
  more?: string[];
  /** Words that may come first, such as `set` in `config set`: what completion offers there. */
  verbs?: string[];
  options?: Record<string, OptionSpec>;
  /** Needs no panel at all, so it runs without OPSIFIER_URL and OPSIFIER_API_KEY. */
  offline?: boolean;
  run(context: CommandContext): Promise<CommandResult | undefined>;
}

export const usage = (message: string) => new ClientError("usage", message);

/** A positional that names a service: `project/service`, never a `NAME=value` pair nor an address. */
export const namesService = (value: string | undefined): value is string =>
  value?.includes("/") === true && !value.includes("=") && !value.includes("://");

/** `source` says where the value came from when it was not typed on this command line. */
export function parseTarget(context: CommandContext, value: string, source?: string): ServiceRef {
  const [project, service, ...rest] = value.split("/");
  if (project === undefined || project === "" || service === undefined || service === "" || rest.length > 0) {
    throw usage(
      source === undefined
        ? context.t("usage.target", { value })
        : context.t("usage.targetFrom", { value, source }),
    );
  }
  return { project, service };
}

/** A service that has to be named on the command line: for what can't be taken back. */
export function targetOf(context: CommandContext): ServiceRef {
  return parseTarget(context, argument(context, 0, "<project>/<service>"));
}

export function originOf(address: string): string {
  try {
    return new URL(address).origin;
  } catch {
    return address;
  }
}

/** The service of a command that names none: OPSIFIER_SERVICE, or else this folder's link. */
async function defaultService(context: CommandContext): Promise<{ target: ServiceRef; linkFile?: string }> {
  const fromEnvironment = context.env.OPSIFIER_SERVICE?.trim();
  if (fromEnvironment !== undefined && fromEnvironment !== "") {
    return { target: parseTarget(context, fromEnvironment, "OPSIFIER_SERVICE") };
  }
  const found = await findLink(context.cwd);
  if (found === undefined) {
    throw usage(context.t("usage.noTarget"));
  }
  // A folder linked to a service on one panel never deploys to whatever OPSIFIER_URL names today.
  if (originOf(found.link.panel) !== context.client.panelOrigin) {
    throw usage(
      context.t("usage.linkPanel", {
        file: found.file,
        service: found.link.service,
        panel: found.link.panel,
        current: context.client.panelOrigin,
      }),
    );
  }
  return { target: parseTarget(context, found.link.service, found.file), linkFile: found.file };
}

/**
 * The service a command acts on: named at `index`, or else OPSIFIER_SERVICE, or else the link of this
 * folder or of the nearest folder above it. `next` is where the command's other arguments start.
 */
export async function serviceAt(
  context: CommandContext,
  index: number,
): Promise<{ target: ServiceRef; next: number; linkFile?: string }> {
  const named = context.positionals[index];
  return namesService(named)
    ? { target: parseTarget(context, named), next: index + 1 }
    : { ...(await defaultService(context)), next: index };
}

/** The service of a command that takes nothing else. */
export async function onlyService(context: CommandContext, index: number): Promise<ServiceRef> {
  const { target, next } = await serviceAt(context, index);
  noMoreArguments(context, next);
  return target;
}

/**
 * The same for a command whose own arguments can hold a slash too, such as a branch, a file or an
 * address: the first one names a service only when there is one more than the command takes.
 */
export async function serviceBefore(
  context: CommandContext,
  index: number,
  name: string,
): Promise<{ target: ServiceRef; value: string }> {
  const [first, second] = context.positionals.slice(index);
  if (first === undefined) {
    throw usage(context.t("usage.missingArgument", { name }));
  }
  if (second === undefined) {
    return { target: (await defaultService(context)).target, value: first };
  }
  noMoreArguments(context, index + 2);
  return { target: parseTarget(context, first), value: second };
}

export function argument(context: CommandContext, index: number, name: string): string {
  const value = context.positionals[index];
  if (value === undefined) {
    throw usage(context.t("usage.missingArgument", { name }));
  }
  return value;
}

export function noMoreArguments(context: CommandContext, count: number): void {
  const extra = context.positionals[count];
  if (extra !== undefined) {
    throw usage(context.t("usage.extraArgument", { value: extra }));
  }
}

/** The one argument a command takes at `index`, with nothing after it. */
export function oneArgument(context: CommandContext, index: number, name: string): string {
  const value = argument(context, index, name);
  noMoreArguments(context, index + 1);
  return value;
}

/** `verb` when the first positional is one of `verbs`, and where the rest of the arguments start. */
export function verbOf<V extends string>(
  context: CommandContext,
  verbs: readonly V[],
): { verb?: V; from: number } {
  const first = context.positionals[0];
  return verbs.includes(first as V) ? { verb: first as V, from: 1 } : { from: 0 };
}

/** The options every command takes, which the command line itself reads: see cli.ts. */
export const GLOBAL_FLAGS = ["json", "text", "help"] as const;

/** One form of a command, such as `box process set`. */
export interface Form {
  /** The flags that mean something in this form. */
  flags?: readonly string[];
  /** `next` is where the arguments that follow the form's own words start. */
  run(context: CommandContext, next: number): Promise<CommandResult>;
}

/** A flag that means nothing here is refused: passed over, it would look as if it had been obeyed. */
export function onlyFlags(context: CommandContext, form: string, allowed: readonly string[]): void {
  const known: readonly string[] = [...allowed, ...GLOBAL_FLAGS];
  const stray = Object.keys(context.flags).find((flag) => !known.includes(flag));
  if (stray !== undefined) {
    throw usage(context.t("usage.flagNotHere", { flag: stray, form: `opsifier ${form}` }));
  }
}

/**
 * Runs the form its first words name: two words before one, and `""` for the command on its own, which
 * acts on a service. Any other first word is a form that does not exist.
 */
export function runForm(
  context: CommandContext,
  command: string,
  forms: Readonly<Record<string, Form>>,
): Promise<CommandResult> {
  const { positionals } = context;
  const words = [2, 1].map((count) => positionals.slice(0, count).join(" "));
  const name = words.find((candidate) => candidate !== "" && Object.hasOwn(forms, candidate)) ?? "";
  const first = positionals[0];
  if (name === "" && first !== undefined && !namesService(first)) {
    const known = Object.keys(forms).filter((form) => form !== "");
    throw usage(context.t("usage.unknownForm", { command, value: first, forms: known.join(", ") }));
  }
  const form = forms[name] as Form;
  onlyFlags(context, `${command} ${name}`.trim(), form.flags ?? []);
  return form.run(context, name === "" ? 0 : name.split(" ").length);
}

/** A script given whole with --command, or read from a file of this machine with --file. */
export async function scriptText(context: CommandContext): Promise<string> {
  const command = textFlag(context, "command");
  const file = textFlag(context, "file");
  if ((command === undefined) === (file === undefined)) {
    throw usage(context.t("usage.scriptBody"));
  }
  return command ?? readTextFile(context, file as string);
}

/** `--wait` follows a deployment, so it means nothing here without the flag that starts one. */
export function checkDeployFlags(context: CommandContext): void {
  if (context.flags.wait === true && context.flags.deploy !== true) {
    throw usage(context.t("usage.waitWithoutDeploy"));
  }
}

export const label = (target: ServiceRef) => `${target.project}/${target.service}`;

/** A flag that takes a value, when it was given. */
export const textFlag = (context: CommandContext, name: string): string | undefined =>
  context.flags[name] as string | undefined;

/** A flag that can be repeated, or hold several names between commas. */
export const namesFlag = (context: CommandContext, name: string): string[] =>
  ((context.flags[name] as string[] | undefined) ?? [])
    .flatMap((value) => value.split(","))
    .map((value) => value.trim())
    .filter((value) => value !== "");

export function positiveInteger(context: CommandContext, value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw usage(context.t("usage.limit", { value }));
  }
  return parsed;
}

/** A text file of this machine, named on the command line. */
export async function readTextFile(context: CommandContext, file: string): Promise<string> {
  try {
    return await readFile(resolve(context.cwd, file), "utf8");
  } catch (error) {
    throw usage(context.t("usage.dataFile", { file, reason: (error as Error).message }));
  }
}

export function requireYes(context: CommandContext, message: string): void {
  if (context.flags.yes !== true) {
    throw new ClientError("confirmation_required", message);
  }
}

export function confirmValue(context: CommandContext, message: string): string {
  const value = context.flags.confirm;
  if (typeof value !== "string" || value === "") {
    throw new ClientError("confirmation_required", message);
  }
  return value;
}

/** What an action was to leave behind. Undefined when it ended before it had anything to keep. */
export async function orMissing<T>(reading: Promise<T>): Promise<T | undefined> {
  try {
    return await reading;
  } catch (error) {
    if (error instanceof ClientError && error.status === 404) {
      return undefined;
    }
    throw error;
  }
}

/** The result of starting something slow: what was queued, and how to look at it next. */
export function queued(
  context: CommandContext,
  action: ActionEntry,
  key: MessageKey,
  target: string,
  params: Record<string, string | number> = {},
): CommandResult {
  return {
    data: action,
    text: () =>
      [
        context.t(key, { target, project: target, action: action.id, status: action.status, ...params }),
        context.styles.dim(context.t("next.check", { action: action.id })),
      ].join("\n"),
  };
}

/** Returns once the panel has taken the action on, or, with --wait, once it has ended. */
export function started(
  context: CommandContext,
  action: ActionEntry,
  key: MessageKey,
  target: string,
  params: Record<string, string | number> = {},
): Promise<CommandResult> | CommandResult {
  return context.flags.wait === true
    ? waitForAction(context, action, target)
    : queued(context, action, key, target, params);
}

/**
 * The same for work whose answer is what the command is for: it waits, unless `--detach` says not to,
 * then gives what `read` finds, or how the work ended when there is nothing more to read.
 */
export async function followed(
  context: CommandContext,
  action: ActionEntry,
  target: ServiceRef,
  read?: (ended: CommandResult) => Promise<CommandResult>,
): Promise<CommandResult> {
  if (context.flags.detach === true) {
    const work = workText(context.t, action.title, label(target));
    return queued(context, action, "work.queued", label(target), { work });
  }
  const ended = await waitForAction(context, action, label(target));
  return read === undefined ? ended : read(ended);
}

export const waitOption: Record<string, OptionSpec> = {
  wait: { type: "boolean", short: "w", description: "flag.wait" },
};

export const detachOption: Record<string, OptionSpec> = {
  detach: { type: "boolean", short: "d", description: "flag.detachWork" },
};

export const yesOption = {
  yes: { type: "boolean", short: "y", description: "flag.yes" },
} as const satisfies Record<string, OptionSpec>;

/** Where a service comes from, in a few words: `image nginx:1.27`, `git https://…`. */
export function sourceText(source: unknown): string {
  const value = source as {
    type?: string;
    image?: string;
    repository?: string;
    url?: string;
    owner?: string;
    repo?: string;
  } | null;
  if (value === null || value?.type === undefined) {
    return "-";
  }
  return `${value.type} ${value.image ?? value.repository ?? value.url ?? (value.owner ? `${value.owner}/${value.repo}` : "")}`.trim();
}
