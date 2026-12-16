import { isPackageName } from "@opsifier/contract";
import { z } from "zod";
import { jsonIn } from "./text";

export const PACKAGE_JSON = "package.json";
const MAX_CONSTRAINT = 100;

export interface Wanted {
  constraint: string;
  development: boolean;
}

const requirements = z.record(z.string(), z.string()).optional().catch(undefined);
const packageJson = z.object({
  packageManager: z.string().optional().catch(undefined),
  dependencies: requirements,
  devDependencies: requirements,
  optionalDependencies: requirements,
});

/** What a `package.json` asks for by name. A package in two lists is there for production. */
export function readPackageJson(raw: string): Map<string, Wanted> {
  const wanted = new Map<string, Wanted>();
  const parsed = packageJson.safeParse(jsonIn(raw));
  if (parsed.success) {
    for (const [list, development] of [
      [parsed.data.devDependencies, true],
      [parsed.data.optionalDependencies, false],
      [parsed.data.dependencies, false],
    ] as const) {
      for (const [name, constraint] of Object.entries(list ?? {})) {
        if (isPackageName("npm", name)) {
          wanted.set(name, { constraint: constraint.slice(0, MAX_CONSTRAINT), development });
        }
      }
    }
  }
  return wanted;
}

/** The manager a `package.json` names for itself, such as `pnpm` out of `pnpm@12.18.0`. */
export function namedManager(raw: string): string | null {
  const parsed = packageJson.safeParse(jsonIn(raw));
  return parsed.success ? (/^([a-z]+)@/.exec(parsed.data.packageManager ?? "")?.[1] ?? null) : null;
}
