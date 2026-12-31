import type {
  FoundPipelineProject,
  PipelineProjectEntry,
  PipelineSettings,
  ProjectPipeline,
} from "@opsifier/contract";
import { formatTime, renderTable } from "./format";
import type { MessageKey } from "./messages";
import {
  type Command,
  type CommandContext,
  type CommandResult,
  noMoreArguments,
  onlyFlags,
  textFlag,
} from "./shared";

/**
 * What the program of a delivery pipeline may do, and what holds it back. It only reads: what each service is for
 * and whether pipelines act at all are changed in the panel's pages, by an administrator, and by nothing else.
 */

const FILTERS = ["repository", "tracker"] as const;
const DAYS = [1, 2, 3, 4, 5, 6, 7] as const;

/** What it is worth in a project, the panel's own switch included. */
function stateOf(
  { t }: CommandContext,
  { on, stop }: Pick<PipelineProjectEntry, "on" | "stop">,
  panelOn: boolean,
) {
  const state: MessageKey =
    stop !== null ? "pipeline.stopped" : !on ? "pipeline.off" : panelOn ? "pipeline.on" : "pipeline.panelOff";
  return t(state);
}

function projectsText(
  context: CommandContext,
  panelOn: boolean,
  projects: ReadonlyArray<PipelineProjectEntry & Partial<Pick<FoundPipelineProject, "images">>>,
): string {
  const { t } = context;
  const withImages = projects.some(({ images }) => images !== undefined);
  return renderTable(
    [
      t("col.project"),
      t("col.pipelines"),
      t("col.staging"),
      t("col.production"),
      ...(withImages ? [t("col.images")] : []),
    ],
    projects.map((project) => [
      project.projectName,
      stateOf(context, project, panelOn),
      project.staging.join(", ") || "-",
      project.production.join(", ") || "-",
      ...(withImages ? [(project.images ?? []).map(({ name }) => name).join(", ") || "-"] : []),
    ]),
  );
}

function hoursText({ t }: CommandContext, { quietHours, quietNow }: PipelineSettings): string {
  if (quietHours === null) {
    return t("pipeline.anyTime");
  }
  const days = DAYS.filter((day) => quietHours.days.includes(day)).map((day) => t(`pipeline.day.${day}`));
  const { from, to, timeZone } = quietHours;
  return [
    t("pipeline.quietHours", { days: days.join(", "), from, to, zone: timeZone }),
    ...(quietNow ? [t("pipeline.quietNow")] : []),
  ].join(" ");
}

function settingsText(context: CommandContext, settings: PipelineSettings): string {
  const { t } = context;
  const { on, projects } = settings;
  return [
    t(on ? "pipeline.panelIsOn" : "pipeline.panelIsOff"),
    hoursText(context, settings),
    "",
    projects.length === 0 ? t("empty.pipelineProjects") : projectsText(context, on, projects),
  ].join("\n");
}

/** Why nothing goes on in a project as a whole, the first reason there is. */
function heldText({ t }: CommandContext, pipeline: ProjectPipeline): string {
  const { projectName: project, stop, on, panelOn, quietNow } = pipeline;
  if (stop !== null) {
    const values = { service: stop.serviceName, when: formatTime(stop.at) };
    return [
      t("pipeline.projectStopped", { project }),
      t(`pipeline.stop.${stop.reason}`, values),
      ...(stop.actionId === null ? [] : [t("pipeline.whatHappened", { action: stop.actionId })]),
    ].join(" ");
  }
  if (!on) {
    return t("pipeline.projectOff", { project });
  }
  if (!panelOn) {
    return t("pipeline.projectPanelOff", { project });
  }
  return [t("pipeline.projectOn", { project }), ...(quietNow ? [t("pipeline.quietNow")] : [])].join(" ");
}

function projectText(context: CommandContext, pipeline: ProjectPipeline): string {
  const { t } = context;
  const { services } = pipeline;
  return [
    heldText(context, pipeline),
    "",
    services.length === 0
      ? t("empty.pipelineServices")
      : renderTable(
          [t("col.service"), t("col.node"), t("col.environment"), t("col.image"), t("col.heldBy")],
          services.map(({ serviceName, node, environment, image, refusals }) => [
            serviceName,
            node ?? "main",
            t(environment === null ? "pipeline.unsaid" : `pipeline.${environment}`),
            image ?? "-",
            refusals.map((code) => t(`pipeline.refusal.${code}`)).join("; ") || "-",
          ]),
        ),
  ].join("\n");
}

async function run(context: CommandContext): Promise<CommandResult> {
  const { api, t } = context;
  const project = context.positionals[0];
  noMoreArguments(context, 1);
  if (project !== undefined) {
    onlyFlags(context, "pipeline <project>", []);
    const pipeline = await api.pipeline.project(project);
    return { data: pipeline, text: () => projectText(context, pipeline) };
  }
  const query = Object.fromEntries(
    FILTERS.flatMap((name) => {
      const value = textFlag(context, name);
      return value === undefined ? [] : [[name, value]];
    }),
  );
  if (Object.keys(query).length > 0) {
    const found = await api.pipeline.projects(query);
    return {
      data: found,
      text: () =>
        found.items.length === 0
          ? t("empty.pipelineFound")
          : projectsText(context, found.panelOn, found.items),
    };
  }
  const settings = await api.pipeline.settings();
  return { data: settings, text: () => settingsText(context, settings) };
}

export const PIPELINE_COMMAND: Command = {
  name: "pipeline",
  group: "other",
  args: "[<project>]",
  more: ["pipeline [--repository <repository>] [--tracker <name>]"],
  options: {
    repository: { type: "string", description: "flag.pipelineRepository" },
    tracker: { type: "string", description: "flag.pipelineTracker" },
  },
  run,
};
