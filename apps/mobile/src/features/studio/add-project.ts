import {
  type AddStudioProjectRequest,
  offeredBranch,
  type StudioLook,
  type StudioServerFound,
} from "@opsifier/contract";

/** The site to add without a question: the only one whose development server the Studio knows. */
export function onlySite(found: StudioLook): StudioServerFound | null {
  const [only, ...others] = found.servers.filter(({ framework }) => framework !== null);
  return only !== undefined && others.length === 0 ? only : null;
}

/** What adds the project with one of the servers found, its changes going where the panel's page offers. */
export const withServer = (
  found: StudioLook,
  server: StudioServerFound,
): Partial<AddStudioProjectRequest> => ({
  branch: found.branch,
  pushTo: offeredBranch(found, server),
  setup: server.setup,
});
