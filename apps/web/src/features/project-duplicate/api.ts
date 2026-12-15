import { actionEntry, type DuplicateProjectRequest } from "@opsifier/contract";
import { api } from "../../lib/api";

export const projectDuplicateApi = {
  duplicate: (project: string, body: DuplicateProjectRequest) =>
    api.post(`/projects/${project}/duplicate`, { body, schema: actionEntry }),
};

const SUFFIX = "-copy";
const MAX_NAME = 40;

/** The name offered for a copy, short enough for the rules a project name follows. */
export const suggestedCopyName = (project: string): string =>
  `${project.slice(0, MAX_NAME - SUFFIX.length)}${SUFFIX}`;
