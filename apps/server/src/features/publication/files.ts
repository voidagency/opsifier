import { isDeepStrictEqual } from "node:util";
import type { ScenarioRun } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { runInWorkspace } from "../box/workspace-run";
import { sourceOf } from "../dependency-watch/service";
import { filesFor } from "../dependency-watch/source";
import { hash } from "../scenarios/engine";
import { requireLink } from "../service-tabs/box-repository/settings";
import { repositoryKey } from "../service-tabs/source/identity";
export function validateManifest(before: string, after: string, names: Set<string>) {
  const a = JSON.parse(before),
    b = JSON.parse(after);
  for (const key of ["require", "require-dev", "dependencies", "devDependencies", "optionalDependencies"]) {
    for (const name of names) {
      if (
        typeof a[key]?.[name] === "string" &&
        typeof b[key]?.[name] === "string" &&
        /^[~^]?v?\d+\.\d+\.\d+$/.test(b[key][name])
      )
        b[key][name] = a[key][name];
    }
  }
  if (!isDeepStrictEqual(a, b)) throw Error();
}
/** Capture only tracked regular files. Bind the proposed bytes before tests and compare again after them. */
export async function capture(d: AppDeps, r: ScenarioRun) {
  const t = { projectName: r.project, serviceName: r.input.service };
  const link = requireLink(d, t),
    u = r.input.update;
  const { provider, repository } = sourceOf(d, r.project, r.input.branchId).spec;
  const host = provider === "github" ? "github.com" : "bitbucket.org";
  if (!u || link.folder !== "." || repositoryKey(link.url) !== host + "/" + repository.toLowerCase())
    throw Error();
  const read = async (...command: string[]) => {
    const out = await runInWorkspace(
      d,
      t,
      { command },
      { timeoutMs: 15000, maxOutputBytes: 8 * 1024 * 1024 },
    );
    if (out.exitCode !== 0 || out.truncated) throw Error();
    return new TextDecoder("utf-8", { fatal: true }).decode(out.stdout);
  };
  if ((await read("git", "rev-parse", "HEAD")).trim() !== r.commit) throw Error();
  const files = new Map<string, string>();
  const dir = u.folder === "." ? "" : u.folder + "/";
  const names = filesFor({ directory: u.folder, manager: u.manager }).map((f) => dir + f);
  const changes = (await read("git", "diff", "--no-ext-diff", "--name-only", "-z", "HEAD", "--"))
    .split("\0")
    .filter(Boolean);
  if (!changes.length || changes.some((p) => !names.includes(p))) throw Error();
  for (const path of names) {
    if (!(await read("git", "ls-tree", "HEAD", "--", path)).startsWith("100644 blob ")) throw Error();
    const content = await read(
      "sh",
      "-ec",
      'test -f "$1" && test ! -L "$1" && test "$(realpath "$1")" = "$(pwd -P)/$1" && cat "./$1"',
      "sh",
      path,
    );
    if (
      !content ||
      /(:\/\/[^/\s"]+@|_authToken|github_pat_|gh[pousr]_|BEGIN .*PRIVATE KEY|[?&](token|signature|key)=)/i.test(
        content,
      )
    )
      throw Error();
    if (path === names[0])
      validateManifest(
        await read("git", "show", "HEAD:" + path),
        content,
        new Set(u.packages.map((p) => p.name)),
      );
    files.set(path, content);
  }
  return { files, digest: hash(JSON.stringify([...files])) };
}
