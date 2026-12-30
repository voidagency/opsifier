import {
  createImageRequest,
  defaultImagePlatform,
  type ImageArguments,
  type ImagePlatform,
  type ImageRecipe,
  type ImageRefKind,
  type ImageSettings,
  type ImageSource,
  imageRefPattern,
  type NamingRule,
  type SaveImageRule,
  type UpdateImageRequest,
} from "@opsifier/contract";
import type { TFunction } from "i18next";
import { namesIn } from "./names";

/** The server that built the image is gone, and nobody chose another one yet. */
export const NO_SERVER_LEFT = "gone";
/** Lets whichever server is the default at the time build the image. */
export const ANY_SERVER = "any";

export interface RuleDraft {
  /** Tells the rules of a form apart while they move. */
  key: string;
  id?: string;
  on: ImageRefKind;
  pattern: string;
  /** Separated by spaces. */
  tags: string;
  /** Blank for the image's own, as the folder. */
  dockerfile: string;
  context: string;
  /** Null for the image's own, and blank for the last stage. */
  stage: string | null;
  /** The names of the arguments it has. Their values are only read when somebody asks. */
  argumentNames: readonly string[];
  /** Undefined leaves what is saved as it is. */
  arguments: string | undefined;
}

export interface TargetDraft {
  key: string;
  destination: string;
  repository: string;
}

/** An image as its form holds it. */
export interface ImageDraft extends Record<string, unknown> {
  name: string;
  host: ImageSource["type"];
  repository: string;
  url: string;
  dockerfile: string;
  context: string;
  stage: string;
  argumentNames: readonly string[];
  arguments: string | undefined;
  platform: ImagePlatform;
  server: string;
  targets: TargetDraft[];
  reads: string[];
  rules: RuleDraft[];
  watch: boolean;
}

let made = 0;
export function newKey(): string {
  made += 1;
  return `draft-${made}`;
}

export const newRule = (on: ImageRefKind): RuleDraft => ({
  key: newKey(),
  on,
  pattern: on === "tag" ? "v{version}" : "main",
  tags: on === "tag" ? "{version}" : "main",
  dockerfile: "",
  context: "",
  stage: null,
  argumentNames: [],
  arguments: undefined,
});

export const newTarget = (destination = ""): TargetDraft => ({ key: newKey(), destination, repository: "" });

/** A new image, that goes to a registry when there is only one to choose. */
export const newDraft = (registry = ""): ImageDraft => ({
  name: "",
  host: "github",
  repository: "",
  url: "",
  dockerfile: "Dockerfile",
  context: "/",
  stage: "",
  argumentNames: [],
  arguments: undefined,
  platform: defaultImagePlatform,
  server: ANY_SERVER,
  targets: [newTarget(registry)],
  reads: [],
  rules: [newRule("tag")],
  watch: true,
});

export function draftOf(settings: ImageSettings): ImageDraft {
  const { source } = settings;
  return {
    name: settings.name,
    host: source.type,
    repository: source.type === "github" ? source.repository : "",
    url: source.type === "git" ? source.url : "",
    dockerfile: settings.dockerfile,
    context: settings.context,
    stage: settings.stage,
    argumentNames: settings.arguments,
    arguments: undefined,
    platform: settings.platform,
    server: settings.lostServer !== null ? NO_SERVER_LEFT : (settings.server ?? ANY_SERVER),
    targets: settings.targets.map(({ destination, repository }) => ({
      key: newKey(),
      destination: destination.id,
      repository,
    })),
    reads: settings.reads.map(({ id }) => id),
    rules: settings.rules.map((rule) => ({
      key: newKey(),
      id: rule.id,
      on: rule.on,
      pattern: rule.pattern,
      tags: rule.tags.join(" "),
      dockerfile: rule.dockerfile ?? "",
      context: rule.context ?? "",
      stage: rule.stage,
      argumentNames: rule.arguments,
      arguments: undefined,
    })),
    watch: settings.watch,
  };
}

/** Puts the values somebody asked to see in the form, but where the form already has others. */
export function withArguments(
  draft: ImageDraft,
  revealed: ImageArguments,
): Pick<ImageDraft, "arguments" | "rules"> {
  return {
    arguments: draft.arguments ?? revealed.arguments,
    rules: draft.rules.map((rule) =>
      rule.id === undefined || rule.arguments !== undefined
        ? rule
        : { ...rule, arguments: revealed.rules[rule.id] ?? "" },
    ),
  };
}

const blankIsNull = (value: string): string | null => (value.trim() === "" ? null : value);

export const sourceOf = ({ host, repository, url }: ImageDraft): ImageSource =>
  host === "github" ? { type: "github", repository: repository.trim() } : { type: "git", url: url.trim() };

const ruleOf = (rule: RuleDraft): SaveImageRule => ({
  ...(rule.id === undefined ? {} : { id: rule.id }),
  on: rule.on,
  pattern: rule.pattern,
  tags: namesIn(rule.tags),
  dockerfile: blankIsNull(rule.dockerfile),
  context: blankIsNull(rule.context),
  stage: rule.stage,
  ...(rule.arguments === undefined ? {} : { arguments: rule.arguments }),
});

export function requestOf(draft: ImageDraft): UpdateImageRequest {
  const targets = draft.targets.map(({ destination, repository }) => ({ destination, repository }));
  const sent = new Set(targets.map(({ destination }) => destination));
  return {
    source: sourceOf(draft),
    dockerfile: draft.dockerfile,
    context: draft.context,
    stage: draft.stage,
    ...(draft.arguments === undefined ? {} : { arguments: draft.arguments }),
    platform: draft.platform,
    // Left out, it stays without one: saving something else chooses nothing.
    ...(draft.server === NO_SERVER_LEFT ? {} : { server: draft.server === ANY_SERVER ? null : draft.server }),
    targets,
    // The account that sends the image to a registry reads from it too.
    reads: draft.reads.filter((id) => !sent.has(id)),
    rules: draft.rules.map(ruleOf),
    watch: draft.watch,
  };
}

export const namingOf = ({ on, pattern, tags }: RuleDraft): NamingRule => ({
  on,
  pattern: pattern.trim(),
  tags: namesIn(tags),
});

/** What a rule builds with, once what it leaves blank is the image's. */
export const recipeOf = (rule: RuleDraft, image: ImageRecipe): ImageRecipe => ({
  dockerfile: blankIsNull(rule.dockerfile) ?? image.dockerfile,
  context: blankIsNull(rule.context) ?? image.context,
  stage: rule.stage ?? image.stage,
});

export const hasOwnRecipe = (rule: RuleDraft): boolean =>
  rule.dockerfile !== "" ||
  rule.context !== "" ||
  rule.stage !== null ||
  rule.argumentNames.length > 0 ||
  (rule.arguments ?? "") !== "";

/** The field a problem is about, by its path in the form, such as `rules.2.pattern`. */
export type DraftProblems = Readonly<Record<string, string>>;

const wordsFor: Readonly<Record<string, string>> = {
  name: "errors.imageName",
  "source.repository": "errors.repository",
  "source.url": "errors.url",
  dockerfile: "errors.path",
  context: "errors.path",
  stage: "errors.stage",
  arguments: "errors.arguments",
  targets: "errors.targets",
  "targets.destination": "errors.destination",
  "targets.repository": "errors.target",
  "rules.pattern": "errors.pattern",
  "rules.tags": "errors.tags",
  "rules.dockerfile": "errors.path",
  "rules.context": "errors.path",
  "rules.stage": "errors.stage",
  "rules.arguments": "errors.arguments",
};

/** What keeps the form from being sent, in the reader's language. Empty when nothing does. */
export function problemsOf(draft: ImageDraft, t: TFunction, named: boolean): DraftProblems {
  const problems: Record<string, string> = {};
  // The name of an image that exists can't change: it stands for itself.
  const result = createImageRequest.safeParse({ ...requestOf(draft), name: named ? draft.name : "image" });
  for (const { path, message } of result.error?.issues ?? []) {
    const [list, at, field] = path;
    const inList = typeof at === "number";
    const place = inList ? `${String(list)}.${at}.${String(field)}` : path.slice(0, 2).join(".");
    const kind = inList ? `${String(list)}.${String(field)}` : place;
    const rule = list === "rules" && inList ? draft.rules[at] : undefined;
    const twice = kind === "rules.pattern" && imageRefPattern.safeParse(rule?.pattern).success;
    const words = twice ? "errors.patternTwice" : wordsFor[kind];
    problems[place] ??= words === undefined ? message : t(words);
  }
  return problems;
}
