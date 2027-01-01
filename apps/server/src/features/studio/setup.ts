import { parseEnvText, type StudioAppDetail, type StudioSetup } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { AppError, conflict } from "../../core/errors";
import { requireHostAccessFor } from "../access/guard";
import type { Access } from "../access/rules";
import { getPanelDomainSettings } from "../server/settings";
import { openEnv, sealEnv } from "../services/env-store";
import type { ServiceTarget } from "../services/service";
import { agentModeOf, requireModel } from "./agents";
import { inspectFolder } from "./folder";
import {
  isCurrentPreview,
  isPanelMadePreview,
  LISTEN_VARIABLE,
  PREVIEW_PORT,
  PREVIEW_RESOURCES,
  previewDockerfile,
  previewEnv,
  readPreviewDockerfile,
  SERVER_DEPLOY,
  SERVER_RESOURCES,
  withPreviewEnv,
} from "./preview";
import * as repo from "./repo";
import { getStudioApp, requireLinked } from "./service";
import { readStudioSettings } from "./settings";
import { saveAndDeploy } from "./site";
import { refuseWhilePaused } from "./viewing";

/** The ports the preview answers on: the panel's own choice, and those of the service whose place it took. */
export function listenPortsOf(env: string): number[] {
  const written = parseEnvText(env).find(({ key }) => key === LISTEN_VARIABLE)?.value ?? "";
  const ports = written
    .split(",")
    .map(Number)
    .filter((port) => Number.isInteger(port) && port > 0);
  return ports.length === 0 ? [PREVIEW_PORT] : ports;
}

/** The project's server and the window in front of it share a container: each has a port of its own. */
export function requireFreePort(setup: StudioSetup, listen: readonly number[]): void {
  if (listen.includes(setup.port)) {
    const said = `The preview answers on port ${setup.port} already: give the development server another one.`;
    throw new AppError(409, "studio_port_taken", said, { "setup.port": said });
  }
}

/** Says in a few words what a preview runs, as the activity log has it. */
export const setupInWords = ({ command, directory }: StudioSetup): string =>
  `${command}${directory === "" ? "" : ` in ${directory}`}`;

/**
 * Changes what a project's preview runs, for a preview the Studio made: its variables, and the version of
 * Node of its Dockerfile. The project's own variables stay as they are, and the preview is deployed again
 * at once, so that whoever changes it sees whether it works.
 */
export async function saveStudioSetup(
  deps: AppDeps,
  target: ServiceTarget,
  setup: StudioSetup,
  access: Access,
  actorEmail: string | undefined,
): Promise<StudioAppDetail> {
  const settings = readStudioSettings(deps);
  const model = requireModel(deps, settings);
  const { app: linked } = requireLinked(deps, target);
  if (linked.site !== null) {
    throw conflict(
      "studio_shows_a_site",
      "This project's preview runs nothing: it shows a site that runs its own image. What that site reads from the project is what can be changed.",
    );
  }
  refuseWhilePaused(linked);
  const folder = await inspectFolder(deps, model, linked.workspaceDir, setup.directory);
  if (!folder.exists || !folder.folder) {
    const said = `${linked.workspaceDir} has no folder ${setup.directory} at the moment.`;
    throw new AppError(422, "studio_setup_folder_missing", said, { "setup.directory": said });
  }

  // As they are now: reading the folder took a moment.
  const { record, app } = requireLinked(deps, target);
  requireHostAccessFor(access, record);
  const mode = agentModeOf(deps, settings, app);
  if (mode === "shared") {
    throw conflict(
      "studio_agent_per_project_off",
      "Turn on « One agent per project » in the Studio's settings first: on the shared agent server, a preview runs Vite only.",
    );
  }
  if (mode === "missing") {
    throw conflict(
      "studio_project_agent_missing",
      "This project waits for an agent server of its own, without which a preview runs Vite only: an administrator gives it one from the Studio's settings.",
    );
  }
  const { source } = record.spec;
  const made =
    source?.type === "dockerfile" && isPanelMadePreview(source.dockerfile)
      ? readPreviewDockerfile(source.dockerfile)
      : null;
  if (source?.type !== "dockerfile" || made === null) {
    throw conflict(
      "studio_preview_not_made_here",
      `${target.projectName}/${target.serviceName} is not a preview the Studio made: what it runs is set in the service itself.`,
    );
  }
  if (made.node !== setup.node && !isCurrentPreview(source.dockerfile)) {
    throw conflict(
      "studio_dockerfile_changed",
      "This preview's Dockerfile was changed by hand, so the Studio leaves it alone: change its version of Node there.",
    );
  }
  const env = openEnv(deps, record.spec.sealedEnv);
  const listen = listenPortsOf(env);
  requireFreePort(setup, listen);
  const { resources } = record.spec;
  saveAndDeploy(
    deps,
    record,
    {
      ...record.spec,
      source:
        made.node === setup.node
          ? source
          : { ...source, dockerfile: previewDockerfile(made.user, setup.node) },
      sealedEnv: sealEnv(
        deps,
        withPreviewEnv(env, previewEnv(getPanelDomainSettings(deps).url, setup, listen)),
      ),
      // A limit someone chose is theirs. The Studio's own goes with what it makes the preview run.
      resources: resources.memoryLimit === PREVIEW_RESOURCES.memoryLimit ? SERVER_RESOURCES : resources,
      deploy: app.setup === null ? { ...record.spec.deploy, ...SERVER_DEPLOY } : record.spec.deploy,
    },
    actorEmail,
  );
  repo.setSetup(deps.db, app.serviceId, JSON.stringify(setup), new Date(deps.now()));
  deps.actions.record({
    type: "studio.setup",
    title: `Have the preview of ${record.projectName}/${record.name} run ${setupInWords(setup)}, with Node ${setup.node}`,
    projectName: record.projectName,
    serviceName: record.name,
    actorEmail,
  });
  return getStudioApp(deps, target);
}
