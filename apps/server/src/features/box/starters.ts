import { type BoxPreset, MAX_SCRIPTS, PRESET_PRIMARY_URL, usesEnvPlaceholders } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import type { DbHandle } from "../../core/db";
import { externalUrl, listDomainRows } from "../service-tabs/domains/service";
import { storedScript } from "../service-tabs/scripts/stored";
import { envNames, openEnv, sealEnv } from "../services/env-store";
import type { ServiceTarget } from "../services/service";
import type { AppServiceSpec } from "../services/spec";

/** Writes variables after the ones a text already holds, none of whose lines are touched. */
export function withVariables(text: string, added: Readonly<Record<string, string>>): string {
  const lines = Object.entries(added).map(([name, value]) => `${name}=${value}\n`);
  if (lines.length === 0) {
    return text;
  }
  return `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}${lines.join("")}`;
}

/**
 * The address of a box's primary domain, as a variable holds it. Where placeholders are filled in it is
 * one of them, so that the variable follows the domain, and a copy of the box gets its own address.
 */
export function primaryAddress(db: DbHandle, target: ServiceTarget, placeholders: boolean): string | null {
  const primary = listDomainRows(db, target).find((row) => row.isPrimary);
  return primary === undefined
    ? null
    : externalUrl({ ...primary, host: placeholders ? "$(PRIMARY_DOMAIN)" : primary.host }).replace(/\/$/, "");
}

export interface StartedBox {
  spec: AppServiceSpec;
  /** How many of each were added. */
  scripts: number;
  variables: number;
}

/**
 * Gives a box a preset's scripts and variables, never in the place of anyone's: one whose name is
 * already taken, by a variable of the project too, stays as it was. A variable that needs the box's
 * address is left out of a box that has none.
 */
export function withStarters(
  deps: Pick<AppDeps, "secrets">,
  spec: AppServiceSpec,
  preset: Pick<BoxPreset, "starterScripts" | "starterEnv">,
  { projectEnv, address }: { projectEnv: string; address: string | null },
): StartedBox {
  const named = new Set(spec.scripts.map(({ name }) => name.toLowerCase()));
  const scripts = preset.starterScripts
    .filter(({ name }) => !named.has(name.toLowerCase()))
    .slice(0, Math.max(0, MAX_SCRIPTS - spec.scripts.length))
    .map((script) => storedScript.parse(script));

  const env = openEnv(deps, spec.sealedEnv);
  const known = new Set([...envNames(projectEnv), ...envNames(env)]);
  const variables = Object.entries(preset.starterEnv).flatMap(([name, value]) => {
    const needsAddress = value.includes(PRESET_PRIMARY_URL);
    return known.has(name) || (needsAddress && address === null)
      ? []
      : [[name, value.replaceAll(PRESET_PRIMARY_URL, () => address ?? "")] as const];
  });
  const added = withVariables("", Object.fromEntries(variables));

  return {
    spec: {
      ...spec,
      scripts: [...spec.scripts, ...scripts],
      sealedEnv: sealEnv(deps, withVariables(env, Object.fromEntries(variables))),
      envInterpolation: spec.envInterpolation || usesEnvPlaceholders(added),
    },
    scripts: scripts.length,
    variables: variables.length,
  };
}
