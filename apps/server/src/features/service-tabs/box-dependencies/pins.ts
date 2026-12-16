import type { DependencyManager } from "@opsifier/contract";
import { PACKAGE_JSON } from "./manifest";
import { allows } from "./ranges";
import { type ProjectShell, textOf } from "./shell";
import { widened } from "./versions";
import { rewritten, textsInJson, textsInYaml, type Written } from "./written";

/**
 * A project can fix the version of a package for everything that asks for it, itself included:
 * `resolutions` for Yarn, `overrides` for npm and pnpm. That version wins over the one its `dependencies`
 * name. Changed alone, the latter is a version the next install takes back.
 */

export const PNPM_WORKSPACE = "pnpm-workspace.yaml";

type JavaScriptManager = Exclude<DependencyManager, "composer">;

/** The lists a `package.json` asks for its packages in. */
const REQUIREMENTS = ["dependencies", "devDependencies", "optionalDependencies"];

/** Where each manager reads the versions a project fixes. */
const PLACES: Readonly<Record<JavaScriptManager, ReadonlyArray<{ file: string; under: readonly string[] }>>> =
  {
    npm: [{ file: PACKAGE_JSON, under: ["overrides"] }],
    yarn: [{ file: PACKAGE_JSON, under: ["resolutions"] }],
    pnpm: [
      { file: PNPM_WORKSPACE, under: ["overrides"] },
      // Where its versions before 11 read them.
      { file: PACKAGE_JSON, under: ["pnpm", "overrides"] },
      { file: PACKAGE_JSON, under: ["resolutions"] },
    ],
  };

export interface Pin extends Written {
  file: string;
  /** The list it is in, as the file names it. */
  list: string;
  /** The keys below that list: a package, and for some managers the packages that ask for it. */
  keys: readonly string[];
}

/** npm writes a package's own version as `.` when it also says something of what that package needs. */
const packageKey = ({ keys }: Pin): string =>
  (keys.length > 1 && keys.at(-1) === "." ? keys.at(-2) : keys.at(-1)) ?? "";

/** Whether it fixes the package whoever asks for it, and so also for the project itself. */
const isForAll = ({ keys }: Pin, name: string): boolean =>
  (keys.length === 1 && (keys[0] === name || keys[0] === `**/${name}`)) ||
  (keys.length === 2 && keys[0] === name && keys[1] === ".");

/** Whether it is about this package at all: for everyone, for one that asks for it, or for some versions. */
function isAbout(pin: Pin, name: string): boolean {
  const key = packageKey(pin);
  const at = key.lastIndexOf(name);
  const [before, after] = [key.slice(0, at), key.slice(at + name.length)];
  // `@acme/kit` ends with `kit` and is another package.
  const starts = before === "" || /[>/]$/.test(before);
  const scoped = !name.startsWith("@") && /(?:^|[>/])@[^/>]+\/$/.test(before);
  return at !== -1 && starts && !scoped && (after === "" || after.startsWith("@"));
}

/** A version it takes from the project's own `dependencies`, which follows by itself. */
const isReference = ({ value }: Pin): boolean => value.startsWith("$");

const sameStart = (path: readonly string[], under: readonly string[]): boolean =>
  path.length > under.length && under.every((key, index) => path[index] === key);

/** The versions a project fixes, in the files its manager reads them from. */
async function pinsIn(shell: ProjectShell, manager: JavaScriptManager): Promise<Pin[]> {
  const pins: Pin[] = [];
  for (const { file, under } of PLACES[manager]) {
    const raw = await textOf(shell, file);
    const texts = file === PACKAGE_JSON ? textsInJson(raw) : textsInYaml(raw, under[0] ?? "");
    for (const text of texts.filter(({ path }) => sameStart(path, under))) {
      pins.push({ ...text, file, list: under.join("."), keys: text.path.slice(under.length) });
    }
  }
  return pins;
}

const describePin = (pin: Pin): string =>
  `${pin.file}, ${pin.list}: "${pin.keys.join(" > ")}" is "${pin.value}"`;

/** Where a project also fixes the version of a package, in words and line by line. Null when it doesn't. */
export async function pinsOn(
  shell: ProjectShell,
  manager: JavaScriptManager,
  name: string,
): Promise<string[] | null> {
  const pins = (await pinsIn(shell, manager)).filter((pin) => isAbout(pin, name));
  return pins.length === 0 ? null : ["The project also sets its version here:", ...pins.map(describePin)];
}

interface Move {
  name: string;
  /** The version it has to be able to reach. */
  wanted: string;
  /** What the project's own `dependencies` ask for from now on. Null when they stay as they are. */
  range: string | null;
}

/**
 * Writes what the project has to ask for so that each package can be at its new version, in its
 * `dependencies` and wherever it fixes that version too. Null once that is done, and otherwise why it
 * could not be, in which case nothing was written.
 */
export async function allowVersions(
  shell: ProjectShell,
  manager: JavaScriptManager,
  moves: readonly Move[],
): Promise<string | null> {
  const changes = new Map<string, Array<{ text: Written; value: string }>>();
  const change = (file: string, text: Written, value: string) => {
    if (text.value !== value) {
      changes.set(file, [...(changes.get(file) ?? []), { text, value }]);
    }
  };
  const manifest = textsInJson(await textOf(shell, PACKAGE_JSON));
  const pins = (await pinsIn(shell, manager)).filter((pin) => !isReference(pin));

  for (const { name, wanted, range } of moves) {
    const asked = manifest.filter(
      ({ path }) => path.length === 2 && REQUIREMENTS.includes(path[0] ?? "") && path[1] === name,
    );
    if (range !== null) {
      if (asked.length === 0) {
        return `package.json no longer asks for ${name}. Check the packages again.`;
      }
      for (const text of asked) {
        change(PACKAGE_JSON, text, range);
      }
    }
    for (const pin of pins.filter((candidate) => isForAll(candidate, name))) {
      if (range === null && allows(pin.value, wanted) !== false) {
        continue;
      }
      const widest = widened(pin.value, wanted, manager);
      if (widest === null) {
        return `The project also sets what ${name} is, to something that is not a version. Change it first, in the box.\n${describePin(pin)}`;
      }
      // npm refuses a version set to anything else than what the project itself asks for.
      change(pin.file, pin, manager === "npm" && range !== null ? range : widest);
    }
  }
  for (const [file, texts] of changes) {
    await shell.write(file, Buffer.from(rewritten(await textOf(shell, file), texts)));
  }
  return null;
}
