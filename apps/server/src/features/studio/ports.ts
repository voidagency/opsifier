import { parseEnvText } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { type Mention, stackFiles } from "../compose/inspect";
import { currentContent } from "../compose/service";
import { PLACE_OF, PORT_OF } from "../project-duplicate/outside";
import { mentionsOf } from "../projects/isolation";
import { findProject } from "../projects/repo";
import { mainDomain } from "../service-tabs/domains/repo";
import { listDomainRows } from "../service-tabs/domains/service";
import { projectAliases, qualifiedName } from "../services/compile/names";
import { openEnv } from "../services/env-store";
import { listServiceRecords, type ServiceRecord } from "../services/repo";

/** What one service of a project is told of the others, and so of where they answer. */
interface Told {
  service: string;
  mentions: Mention[];
  files: string[];
}

/** What each service of a project on this server is told: its variables, its command, its Compose file and its files. */
export const toldIn = (
  deps: Pick<AppDeps, "db" | "config" | "secrets">,
  projectName: string,
): Promise<Told[]> =>
  Promise.all(
    listServiceRecords(deps.db, projectName).map(async (record) => {
      const { compose } = record.spec;
      const target = { projectName, serviceName: record.name };
      const mentions = await mentionsOf(deps, target, record);
      const stack = compose === null ? null : await currentContent(deps, target, compose);
      const filled = (text: string) => text.replaceAll("$(PROJECT_NAME)", projectName);
      return {
        service: record.name,
        mentions: mentions.map(({ key, value }) => ({ key, value: filled(value) })),
        files: [
          ...record.spec.mounts.flatMap((mount) => (mount.type === "file" ? [filled(mount.content)] : [])),
          ...(stack === null ? [] : stackFiles(stack)),
        ],
      };
    }),
  );

/** `FRONT_HOST=front` beside `FRONT_PORT=3000`. `PORT` alone is where the service that has it listens. */
function portsBeside(mentions: readonly Mention[], names: ReadonlySet<string>): number[] {
  const called = (what: RegExp, key: string | null) =>
    key === null || !what.test(key) ? "" : key.replace(what, "").toLowerCase();
  const hosts = new Set(
    mentions.flatMap(({ key, value }) =>
      names.has(value.trim().toLowerCase()) ? [called(PLACE_OF, key)] : [],
    ),
  );
  hosts.delete("");
  return mentions.flatMap(({ key, value }) => (hosts.has(called(PORT_OF, key)) ? [Number(value)] : []));
}

/**
 * The ports the rest of a project asks for one of its services at, the surest first: where its addresses go, the one
 * its variable `PORT` names, and those the others are told after one of its names (`toldIn`). Its addresses are not
 * the whole of it: behind a web server of the project, a front often has none. What is asked for in another way than
 * over HTTP is left out.
 */
export function portsAskedFor(
  deps: Pick<AppDeps, "db" | "secrets">,
  record: ServiceRecord,
  told: readonly Told[],
): number[] {
  const { projectName, name, spec } = record;
  const domains = listDomainRows(deps.db, { projectName, serviceName: name });
  const main = mainDomain(domains);
  const names = [qualifiedName(projectName, name), ...projectAliases(projectName, name, spec.copyOf)];
  // `http://user:password@front:3000`, `http://front`, or `front:3000`.
  const named = new RegExp(
    `(?:(?<![a-z0-9+.-])([a-z][a-z0-9+.-]{0,20})://(?:[^\\s/?#@"']{0,200}@)?|(?<![\\w.-]))(?:${names.join("|")})(?::(\\d{1,5})(?!\\d)|(?![\\w.:-]))`,
    "gi",
  );
  const shared = openEnv(deps, findProject(deps.db, projectName)?.sealedEnv ?? "");
  // A service's own variables come after those of its project, and the last one holds.
  const own = parseEnvText(`${shared}\n${openEnv(deps, spec.sealedEnv)}`).findLast(
    ({ key }) => key === "PORT",
  );
  const whole: number[] = [];
  const bare: number[] = [];
  for (const { mentions, files } of told.filter(({ service }) => service !== name)) {
    for (const text of [...mentions.map(({ value }) => value), ...files]) {
      for (const [, scheme, port] of text.matchAll(named)) {
        if (scheme === undefined) {
          bare.push(Number(port));
        } else if (/^(?:http|ws)$/i.test(scheme)) {
          whole.push(Number(port ?? 80));
        }
      }
    }
    bare.push(...portsBeside(mentions, new Set(names.map((one) => one.toLowerCase()))));
  }
  const ports = [
    ...(main === undefined ? [] : [main.port]),
    ...domains.map(({ port }) => port),
    ...(own === undefined ? [] : [Number(own.value)]),
    ...whole,
    ...bare,
  ];
  return [...new Set(ports)].filter((port) => Number.isInteger(port) && port > 0 && port < 65_536);
}
