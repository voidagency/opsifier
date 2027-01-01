import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  isCurrentPreview,
  isPanelMadePreview,
  previewDockerfile,
  previewEnv,
  readPreviewDockerfile,
  refreshedDockerfile,
  withPreviewEnv,
} from "./preview";
import { PREVIEW_PROGRAM } from "./preview-program";
import { folderName, parseRepository, previewName } from "./projects";
import { readCloneResult } from "./repository-copy";

describe("a repository given to the Studio", () => {
  it("is read from its address, its SSH address, or owner/name", () => {
    for (const input of [
      "https://github.com/sample-contributor/sample-landing",
      "https://github.com/sample-contributor/sample-landing.git",
      "https://github.com/sample-contributor/sample-landing/",
      "git@github.com:sample-contributor/sample-landing.git",
      "github.com/sample-contributor/sample-landing",
      "  sample-contributor/sample-landing ",
    ]) {
      expect(parseRepository(input)).toEqual({
        host: "github.com",
        path: "sample-contributor/sample-landing",
      });
    }
  });

  it("is refused, with why, when it is no address of a repository, or one that gives a token away", () => {
    for (const input of ["site", "a/b/c", "https://github.com/a", "../x"]) {
      expect(() => parseRepository(input)).toThrow(/address of a Git repository/);
    }
    expect(() => parseRepository("http://git.example.com/team/site")).toThrow(/token in clear/);
    expect(() => parseRepository("https://robot:secret@git.example.com/team/site")).toThrow(
      /Leave the user and the password out/,
    );
  });

  it("gives its folder and its preview names that fit an address", () => {
    expect(folderName(parseRepository("Owner/One.New_App--Site"))).toBe("one-new-app-site");
    expect(folderName(parseRepository("https://git.example.com/group/part/The_Site.git"))).toBe("the-site");
    expect(previewName("lovable", "sample-landing")).toBe("sample-landing-preview");
    const long = previewName("lovable", "a-very-long-repository-name-that-keeps-going-and-going-on");
    expect(`lovable-${long}`.length).toBeLessThanOrEqual(63);
    expect(long.endsWith("-preview")).toBe(true);
    expect(long).not.toContain("--preview");
  });
});

describe("the copy script's answer", () => {
  it("is its last marked line, and nothing without one", () => {
    expect(readCloneResult('Cloning…\nopsifier-studio-clone {"ok":false,"code":"exists"}\n')).toEqual({
      ok: false,
      code: "exists",
    });
    expect(readCloneResult("Traceback (most recent call last):\n")).toBeNull();
  });
});

describe("a Studio preview's Dockerfile", () => {
  const text = previewDockerfile({ uid: 1000, gid: 1001 });

  it("runs as the agent server's user", () => {
    expect(text).toContain("USER 1000:1001");
    expect(text).toContain("chown -R 1000:1001 /opt/opsifier-studio");
    expect(text).not.toContain("__UID__");
  });

  it("writes the Vite config with its escapes as they are", () => {
    expect(text).toContain("/vite\\/dist\\/client\\/client\\.mjs/.test(module) ? code + loader : undefined");
    expect(text).toContain('document.createElement(\\"script\\"); script.src = " +');
    expect(text).toContain("server: { allowedHosts: true }");
  });

  it("never fetches the inspector itself: the page's browser loads it from the panel", () => {
    expect(text).not.toContain("fetch(");
    expect(text).toContain("process.env.OPSIFIER_STUDIO_INSPECTOR_URL");
  });

  it("leaves the port to the container, and the lockfile alone", () => {
    expect(text).toContain('--port "$PORT"');
    expect(text).toContain("ENV HOME=/tmp PORT=80");
    expect(text).toContain("bun install --no-save");
    expect(text.startsWith("# syntax=docker/dockerfile:1\n")).toBe(true);
  });
});

describe("the Dockerfile of a preview that runs a server of the project's", () => {
  const text = previewDockerfile({ uid: 1000, gid: 1001 }, "26");
  /** What the image holds under that name: the text between the marks of the shell. */
  const written = (name: string): string =>
    text.split(`cat > /opt/opsifier-studio/${name} <<'EOF'\n`)[1]?.split(/^EOF$/m)[0] ?? "";
  const folders: string[] = [];
  afterEach(() => {
    for (const folder of folders.splice(0)) {
      rmSync(folder, { recursive: true, force: true });
    }
  });
  function folderWith(files: Record<string, string>): string {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), "opsifier-template-")));
    folders.push(folder);
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(folder, path)), { recursive: true });
      writeFileSync(join(folder, path), content);
    }
    return folder;
  }

  it("has the version of Node it needs, runs as the agent server's user, and is known again", () => {
    expect(text).toContain("\nFROM node:26-bookworm-slim\n");
    expect(text).toContain("\nUSER 1000:1001\n");
    expect(text).not.toMatch(/__[A-Z]+__\b/);
    expect(isPanelMadePreview(text)).toBe(true);
    expect(isCurrentPreview(text)).toBe(true);
    expect(readPreviewDockerfile(text)).toEqual({ user: { uid: 1000, gid: 1001 }, node: "26" });
    expect(readPreviewDockerfile(previewDockerfile({ uid: 1000, gid: 1001 }))).toEqual({
      user: { uid: 1000, gid: 1001 },
      node: null,
    });
    // Another version of Node, or another line, is somebody's own.
    expect(readPreviewDockerfile(text.replace("node:26-", "node:20-"))).toBeNull();
    expect(isCurrentPreview(`${text}RUN true\n`)).toBe(false);
    expect(refreshedDockerfile(text)).toBeNull();
    expect(refreshedDockerfile(`${text}RUN true\n`)).toBeNull();
  });

  it("writes its two programs as they are, and Node reads them", () => {
    expect(written("preview.mjs")).toBe(PREVIEW_PROGRAM);
    const folder = folderWith({
      "preview.mjs": written("preview.mjs"),
      "vite.config.mjs": written("vite.config.mjs"),
    });
    for (const name of ["preview.mjs", "vite.config.mjs"]) {
      execFileSync(process.execPath, ["--check", join(folder, name)]);
    }
  });

  it("runs Vite with the config of the folder it is started in, wherever Vite is above it", () => {
    const folder = folderWith({
      "vite.config.mjs": written("vite.config.mjs"),
      "app/node_modules/vite/dist/node/index.js": [
        "export const loadConfigFromFile = async (env, file, root) => ({ config: { from: root, env, file: String(file) } });",
        "export const mergeConfig = (one, two) => ({ ...one, ...two });",
      ].join("\n"),
      "app/node_modules/vite/package.json": '{"type":"module"}',
      "app/apps/site/package.json": "{}",
    });
    const run = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const { default: make } = await import(${JSON.stringify(join(folder, "vite.config.mjs"))});
         const config = await make({ command: "serve" });
         const [guard] = config.plugins;
         const refuses = (id) => { try { guard.resolveId(id); return false; } catch { return true; } };
         console.log(JSON.stringify({ config, refuses: ["react", "__vite-browser-external:node:fs", "__vite-browser-external:x');alert(1);('"].map(refuses) }));`,
      ],
      { cwd: join(folder, "app/apps/site"), encoding: "utf8" },
    );
    expect(JSON.parse(run)).toMatchObject({
      config: {
        from: join(folder, "app/apps/site"),
        env: { command: "serve" },
        file: "undefined",
        server: { allowedHosts: true },
      },
      refuses: [false, false, true],
    });
  });

  it("is told what to run by its variables, which nobody else writes", () => {
    const setup = {
      directory: "",
      node: "24" as const,
      install: null,
      command: "next dev",
      port: 3000,
      host: null,
    };
    expect(previewEnv("https://panel.example.com", null)).toBe(
      "OPSIFIER_STUDIO_INSPECTOR_URL=https://panel.example.com/studio-inspector.js\n",
    );
    expect(previewEnv(null, setup)).toBe("OPSIFIER_STUDIO_COMMAND=next dev\nOPSIFIER_STUDIO_PORT=3000\n");
    expect(previewEnv(null, setup, [80, 8080])).toContain("OPSIFIER_STUDIO_LISTEN=80,8080\n");
    expect(
      withPreviewEnv(
        "# The site's\nAPI=one\n OPSIFIER_STUDIO_TARGET = elsewhere\r\nOPSIFIER_STUDIO_PORT=1\nLAST=two",
        previewEnv(null, setup),
      ),
    ).toBe("OPSIFIER_STUDIO_COMMAND=next dev\nOPSIFIER_STUDIO_PORT=3000\n# The site's\nAPI=one\nLAST=two");
  });
});

describe("a preview's Dockerfile written by an earlier version", () => {
  const current = previewDockerfile({ uid: 10001, gid: 10001 });
  const earlier = readFileSync(join(import.meta.dirname, "fixtures", "preview-0.11.0.Dockerfile"), "utf8");

  it("is written again from the current template, for the same user", () => {
    expect(refreshedDockerfile(earlier)).toBe(current);
    expect(refreshedDockerfile(earlier.replaceAll("10001:10001", "1000:1001"))).toBe(
      previewDockerfile({ uid: 1000, gid: 1001 }),
    );
  });

  it("is left alone when it is current, changed by hand, or not the panel's", () => {
    expect(refreshedDockerfile(current)).toBeNull();
    expect(
      refreshedDockerfile(earlier.replace("WORKDIR /app", "RUN apt-get install -y make\nWORKDIR /app")),
    ).toBeNull();
    expect(refreshedDockerfile("FROM node:22\nUSER 1000:1000\n")).toBeNull();
    expect(
      refreshedDockerfile(earlier.replace("# Opsifier Studio preview. Made by the panel", "# Mine")),
    ).toBeNull();
  });
});
