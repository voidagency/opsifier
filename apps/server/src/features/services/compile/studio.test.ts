import { describe, expect, it } from "vitest";
import type { DockerDriver, SwarmServiceSpec } from "../../../core/docker";
import { besideImagePhp, compileStudioFolders } from "./studio";

const STUDIO = {
  app: "app-1",
  hostDir: "/srv/studio/theme",
  folders: [{ from: "themes", to: "/srv/site/themes" }],
  php: true,
};

const withEnv = (env: string[]): SwarmServiceSpec =>
  ({
    Name: "shop_site",
    TaskTemplate: { ContainerSpec: { Image: "registry.example.com/team/site:1", Env: env } },
  }) as unknown as SwarmServiceSpec;
const envOf = (spec: SwarmServiceSpec) => spec.TaskTemplate.ContainerSpec.Env;

/** An image that says these variables, and how often it was read. */
const image = (env: string[]) => {
  const reads: string[] = [];
  const docker = {
    readImage: async (ref: string, read: (contents: { env: string[] }) => Promise<unknown>) => {
      reads.push(ref);
      return read({ env });
    },
  } as unknown as Pick<DockerDriver, "readImage">;
  return { docker, reads };
};

describe("the PHP settings of a site that reads a project's folders", () => {
  const compiled = (env: string[], php = true) =>
    compileStudioFolders({ ...STUDIO, php }, { env, directory: "/data/site" }).env;

  it("are read after the image's own, wherever the image says they are", async () => {
    const { docker, reads } = image(["PATH=/usr/bin", "PHP_INI_SCAN_DIR=:/opt/site/php"]);
    const spec = await besideImagePhp({ docker }, withEnv(compiled(["A=1"])));
    expect(envOf(spec)).toEqual(["A=1", "PHP_INI_SCAN_DIR=:/opt/site/php:/opsifier/php"]);
    expect(reads).toEqual(["registry.example.com/team/site:1"]);
  });

  it("are read after the folder PHP was built with when the image says nothing of it", async () => {
    const { docker } = image(["PATH=/usr/bin"]);
    expect(envOf(await besideImagePhp({ docker }, withEnv(compiled([]))))).toEqual([
      "PHP_INI_SCAN_DIR=:/opsifier/php",
    ]);
  });

  it("are read after the service's own, whose word goes before the image's", async () => {
    const { docker, reads } = image(["PHP_INI_SCAN_DIR=:/opt/site/php"]);
    const spec = withEnv(compiled(["PHP_INI_SCAN_DIR=/opt/first", "PHP_INI_SCAN_DIR=/opt/mine"]));
    expect(envOf(await besideImagePhp({ docker }, spec))).toEqual([
      "PHP_INI_SCAN_DIR=/opt/mine:/opsifier/php",
    ]);
    expect(reads).toEqual([]);
  });

  it("are left alone for every other service, whose image is not read", async () => {
    const { docker, reads } = image(["PHP_INI_SCAN_DIR=:/opt/site/php"]);
    for (const env of [compiled(["A=1"], false), ["PHP_INI_SCAN_DIR=/opt/mine"]]) {
      const spec = withEnv(env);
      expect(await besideImagePhp({ docker }, spec)).toBe(spec);
    }
    expect(compileStudioFolders(null, { env: ["A=1"], directory: "/data/site" })).toEqual({
      mounts: [],
      files: [],
      env: ["A=1"],
    });
    expect(reads).toEqual([]);
  });
});
