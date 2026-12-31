import type { Mention } from "../compose/inspect";

/**
 * What a service has out of its project that a copy of it would have too: a database, a place for files, a
 * folder of the server. Told from what the panel gives the service, and never from its image or its volumes.
 *
 * Taking something for a database costs whoever makes the copy a click. Missing one costs the source its data.
 * So what can't be told apart is taken for one.
 */

/** What keeps data or hands out work, as a protocol, an image or a variable is named after it. */
const STORES = [
  "mysql|maria|percona|postgres|pgsql|postgis|supabase|cockroach|timescale|mssql|sqlserver|oracle|db2",
  "mongo|couch|cassandra|scylla|clickhouse|influx|neo4j|dynamo|redis|valkey|memcache",
  "elastic(?!_?apm)|opensearch|solr|meili|typesense|qdrant|weaviate|milvus",
  "rabbit|amqp|activemq|beanstalk|kafka|nats|mqtt",
].join("|");
/** `DB_HOST`, `WPDB_HOST`, `PGHOST`. `PMA_HOST` and `ADMINER_DEFAULT_SERVER` are for the tools that open one. */
const NAMED_AFTER_A_DATABASE = new RegExp(
  `(?:^|[^a-z])(?:[a-z]*db(?![a-z])|db|database|data_?source|sql|rds|pg(?!p)|cache|queue|pma|adminer|${STORES})`,
  "i",
);
/** A name that says where something is, and neither who to be there nor of what kind it is. */
const SAYS_WHERE =
  /host|addr|server|endpoint|ur[il]|dsn|conn|broker|nodes|contact|master|primary|replica|sentinel|(?:^|[^a-z])ip$/i;
const SAYS_WHAT =
  /(?:class|driver|version|timeout|type|charset|path|file|dir|allowed|mail(?:_?addr(?:ess)?)?)$/i;
/** `DB_READ=10.0.0.5`, `REDIS_CLUSTER=10.0.0.5:7000,10.0.0.6:7000`: no name has to say what this is. */
const ADDRESSES_ALONE =
  /^\s*(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?(?:[\s,;]+(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?)*[\s,;]*$/;
/** `S3_ENDPOINT`, `MINIO_URL`, `AWS_STORAGE_BUCKET_NAME`. */
const NAMED_AFTER_A_STORAGE = /(?:^|[^a-z0-9])(?:s3|minio|storage|bucket)(?:[^a-z0-9]|$)/i;

// Every pattern below starts where a word begins and goes on for so long, or can't start twice in one stretch:
// what a service is given can be a single word of a hundred thousand letters.
/** `scheme://user:password@host:port,host:port/...` */
const URLS = /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]{0,40}):\/\/([^\s"'/?#]+)/gi;
const PROTOCOL_OF_A_DATABASE = new RegExp(`^(?:${STORES})`, "i");
const FILE_PROTOCOL = /^(?:file|sqlite\d?)$/i;
const WEB_PROTOCOL = /^https?$/i;
/** Whose own protocol is the web's. Under any other name, a web address is a page about the database. */
const SPOKEN_TO_OVER_THE_WEB =
  /elastic|opensearch|solr|meili|typesense|qdrant|weaviate|milvus|couch|influx|clickhouse|dynamo|neo4j|supabase|(?:(?:db|database|rest)_?ur[il]s?|host(?:name)?s?|server|addr(?:ess)?|ip)$/i;
/** `jdbc:oracle:thin:@10.0.0.5:1521:XE`, `user:password@tcp(10.0.0.5:3306)/app`. */
const HOST_OF_A_DRIVER = /(?:\bjdbc:oracle:[a-z]{1,9}:[^\s@]{0,200}@(?:\/\/)?|@tcp[46]?\()([^\s"'/?)]+)/gi;
/** `host=10.0.0.5`, `Server=tcp:10.0.0.5,1433`, `"host": "10.0.0.5"`, `'host' => '10.0.0.5'`, `-h 10.0.0.5`. */
const HOST_ALONE =
  /(?:(?<![\w.-])(?:host(?:name|addr)?|server|data source|addr(?:ess)?)["']?\s{0,9}(?:=>|[=:])\s{0,9}["']?(?:tcp:)?|(?<!\S)(?:-h|--host(?:name)?|--server)(?:=|\s{0,9}))([^\s;,"'=(){}[\]-][^\s;,"'(){}[\]]*)/gi;
/** What makes a `host` that of a database, this close to it. */
const NEAR = 300;
const SPEAKS_OF_A_DATABASE = new RegExp(
  `(?:^|[^a-z])(?:db(?![a-z])|dbname|database|initial catalog|service_name|sid(?![a-z])|psql|pg_|${STORES})`,
  "i",
);
/** What sends the mail is often written next to the database, and called a host as well. */
const SENDS_MAIL = /^(?:smtp|mail)\d*[.-]/i;
/** `10.0.0.5:3306`, whatever is around it. */
const HOST_AND_PORT =
  /(?<![\w.-])((?:\d{1,3}\.){3}\d{1,3}|(?:[a-z0-9_-]+\.)+[a-z][a-z0-9-]*)[:,]\s?(\d{4,5})(?!\d)/gi;
/** Where databases, caches and queues listen unless they are told otherwise. */
const USUAL_PORTS = [
  1433, 1521, 1883, 3306, 4222, 5432, 5672, 6379, 7687, 8983, 9042, 9092, 9200, 11_211, 26_257, 27_017,
];
/** `DB_HOST: x`, `'db_host' => 'x'`, `define('DB_HOST', 'x')`, `--db-host=x`, then `--db-host x`. */
const SETTINGS = [
  /(?<![\w.$])([a-z_][\w.-]{0,60})["'\]]{0,2}\s{0,9}(?:=>|[=:,])\s{0,9}["']?([^\s"',;(){}[\]]+)/gi,
  /(?<!\S)--?([a-z][\w.-]{0,60})\s{1,9}([^\s"'-][^\s"']*)/gi,
];
/** `ORDERS_HOST` and `ORDERS_PORT`, or `HOST` and `PORT`. */
const PLACE_OF = /_?(?:host(?:name)?|server|addr(?:ess)?|ip|endpoint)$/i;
const PORT_OF = /_?port$/i;

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const IPV6 = /^\[[0-9a-f:.]+\]$/i;
/** Its last part starts with a letter, or it would be a version or a delay. */
const NAME_WITH_A_DOT = /^(?:[a-z0-9_-]+\.)+[a-z][a-z0-9-]*$/i;
/** The service itself, and what Swarm calls the tasks of one next to it. */
const NEARBY = /^(?:127\.|0\.0\.0\.0$|\[::1?\]$|localhost\.|tasks\.[^.]+$)/i;
const NAME_OF_A_FILE = /\.(?:db|sqlite3?)$/i;

/** No name of a project holds a dot, so a host with one is somewhere else. */
const isOutside = (host: string): boolean =>
  (IPV4.test(host) || IPV6.test(host) || NAME_WITH_A_DOT.test(host)) && !NEARBY.test(host);

/** What is left of `user:password@host:port`, `host\instance` or `host/database`, in quotes or not. */
function bareHost(written: string): string {
  const host = written.slice(written.lastIndexOf("@") + 1).replace(/^["']/, "");
  return (/^\[[^\]]*\]/.exec(host)?.[0] ?? /^[^:;/\\?"']*/.exec(host)?.[0] ?? "").replace(/\.$/, "");
}

/** Of `host`, `host:port`, `user:password@host:port/app` or `name:10.0.0.5:6379`, one or several. */
const plainHosts = (value: string): string[] =>
  value
    .split(/[\s,;]+/)
    .flatMap((word) => [bareHost(word), ...word.split(":").filter((part) => IPV4.test(part))]);

/** The hosts in the URLs that `reads` says are those of what is looked for. */
const hostsInUrls = (value: string, reads: (protocol: string) => boolean): string[] =>
  [...value.matchAll(URLS)].flatMap(([, protocol = "", authority = ""]) =>
    reads(protocol) && !FILE_PROTOCOL.test(protocol)
      ? authority
          .slice(authority.lastIndexOf("@") + 1)
          .split(",")
          .map(bareHost)
      : [],
  );

/** Whether a name says that what it holds is where a database is. */
const isPlaceOfADatabase = (key: string, value: string): boolean =>
  NAMED_AFTER_A_DATABASE.test(key) &&
  !SAYS_WHAT.test(key) &&
  (SAYS_WHERE.test(key) || ADDRESSES_ALONE.test(value));

/** The hosts in the value of what is named after the place of a database. */
function hostsByName(key: string, value: string): string[] {
  if (value.includes("://")) {
    return hostsInUrls(value, (protocol) => !WEB_PROTOCOL.test(protocol) || SPOKEN_TO_OVER_THE_WEB.test(key));
  }
  const isHost = PLACE_OF.test(key);
  return plainHosts(value).filter((host) => isHost || !NAME_OF_A_FILE.test(host));
}

/** The hosts that are a database's by the way they are written, whatever they are in. */
function hostsByWriting(text: string, isNamed: boolean, ports: ReadonlySet<number>): string[] {
  const speaks = (at: number) => SPEAKS_OF_A_DATABASE.test(text.slice(Math.max(0, at - NEAR), at + NEAR));
  return [
    ...hostsInUrls(text, (protocol) => PROTOCOL_OF_A_DATABASE.test(protocol)),
    ...[...text.matchAll(HOST_OF_A_DRIVER)].map(([, host = ""]) => bareHost(host)),
    ...[...text.matchAll(HOST_AND_PORT)].flatMap(([, host = "", port]) =>
      ports.has(Number(port)) ? [host] : [],
    ),
    ...[...text.matchAll(HOST_ALONE)].flatMap(({ index, 1: host = "" }) =>
      isOutside(bareHost(host)) && (isNamed || (!SENDS_MAIL.test(host) && speaks(index)))
        ? [bareHost(host)]
        : [],
    ),
  ];
}

const settingsIn = (text: string): Array<{ key: string; value: string }> =>
  SETTINGS.flatMap((pattern) =>
    [...text.matchAll(pattern)].map(([, key = "", value = ""]) => ({ key, value })),
  );

/** Whether a host is given beside a port that says what listens there. */
function isBesideItsPort(
  settings: readonly Mention[],
  ports: ReadonlySet<number>,
): (setting: Mention) => boolean {
  const owners = new Set(
    settings.flatMap(({ key, value }) =>
      key !== null && PORT_OF.test(key) && ports.has(Number(value))
        ? [key.replace(PORT_OF, "").toLowerCase()]
        : [],
    ),
  );
  return ({ key, value }) =>
    key !== null &&
    PLACE_OF.test(key) &&
    owners.has(key.replace(PLACE_OF, "").toLowerCase()) &&
    plainHosts(value).some((host) => isOutside(host) && !SENDS_MAIL.test(host));
}

/** Which of these sends what connects to a database out of the project. */
function findLeadingOut(mentions: readonly Mention[], ports: ReadonlySet<number>): Mention | undefined {
  const isBeside = isBesideItsPort(mentions, ports);
  return mentions.find((mention) => {
    const { key, value } = mention;
    const inside = settingsIn(value);
    const isBesideInside = isBesideItsPort(inside, ports);
    return (
      isBeside(mention) ||
      hostsByWriting(value, key !== null && NAMED_AFTER_A_DATABASE.test(key), ports).some(isOutside) ||
      (key !== null && isPlaceOfADatabase(key, value) && hostsByName(key, value).some(isOutside)) ||
      inside.some(
        (setting) =>
          isBesideInside(setting) ||
          (isPlaceOfADatabase(setting.key, setting.value) &&
            hostsByName(setting.key, setting.value).some(isOutside)),
      )
    );
  });
}

/** A Compose file can hold anything where the name of a variable is expected, a value included. */
const called = (key: string): string => (/^[a-z_][\w.-]*$/i.test(key) ? key : "one of its variables");

/** A text that a service is given, and what to call it. */
export interface GivenText {
  label: string;
  text: string;
}

/**
 * What tells a service of a database that is not in its project: the variable, by its name, its command, or one of
 * the texts it is given. Null when nothing does. `published` are the ports that databases of the project are
 * reached on through the server.
 */
export function outsideDatabase(
  mentions: readonly Mention[],
  texts: readonly GivenText[] = [],
  published: readonly number[] = [],
): string | null {
  const ports = new Set([...USUAL_PORTS, ...published]);
  const told = findLeadingOut(mentions, ports);
  if (told !== undefined) {
    return told.key === null ? "its command" : called(told.key);
  }
  return (
    texts.find(({ text }) => findLeadingOut([{ key: null, value: text }], ports) !== undefined)?.label ?? null
  );
}

/** The variables that say where files are kept out of the project, or in which bucket when none says where. */
export function outsideStorage(mentions: readonly Mention[]): string[] {
  const named = mentions.flatMap(({ key, value }) =>
    key !== null && value !== "" && NAMED_AFTER_A_STORAGE.test(key) ? [{ key, value }] : [],
  );
  const places = named.filter(({ key }) => SAYS_WHERE.test(key));
  const told =
    places.length > 0
      ? places.filter(({ value }) =>
          (value.includes("://") ? hostsInUrls(value, () => true) : plainHosts(value)).some(isOutside),
        )
      : named.filter(({ key }) => /bucket/i.test(key));
  return [...new Set(told.map(({ key }) => called(key)))];
}

/** The server's own, which holds nothing of a project. */
const OF_THE_SYSTEM =
  /^\/(?:(?:bin|boot|dev|etc|lib|lib64|proc|run|sbin|sys|usr|var\/run|var\/log|var\/lib\/docker)(?:\/.*)?)?$/;
const OF_A_DATABASE = new RegExp(`(?:^|[/._-])(?:${STORES}|pgdata)`, "i");
/** What opens a database, or measures it, is named after it too. */
const FOR_A_DATABASE = /admin|backup|client|commander|express|exporter|insight|(?:^|[_-])ui(?:$|[_-])/i;

/** Whether an image is that of a database, as told by its own name: `registry.example.com/shop/redis:8`. */
export function isImageOfADatabase(image: string): boolean {
  const name = image.slice(image.lastIndexOf("/") + 1).split(/[:@]/)[0] ?? "";
  return OF_A_DATABASE.test(name) && !FOR_A_DATABASE.test(name);
}

/** Whether a service that is given this path of the server works in data there, and so would its copy. */
export const holdsData = (path: string): boolean =>
  OF_A_DATABASE.test(path) || !(path.endsWith(".sock") || OF_THE_SYSTEM.test(path.replace(/(?<=.)\/+$/, "")));

/** The variables that hold one of these addresses, by their names. One in full can't be a coincidence. */
export const namingAddresses = (mentions: readonly Mention[], addresses: ReadonlySet<string>): string[] => [
  ...new Set(
    mentions.flatMap(({ key, value }) =>
      key !== null &&
      value
        .toLowerCase()
        .replaceAll("\\.", ".")
        .split(/[^a-z0-9.-]+/)
        .some((word) => addresses.has(word))
        ? [called(key)]
        : [],
    ),
  ),
];
