import { createHash } from "node:crypto";
import { STUDIO_NODE_VERSIONS, type StudioSetup } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { deployedDockerfile } from "../services/applied";
import { findService, type ServiceRecord, saveServiceSpec } from "../services/repo";
import { PREVIEW_PROGRAM } from "./preview-program";
import { listLinkedApps } from "./repo";

/**
 * The Dockerfile of a project's preview, made when a project is added to the Studio: the project's
 * Vite development server, run on the folder the agent works in, mounted at /app.
 *
 * - Dependencies come from the project's own lockfile, Bun's when it has one, else npm's, and
 *   neither tool writes the lockfile: the preview must never leave a change in the repository.
 * - It runs as the agent server's user, so that both can change the same files.
 * - Vite runs with the project's own config plus what the Studio needs. Every page asks the browser
 *   to load the inspector from `OPSIFIER_STUDIO_INSPECTOR_URL`, the panel's own address: the browser
 *   reaches the panel since it shows the Studio, so the preview never fetches anything, and a page
 *   always has the panel's current inspector. Every host is allowed, since the preview answers on its
 *   domains and to the agent by its service's name.
 * - That server is a tool for developers which anyone who may see the preview talks to. The project
 *   chooses its version of Vite, so the config refuses by itself what older ones are known to run.
 *
 * The text is raw: what it holds is written to the image as it is. It has no `${`, which a template
 * literal would read as its own; the shell script uses `$PORT`, set by `ENV`.
 */
const TEMPLATE = String.raw`# syntax=docker/dockerfile:1
# Opsifier Studio preview. Made by the panel: the panel makes it again when the project is added again.
FROM node:22-bookworm-slim
COPY --from=oven/bun:1.3 /usr/local/bin/bun /usr/local/bin/bun
RUN mkdir -p /opt/opsifier-studio && cat > /opt/opsifier-studio/vite.config.mjs <<'EOF'
// The project's own Vite config, with what the Opsifier Studio needs in development.
import { pathToFileURL } from "node:url";

const vite = await import(pathToFileURL("/app/node_modules/vite/dist/node/index.js").href);
// The browser loads the inspector from the panel, which it reaches already: added to Vite's client,
// which every page of a development server loads, so that single-page and server-rendered apps alike
// have it. This server never fetches it.
const address = process.env.OPSIFIER_STUDIO_INSPECTOR_URL;
const loader = address
  ? "\n{ const script = document.createElement(\"script\"); script.src = " +
    JSON.stringify(address) +
    "; script.async = true; document.head.appendChild(script); }\n"
  : "";
// Vite writes the name of a module that is left out of the browser into the code it makes for it. Before
// 6.4.6, 7.3.8, 8.1.7, 8.2.5 and 8.3.7 it writes whatever was asked for, and then runs it.
const LEFT_OUT = /__vite-(?:browser-external|optional-peer-dep)(?::|$)/;
const NAME = /^[\w@/.:~+-]*$/;
const refuse = (id) => {
  const at = LEFT_OUT.exec(id);
  if (at !== null && !NAME.test(id.slice(at.index))) {
    throw new Error("This is not the name of a module.");
  }
};
const guard = { name: "opsifier-studio-guard", enforce: "pre", resolveId: refuse, load: refuse };
const inspector = {
  name: "opsifier-studio-inspector",
  apply: "serve",
  transform: (code, module) =>
    loader !== "" && /vite\/dist\/client\/client\.mjs/.test(module) ? code + loader : undefined,
};

export default async (env) => {
  const loaded = await vite.loadConfigFromFile(env, undefined, "/app");
  const own = vite.mergeConfig({ plugins: [guard] }, loaded?.config ?? {});
  return vite.mergeConfig(own, { plugins: [inspector], server: { allowedHosts: true } });
};
EOF
RUN printf '%s\n' \
      '#!/bin/sh' \
      'set -e' \
      'cd /app' \
      'if [ -f bun.lock ] || [ -f bun.lockb ]; then bun install --no-save; elif [ -f package-lock.json ]; then npm ci --no-audit --no-fund || npm install --no-save --no-package-lock --no-audit --no-fund; else bun install --no-save; fi' \
      'exec ./node_modules/.bin/vite dev --host 0.0.0.0 --port "$PORT" --config /opt/opsifier-studio/vite.config.mjs' \
      > /usr/local/bin/opsifier-studio-preview \
 && chmod 755 /usr/local/bin/opsifier-studio-preview \
 && chown -R __UID__:__GID__ /opt/opsifier-studio
ENV HOME=/tmp PORT=80
USER __UID__:__GID__
WORKDIR /app
CMD ["opsifier-studio-preview"]
`;

/** Where the panel serves the Studio's inspector, which project previews load from it. */
export const INSPECTOR_PATH = "/studio-inspector.js";
/** Where the panel serves what takes a screenshot of a preview's page, which the inspector loads when needed. */
export const SNAPSHOT_PATH = "/studio-snapshot.js";

/** What a preview is told to load the inspector from, the panel's own address. */
export const inspectorEnv = (panel: string | null): string =>
  panel === null ? "" : `OPSIFIER_STUDIO_INSPECTOR_URL=${panel}${INSPECTOR_PATH}\n`;

/** Whom the agent server writes the project's files as: the preview runs as them too. */
export interface PreviewUser {
  uid: number;
  gid: number;
}

/**
 * The Dockerfile of a preview that runs the development server its project was given, whichever it is:
 * `PREVIEW_PROGRAM` does the rest, from the variables that `previewEnv` writes. It has the package
 * managers a project may ask for, and what builds a package that comes without a binary. For a Vite
 * project it also has a config like the one above, for whichever folder it runs in; the window adds the
 * inspector to its pages.
 */
const SERVER_TEMPLATE = String.raw`# syntax=docker/dockerfile:1
# Opsifier Studio preview. Made by the panel: the panel makes it again when the project is added again.
# It runs the project's own development server, behind the Studio's window.
FROM node:__NODE__-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates g++ git make python3 tini \
 && rm -rf /var/lib/apt/lists/* \
 && npm install --global corepack@0.37.0 \
 && corepack enable
COPY --from=oven/bun:1.3 /usr/local/bin/bun /usr/local/bin/bun
ENV COREPACK_HOME=/opt/opsifier-studio/corepack COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN mkdir -p /opt/opsifier-studio && cat > /opt/opsifier-studio/preview.mjs <<'EOF'
__PROGRAM__EOF
RUN cat > /opt/opsifier-studio/vite.config.mjs <<'EOF'
// The project's own Vite config, with what the Opsifier Studio needs in development.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const entry = "node_modules/vite/dist/node/index.js";
let folder = process.cwd();
while (!existsSync(join(folder, entry)) && folder !== dirname(folder)) {
  folder = dirname(folder);
}
const vite = await import(pathToFileURL(join(folder, entry)).href);
// Vite writes the name of a module that is left out of the browser into the code it makes for it. Before
// 6.4.6, 7.3.8, 8.1.7, 8.2.5 and 8.3.7 it writes whatever was asked for, and then runs it.
const LEFT_OUT = /__vite-(?:browser-external|optional-peer-dep)(?::|$)/;
const NAME = /^[\w@/.:~+-]*$/;
const refuse = (id) => {
  const at = LEFT_OUT.exec(id);
  if (at !== null && !NAME.test(id.slice(at.index))) {
    throw new Error("This is not the name of a module.");
  }
};
const guard = { name: "opsifier-studio-guard", enforce: "pre", resolveId: refuse, load: refuse };

export default async (env) => {
  const loaded = await vite.loadConfigFromFile(env, undefined, process.cwd());
  const own = vite.mergeConfig({ plugins: [guard] }, loaded?.config ?? {});
  return vite.mergeConfig(own, { server: { allowedHosts: true } });
};
EOF
RUN corepack install --global yarn@1.22.22 && chown -R __UID__:__GID__ /opt/opsifier-studio
ENV HOME=/tmp
USER __UID__:__GID__
WORKDIR /app
CMD ["tini", "--", "node", "/opt/opsifier-studio/preview.mjs"]
`;

/**
 * The Dockerfile of a preview that runs nothing: the window alone, on a site that runs its own image next to it.
 * It reads no file of the project, so it runs as the user its image has for that.
 */
const WINDOW_TEMPLATE = `# syntax=docker/dockerfile:1
# Opsifier Studio preview. Made by the panel: the panel makes it again when the project is added again.
# It is the Studio's window, on a site that runs next to it.
FROM node:24-bookworm-slim
RUN mkdir -p /opt/opsifier-studio && cat > /opt/opsifier-studio/preview.mjs <<'EOF'
__PROGRAM__EOF
ENV HOME=/tmp
USER 1000:1000
WORKDIR /tmp
CMD ["node", "/opt/opsifier-studio/preview.mjs"]
`;

/** The Dockerfile of the window on a site. */
export const windowDockerfile = (): string => WINDOW_TEMPLATE.replace("__PROGRAM__", () => PREVIEW_PROGRAM);

const asUser = (template: string, { uid, gid }: PreviewUser): string =>
  template.replaceAll("__UID__", String(uid)).replaceAll("__GID__", String(gid));

/** The preview's Dockerfile: the Studio's own Vite, or a server the project was given, with the Node it needs. */
export const previewDockerfile = (user: PreviewUser, node: StudioSetup["node"] | null = null): string =>
  node === null
    ? asUser(TEMPLATE, user)
    : asUser(SERVER_TEMPLATE.replace("__NODE__", node), user).replace("__PROGRAM__", () => PREVIEW_PROGRAM);

/** Which ports the window answers on, when the Studio's own choice is not the only one. */
export const LISTEN_VARIABLE = "OPSIFIER_STUDIO_LISTEN";

/** The variables that say what a preview runs, and where the browser finds the inspector. */
export function previewEnv(
  panel: string | null,
  setup: StudioSetup | null,
  listen: readonly number[] = [PREVIEW_PORT],
): string {
  if (setup === null) {
    return inspectorEnv(panel);
  }
  return `${inspectorEnv(panel)}${linesOf({
    OPSIFIER_STUDIO_DIRECTORY: setup.directory,
    OPSIFIER_STUDIO_INSTALL: setup.install,
    OPSIFIER_STUDIO_COMMAND: setup.command,
    OPSIFIER_STUDIO_PORT: setup.port,
    OPSIFIER_STUDIO_HOST: setup.host,
    [LISTEN_VARIABLE]: listen.every((port) => port === PREVIEW_PORT) ? null : listen.join(","),
  })}`;
}

/** The variables of a window on a site: where that site answers in the project, and the name it is asked by. */
export const windowEnv = (panel: string | null, site: { target: string; host: string | null }): string =>
  `${inspectorEnv(panel)}${linesOf({ OPSIFIER_STUDIO_TARGET: site.target, OPSIFIER_STUDIO_HOST: site.host })}`;

const linesOf = (variables: Record<string, string | number | null>): string =>
  Object.entries(variables)
    .filter(([, value]) => value !== null && value !== "")
    .map(([name, value]) => `${name}=${quoted(String(value))}\n`)
    .join("");

/** A value whose own quotes would be read as the ones around it gets those too. */
const quoted = (value: string): string => (value.startsWith('"') ? `"${value}"` : value);

/** The variables that say what a preview runs, which the Studio writes and nobody else. */
const WRITTEN_BY_STUDIO = /^\s*OPSIFIER_STUDIO_[A-Z_]+\s*=/;

/** A preview's variables once it is told to run something else: the project's own stay as they are. */
export function withPreviewEnv(env: string, studio: string): string {
  const own = env
    .split(/\r?\n/)
    .filter((line) => !WRITTEN_BY_STUDIO.test(line))
    .join("\n");
  return `${studio}${own}`;
}

/** The line the panel writes under the syntax line of every preview's Dockerfile. */
const MADE_BY_PANEL = "# Opsifier Studio preview. Made by the panel";
const RUNS_SERVER = "# It runs the project's own development server, behind the Studio's window.";
const ONLY_WINDOW = "# It is the Studio's window, on a site that runs next to it.";

const saysItIs = (dockerfile: string, line: string): boolean => dockerfile.split("\n", 3)[2] === line;

/** Whom a panel's Dockerfile runs as, and with which Node when it runs a server the project was given. */
export function readPreviewDockerfile(
  dockerfile: string,
): { user: PreviewUser; node: StudioSetup["node"] | null } | null {
  const user = /^USER (\d+):(\d+)$/m.exec(dockerfile);
  if (user === null || saysItIs(dockerfile, ONLY_WINDOW)) {
    return null;
  }
  const node = saysItIs(dockerfile, RUNS_SERVER)
    ? STUDIO_NODE_VERSIONS.find((version) => dockerfile.includes(`\nFROM node:${version}-bookworm-slim\n`))
    : null;
  return node === undefined ? null : { user: { uid: Number(user[1]), gid: Number(user[2]) }, node };
}

/** What the current template writes for the same user and the same Node, or null for one it did not write. */
function currentFor(dockerfile: string): string | null {
  if (saysItIs(dockerfile, ONLY_WINDOW)) {
    return windowDockerfile();
  }
  const read = readPreviewDockerfile(dockerfile);
  return read === null ? null : previewDockerfile(read.user, read.node);
}

/** Whether a Dockerfile is just what the panel writes today: nobody changed it by hand. */
export const isCurrentPreview = (dockerfile: string): boolean => dockerfile === currentFor(dockerfile);

/** Whether the panel wrote this Dockerfile, for a preview the Studio made. */
export const isPanelMadePreview = (dockerfile: string): boolean =>
  (dockerfile.split("\n", 2)[1] ?? "").startsWith(MADE_BY_PANEL);

/**
 * The earlier templates, as SHA-256 of their text with the user left as placeholders: 0.8.2 to
 * 0.11.0 fetched the inspector once when Vite started, and 0.11.1 to 0.49.0 let an older Vite run
 * what was asked for as the name of a module.
 */
const EARLIER_TEMPLATES: ReadonlySet<string> = new Set([
  "f85dc08dac75e1414f2a00b020bd14c250f720eabd7d9498987eec8dcc3fdf38",
  "c98b536d8ef0f8959e10a3d0e68271dcdac198efb9425a3e12dd76768b8602cb",
]);

/**
 * A preview's Dockerfile as the current template would write it, for the same user. Null when it is
 * up to date already, or when it is not exactly what an earlier template wrote: someone changed it,
 * and it is theirs to change again.
 */
export function refreshedDockerfile(dockerfile: string): string | null {
  if (!isPanelMadePreview(dockerfile)) {
    return null;
  }
  const read = readPreviewDockerfile(dockerfile);
  const current = currentFor(dockerfile);
  if (read === null || current === dockerfile) {
    return null;
  }
  const asWritten = dockerfile
    .replaceAll(`${read.user.uid}:${read.user.gid}`, "__UID__:__GID__")
    .replace(`\nFROM node:${read.node}-`, "\nFROM node:__NODE__-");
  return EARLIER_TEMPLATES.has(createHash("sha256").update(asWritten).digest("hex")) ? current : null;
}

/**
 * Brings the Dockerfile of every linked preview the panel wrote to the current template, so that
 * whatever deploys it next, the Studio's first start included, builds what this version means. What
 * runs keeps its image until then. Nothing else of a service changes.
 */
export function refreshPreviewDockerfiles(deps: Pick<AppDeps, "db" | "logger" | "now">): number {
  let refreshed = 0;
  for (const app of listLinkedApps(deps.db)) {
    const record = findService(deps.db, app.projectName, app.serviceName);
    const source = record?.spec.source;
    if (record === undefined || source?.type !== "dockerfile") {
      continue;
    }
    const dockerfile = refreshedDockerfile(source.dockerfile);
    if (
      dockerfile === null &&
      isPanelMadePreview(source.dockerfile) &&
      source.dockerfile !== currentFor(source.dockerfile)
    ) {
      deps.logger.info(
        { project: record.projectName, service: record.name },
        "A Studio preview's Dockerfile was changed by hand: it keeps it, and the template's changes",
      );
    }
    if (dockerfile !== null) {
      saveServiceSpec(
        deps.db,
        record.projectName,
        record.name,
        { ...record.spec, source: { ...source, dockerfile } },
        new Date(deps.now()),
      );
      refreshed += 1;
    }
  }
  if (refreshed > 0) {
    deps.logger.info({ refreshed }, "Brought Studio previews' Dockerfiles to the current template");
  }
  return refreshed;
}

/**
 * Whether the panel has written a preview's Dockerfile again since its image was built, or nothing says
 * what that image was built from. One that someone changed by hand is theirs to deploy.
 */
export function isBuiltFromEarlierTemplate(
  deps: Pick<AppDeps, "secrets" | "logger">,
  record: ServiceRecord,
): boolean {
  const { source } = record.spec;
  if (source?.type !== "dockerfile" || source.dockerfile !== currentFor(source.dockerfile)) {
    return false;
  }
  const target = { projectName: record.projectName, serviceName: record.name };
  return deployedDockerfile(deps, target, record) !== source.dockerfile;
}

/** The port the preview's development server listens on, in its container. */
export const PREVIEW_PORT = 80;

/** What a preview may use: a development server installs and rebuilds a whole project. */
export const PREVIEW_RESOURCES = { memoryReservation: 0, memoryLimit: 3072, cpuReservation: 0, cpuLimit: 2 };
/** One the project was given may render its pages too, and keeps what it made of each. */
export const SERVER_RESOURCES = { ...PREVIEW_RESOURCES, memoryLimit: 4096 };
/** The window alone only passes on what it is asked for. */
export const WINDOW_RESOURCES = { memoryReservation: 0, memoryLimit: 256, cpuReservation: 0, cpuLimit: 1 };

/**
 * Two development servers would write their files in the same folder at once, and some refuse to start next
 * to another: one stops before the next starts.
 */
export const SERVER_DEPLOY = { zeroDowntime: false };
