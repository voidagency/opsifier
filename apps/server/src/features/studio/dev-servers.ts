import type { StudioServerFound, StudioSetup } from "@opsifier/contract";

/**
 * Which development servers a repository has, and what a preview runs for each. The table is all there is
 * to know about a framework: another one is another line. What is found is only offered: whoever adds the
 * project can write another command, for whatever is not here.
 */

/** Where the image of a preview keeps the config that Vite runs with for the Studio. */
export const VITE_CONFIG_PATH = "/opt/opsifier-studio/vite.config.mjs";

interface Framework {
  label: string;
  /** The package that has its development server. */
  uses: string;
  /** The start of its command, which a script names when that is what it runs. */
  runs: string;
  /** What its folder has in it when it is a site made with it, rather than something that goes with one. */
  sign: RegExp;
  command: string;
  /** It listens where `PORT` says: the project's own script does as well, and may do more. */
  readsPort?: true;
  /** It answers by name, and to that one always. */
  host?: "localhost";
}

/** The most telling first: a site made with one of these often has the next ones too. */
const FRAMEWORKS: readonly Framework[] = [
  {
    label: "Next.js",
    uses: "next",
    runs: "next",
    sign: /^next\.config\./,
    command: "next dev",
    readsPort: true,
  },
  {
    label: "Nuxt",
    uses: "nuxt",
    runs: "nuxt",
    sign: /^nuxt\.config\./,
    command: "nuxt dev",
    readsPort: true,
    host: "localhost",
  },
  {
    label: "Astro",
    uses: "astro",
    runs: "astro",
    sign: /^astro\.config\./,
    command: 'astro dev --port "$PORT"',
    host: "localhost",
  },
  {
    label: "SvelteKit",
    uses: "@sveltejs/kit",
    runs: "vite",
    sign: /^svelte\.config\./,
    command: 'vite dev --port "$PORT" --strictPort',
    host: "localhost",
  },
  {
    label: "React Router",
    uses: "@react-router/dev",
    runs: "react-router",
    sign: /^react-router\.config\./,
    command: 'react-router dev --port "$PORT"',
    host: "localhost",
  },
  {
    label: "Gatsby",
    uses: "gatsby",
    runs: "gatsby",
    sign: /^gatsby-config\./,
    command: 'gatsby develop --port "$PORT"',
  },
  {
    label: "Angular",
    uses: "@angular/cli",
    runs: "ng",
    sign: /^angular\.json$/,
    command: 'ng serve --port "$PORT"',
    host: "localhost",
  },
  {
    label: "Vue CLI",
    uses: "@vue/cli-service",
    runs: "vue-cli-service",
    sign: /^vue\.config\./,
    command: 'vue-cli-service serve --port "$PORT"',
    host: "localhost",
  },
  {
    label: "Create React App",
    uses: "react-scripts",
    runs: "react-scripts",
    sign: /^$/,
    command: "react-scripts start",
    readsPort: true,
    host: "localhost",
  },
  {
    label: "Vite",
    uses: "vite",
    runs: "vite",
    sign: /^(vite\.config\.|index\.html$)/,
    command: `vite dev --port "$PORT" --strictPort --config ${VITE_CONFIG_PATH}`,
  },
];

/** The packages whose presence is worth a word from the repository. */
export const KNOWN_PACKAGES: readonly string[] = FRAMEWORKS.map(({ uses }) => uses);
/** What the files that tell of one are called, as an expression that Python reads as well. */
export const KNOWN_FILES: string = FRAMEWORKS.map(({ sign }) => `(?:${sign.source})`).join("|");
/** The names projects give the script that starts their development server. */
export const DEVELOPMENT_SCRIPTS = ["dev", "develop", "start:dev", "start", "serve"] as const;

/** What a repository says of itself: its `package.json` files, and what goes with them. */
export interface RepositoryFacts {
  branch: string;
  packages: Array<{
    /** From the repository's root, empty for the root itself. */
    directory: string;
    name: string | null;
    /** Those of `DEVELOPMENT_SCRIPTS` it has. */
    scripts: Record<string, string>;
    /** Those of `KNOWN_PACKAGES` it asks for. */
    uses: string[];
    /** Those of its folder whose names `KNOWN_FILES` tells. */
    files: string[];
    /** The version of Node it asks for, as it writes it. */
    node: string | null;
    packageManager: string | null;
  }>;
  /** The lockfiles of each of those folders and of the ones above them. */
  locks: Record<string, string[]>;
  /** What `.nvmrc` or `.node-version` says there. */
  nodeFiles: Record<string, string>;
}

const PORT = 3000;
const LOCKFILES: Record<string, string> = {
  "bun.lock": "bun",
  "bun.lockb": "bun",
  "yarn.lock": "yarn",
  "pnpm-lock.yaml": "pnpm",
  "package-lock.json": "npm",
  "npm-shrinkwrap.json": "npm",
};
const RUN_SCRIPT: Record<string, string> = { bun: "bun run", yarn: "yarn", pnpm: "pnpm", npm: "npm run" };

/** A folder and the ones above it, the nearest first, up to the repository's root. */
export function upFrom(directory: string): string[] {
  const parts = directory === "" ? [] : directory.split("/");
  return [...parts.map((_, index) => parts.slice(0, parts.length - index).join("/")), ""];
}

type Version = StudioSetup["node"];
/** The one most sites run on first, then newer, then older. */
const VERSIONS: ReadonlyArray<{ name: Version; major: number }> = [
  { name: "24", major: 24 },
  { name: "26", major: 26 },
  { name: "22", major: 22 },
];

/** Whether the last version of a major is in a range, as package.json writes them. Null when it says nothing. */
function allows(range: string, major: number): boolean | null {
  const spread = range.replace(/(\S+)\s+-\s+(\S+)/g, ">=$1 <=$2").replace(/([<>=^~])\s+/g, "$1");
  const sets = spread.split("||").map((set) => {
    const tests = set
      .trim()
      .split(/\s+/)
      .flatMap((test) => {
        const read = /^(>=|<=|>|<|\^|~|=)?v?(\d+|\*|x)(\.[\dx*]+)?(?:[.+-].*)?$/i.exec(test);
        return read === null ? [] : [read];
      });
    if (tests.length === 0) {
      return null;
    }
    return tests.every(([, sign = "", first = "", minor]) => {
      if (!/^\d+$/.test(first)) {
        return true;
      }
      const named = Number(first);
      switch (sign) {
        case ">=":
          return major >= named;
        case ">":
          return minor === undefined ? major > named : major >= named;
        case "<":
          return major < named;
        case "<=":
          return minor === undefined ? major <= named : major < named;
        default:
          return major === named;
      }
    });
  });
  const known = sets.filter((set) => set !== null);
  return known.length === 0 ? null : known.some(Boolean);
}

/** The version of Node to run with, from what the project asks for: its folder's word goes before its root's. */
export function nodeVersionFor(asked: readonly string[]): Version {
  for (const range of asked) {
    const fits = VERSIONS.map(({ name, major }) => ({ name, major, fits: allows(range, major) }));
    if (fits.every((one) => one.fits === null)) {
      continue;
    }
    const chosen = fits.find((one) => one.fits);
    if (chosen !== undefined) {
      return chosen.name;
    }
    // One the panel has no image for: the nearest it has.
    const newest = Math.max(...(range.match(/\d+/g) ?? []).map(Number).filter((number) => number < 100));
    return newest > 26 ? "26" : newest === 25 ? "26" : newest === 23 ? "24" : "22";
  }
  return "24";
}

const portIn = (script: string): number | null => {
  const named = /(?:(?:^|\s)(?:-p|--port)(?:\s+|=)|\bPORT=)(\d{2,5})\b/.exec(script);
  const port = Number(named?.[1]);
  return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : null;
};

type PackageFacts = RepositoryFacts["packages"][number];

function setupOf(
  facts: RepositoryFacts,
  found: PackageFacts,
  framework: Framework | null,
): StudioSetup | null {
  const above = upFrom(found.directory).flatMap(
    (directory) => facts.packages.find((one) => one.directory === directory) ?? [],
  );
  const lock = upFrom(found.directory).flatMap((directory) => facts.locks[directory] ?? [])[0];
  const named = above
    .map(({ packageManager }) => packageManager?.split("@")[0] ?? "")
    .find((one) => one in RUN_SCRIPT);
  const tool = named ?? LOCKFILES[lock ?? ""] ?? "npm";
  // A script that starts something else, such as what was built, is not the development server.
  const script = DEVELOPMENT_SCRIPTS.find((name) => {
    const text = found.scripts[name];
    if (text === undefined) {
      return false;
    }
    return name === "start" || name === "serve"
      ? framework !== null && text.includes(framework.command.split(" --")[0] ?? "")
      : true;
  });
  const own = script === undefined ? null : `${RUN_SCRIPT[tool]} ${script}`;
  const takesOwn = own !== null && (framework === null || framework.readsPort === true);
  const command = takesOwn ? own : framework?.command;
  if (command === undefined || command === null) {
    return null;
  }
  return {
    directory: found.directory,
    node: nodeVersionFor([
      ...upFrom(found.directory).flatMap((directory) => facts.nodeFiles[directory] ?? []),
      ...above.flatMap(({ node }) => node ?? []),
    ]),
    install: null,
    command,
    port: (takesOwn && script !== undefined ? portIn(found.scripts[script] ?? "") : null) ?? PORT,
    host: framework?.host ?? null,
  };
}

/**
 * Which framework a package is a site of, if any: it asks for it, or a folder above it does for all of
 * them, and it has its config or a script that runs it.
 */
function frameworkOf(facts: RepositoryFacts, found: PackageFacts): Framework | null {
  const above = upFrom(found.directory);
  const asked = new Set(facts.packages.flatMap((one) => (above.includes(one.directory) ? one.uses : [])));
  return (
    FRAMEWORKS.find(
      ({ uses, runs, sign }) =>
        asked.has(uses) &&
        (found.files.some((file) => sign.test(file)) ||
          Object.values(found.scripts).some((script) =>
            new RegExp(`(^|[\\s;&|/])${runs.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\s|$)`).test(script),
          )),
    ) ?? null
  );
}

/** What rebuilds a package at each change, for another one to use: nothing answers there. */
const ONLY_WATCHES =
  /(^|[\s/])(tsc|tsup|rollup|tailwindcss|postcss|babel|sass|gulp)(\s|$)|(^|\s)(--watch|-w)(\s|$)/;

/** A name without its punctuation: a folder and its repository are seldom written the same way. */
const bare = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * The development servers of a repository, the most likely first: those of a framework before those that
 * only a script tells of, then the one the repository is named after, then the nearest to its root. A Vite
 * project at the root has no `setup`, since the Studio has a way of its own to run it, unless `asOthers`
 * asks for what runs it as it does any other.
 */
export function serversOf(
  facts: RepositoryFacts,
  repositoryName: string,
  { asOthers = false }: { asOthers?: boolean } = {},
): StudioServerFound[] {
  const servers = facts.packages.flatMap((found) => {
    const framework = frameworkOf(facts, found);
    const script = ["dev", "develop", "start:dev"].map((name) => found.scripts[name]).find(Boolean);
    if (framework === null && (script === undefined || ONLY_WATCHES.test(script))) {
      return [];
    }
    const folder = bare(found.directory.split("/").at(-1) ?? "");
    // The Studio has always run these its own way, and goes on doing so.
    const studios = !asOthers && framework?.label === "Vite" && found.directory === "";
    const setup = studios ? null : setupOf(facts, found, framework);
    if (setup === null && !studios) {
      return [];
    }
    return [
      {
        directory: found.directory,
        packageName: found.name,
        framework: framework?.label ?? null,
        setup,
        rank: framework === null ? FRAMEWORKS.length : 0,
        named: folder !== "" && bare(repositoryName).includes(folder),
        depth: found.directory === "" ? 0 : found.directory.split("/").length,
      },
    ];
  });
  return servers
    .sort(
      (a, b) =>
        a.rank - b.rank ||
        Number(b.named) - Number(a.named) ||
        a.depth - b.depth ||
        a.directory.localeCompare(b.directory),
    )
    .map(({ directory, packageName, framework, setup }) => ({ directory, packageName, framework, setup }));
}
