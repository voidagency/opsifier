import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Writable } from "node:stream";
import { z } from "zod";
import type { ActionContext } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { bindMountOption } from "../../core/docker/bind-mount";
import { HELPER_LABEL } from "../../core/docker/driver";
import { assertScanCapacity } from "../security-watch/capacity";
import { runDocker, SCANNER_NETWORK, withPackageScanner } from "../service-tabs/vulnerabilities/scanner";
import { composerAudit, javascriptAudit } from "./audit";
import { filesFor, type LockPair } from "./source";

// Official multi-platform Composer 2.11.1 manifest.
const COMPOSER_IMAGE =
  "docker.io/library/composer:2.11.1@sha256:8de2184c6de224f4689e8f80ed5f5edaf0030b6b8b7839a22a2bcb6722ac87d0";
const registry = z.object({
  type: z.literal("composer"),
  url: z.string().regex(/^https:\/\/packages\.drupal\.org\/8\/?$/),
});
const rootManifest = z.object({
  require: z.record(z.string(), z.string()).optional(),
  "require-dev": z.record(z.string(), z.string()).optional(),
  repositories: z.union([z.array(registry), z.record(z.string(), registry)]).optional(),
});

/** No project plugins, scripts, audit exemptions, custom endpoints or credentials. Packagist is implicit. */
export function composerInput(raw: string) {
  const root = rootManifest.parse(JSON.parse(raw));
  return JSON.stringify({
    name: "audit/project",
    // There is no Git checkout. Avoid Composer's "could not detect" warning without ignoring registry errors.
    version: "1.0.0",
    require: root.require,
    "require-dev": root["require-dev"],
    repositories: Object.values(root.repositories ?? {}),
  });
}

const incomplete = (line: string) =>
  /failed|could not|unreachable|timed out|not fully loaded|using cache|connection refused|couldn't|not available|curl error|network error|unable to (load|fetch|download|connect)|could not resolve|partial (results|report)|skipping (registry|repository)|network is disabled/i.test(
    line,
  );
const diagnostic = z
  .union([z.null(), z.literal(false), z.literal(""), z.array(z.never()), z.strictObject({})])
  .optional();
const diagnostics = z.object({
  error: diagnostic,
  errors: diagnostic,
  "ignored-advisories": diagnostic,
  warnings: z.unknown().optional(),
});
export function parseToolReport(exit: number, stderr: readonly string[], raw: string, audit: boolean) {
  if ((exit !== 0 && !(audit && exit === 1)) || stderr.some(incomplete)) {
    throw new Error("The advisory registry or scanner failed. No result was recorded.");
  }
  const data: unknown = JSON.parse(raw);
  const status = diagnostics.safeParse(data);
  if (!status.success || (status.data.warnings && incomplete(JSON.stringify(status.data.warnings))))
    throw new Error("The registry or scanner returned an incomplete report.");
  if (
    audit &&
    exit !== 0 &&
    !Object.keys(z.object({ advisories: z.record(z.string(), z.unknown()) }).parse(data).advisories).length
  ) {
    throw new Error("The audit failed without returning advisories.");
  }
  return data;
}

export async function auditPair(deps: AppDeps, ctx: ActionContext, pair: LockPair) {
  const composer = pair.root.manager === "composer";
  return withPackageScanner(deps, ctx, composer, async (trivy) => {
    const parent = join(deps.config.dataDir, "tmp");
    await mkdir(parent, { recursive: true });
    const dir = await mkdtemp(join(parent, "lockfiles-"));
    try {
      const [manifest, lock] = filesFor(pair.root);
      const input = join(dir, "input");
      await mkdir(input);
      await chmod(input, 0o755);
      for (const [name, contents] of [
        [manifest, composer ? composerInput(pair.manifest) : pair.manifest],
        [lock, pair.lock],
      ] as const) {
        const path = join(input, name);
        await writeFile(path, contents, { flag: "wx" });
        await chmod(path, 0o444);
      }
      async function invoke(args: string[], audit = false) {
        ctx.signal.throwIfAborted();
        assertScanCapacity(deps);
        const container = `opsifier-audit-${randomUUID()}`;
        const output: Buffer[] = [];
        let bytes = 0;
        const limit = 64 * 1024 * 1024;
        const stdout = new Writable({
          write(chunk, _encoding, done) {
            bytes += chunk.length;
            if (bytes <= limit) output.push(chunk);
            done();
          },
        });
        const command = [
          "run",
          "--rm",
          `--name=${container}`,
          `--label=${HELPER_LABEL}=true`,
          "--user=65534:65534",
          "--cap-drop=ALL",
          "--security-opt=no-new-privileges",
          "--no-healthcheck",
          "--read-only",
          "--tmpfs=/tmp:rw,nosuid,nodev,noexec,size=128m",
          "--pids-limit=128",
          "--memory=768m",
          bindMountOption({ source: input, target: "/input", readOnly: true }),
          "--workdir=/input",
          "--env=HOME=/tmp",
          ...(trivy
            ? [
                "--network=none",
                bindMountOption({ source: trivy.cache, target: "/cache", readOnly: true }),
                "--entrypoint=trivy",
                trivy.image,
              ]
            : [
                `--network=${SCANNER_NETWORK}`,
                "--env=COMPOSER_HOME=/tmp/composer",
                // Composer show creates the vendor directory even without installing packages.
                "--env=COMPOSER_VENDOR_DIR=/tmp/vendor",
                ...["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy"].map(
                  (k) => `--env=${k}`,
                ),
                "--entrypoint=composer",
                COMPOSER_IMAGE,
                "--no-interaction",
                "--no-ansi",
                "--no-plugins",
                "--no-scripts",
                "--no-cache",
              ]),
          ...args,
        ];
        // The tool keeps only the last 40 lines. Inspect every diagnostic without logging repository data.
        let failed = false;
        const result = await runDocker(deps, ctx, command, 180_000, container, stdout, (line) => {
          if (incomplete(line)) failed = true;
        });
        if (failed) throw new Error("The advisory registry or scanner failed. No result was recorded.");
        if (bytes > limit) throw new Error("The audit report is too large.");
        return parseToolReport(result.exitCode, result.tail, Buffer.concat(output).toString("utf8"), audit);
      }
      if (trivy) {
        const data = await invoke([
          "fs",
          "--scanners",
          "vuln",
          "--include-dev-deps",
          "--list-all-pkgs",
          "--format",
          "json",
          "--offline-scan",
          "--skip-db-update",
          "--skip-java-db-update",
          "--cache-dir",
          "/cache",
          "--cache-backend",
          "memory",
          "--no-progress",
          "/input",
        ]);
        return { ...javascriptAudit(pair, data), databaseAt: trivy.updatedAt.toISOString() };
      }
      const report = await invoke(["audit", "--locked", "--format=json", "--abandoned=report"], true);
      const versions = new Map<string, string[]>();
      const first = composerAudit(pair, report, versions);
      const names = new Set(first.findings.map((f) => f.name));
      if (names.size > 100) throw new Error("Too many affected packages to look up safely.");
      for (const name of names) {
        const data = await invoke(["show", "--all", "--format=json", name]);
        versions.set(name, z.object({ versions: z.array(z.string()) }).parse(data).versions);
      }
      return { ...composerAudit(pair, report, versions), databaseAt: new Date(deps.now()).toISOString() };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}
