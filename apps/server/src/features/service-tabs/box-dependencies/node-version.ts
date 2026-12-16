import { boxModule, type DependencyNodeMismatch, pinnedRelease } from "@opsifier/contract";
import { z } from "zod";
import { PACKAGE_JSON } from "./manifest";
import { allows } from "./ranges";
import { type ProjectShell, textOf } from "./shell";
import { clip, jsonIn } from "./text";

const MAX_RANGE = 100;

const engines = z.object({ engines: z.object({ node: z.string() }) });

const lineOf = (version: string): string | undefined => version.split(".")[0];

/** The Node.js a box can have that suits a project, of the same line as the one it has when there is one. */
function suitable(wanted: string, current: string): string | null {
  const versions = boxModule("node")
    .versions.flatMap(({ pin }) => pinnedRelease(pin) ?? [])
    .filter((version) => allows(wanted, version) === true);
  return versions.find((version) => lineOf(version) === lineOf(current)) ?? versions[0] ?? null;
}

/** The Node.js a project asks for when it is not the box's. Null when it suits it, or asks for none. */
export async function nodeMismatch(shell: ProjectShell): Promise<DependencyNodeMismatch | null> {
  const manifest = engines.safeParse(jsonIn(await textOf(shell, PACKAGE_JSON)));
  const wanted = manifest.success ? clip(manifest.data.engines.node, MAX_RANGE) : null;
  if (wanted === null) {
    return null;
  }
  const { stdout } = await shell.ask(["node", "--version"]);
  const current = /^v(\d+\.\d+\.\d+)/.exec(stdout.toString("utf8"))?.[1];
  return current !== undefined && allows(wanted, current) === false
    ? { wanted, current, available: suitable(wanted, current) }
    : null;
}

/** The same in words, with what to do about it. */
export function adviceOn({ wanted, current, available }: DependencyNodeMismatch): string {
  const remedy =
    available === null
      ? "This panel has no version that suits it."
      : lineOf(available) === lineOf(current)
        ? `Deploy the box again to get ${available}.`
        : `Choose Node.js ${lineOf(available)} in the box's modules and deploy it again.`;
  return `This project asks for Node.js ${wanted}, and this box has ${current}. ${remedy}`;
}
