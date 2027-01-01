import type { StudioLook, StudioServerFound } from "@opsifier/contract";
import { describe, expect, it } from "vitest";
import { onlySite, withServer } from "./add-project";

const setup = {
  directory: "apps/site",
  node: "24",
  install: null,
  command: "yarn dev",
  port: 3000,
  host: null,
} as const;
const site: StudioServerFound = { directory: "apps/site", packageName: "site", framework: "Next.js", setup };
const script: StudioServerFound = {
  directory: "",
  packageName: null,
  framework: null,
  setup: { ...setup, directory: "" },
};
const vite: StudioServerFound = { directory: "", packageName: "landing", framework: "Vite", setup: null };
const look = (host: string, servers: StudioServerFound[]): StudioLook => ({
  repository: { host, label: "team/site", url: `https://${host}/team/site` },
  branch: "develop",
  name: "site",
  servers,
  places: [],
});

describe("a project added from the phone", () => {
  it("is asked about only when there is a choice to make", () => {
    expect(onlySite(look("bitbucket.org", [site, script]))).toBe(site);
    expect(onlySite(look("bitbucket.org", [site, { ...site, directory: "apps/docs" }]))).toBeNull();
    // A script's name alone says too little for the panel to start it unasked.
    expect(onlySite(look("bitbucket.org", [script]))).toBeNull();
    expect(onlySite(look("bitbucket.org", []))).toBeNull();
  });

  it("keeps its changes on a branch of its own, unless the Studio has always taken it", () => {
    expect(withServer(look("bitbucket.org", [site]), site)).toEqual({
      branch: "develop",
      pushTo: "studio/site",
      setup,
    });
    expect(withServer(look("github.com", [site]), site).pushTo).toBe("studio/site");
    expect(withServer(look("github.com", [vite]), vite)).toEqual({
      branch: "develop",
      pushTo: null,
      setup: null,
    });
  });
});
