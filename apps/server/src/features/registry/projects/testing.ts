import type {
  ActionEntry,
  ImagesToPull,
  RegistryShares,
  SavedRegistryShares,
  SaveRegistryShareRequest,
  ServiceDetail,
} from "@opsifier/contract";
import { expect } from "vitest";
import type { FakeDriver } from "../../../core/docker";
import type { CallResult } from "../../../testing/harness";
import type { SimulatedZot } from "../simulated-zot";

export type Finished = ActionEntry & { log: string };
export type Send = <T>(method: string, path: string, body?: unknown) => Promise<CallResult<T>>;

/** What a test does about the projects a registry is open to, by one account. */
export interface SharingTests {
  shares(registry: string): Promise<RegistryShares>;
  open(registry: string, project: string | null, ...images: string[]): Promise<SavedRegistryShares>;
  close(registry: string, project: string | null): Promise<SavedRegistryShares>;
  /** Makes an app in a project, set to run an image, and says how saving that went. */
  setImage(app: string, image: string, more?: object): Promise<CallResult<ServiceDetail>>;
  imagesFor(project: string, query?: string): Promise<ImagesToPull>;
}

const split = (path: string) => {
  const [project = "", service = ""] = path.split("/");
  return `/projects/${project}/services/${service}`;
};

export function sharing(send: Send): SharingTests {
  const save = async (registry: string, body: SaveRegistryShareRequest) => {
    const saved = await send<SavedRegistryShares>("PUT", `${split(registry)}/registry/projects`, body);
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    return saved.body;
  };
  return {
    shares: async (registry) => {
      const read = await send<RegistryShares>("GET", `${split(registry)}/registry/projects`);
      expect(read.status, JSON.stringify(read.body)).toBe(200);
      return read.body;
    },
    open: (registry, project, ...images) => save(registry, { project, images }),
    close: (registry, project) => save(registry, { project, images: [] }),
    setImage: (app, image, more = {}) =>
      send<ServiceDetail>("PUT", `${split(app)}/source`, { type: "image", image, ...more }),
    imagesFor: async (project, query = "") => {
      const read = await send<ImagesToPull>("GET", `/projects/${project}/images-to-pull${query}`);
      expect(read.status, JSON.stringify(read.body)).toBe(200);
      return read.body;
    },
  };
}

/** Who Docker pulls as from here on, in the order it does. */
export function watchPulls(docker: FakeDriver): Array<{ image: string; as: string | null }> {
  const pulls: Array<{ image: string; as: string | null }> = [];
  const real = docker.pullImage.bind(docker);
  docker.pullImage = (image, options = {}) => {
    pulls.push({ image, as: options.registryAuth?.username ?? null });
    return real(image, options);
  };
  return pulls;
}

const DAY = 86_400_000;

/** Puts versions of an image in a simulated registry, the last one the newest, and gives their digests. */
export const fill = (zot: SimulatedZot, now: number, image: string, ...tags: string[]): string[] =>
  tags.map(
    (tag, index) =>
      zot.push(image, tag, { pushedAt: new Date(now - (tags.length - index) * DAY).toISOString() }).digest,
  );
