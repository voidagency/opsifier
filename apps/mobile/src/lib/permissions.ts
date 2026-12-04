import type { CallerIdentity } from "@opsifier/contract";

type Method = CallerIdentity["operations"][number]["method"];

/**
 * Whether the person may make this call, from what the panel says they may: the app only offers what
 * would be accepted. `path` is written as in the API reference, placeholders included. Unknown while
 * the identity loads, which offers nothing yet.
 */
export function canCall(
  identity: CallerIdentity | undefined,
  method: Method,
  path: string,
  project?: string,
): boolean {
  if (identity === undefined) {
    return false;
  }
  return identity.operations.some(
    (operation) =>
      operation.method === method &&
      operation.path === path &&
      (operation.projects === null || project === undefined || operation.projects.includes(project)),
  );
}

export const SERVICE_PATH = "/api/v1/projects/{project}/services/{service}";

/** What the service screen may offer, in one look at the identity. */
export function serviceAbilities(identity: CallerIdentity | undefined, project: string) {
  const may = (path: string) => canCall(identity, "POST", `${SERVICE_PATH}/${path}`, project);
  return { deploy: may("deploy"), restart: may("restart"), start: may("start"), stop: may("stop") };
}
