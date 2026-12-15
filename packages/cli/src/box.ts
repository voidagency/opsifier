import { ClientError, type ServiceRef } from "@opsifier/client";
import {
  BOX_IDE_TOKEN_LIFETIME_HOURS,
  type BoxDetail,
  type BoxHooks,
  type BoxIdeStatus,
  type BoxModuleId,
  type BoxModulesConfig,
  type BoxPresetId,
  type BoxProcess,
  type BoxProcessesStatus,
  boxDatabaseEngines,
  boxMatrix,
  boxModule,
  boxModuleIds,
  boxPresetIds,
  type CreateBoxRequest,
  PHP_SETTING_BOUNDS,
  type PhpSettings,
} from "@opsifier/contract";
import { asPerson } from "./accounts";
import { durationMs } from "./ephemeral";
import { formatTime, renderFields, renderTable } from "./format";
import {
  type Command,
  type CommandContext,
  type CommandResult,
  checkDeployFlags,
  type Form,
  label,
  namesFlag,
  noMoreArguments,
  oneArgument,
  onlyService,
  positiveInteger,
  requireYes,
  runForm,
  scriptText,
  serviceAt,
  started,
  textFlag,
  usage,
  waitOption,
  yesOption,
} from "./shared";
import { workspaceFolderFrom, workspacePath } from "./workspace";

/**
 * A box: what it contains, the processes it keeps running, its hooks and its editor. The panel saves each
 * of those whole, so every change here reads what is there first, and applies at the next deployment.
 */

const HOUR_MS = 3_600_000;

/** `create --box empty`: a box with nothing in it yet. */
const NO_PRESET = "empty";

function presetFrom(context: CommandContext, value: string, others: readonly string[] = []): BoxPresetId {
  if (!(boxPresetIds as readonly string[]).includes(value)) {
    throw usage(context.t("usage.boxPreset", { value, presets: [...boxPresetIds, ...others].join(", ") }));
  }
  return value as BoxPresetId;
}

/** The box `create` was asked for with --box, with the database that comes with it. */
export function boxRequest(context: CommandContext, name: string, box: string): CreateBoxRequest {
  const engine = textFlag(context, "with-database");
  if (engine !== undefined && !(boxDatabaseEngines as readonly string[]).includes(engine)) {
    throw usage(context.t("usage.engine", { value: engine, engines: boxDatabaseEngines.join(", ") }));
  }
  return {
    name,
    preset: box === NO_PRESET ? null : presetFrom(context, box, [NO_PRESET]),
    database:
      engine === undefined
        ? null
        : {
            engine: engine as (typeof boxDatabaseEngines)[number],
            name: textFlag(context, "database-name") ?? `${name}-db`,
          },
  };
}

// ---- what it contains ----

function modulesFields({ t }: CommandContext, modules: BoxModulesConfig): Array<[string, string]> {
  return boxModuleIds.flatMap((id): Array<[string, string]> => {
    if (id === "nginx") {
      const { nginx } = modules;
      return nginx === null ? [] : [[id, t("box.serves", { folder: workspacePath(nginx.documentRoot) })]];
    }
    const choice = modules[id];
    if (choice === null) {
      return [];
    }
    const limits = id === "php" ? (modules.php?.settings ?? null) : null;
    return [
      [
        id,
        [
          choice.version,
          ...(choice.extensions.length === 0 ? [] : [choice.extensions.join(", ")]),
          ...(limits === null
            ? []
            : [
                t("box.limits", {
                  memory: limits.memoryMb,
                  upload: limits.uploadMb,
                  time: limits.requestSeconds,
                }),
              ]),
        ].join("; "),
      ],
    ];
  });
}

/** What the next deployment will change, and what would stop it. */
function pendingText({ t }: CommandContext, { pendingChanges, issues }: BoxDetail): string[] {
  return [
    ...(pendingChanges.length === 0
      ? []
      : [
          t("box.pending"),
          ...pendingChanges.map(
            ({ kind, subject, from, to }) =>
              `  ${subject}${from === null && to === null ? "" : ` ${from ?? "-"} → ${to ?? "-"}`} (${t(`box.change.${kind}`)})`,
          ),
        ]),
    ...(issues.length === 0
      ? []
      : [t("box.issues"), ...issues.map(({ field, message }) => `  ${field}: ${message}`)]),
  ];
}

const linesOf = ({ t }: CommandContext, script: string): string =>
  script.trim() === "" ? t("box.noHook") : t("box.hookLines", { count: script.trimEnd().split("\n").length });

function boxText(context: CommandContext, target: ServiceRef, box: BoxDetail): string {
  const { t } = context;
  const modules = modulesFields(context, box.modules);
  const [last] = box.history;
  return [
    t("box.heading", { target: label(target), preset: box.preset ?? t("box.noPreset") }),
    renderFields([
      ...(modules.length === 0 ? [[t("field.modules"), "-"] as [string, string]] : modules),
      [t("field.processes"), box.processes.map(({ name }) => name).join(", ") || "-"],
      [t("field.buildHook"), linesOf(context, box.hooks.build)],
      [t("field.startHook"), linesOf(context, box.hooks.start)],
      [t("field.workspace"), box.runtime.workspacePath],
      [
        t("field.lastBuild"),
        last === undefined ? "-" : `${formatTime(last.at)} ${last.status} (${last.reason})`,
      ],
    ]),
    ...pendingText(context, box),
  ].join("\n");
}

async function show(context: CommandContext, next: number): Promise<CommandResult> {
  const target = await onlyService(context, next);
  const box = await context.api.box.detail(target);
  return { data: box, text: () => boxText(context, target, box) };
}

/** The versions and extensions of this version of the command line, which a newer panel can go past. */
async function available(context: CommandContext, next: number): Promise<CommandResult> {
  noMoreArguments(context, next);
  const { t } = context;
  const modules = boxMatrix.map(({ id, versions, defaultVersion, extensions }) => ({
    id,
    versions: versions.map(({ version }) => version),
    defaultVersion,
    extensions: extensions.map((extension) => extension.id),
  }));
  const data = { modules, presets: boxPresetIds, databaseEngines: boxDatabaseEngines };
  return {
    data,
    text: () =>
      [
        renderTable(
          [t("col.module"), t("col.versions"), t("col.default"), t("col.extensions")],
          modules.map(({ id, versions, defaultVersion, extensions }) => [
            id,
            versions.join(", "),
            defaultVersion,
            extensions.join(", "),
          ]),
        ),
        "",
        renderFields([
          [t("field.presets"), [...boxPresetIds, NO_PRESET].join(", ")],
          [t("field.databases"), boxDatabaseEngines.join(", ")],
        ]),
      ].join("\n"),
  };
}

/** Says what was saved, and deploys it when --deploy asks for it. Until then the box runs as it was built. */
async function saved(
  context: CommandContext,
  target: ServiceRef,
  box: BoxDetail,
  message: string,
): Promise<CommandResult> {
  if (context.flags.deploy === true) {
    if (context.mode === "text") {
      context.print(message);
    }
    const action = await context.api.deploy(target, { force: false });
    return started(context, action, "deploy.queued", label(target));
  }
  return {
    data: box,
    text: () =>
      [
        message,
        ...pendingText(context, box),
        context.styles.dim(context.t("config.applyHint", { target: label(target) })),
      ].join("\n"),
  };
}

const RUNTIMES = ["node", "php", "python", "ruby"] as const satisfies readonly BoxModuleId[];
type Runtime = (typeof RUNTIMES)[number];
const isModule = (value: string): value is BoxModuleId => (boxModuleIds as readonly string[]).includes(value);

/** A version can do without an extension the others have to add: PHP 8.5 has opcache built in. */
function takes(id: Runtime, version: string, name: string): boolean {
  const versions = boxModule(id).extensions.find((extension) => extension.id === name)?.onlyOn;
  return versions === undefined || versions.includes(version);
}

/** `php=8.4`, `node=on`, `python=off`. What is already set for a module stays when its version changes. */
function assign(context: CommandContext, modules: BoxModulesConfig, assignment: string): BoxModulesConfig {
  const { t } = context;
  const [, id = "", value = ""] = /^([a-z]+)=(.+)$/.exec(assignment) ?? [];
  if (!isModule(id) || (id === "nginx" && value !== "on" && value !== "off")) {
    throw usage(t("usage.boxModule", { value: assignment, modules: boxModuleIds.join(", ") }));
  }
  if (value === "off") {
    return { ...modules, [id]: null };
  }
  if (id === "nginx") {
    return { ...modules, nginx: modules.nginx ?? { documentRoot: "public" } };
  }
  const current = modules[id];
  const version = value === "on" ? (current?.version ?? boxModule(id).defaultVersion) : value;
  const extensions = (current?.extensions ?? []).filter((name) => takes(id, version, name));
  const choice = { ...current, version, extensions };
  return { ...modules, [id]: id === "php" ? { settings: null, ...choice } : choice };
}

/** `redis`, or `php:redis` for one this version of the command line does not know yet. */
function extensionFrom(context: CommandContext, value: string): { id: Runtime; name: string } {
  const [prefix = "", rest] = value.split(":", 2);
  if (rest !== undefined && isModule(prefix) && prefix !== "nginx") {
    return { id: prefix, name: rest };
  }
  const definition = boxMatrix.find(({ extensions }) => extensions.some(({ id }) => id === value));
  if (definition === undefined || definition.id === "nginx") {
    throw usage(context.t("usage.boxExtension", { value }));
  }
  return { id: definition.id, name: value };
}

function withExtension(
  context: CommandContext,
  modules: BoxModulesConfig,
  value: string,
  wanted: boolean,
): BoxModulesConfig {
  const { id, name } = extensionFrom(context, value);
  const current = modules[id];
  if (current === null) {
    if (!wanted) {
      return modules;
    }
    throw usage(context.t("usage.boxModuleOff", { value: name, module: id }));
  }
  const others = current.extensions.filter((extension) => extension !== name);
  return { ...modules, [id]: { ...current, extensions: wanted ? [...others, name] : others } };
}

const PHP_FLAGS = ["memory", "upload", "time"] as const;

/** The limits named with --memory, --upload and --time, over the ones PHP has. */
function phpLimits(context: CommandContext, current: PhpSettings | null): PhpSettings | null {
  const limit = (flag: string, name: keyof PhpSettings): number => {
    const value = textFlag(context, flag);
    return value === undefined
      ? (current?.[name] ?? PHP_SETTING_BOUNDS[name].phpDefault)
      : positiveInteger(context, value);
  };
  return PHP_FLAGS.some((flag) => context.flags[flag] !== undefined)
    ? {
        memoryMb: limit("memory", "memoryMb"),
        uploadMb: limit("upload", "uploadMb"),
        requestSeconds: limit("time", "requestSeconds"),
      }
    : current;
}

function changedModules(
  context: CommandContext,
  before: BoxModulesConfig,
  assignments: readonly string[],
): BoxModulesConfig {
  const { t } = context;
  let modules = assignments.reduce((config, value) => assign(context, config, value), before);
  for (const value of namesFlag(context, "add")) {
    modules = withExtension(context, modules, value, true);
  }
  for (const value of namesFlag(context, "remove")) {
    modules = withExtension(context, modules, value, false);
  }
  const limit = PHP_FLAGS.find((flag) => context.flags[flag] !== undefined);
  if (limit !== undefined && modules.php === null) {
    throw usage(t("usage.boxModuleOff", { value: `--${limit}`, module: "php" }));
  }
  const root = textFlag(context, "root");
  if (root !== undefined && modules.nginx === null) {
    throw usage(t("usage.boxModuleOff", { value: "--root", module: "nginx" }));
  }
  return {
    ...modules,
    php: modules.php === null ? null : { ...modules.php, settings: phpLimits(context, modules.php.settings) },
    nginx: root === undefined ? modules.nginx : { documentRoot: workspaceFolderFrom(root) },
  };
}

/** The extensions a change of version took away, which nobody asked for. */
const takenAway = (before: BoxModulesConfig, after: BoxModulesConfig): string[] =>
  RUNTIMES.flatMap((id) => {
    const now = after[id];
    return now === null
      ? []
      : (before[id]?.extensions ?? []).filter(
          (name) => !now.extensions.includes(name) && !takes(id, now.version, name),
        );
  });

const MODULE_FLAGS = ["add", "remove", ...PHP_FLAGS, "root"] as const;

async function setModules(context: CommandContext, next: number): Promise<CommandResult> {
  const { t, api, flags } = context;
  checkDeployFlags(context);
  const { target, next: from } = await serviceAt(context, next);
  const assignments = context.positionals.slice(from);
  if (assignments.length === 0 && MODULE_FLAGS.every((flag) => flags[flag] === undefined)) {
    throw usage(t("usage.boxNothing"));
  }
  const { modules } = await api.box.detail(target);
  const wanted = changedModules(context, modules, assignments);
  const box = await api.box.saveModules(target, wanted);
  const gone = takenAway(modules, wanted);
  if (gone.length > 0) {
    context.warn(t("box.takenAway", { names: gone.join(", ") }));
  }
  return saved(
    context,
    target,
    box,
    [t("box.saved", { target: label(target) }), renderFields(modulesFields(context, box.modules))]
      .filter((line) => line !== "")
      .join("\n"),
  );
}

async function applyPreset(context: CommandContext, next: number): Promise<CommandResult> {
  const { t } = context;
  checkDeployFlags(context);
  const { target, next: from } = await serviceAt(context, next);
  const preset = presetFrom(context, oneArgument(context, from, "<preset>"));
  requireYes(context, t("confirm.boxPreset", { target: label(target), preset }));
  const box = await context.api.box.applyPreset(target, preset);
  return saved(context, target, box, t("box.presetApplied", { target: label(target), preset }));
}

// ---- processes ----

function processesText(
  { t }: CommandContext,
  target: ServiceRef,
  processes: readonly BoxProcess[],
  status: BoxProcessesStatus,
): string {
  const commands = new Map(processes.map(({ name, command }) => [name, command]));
  if (status.processes.length === 0 && processes.length === 0) {
    return t("box.noProcesses", { target: label(target) });
  }
  const running = new Set(status.processes.map(({ name }) => name));
  return [
    ...(status.reachable ? [] : [t("box.notReachable", { target: label(target) })]),
    renderTable(
      [t("col.name"), t("col.state"), t("col.since"), t("col.restarts"), t("col.command")],
      [
        ...status.processes.map(({ name, state, since, restarts, system }) => [
          name,
          t(`process.${state}`),
          formatTime(since),
          String(restarts),
          commands.get(name) ?? (system ? t("box.systemProcess") : "-"),
        ]),
        // Saved since the last deployment, so the box knows nothing of it yet.
        ...processes
          .filter(({ name }) => !running.has(name))
          .map(({ name, command }) => [name, t("process.unknown"), "-", "-", command]),
      ],
    ),
  ].join("\n");
}

async function showProcesses(context: CommandContext, next: number): Promise<CommandResult> {
  const target = await onlyService(context, next);
  const [{ processes }, status] = await Promise.all([
    context.api.box.detail(target),
    context.api.box.processes(target),
  ]);
  return {
    data: { processes, status },
    text: () => processesText(context, target, processes, status),
  };
}

interface NamedProcess {
  target: ServiceRef;
  name: string;
  processes: BoxProcess[];
  /** The process as it is saved, when there is one of that name. */
  current: BoxProcess | undefined;
}

async function processAt(context: CommandContext, next: number): Promise<NamedProcess> {
  const { target, next: from } = await serviceAt(context, next);
  const name = oneArgument(context, from, "<process>");
  const { processes } = await context.api.box.detail(target);
  return { target, name, processes, current: processes.find((process) => process.name === name) };
}

async function existingProcess(
  context: CommandContext,
  next: number,
): Promise<NamedProcess & { current: BoxProcess }> {
  const named = await processAt(context, next);
  const { current, name, processes } = named;
  if (current === undefined) {
    const names = processes.map((process) => process.name).join(", ");
    throw new ClientError(
      "unknown_process",
      context.t("box.unknownProcess", { name, names: names || "-" }),
      404,
    );
  }
  return { ...named, current };
}

async function setProcess(context: CommandContext, next: number): Promise<CommandResult> {
  const { t, api } = context;
  checkDeployFlags(context);
  const { target, name, processes, current } = await processAt(context, next);
  const command = textFlag(context, "command") ?? current?.command;
  const folder = textFlag(context, "directory");
  const directory = folder === undefined ? (current?.directory ?? ".") : workspaceFolderFrom(folder);
  if (command === undefined) {
    throw usage(t("usage.processCommand", { name }));
  }
  const changed = { name, command, directory, enabled: current?.enabled ?? true };
  const box = await api.box.saveProcesses(target, {
    processes:
      current === undefined
        ? [...processes, changed]
        : processes.map((process) => (process.name === name ? changed : process)),
  });
  return saved(context, target, box, t("box.processSaved", { name, target: label(target) }));
}

async function removeProcess(context: CommandContext, next: number): Promise<CommandResult> {
  const { t, api } = context;
  checkDeployFlags(context);
  const { target, name, processes } = await existingProcess(context, next);
  requireYes(context, t("confirm.removeProcess", { name, target: label(target) }));
  const box = await api.box.saveProcesses(target, {
    processes: processes.filter((process) => process.name !== name),
  });
  return saved(context, target, box, t("box.processRemoved", { name, target: label(target) }));
}

const switchProcess =
  (enabled: boolean) =>
  async (context: CommandContext, next: number): Promise<CommandResult> => {
    checkDeployFlags(context);
    const { target, name, processes } = await existingProcess(context, next);
    const box = await context.api.box.saveProcesses(target, {
      processes: processes.map((process) => (process.name === name ? { ...process, enabled } : process)),
    });
    return saved(
      context,
      target,
      box,
      context.t(enabled ? "box.processOn" : "box.processOff", { name, target: label(target) }),
    );
  };

async function restartProcess(context: CommandContext, next: number): Promise<CommandResult> {
  const { target, next: from } = await serviceAt(context, next);
  const name = oneArgument(context, from, "<process>");
  const action = await context.api.box.restartProcess(target, name);
  return started(context, action, "box.processRestart", label(target), { name });
}

// ---- hooks ----

const HOOKS = ["build", "start"] as const satisfies readonly (keyof BoxHooks)[];

function hookNamed(context: CommandContext, value: string): keyof BoxHooks {
  if (!(HOOKS as readonly string[]).includes(value)) {
    throw usage(context.t("usage.hook", { value }));
  }
  return value as keyof BoxHooks;
}

async function showHooks(context: CommandContext, next: number): Promise<CommandResult> {
  const { target, next: from } = await serviceAt(context, next);
  const value = context.positionals[from];
  const hook = value === undefined ? undefined : hookNamed(context, value);
  noMoreArguments(context, from + 1);
  const { hooks } = await context.api.box.detail(target);
  if (hook !== undefined) {
    return { data: { [hook]: hooks[hook] }, text: () => hooks[hook].trimEnd() };
  }
  return {
    data: hooks,
    text: () =>
      HOOKS.map((name) =>
        [`# ${name}`, hooks[name].trimEnd() || `# ${context.t("box.noHook")}`].join("\n"),
      ).join("\n\n"),
  };
}

/** Saves one hook and leaves the other as it is. */
async function saveHook(
  context: CommandContext,
  next: number,
  read: (target: ServiceRef, hook: keyof BoxHooks) => Promise<string>,
  message: "box.hookSaved" | "box.hookRemoved",
): Promise<CommandResult> {
  checkDeployFlags(context);
  const { target, next: from } = await serviceAt(context, next);
  const hook = hookNamed(context, oneArgument(context, from, "<build | start>"));
  const script = await read(target, hook);
  const { hooks } = await context.api.box.detail(target);
  const box = await context.api.box.saveHooks(target, { ...hooks, [hook]: script });
  return saved(context, target, box, context.t(message, { hook, target: label(target) }));
}

// ---- the editor ----

function editorText(
  { t, client, styles }: CommandContext,
  target: ServiceRef,
  { access, expiresAt, path }: BoxIdeStatus,
): string {
  return [
    t(`editor.${access}`, { target: label(target), date: formatTime(expiresAt) }),
    ...(access === "off" ? [] : [styles.link(`${client.panelOrigin}${path}`)]),
  ].join("\n");
}

async function editor(
  context: CommandContext,
  next: number,
  act: (api: CommandContext["api"], target: ServiceRef) => Promise<BoxIdeStatus>,
): Promise<CommandResult> {
  const target = await onlyService(context, next);
  const { api } = await asPerson(context);
  const status = await act(api, target);
  return { data: status, text: () => editorText(context, target, status) };
}

/** How long a token lasts, in whole hours. */
function tokenHours(context: CommandContext): number {
  const value = textFlag(context, "expires");
  if (value === undefined) {
    return BOX_IDE_TOKEN_LIFETIME_HOURS.default;
  }
  const duration = durationMs(value);
  if (duration === undefined || duration < HOUR_MS) {
    throw usage(context.t("usage.tokenLifetime", { value }));
  }
  return Math.ceil(duration / HOUR_MS);
}

async function editorToken(context: CommandContext, next: number): Promise<CommandResult> {
  const { t } = context;
  const target = await onlyService(context, next);
  const expiresInHours = tokenHours(context);
  requireYes(context, t("confirm.editorToken", { target: label(target) }));
  const { api } = await asPerson(context);
  const issued = await api.box.issueEditorToken(target, { expiresInHours });
  return {
    data: issued,
    text: () => [issued.token, context.styles.dim(editorText(context, target, issued))].join("\n"),
  };
}

const DEPLOY_FLAGS = ["deploy", "wait"];

const FORMS: Readonly<Record<string, Form>> = {
  "": { run: show },
  available: { run: available },
  set: { flags: [...MODULE_FLAGS, ...DEPLOY_FLAGS], run: setModules },
  preset: { flags: ["yes", ...DEPLOY_FLAGS], run: applyPreset },
  process: { run: showProcesses },
  "process set": { flags: ["command", "directory", ...DEPLOY_FLAGS], run: setProcess },
  "process remove": { flags: ["yes", ...DEPLOY_FLAGS], run: removeProcess },
  "process on": { flags: DEPLOY_FLAGS, run: switchProcess(true) },
  "process off": { flags: DEPLOY_FLAGS, run: switchProcess(false) },
  "process restart": { flags: ["wait"], run: restartProcess },
  hook: { run: showHooks },
  "hook set": {
    flags: ["command", "file", ...DEPLOY_FLAGS],
    run: (context, next) => saveHook(context, next, () => scriptText(context), "box.hookSaved"),
  },
  "hook remove": {
    flags: ["yes", ...DEPLOY_FLAGS],
    run: (context, next) =>
      saveHook(
        context,
        next,
        async (target, hook) => {
          requireYes(context, context.t("confirm.removeHook", { hook, target: label(target) }));
          return "";
        },
        "box.hookRemoved",
      ),
  },
  editor: { run: (context, next) => editor(context, next, (api, target) => api.box.editor(target)) },
  "editor on": {
    run: (context, next) => editor(context, next, (api, target) => api.box.saveEditor(target, true)),
  },
  "editor off": {
    run: (context, next) => editor(context, next, (api, target) => api.box.saveEditor(target, false)),
  },
  "editor token": { flags: ["expires", "yes"], run: editorToken },
  "editor revoke": {
    run: (context, next) => editor(context, next, (api, target) => api.box.revokeEditorToken(target)),
  },
};

export const BOX_COMMAND: Command = {
  name: "box",
  group: "everyday",
  verbs: ["available", "set", "preset", "process", "hook", "editor"],
  args: "[<project>/<service>]",
  more: [
    "box available",
    "box set [<project>/<service>] [php=8.4] [node=on] [python=off] [--add redis,intl] [--remove apcu] [--memory 512] [--upload 64] [--time 120] [--root web] [--deploy [--wait]]",
    "box preset [<project>/<service>] <preset> --yes [--deploy [--wait]]",
    "box process [<project>/<service>]",
    "box process set [<project>/<service>] <name> [--command <command>] [--directory app] [--deploy [--wait]]",
    "box process on | off [<project>/<service>] <name> [--deploy [--wait]]",
    "box process restart [<project>/<service>] <name> [--wait]",
    "box process remove [<project>/<service>] <name> --yes [--deploy [--wait]]",
    "box hook [<project>/<service>] [build | start]",
    "box hook set [<project>/<service>] <build | start> (--command <script> | --file <path>) [--deploy [--wait]]",
    "box hook remove [<project>/<service>] <build | start> --yes [--deploy [--wait]]",
    "box editor [on | off | revoke] [<project>/<service>]",
    "box editor token [<project>/<service>] [--expires 7d] --yes",
  ],
  options: {
    add: { type: "string", multiple: true, description: "flag.addExtension" },
    remove: { type: "string", multiple: true, description: "flag.removeExtension" },
    memory: { type: "string", description: "flag.phpMemory" },
    upload: { type: "string", description: "flag.phpUpload" },
    time: { type: "string", description: "flag.phpTime" },
    root: { type: "string", description: "flag.documentRoot" },
    command: { type: "string", description: "flag.boxCommand" },
    directory: { type: "string", description: "flag.directory" },
    file: { type: "string", description: "flag.hookFile" },
    expires: { type: "string", description: "flag.tokenExpires" },
    deploy: { type: "boolean", description: "flag.deployBox" },
    ...waitOption,
    ...yesOption,
  },
  run: (context) => runForm(context, "box", FORMS),
};
