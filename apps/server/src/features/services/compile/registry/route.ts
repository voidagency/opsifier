import { isValidHostname } from "@opsifier/contract";

const NAME_PART = "[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*";
const IMAGE_NAME = `${NAME_PART}(?:/${NAME_PART})*`;
/** A tag, or a digest such as `sha256:…`. */
const REFERENCE = "[A-Za-z0-9_][A-Za-z0-9._:+=-]*";

/**
 * Everything Docker asks a registry, and nothing else. It is a list of what goes through rather than of what
 * doesn't: beside this, Zot tells anybody its version, and has its own search for the panel. A name starts
 * with a letter or a digit, so none of these paths can lead there, whatever is written in it.
 */
export const REGISTRY_PATHS = `^/v2/(?:_catalog|${IMAGE_NAME}/(?:tags/list|(?:manifests|blobs|referrers)/${REFERENCE}|blobs/uploads/[A-Za-z0-9_=-]*))?$`;

/** Where Docker first asks a registry whether it is one, and what any registry answers on. */
export const REGISTRY_ROOT = "/v2/";

/** The rule of a registry's route, on the one host it answers on. */
export const registryRule = (host: string): string =>
  `Host(\`${host}\`) && PathRegexp(\`${REGISTRY_PATHS}\`)`;

const ROUTE_ENDING = "-registry";

/** What a registry's route is called, after the name another service's would have: the proxy's log says it. */
export const registryRouteName = (name: string): string => `${name}${ROUTE_ENDING}`;

/** Whether that log names the route of a registry. Any other service's ends in the number of its domain. */
export const isRegistryRoute = (router: string): boolean =>
  /-\d+-registry$/.test(router.replace(/@[a-z]+$/, ""));

/**
 * Whether a rule is exactly that one. It needs no password of the server's in front: only a registry has it,
 * and a registry asks everyone for an access of its own. Docker sends one identity, so two could never pass.
 */
export function isRegistryRule(rule: string): boolean {
  const host = /^Host\(`([^`]*)`\)/.exec(rule)?.[1];
  return host !== undefined && isValidHostname(host) && rule === registryRule(host);
}
