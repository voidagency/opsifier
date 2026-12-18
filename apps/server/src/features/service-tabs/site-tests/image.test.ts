import { readFileSync } from "node:fs";
import { DEFAULT_PLAYWRIGHT_VERSION } from "@opsifier/contract";
import { describe, expect, it } from "vitest";
import { buildError, TEST_IMAGE_BASE, testDockerfile, testImageName } from "./image";

describe("the image tests run in", () => {
  it("starts from the panel's own system, so a server holds it once", () => {
    const panel = readFileSync(new URL("../../../../../../Dockerfile", import.meta.url), "utf8");
    expect(panel).toContain(`ARG NODE_IMAGE=${TEST_IMAGE_BASE}\n`);
  });

  it("installs the version it is named after, where every folder finds it", () => {
    const recipe = testDockerfile(DEFAULT_PLAYWRIGHT_VERSION);
    expect(recipe).toContain(` @playwright/test@${DEFAULT_PLAYWRIGHT_VERSION} `);
    expect(recipe).toContain("&& mv /tmp/playwright/node_modules / ");
    expect(recipe).toContain("PLAYWRIGHT_BROWSERS_PATH=/ms-playwright");
    expect(testImageName(DEFAULT_PLAYWRIGHT_VERSION)).toMatch(/^opsifier\/playwright:1\.66\.0-[0-9a-f]{8}$/);
  });

  it("never asks npm to install at the very top, which it refuses", () => {
    expect(testDockerfile(DEFAULT_PLAYWRIGHT_VERSION)).not.toMatch(/--prefix(?:=| +)\/(?:\s|$)/);
  });

  it("names the fonts of the families a page leaves to the system, all of them installed", () => {
    const recipe = testDockerfile(DEFAULT_PLAYWRIGHT_VERSION);
    const settings = recipe.split("COPY <<'FONTS' /etc/fonts/local.conf\n")[1]?.split("\nFONTS\n")[0] ?? "";
    expect(settings.startsWith('<?xml version="1.0"?>\n') && settings.endsWith("\n</fontconfig>")).toBe(true);
    expect(
      [...settings.matchAll(/<alias binding="strong"><family>([a-z-]+)</g)].map(([, name]) => name),
    ).toEqual(["sans-serif", "serif", "monospace"]);
    for (const font of ["fonts-liberation", "fonts-dejavu-core"]) {
      expect(recipe).toContain(` ${font} `);
    }
  });

  it("shares the layer of the system's packages between versions", () => {
    const upTo = (version: string) => testDockerfile(version).split("RUN npm install")[0];
    expect(upTo("1.50.0")).toBe(upTo(DEFAULT_PLAYWRIGHT_VERSION));
    expect(testImageName("1.50.0")).not.toBe(testImageName(DEFAULT_PLAYWRIGHT_VERSION));
  });
});

describe("why the image could not be built", () => {
  const recipe = [
    "Dockerfile:2",
    "--------------------",
    "   1 |     FROM node:22",
    "   2 | >>> RUN apt-get update --error-on=any \\",
    "   3 | >>>   && apt-get install --yes libnss3",
    "--------------------",
  ];
  const ended = (step: string, code: number) =>
    `ERROR: failed to build: failed to solve: process "/bin/sh -c ${step}" did not complete successfully: exit code: ${code}`;

  it("is what the step that failed calls an error", () => {
    expect(
      buildError([
        "#5 40.26 E: Some index files failed to download. They have been ignored, or old ones used instead.",
        '#5 ERROR: process "/bin/sh -c apt-get update" did not complete successfully: exit code: 100',
        "------",
        " > [2/4] RUN apt-get update --error-on=any   && apt-get install --yes libnss3:",
        "40.24   Temporary failure resolving 'deb.debian.org'",
        "40.25 Reading package lists...",
        "40.26 E: Failed to fetch http://deb.debian.org/debian/dists/bookworm/InRelease  Temporary failure resolving 'deb.debian.org'",
        "40.26 E: Some index files failed to download. They have been ignored, or old ones used instead.",
        "------",
        ...recipe,
        ended("apt-get update --error-on=any   && apt-get install --yes libnss3", 100),
      ]),
    ).toBe(
      "E: Failed to fetch http://deb.debian.org/debian/dists/bookworm/InRelease  Temporary failure resolving 'deb.debian.org' E: Some index files failed to download. They have been ignored, or old ones used instead.",
    );
  });

  it("leaves out the log npm kept, which is gone with the step", () => {
    expect(
      buildError([
        "------",
        " > [3/4] RUN npm install:",
        '0.358 npm error Tracker "idealTree" already exists',
        "0.359 npm error A complete log of this run can be found in: /root/.npm/_logs/2026-12-16T18_42_16_241Z-debug-0.log",
        "------",
        ...recipe,
        ended("npm install", 1),
      ]),
    ).toBe('npm error Tracker "idealTree" already exists');
  });

  it("is the end of the step when nothing in it is called an error", () => {
    expect(
      buildError([
        "------",
        " > [3/4] RUN one:",
        "0.1 one",
        "0.2 two",
        "0.3 three",
        "0.4 four",
        "------",
        ...recipe,
      ]),
    ).toBe("two three four");
  });

  it("is BuildKit's own error when no step had started", () => {
    expect(
      buildError([
        "#2 [internal] load metadata for docker.io/library/node:22",
        "------",
        " > [internal] load metadata for docker.io/library/node:22:",
        "------",
        ...recipe,
        "ERROR: failed to build: failed to solve: node:22: failed to resolve source metadata for docker.io/library/node:22: network is unreachable",
      ]),
    ).toBe(
      "node:22: failed to resolve source metadata for docker.io/library/node:22: network is unreachable",
    );
  });

  it("is whatever came last otherwise", () => {
    expect(buildError(["", "unknown flag: --load"])).toBe("unknown flag: --load");
    expect(buildError([])).toBe("");
  });
});
