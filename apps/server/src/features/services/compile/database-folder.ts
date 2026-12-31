import type { MountSpec } from "@opsifier/contract";
import type { SwarmServiceSpec } from "../../../core/docker";
import type { AppServiceSpec } from "../spec";

/** Where the images of database servers keep their files. */
const DATABASE_FOLDERS = [
  "/bitnami/cassandra",
  "/bitnami/mariadb",
  "/bitnami/mongodb",
  "/bitnami/mysql",
  "/bitnami/postgresql",
  "/bitnami/redis",
  "/bitnami/valkey",
  "/cockroach/cockroach-data",
  "/data/db",
  "/home/postgres/pgdata",
  "/meili_data",
  "/opt/couchdb/data",
  "/opt/oracle/oradata",
  "/prometheus",
  "/qdrant/storage",
  "/usr/share/elasticsearch/data",
  "/usr/share/opensearch/data",
  "/var/lib/arangodb3",
  "/var/lib/cassandra",
  "/var/lib/clickhouse",
  "/var/lib/influxdb",
  "/var/lib/influxdb2",
  "/var/lib/mysql",
  "/var/lib/postgresql",
  "/var/lib/rabbitmq",
  "/var/lib/scylla",
  "/var/opt/mssql",
  "/var/solr",
];

/** Those that keep them in a folder any image may use for anything, so only their name tells. */
const DATABASES_IN_DATA = new Set([
  "dragonfly",
  "keydb",
  "neo4j",
  "redis",
  "redis-stack",
  "redis-stack-server",
  "rethinkdb",
  "valkey",
]);

/** The last word of an image, without its registry, its owner, its tag nor its digest. */
const nameOf = (image: string): string =>
  (image.split("@", 1)[0]?.split("/").at(-1) ?? "").split(":", 1)[0] ?? "";

const isWithin = (path: string, folder: string): boolean => path === folder || path.startsWith(`${folder}/`);

const outlivesATask = ({ type }: MountSpec): boolean => type !== "file";

/** The one of these folders where a database server keeps its files. `images` are the names its image goes by. */
function databaseAmong(kept: readonly string[], images: readonly string[]): string | null {
  const known = kept.find((path) => DATABASE_FOLDERS.some((folder) => isWithin(path, folder)));
  if (known !== undefined) {
    return known;
  }
  const inData = images.some((image) => DATABASES_IN_DATA.has(nameOf(image)));
  return (inData ? kept.find((path) => isWithin(path, "/data")) : undefined) ?? null;
}

/** What its settings call the image of an app. Nothing for one that is built here. */
export const imageNamesOf = ({ source }: Pick<AppServiceSpec, "source">): string[] =>
  source?.type === "image" ? [source.image] : [];

/**
 * Where an app keeps the files of a database server, when it is one. Two servers that open the same files damage
 * them, or undo what the other one writes: such an app is never replaced by one that starts beside it, whatever its
 * settings ask. Told from where its volumes are, since an image can have any name, then from the name of its image
 * for the servers whose folder says nothing.
 */
export const databaseFolder = (spec: Pick<AppServiceSpec, "source" | "mounts">): string | null =>
  databaseAmong(
    spec.mounts.filter(outlivesATask).map(({ mountPath }) => mountPath),
    imageNamesOf(spec),
  );

/** The content of a `file` mount, which the panel writes under the service's own folder. */
const WRITTEN_HERE = /\/projects\/[^/]+\/[^/]+\/files\/\d+\.txt$/;

/** With the task that runs stopped before another starts. */
export const stoppingFirst = (swarm: SwarmServiceSpec): SwarmServiceSpec => ({
  ...swarm,
  UpdateConfig: { ...swarm.UpdateConfig, Order: "stop-first" },
});

/**
 * The same rule for what Docker is given again: what runs, or a version from before. It was compiled when it was
 * deployed, maybe by a panel that let two such servers run side by side, and goes by what it mounts, not by what
 * was saved since. `images` are the names of its image, which may only be known there by its id.
 */
export function neverTwoAtOnce(swarm: SwarmServiceSpec, images: readonly string[] = []): SwarmServiceSpec {
  const { Image, Mounts = [] } = swarm.TaskTemplate.ContainerSpec;
  const kept = Mounts.filter(({ Source }) => !WRITTEN_HERE.test(Source ?? "")).map(({ Target }) => Target);
  return databaseAmong(kept, [Image, ...images]) === null ? swarm : stoppingFirst(swarm);
}
