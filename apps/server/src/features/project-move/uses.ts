import type { AppDeps } from "../../core/context";
import type { Mention } from "../compose/inspect";
import { hostsIn, mentionsOf, NAMES_A_HOST } from "../projects/isolation";
import { networkNames } from "../services/compile/names";
import { listServiceRecords, type ServiceRecord } from "../services/repo";
import { indexActiveActions, readLiveState, summarize } from "../services/status";
import { targetOf } from "./files";
import type { AskedUses, Uses, UsingService } from "./wire";

/**
 * `scheme://user:password@host`, then `host:port`, then `host = "name"` however a language or a driver spells
 * it, as in `mysql:host=db;dbname=app` or `Server=db;Port=3306`. Each is only tried where a word begins: a file
 * can be one word of a megabyte.
 */
const HOSTS_IN_A_TEXT = [
  /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/(?:[^\s/?#@"']*@)?([a-z0-9][a-z0-9._-]*)/gi,
  /(?:^|[\s,;=|"'`(])([a-z0-9][a-z0-9._-]*):\d{1,5}(?![\w.])/gim,
  /(?:host(?:name)?|server|addr(?:ess)?|data source)["']?\s*(?:=>|[:=])\s*["']?([a-z0-9][a-z0-9._-]*)/gi,
];
const WORDS = /[a-z0-9][a-z0-9._-]*/gi;

const fileMentions = ({ spec }: ServiceRecord): string[] =>
  spec.mounts.flatMap((mount) => (mount.type === "file" ? [mount.content] : []));

/**
 * Which of these services one is told to connect to, in its variables, its command or the files it is given.
 * A name in full can't be a coincidence, wherever it is; a short one only counts where a host is expected.
 */
export function usesIn(
  mentions: readonly Mention[],
  files: readonly string[],
  project: string,
  services: AskedUses["services"],
): Set<string> {
  const byName = new Map(
    services.flatMap(({ name, names }) => names.map((known) => [known.toLowerCase(), name] as const)),
  );
  const byFullName = new Map(
    services.flatMap(({ name }) => networkNames(project, name).map((known) => [known, name] as const)),
  );
  const namedIn = (text: string) => [
    ...HOSTS_IN_A_TEXT.flatMap((pattern) =>
      [...text.matchAll(pattern)].map((match) => byName.get((match[1] ?? "").toLowerCase())),
    ),
    ...(text.match(WORDS) ?? []).map((word) => byFullName.get(word.toLowerCase())),
  ];
  /** A variable that is called after a host can hold several. */
  const listedIn = ({ key, value }: Mention) =>
    key !== null && NAMES_A_HOST.test(key)
      ? value.split(/[\s,;]+/).map((host) => byName.get(host.toLowerCase()))
      : [];
  const found = [
    ...mentions.flatMap((mention) => [
      ...hostsIn(mention).map((host) => byName.get(host)),
      ...listedIn(mention),
      ...namedIn(mention.value),
    ]),
    ...files.flatMap(namedIn),
  ];
  return new Set(found.filter((name) => name !== undefined));
}

/** What one service calls, among those it is asked about: by name, or by taking a database's own settings. */
export async function usesOf(
  deps: Pick<AppDeps, "db" | "config" | "secrets">,
  record: ServiceRecord,
  { project, services }: AskedUses,
): Promise<{ uses: Set<string>; refersTo: string[] }> {
  const asked = new Set(services.map(({ name }) => name));
  const refersTo = Object.values(record.spec.references.databases)
    .map(({ service }) => service)
    .filter((service) => asked.has(service));
  const mentions = await mentionsOf(deps, targetOf({ project, service: record.name }), record);
  const uses = usesIn(mentions, fileMentions(record), project, services);
  for (const service of refersTo) {
    uses.add(service);
  }
  uses.delete(record.name);
  return { uses, refersTo };
}

/** What each service of a project on this server calls, among those it is asked about. Changes nothing. */
export async function findUses(deps: AppDeps, { project, services }: AskedUses): Promise<Uses> {
  const live = await readLiveState(deps);
  const active = indexActiveActions(deps);
  const found: UsingService[] = [];
  for (const record of listServiceRecords(deps.db, project)) {
    const { id, name, spec } = record;
    if (id === null) {
      continue;
    }
    const { uses, refersTo } = await usesOf(deps, record, { project, services });
    const { status } = summarize(deps, record, live, active);
    found.push({
      id,
      name,
      kind:
        spec.compose !== null
          ? "compose"
          : spec.box !== null
            ? "box"
            : spec.database !== null
              ? "database"
              : "app",
      running: status === "running",
      up: status !== "stopped" && status !== "undeployed",
      uses: [...uses].sort(),
      refersTo: [...new Set(refersTo)].sort(),
    });
  }
  return { services: found };
}
