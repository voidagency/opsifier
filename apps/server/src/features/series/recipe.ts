import type {
  SeriesCheck,
  SeriesProject,
  SeriesRecipe,
  SeriesStep,
  StartReadyRunRequest,
} from "@opsifier/contract";
import { DEFAULT_SERIES_MINUTES } from "@opsifier/contract";
import { badRequest } from "../../core/errors";

/** One thing done to a copy, with the words of its project in place. */
export type Step =
  | { do: "start"; services: string[] }
  | { do: "script"; service: string; script: string; minutes: number }
  | { do: "image"; service: string; image: string }
  | { do: "file"; service: string; path: string; content: string };

export type Check = { name: string; service: string } & (
  | { how: "script"; script: string; minutes: number }
  | { how: "run"; run: string }
  | { how: "pages"; pages: string[] }
  | { how: "ready"; request: StartReadyRunRequest }
);

/** A recipe as one project has it. */
export interface Plan {
  prepare: Step[];
  checks: Check[];
  change: Step[];
}

type Words = Readonly<Record<string, string>>;

/** A value of the recipe, where other braces may stand for something else. */
const WORD = /\{\{\s*([a-z][a-z0-9_]*)\s*\}\}/g;
/** What stands between braces where only a value of the recipe can: one that is misspelt is one that nobody gave. */
const ANY_WORD = /\{\{\s*([^{}]*?)\s*\}\}/g;

const wordsOf = (recipe: SeriesRecipe, { project, values }: SeriesProject, copy: string): Words => ({
  ...recipe.values,
  ...values,
  project,
  copy,
});

/** Single quotes keep everything as it is, but for a single quote. */
const quoted = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

/** A script is left as it is written, and is given each value as a variable: none of them can be taken for a command. */
const givenTo = (script: string, words: Words): string =>
  `${Object.entries(words)
    .map(([name, value]) => `export ${name}=${quoted(value)}`)
    .join("\n")}\n${script}`;

/** Something of a recipe that can't be followed, and where it is. */
export interface Problem {
  path: string;
  message: string;
  /** Whether it is so for this project, where another may have what it takes. */
  isOfProject: boolean;
}

/**
 * A recipe with the words of one project. `refuse` hears of each word that nobody gave, wherever one has to be known,
 * and of each that a script would never see replaced. In the content of a file, what is not a word of the recipe may
 * be the file's own.
 */
function planWith(recipe: SeriesRecipe, words: Words, refuse: (problem: Problem) => void): Plan {
  const known = (word: string) => Object.hasOwn(words, word);
  const line = (path: string, text: string) =>
    text.replace(ANY_WORD, (whole, word: string) => {
      if (known(word)) {
        return words[word] ?? "";
      }
      refuse({ path, message: `There is no value for ${word}`, isOfProject: true });
      return whole;
    });
  const script = (path: string, text: string) => {
    for (const [whole, word = ""] of text.matchAll(WORD)) {
      if (known(word)) {
        refuse({ path, message: `In a script, write "$${word}" instead of ${whole}`, isOfProject: false });
      }
    }
    return givenTo(text, words);
  };
  const stepOf = (path: string, step: SeriesStep): Step => {
    if (step.start !== undefined) {
      return {
        do: "start",
        services: step.start.map((name, index) => line(`${path}.start.${index}`, name)),
      };
    }
    const service = line(`${path}.in`, step.in ?? "");
    if (step.script !== undefined) {
      const minutes = step.minutes ?? DEFAULT_SERIES_MINUTES;
      return { do: "script", service, script: script(`${path}.script`, step.script), minutes };
    }
    if (step.image !== undefined) {
      return { do: "image", service, image: line(`${path}.image`, step.image) };
    }
    const content = (step.content ?? "").replace(WORD, (whole, word: string) =>
      known(word) ? (words[word] ?? "") : whole,
    );
    return { do: "file", service, path: line(`${path}.file`, step.file ?? ""), content };
  };
  /** The same, with the words in place in each of its texts. */
  const filled = <T>(path: string, part: T): T => {
    if (typeof part === "string") {
      return line(path, part) as T;
    }
    if (Array.isArray(part)) {
      return part.map((one, index) => filled(`${path}.${index}`, one)) as T;
    }
    return typeof part === "object" && part !== null
      ? (Object.fromEntries(
          Object.entries(part).map(([name, value]) => [name, filled(`${path}.${name}`, value)]),
        ) as T)
      : part;
  };
  const readyOf = (path: string, check: SeriesCheck): StartReadyRunRequest | null => {
    if (check.firstVisit !== undefined) {
      const { pages, ...rest } = filled(`${path}.firstVisit`, check.firstVisit);
      return { kind: "first-visit", paths: [...new Set(pages)], ...rest };
    }
    if (check.signIn !== undefined) {
      return { kind: "sign-in", ...filled(`${path}.signIn`, check.signIn) };
    }
    if (check.contentPolicy !== undefined) {
      const { pages, ...rest } = filled(`${path}.contentPolicy`, check.contentPolicy);
      return { kind: "content-policy", paths: [...new Set(pages)], ...rest };
    }
    return null;
  };
  const checkOf = (path: string, check: SeriesCheck): Check => {
    const { name } = check;
    const service = line(`${path}.in`, check.in);
    if (check.script !== undefined) {
      const minutes = check.minutes ?? DEFAULT_SERIES_MINUTES;
      return { name, service, how: "script", script: script(`${path}.script`, check.script), minutes };
    }
    if (check.run !== undefined) {
      return { name, service, how: "run", run: line(`${path}.run`, check.run) };
    }
    const request = readyOf(path, check);
    if (request !== null) {
      return { name, service, how: "ready", request };
    }
    const pages = (check.pages ?? []).map((page, index) => line(`${path}.pages.${index}`, page));
    return { name, service, how: "pages", pages: [...new Set(pages)] };
  };
  return {
    prepare: recipe.prepare.map((step, index) => stepOf(`prepare.${index}`, step)),
    checks: recipe.checks.map((check, index) => checkOf(`checks.${index}`, check)),
    change: recipe.change.map((step, index) => stepOf(`change.${index}`, step)),
  };
}

export const planFor = (recipe: SeriesRecipe, project: SeriesProject, copy: string): Plan =>
  planWith(recipe, wordsOf(recipe, project, copy), () => {});

/** The services that a plan names, each with the place that names it. */
function servicesNamed({ prepare, checks, change }: Plan): Array<{ path: string; service: string }> {
  const inSteps = (part: string, steps: Step[]) =>
    steps.flatMap((step, index) =>
      step.do === "start"
        ? step.services.map((service, at) => ({ path: `${part}.${index}.start.${at}`, service }))
        : [{ path: `${part}.${index}.in`, service: step.service }],
    );
  return [
    ...inSteps("prepare", prepare),
    ...checks.map(({ service }, index) => ({ path: `checks.${index}.in`, service })),
    ...inSteps("change", change),
  ];
}

/** What of a recipe can't be followed in one of its projects, which holds `services`, or is not there. */
export function problemsIn(
  recipe: SeriesRecipe,
  entry: SeriesProject,
  services: readonly string[] | undefined,
): Problem[] {
  const { project } = entry;
  if (services === undefined) {
    const path = `projects.${recipe.projects.indexOf(entry)}`;
    return [{ path, message: `There is no project ${project}`, isOfProject: false }];
  }
  const problems: Problem[] = [];
  const plan = planWith(recipe, wordsOf(recipe, entry, project), (problem) => problems.push(problem));
  const lacking = new Set(problems.map(({ path }) => path));
  for (const { path, service } of servicesNamed(plan)) {
    if (!lacking.has(path) && !services.includes(service)) {
      problems.push({ path, message: `There is no service ${service}`, isOfProject: true });
    }
  }
  return problems;
}

/**
 * Refuses a recipe that could not be followed to its end somewhere: before anything is copied, and with all that is
 * wrong with it at once, a line for each when several things are at one place. `servicesOf` says what a project holds.
 */
export function assertRecipeHolds(
  recipe: SeriesRecipe,
  servicesOf: (project: string) => readonly string[] | undefined,
): void {
  /** What is wrong at each place, with the projects it is wrong for. */
  const wrong = new Map<string, Map<string, Set<string>>>();
  for (const entry of recipe.projects) {
    for (const { path, message, isOfProject } of problemsIn(recipe, entry, servicesOf(entry.project))) {
      const here = wrong.get(path) ?? new Map<string, Set<string>>();
      const projects = here.get(message) ?? new Set();
      wrong.set(path, here.set(message, isOfProject ? projects.add(entry.project) : projects));
    }
  }
  if (wrong.size > 0) {
    const said = ([message, projects]: [string, Set<string>]) =>
      projects.size === 0 ? message : `${message} in ${[...projects].join(", ")}`;
    throw badRequest(
      "validation_failed",
      "Some fields need attention.",
      Object.fromEntries([...wrong].map(([path, here]) => [path, [...here].map(said).join("\n")])),
    );
  }
}

/** The services that the steps of a plan start themselves. */
export const startedBy = ({ prepare, change }: Pick<Plan, "prepare" | "change">): string[] =>
  [...prepare, ...change].flatMap((step) => (step.do === "start" ? step.services : []));
