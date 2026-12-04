import type {
  CheckStudioModelRequest,
  SaveStudioModelRequest,
  StudioAgent,
  StudioModelCheck,
  StudioModelDone,
  StudioModelSetting,
  StudioModelSettingList,
} from "@opsifier/contract";
import { z } from "zod";
import type { AppDeps } from "../../core/context";
import { DockerDriverError } from "../../core/docker";
import { AppError, badRequest, conflict, notFound, serviceUnavailable } from "../../core/errors";
import { runInDatabase } from "../databases/exec";
import { qualifiedName } from "../services/compile";
import { hostOf, isPrivateHost } from "./models";
import { requireAgent } from "./service";

/**
 * Settings, Studio, Models: the agent server's model profiles, managed from the panel instead of the
 * agent server's own interface. They stay where they are, in the agent server, which encrypts their
 * keys: the panel only passes a new key on, once, and never reads one back. A project with an agent
 * server of its own gets them with the rest of the model's settings, at its next conversation.
 */

/** Starts each line of the script's answer. */
const ANSWER_PREFIX = "opsifier-studio-model ";
/** A check waits up to 15 s for the model, and a save reads the model before and after writing it. */
const MODEL_TIMEOUT_MS = 90_000;

/**
 * Runs inside the agent server's container, as the Studio's other calls do. A save or a check reads
 * the model's settings with their secrets as the agent server hands them to its own interface,
 * encrypted, changes the fields the panel manages, and writes them back: its key and every setting the
 * panel does not show stay as they were. Nothing of a configuration but those fields is printed.
 */
export const MODEL_SCRIPT = `
import base64, json, os, sys, urllib.error, urllib.parse, urllib.request
request = json.load(sys.stdin)
key = os.environ.get("SESSION_API_KEY") or os.environ.get("OH_SESSION_API_KEYS_0")
if not key and request.get("keyFile"):
    try:
        with open(request["keyFile"]) as handle:
            key = handle.read().strip()
    except OSError:
        key = None
MANAGED = ("model", "base_url", "timeout", "num_retries", "max_input_tokens")
new_key = request.get("apiKey") if isinstance(request.get("apiKey"), str) else None
def call(method, path, body=None, expose=None, timeout=25):
    headers = {"Content-Type": "application/json"}
    if key:
        headers["X-Session-API-Key"] = key
    if expose:
        headers["X-Expose-Secrets"] = expose
    data = None if body is None else json.dumps(body).encode()
    sent = urllib.request.Request(request["url"] + path, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(sent, timeout=timeout) as answer:
            return answer.status, answer.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as error:
        return error.code, error.read().decode("utf-8", "replace")
    except Exception:
        return 0, ""
def parsed(text):
    try:
        return json.loads(text)
    except ValueError:
        return None
def redact(text):
    return text.replace(new_key, "***") if new_key and len(new_key) >= 4 else text
def detail(text):
    # What the agent server said went wrong, and nothing else of its answer.
    data = parsed(text)
    found = data.get("detail") if isinstance(data, dict) else None
    if isinstance(found, list):
        found = "; ".join(
            ".".join(str(part) for part in (item.get("loc") or [])[2:]) + ": " + str(item.get("msg", ""))
            for item in found if isinstance(item, dict)
        )
    return redact(found)[:500] if isinstance(found, str) else ""
def path_of(name):
    return "/api/profiles/" + urllib.parse.quote(name, safe="")
def summary(name, info, config, active):
    return {
        "name": name,
        "model": config.get("model"),
        "base_url": config.get("base_url"),
        "timeout": config.get("timeout"),
        "num_retries": config.get("num_retries"),
        "max_input_tokens": config.get("max_input_tokens"),
        "connection": bool(config.get("provider_connection_id")),
        "api_key_set": bool(info.get("api_key_set")),
        "default": name == active,
    }
def finish(answer):
    answer["keyFound"] = bool(key)
    encoded = base64.b64encode(json.dumps(answer).encode()).decode()
    for start in range(0, len(encoded), 30000):
        print(${JSON.stringify(ANSWER_PREFIX)} + encoded[start:start + 30000])
    print("opsifier-ok")
    sys.exit(0)
def failed(step, status, text=""):
    finish({"failed": {"step": step, "status": status, "detail": detail(text)}})
def listing():
    status, text = call("GET", "/api/profiles")
    data = parsed(text) if status == 200 else None
    if not isinstance(data, dict):
        failed("list", status, text)
    return data
def make_default(name):
    status, text = call("POST", path_of(name) + "/activate")
    if status != 200:
        failed("default", status, text)
    # The active agent profile names a model of its own: it follows, so that every conversation, the
    # agent server's own interface's too, starts with this one, and the one before can be removed.
    status, text = call("GET", "/api/agent-profiles")
    agents = parsed(text) if status == 200 else None
    if not isinstance(agents, dict):
        failed("agent", status, text)
    active_id = agents.get("active_agent_profile_id")
    current = None
    for item in agents.get("profiles") or []:
        if isinstance(item, dict) and item.get("id") == active_id and isinstance(item.get("name"), str):
            current = item
    if current is None or (current.get("agent_kind") or "openhands") != "openhands":
        return
    if current.get("llm_profile_ref") == name:
        return
    agent_path = "/api/agent-profiles/" + urllib.parse.quote(current["name"], safe="")
    status, text = call("GET", agent_path)
    found = parsed(text) if status == 200 else None
    profile = found.get("profile") if isinstance(found, dict) else None
    if not isinstance(profile, dict):
        failed("agent", status, text)
    profile["llm_profile_ref"] = name
    status, text = call("POST", agent_path, profile)
    if status not in (200, 201):
        failed("agent", status, text)
action = request["action"]
name = request.get("name")
if action == "list":
    found = listing()
    active = found.get("active_profile")
    models = []
    for item in found.get("profiles") or []:
        if not isinstance(item, dict) or not isinstance(item.get("name"), str):
            continue
        status, text = call("GET", path_of(item["name"]))
        info = parsed(text) if status == 200 else None
        config = info.get("config") if isinstance(info, dict) else None
        if isinstance(config, dict):
            models.append(summary(item["name"], info, config, active))
        else:
            models.append(summary(item["name"], item, item, active))
    finish({"models": models})
if action == "remove":
    status, text = call("DELETE", path_of(name))
    if status not in (200, 204):
        failed("remove", status, text)
    finish({"done": True})
if action == "default":
    make_default(name)
    finish({"done": True})
status, text = call("GET", path_of(name), expose="encrypted")
if status == 503:
    # An agent server without an encryption key keeps its secrets as they are, and hands them so.
    status, text = call("GET", path_of(name), expose="plaintext")
info = parsed(text) if status == 200 else None
if isinstance(info, dict) and isinstance(info.get("config"), dict):
    config, exists = dict(info["config"]), True
elif status == 404:
    config, exists = {}, False
else:
    failed("read", status, text)
changes = {field: value for field, value in (request.get("fields") or {}).items() if field in MANAGED}
if not exists and "model" not in changes:
    failed("read", 404)
linked = bool(config.get("provider_connection_id"))
if linked and ("apiKey" in request or "base_url" in changes):
    finish({"failed": {"step": "connection", "status": 409, "detail": ""}})
if exists and info.get("api_key_set") and not config.get("api_key") and not linked and "apiKey" not in request:
    # Written back without it, the model would lose its key.
    finish({"failed": {"step": "key", "status": 409, "detail": ""}})
config.update(changes)
if "apiKey" in request:
    config["api_key"] = request["apiKey"]
if request.get("check"):
    status, text = call("POST", path_of(name) + "/validate", {"llm": config}, timeout=45)
    result = parsed(text) if status == 200 else None
    if not isinstance(result, dict):
        failed("check", status, text)
    if not result.get("valid"):
        error = result.get("error") if isinstance(result.get("error"), dict) else {}
        finish({"invalid": {"type": str(error.get("type") or ""), "message": redact(str(error.get("message") or ""))[:1000]}})
if action == "check":
    finish({"valid": True})
status, text = call("POST", path_of(name), {"llm": config, "include_secrets": True})
if status not in (200, 201):
    failed("save", status, text)
if request.get("makeDefault"):
    make_default(name)
# Saved by now: what follows only says how it reads back, and never fails the save.
status, text = call("GET", path_of(name))
info = parsed(text) if status == 200 else None
saved = info.get("config") if isinstance(info, dict) else None
status, text = call("GET", "/api/profiles")
found = parsed(text) if status == 200 else None
active = found.get("active_profile") if isinstance(found, dict) else None
if isinstance(saved, dict):
    finish({"created": not exists, "saved": summary(name, info, saved, active)})
finish({"created": not exists, "saved": summary(name, {}, changes, active)})
`;

const rawSummary = z.object({
  name: z.string(),
  model: z.string().nullable().catch(null),
  base_url: z.string().nullable().catch(null),
  timeout: z.number().int().nullable().catch(null),
  num_retries: z.number().int().nullable().catch(null),
  max_input_tokens: z.number().int().nullable().catch(null),
  connection: z.boolean().catch(false),
  api_key_set: z.boolean().catch(false),
  default: z.boolean().catch(false),
});
type RawSummary = z.infer<typeof rawSummary>;

const scriptAnswer = z.object({
  keyFound: z.boolean().catch(false),
  failed: z.object({ step: z.string(), status: z.number(), detail: z.string().catch("") }).optional(),
  invalid: z.object({ type: z.string().catch(""), message: z.string().catch("") }).optional(),
  valid: z.boolean().optional(),
  models: z.array(rawSummary).optional(),
  saved: rawSummary.optional(),
  created: z.boolean().optional(),
  done: z.boolean().optional(),
});
type ScriptAnswer = z.infer<typeof scriptAnswer>;

/** Puts the script's answer back together from its lines, in order. */
export function readModelAnswer(output: string): ScriptAnswer | null {
  const pieces = output
    .split("\n")
    .filter((line) => line.startsWith(ANSWER_PREFIX))
    .map((line) => line.slice(ANSWER_PREFIX.length).trim());
  if (pieces.length === 0) {
    return null;
  }
  try {
    const parsed = scriptAnswer.safeParse(
      JSON.parse(Buffer.from(pieces.join(""), "base64").toString("utf8")),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

type ScriptRequest =
  | { action: "list" }
  | { action: "remove" | "default"; name: string }
  | {
      action: "save" | "check";
      name: string;
      fields: Record<string, unknown>;
      apiKey?: string | null;
      check: boolean;
      makeDefault?: boolean;
    };

async function runModelScript(
  deps: Pick<AppDeps, "docker">,
  agent: StudioAgent,
  request: ScriptRequest,
): Promise<ScriptAnswer> {
  let outcome: Awaited<ReturnType<typeof runInDatabase>>;
  try {
    outcome = await runInDatabase(
      deps,
      qualifiedName(agent.project, agent.service),
      {
        command: ["python3", "-c", MODEL_SCRIPT],
        // On standard input, never as an argument: a key in it shows in no process list.
        stdin: JSON.stringify({ url: agent.url, keyFile: agent.keyFile, ...request }),
      },
      { timeoutMs: MODEL_TIMEOUT_MS, maxOutputChars: 4 * 1024 * 1024 },
    );
  } catch (error) {
    if (error instanceof DockerDriverError) {
      throw conflict(
        "studio_agent_not_running",
        `The agent server's service ${agent.project}/${agent.service} is not running.`,
      );
    }
    throw error;
  }
  const answer = outcome.ok ? readModelAnswer(outcome.output) : null;
  if (answer === null) {
    throw serviceUnavailable("studio_agent_unavailable", "The agent server could not be reached.");
  }
  if (answer.failed !== undefined) {
    throw failure(answer.keyFound, answer.failed);
  }
  return answer;
}

/** What the panel says when the agent server could not do it. */
function failure(keyFound: boolean, failed: NonNullable<ScriptAnswer["failed"]>): AppError {
  const { step, status, detail } = failed;
  const params = { detail };
  if (status === 0) {
    return serviceUnavailable("studio_agent_unavailable", "The agent server could not be reached.");
  }
  if (status === 401 || status === 403) {
    return serviceUnavailable(
      "studio_agent_refused",
      keyFound
        ? "The agent server refused the panel's key."
        : "The panel found no key for the agent server in its container.",
    );
  }
  if (step === "connection") {
    return conflict(
      "studio_model_connection",
      "This model takes its key and address from a provider connection of the agent server: change them in the agent server's own interface.",
    );
  }
  if (step === "key") {
    return conflict(
      "studio_model_key_unreadable",
      "The agent server did not hand over this model's key, which writing its settings back would lose: give its key again.",
    );
  }
  if (status === 404) {
    return notFound("The agent server has no such model.");
  }
  if (step === "agent" && (status === 400 || status === 409 || status === 422)) {
    return new AppError(
      409,
      "studio_model_agent_profile",
      `The model is the active one now, but the agent server refused to make its agent profile work with it: ${detail}`,
      undefined,
      undefined,
      params,
    );
  }
  if (step === "remove" && status === 409) {
    return new AppError(
      409,
      "studio_model_in_use",
      `An agent profile of the agent server works with this model: ${detail}`,
      undefined,
      undefined,
      params,
    );
  }
  if (status === 409) {
    return new AppError(
      409,
      "studio_model_refused",
      `The agent server refused: ${detail}`,
      undefined,
      undefined,
      params,
    );
  }
  if (status === 400 || status === 422) {
    return badRequest(
      "studio_model_invalid",
      `The agent server refused these settings: ${detail}`,
      undefined,
      params,
    );
  }
  return serviceUnavailable("studio_agent_error", `The agent server answered ${status}.`);
}

function toSetting(raw: RawSummary): StudioModelSetting {
  const host = hostOf(raw.base_url);
  return {
    name: raw.name,
    model: raw.model,
    baseUrl: raw.base_url,
    host,
    private: isPrivateHost(host),
    apiKeySet: raw.api_key_set,
    timeout: raw.timeout,
    numRetries: raw.num_retries,
    maxInputTokens: raw.max_input_tokens,
    connection: raw.connection,
    default: raw.default,
  };
}

/** The fields the body sets, named as the agent server names them. */
function fieldsOf(request: CheckStudioModelRequest): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  if (request.model !== undefined) {
    fields.model = request.model;
  }
  if (request.baseUrl !== undefined) {
    fields.base_url = request.baseUrl;
  }
  if (request.timeout !== undefined) {
    fields.timeout = request.timeout;
  }
  if (request.numRetries !== undefined) {
    fields.num_retries = request.numRetries;
  }
  if (request.maxInputTokens !== undefined) {
    fields.max_input_tokens = request.maxInputTokens;
  }
  return fields;
}

/** Left out, the key stays as it is: the script tells "no key given" from "remove the key". */
const keyOf = (request: CheckStudioModelRequest) =>
  request.apiKey === undefined ? {} : { apiKey: request.apiKey };

export async function listStudioModelSettings(deps: AppDeps): Promise<StudioModelSettingList> {
  const answer = await runModelScript(deps, requireAgent(deps), { action: "list" });
  return {
    models: (answer.models ?? []).map(toSetting).sort((a, b) => a.name.localeCompare(b.name)),
  };
}

export async function saveStudioModel(
  deps: AppDeps,
  name: string,
  request: SaveStudioModelRequest,
  actorEmail: string | undefined,
): Promise<StudioModelSetting> {
  const answer = await runModelScript(deps, requireAgent(deps), {
    action: "save",
    name,
    fields: fieldsOf(request),
    ...keyOf(request),
    check: false,
    makeDefault: request.makeDefault === true,
  });
  if (answer.saved === undefined) {
    throw serviceUnavailable("studio_agent_error", "The agent server did not say what it saved.");
  }
  deps.actions.record({
    type: "studio.model",
    title: answer.created === true ? `Add the Studio model ${name}` : `Change the Studio model ${name}`,
    actorEmail,
  });
  return toSetting(answer.saved);
}

/** Asks the model for one word, with the settings the body changes, before anything is saved. */
export async function checkStudioModel(
  deps: AppDeps,
  name: string,
  request: CheckStudioModelRequest,
): Promise<StudioModelCheck> {
  const answer = await runModelScript(deps, requireAgent(deps), {
    action: "check",
    name,
    fields: fieldsOf(request),
    ...keyOf(request),
    check: true,
  });
  if (answer.invalid !== undefined) {
    return { ok: false, message: answer.invalid.message || answer.invalid.type || null };
  }
  return { ok: true, message: null };
}

export async function removeStudioModel(
  deps: AppDeps,
  name: string,
  actorEmail: string | undefined,
): Promise<StudioModelDone> {
  await runModelScript(deps, requireAgent(deps), { action: "remove", name });
  deps.actions.record({ type: "studio.model", title: `Remove the Studio model ${name}`, actorEmail });
  return { name };
}

/**
 * Conversations start with this model from now on, unless someone chooses another: it becomes the
 * agent server's active model, and the model of its active agent profile when that one runs OpenHands.
 */
export async function setDefaultStudioModel(
  deps: AppDeps,
  name: string,
  actorEmail: string | undefined,
): Promise<StudioModelDone> {
  await runModelScript(deps, requireAgent(deps), { action: "default", name });
  deps.actions.record({
    type: "studio.model",
    title: `Make ${name} the model Studio conversations start with`,
    actorEmail,
  });
  return { name };
}
