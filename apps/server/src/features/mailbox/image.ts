import type { AppDeps } from "../../core/context";
import { helperImage } from "../server/disk";
import { builtImageName } from "../services/compile/names";
import type { ServiceTarget } from "../services/service";
import { simulatedPanelImage } from "./fake";

/**
 * Has a mailbox run in the image that this panel runs, which every server of it has. It is given the name that an
 * image built for the service would have, so that it stays for as long as the service does, once the panel has gone
 * on to another.
 */
export async function takePanelImage(
  deps: Pick<AppDeps, "config" | "docker">,
  { projectName, serviceName }: ServiceTarget,
): Promise<string> {
  const image = (await helperImage(deps)) ?? simulatedPanelImage(deps);
  if (image === null) {
    throw new Error(
      "A mailbox runs in the image of the panel, and the panel can't tell which one it runs here. Nothing was replaced.",
    );
  }
  const name = builtImageName(projectName, serviceName);
  await deps.docker.tagImage(image, name);
  return name;
}
