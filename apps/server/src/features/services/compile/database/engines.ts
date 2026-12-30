import { type DatabaseEngine, databaseEngineInfo } from "@opsifier/contract";

export interface EngineEnvInput {
  databaseName: string | null;
  user: string;
  password: string;
  rootPassword: string | null;
}

export interface EngineRuntime {
  /** Its variables, in the order the container receives them. */
  env(input: EngineEnvInput): string[];
  /** The panel sets these: an entry in the Environment field must never replace them. */
  managedEnv: readonly string[];
  /** Null when the image's own start command is what we want. */
  startCommand: string | null;
  /** Readiness, run inside the container. Through a shell only where it reads the container's variables. */
  health(input: { user: string; databaseName: string | null }): string[];
  /** How many files it may have open, for an engine that doesn't see to that by itself. */
  openFiles?: number;
}

const requireDatabase = (name: string | null): string => {
  if (name === null) {
    throw new Error("This engine needs a database name.");
  }
  return name;
};

const requireRoot = (password: string | null): string => {
  if (password === null) {
    throw new Error("This engine needs a root password.");
  }
  return password;
};

function mysqlFamily(prefix: "MYSQL" | "MARIADB", health: string[]): EngineRuntime {
  return {
    env: ({ rootPassword, databaseName, user, password }) => [
      `${prefix}_ROOT_PASSWORD=${requireRoot(rootPassword)}`,
      `${prefix}_DATABASE=${requireDatabase(databaseName)}`,
      `${prefix}_USER=${user}`,
      `${prefix}_PASSWORD=${password}`,
    ],
    managedEnv: [
      `${prefix}_ROOT_PASSWORD`,
      `${prefix}_DATABASE`,
      `${prefix}_USER`,
      `${prefix}_PASSWORD`,
      "MYSQL_ROOT_HOST",
    ],
    startCommand: null,
    health: () => health,
  };
}

/**
 * MySQL only remembers in memory which accounts have signed in with the password plugin it has by default.
 * After each start, the first time has to come over a connection it takes for safe, and many clients offer
 * none on a private network: they stay out until somebody else has signed in with their account. So the
 * check does. What that says is left alone, since a password changed by hand or TLS turned off is no ill
 * health: only the second question counts.
 */
const MYSQL_HEALTH = [
  'MYSQL_PWD="$MYSQL_PASSWORD" mysqladmin ping --host=127.0.0.1 --user="$MYSQL_USER" --silent >/dev/null 2>&1',
  "mysqladmin ping --host=127.0.0.1 --silent",
].join("; ");

/**
 * MongoDB keeps a file open for each collection and each index it used lately, and what it does when it can't
 * open one more is stop, in the middle of its work. Docker gives a container 1,024 of them: a copy of a few
 * hundred collections is enough. This is the number its own documentation asks for.
 */
const MONGO_OPEN_FILES = 64_000;

const POSTGRES_PORT = databaseEngineInfo.postgres.port;
const MONGO_PORT = databaseEngineInfo.mongo.port;

/** What each engine needs at runtime. Only the compilers and engine scripts look at this table. */
export const engineRuntime: Record<DatabaseEngine, EngineRuntime> = {
  postgres: {
    env: ({ password, user, databaseName }) => [
      `POSTGRES_PASSWORD=${password}`,
      `POSTGRES_USER=${user}`,
      `POSTGRES_DB=${requireDatabase(databaseName)}`,
      `PGDATA=${databaseEngineInfo.postgres.dataPath}`,
    ],
    managedEnv: ["POSTGRES_PASSWORD", "POSTGRES_USER", "POSTGRES_DB", "PGDATA", "POSTGRES_INITDB_ARGS"],
    startCommand: null,
    health: ({ user, databaseName }) => [
      "CMD",
      "pg_isready",
      "-q",
      "-h",
      "127.0.0.1",
      "-p",
      String(POSTGRES_PORT),
      "-U",
      user,
      "-d",
      requireDatabase(databaseName),
    ],
  },
  mysql: mysqlFamily("MYSQL", ["CMD-SHELL", MYSQL_HEALTH]),
  mariadb: mysqlFamily("MARIADB", ["CMD", "mariadb-admin", "ping", "--host=127.0.0.1", "--silent"]),
  mongo: {
    env: ({ user, password }) => [
      `MONGO_INITDB_ROOT_USERNAME=${user}`,
      `MONGO_INITDB_ROOT_PASSWORD=${password}`,
    ],
    managedEnv: ["MONGO_INITDB_ROOT_USERNAME", "MONGO_INITDB_ROOT_PASSWORD"],
    startCommand: null,
    health: () => [
      "CMD",
      "mongosh",
      "--quiet",
      "--norc",
      "--eval",
      "db.adminCommand('ping').ok",
      `mongodb://127.0.0.1:${MONGO_PORT}/test`,
    ],
    openFiles: MONGO_OPEN_FILES,
  },
  redis: {
    env: ({ password }) => [`REDIS_PASSWORD=${password}`],
    managedEnv: ["REDIS_PASSWORD"],
    // The password stays out of the shell's text: it is read from the environment when the server starts.
    startCommand: 'exec redis-server --requirepass "$REDIS_PASSWORD" --appendonly yes',
    health: () => [
      "CMD-SHELL",
      'REDISCLI_AUTH="$REDIS_PASSWORD" redis-cli --no-auth-warning ping | grep -q PONG',
    ],
  },
};

const MYSQL_ENGINES: readonly DatabaseEngine[] = ["mysql", "mariadb"];

export const supportsConfigFile = (engine: DatabaseEngine): boolean => MYSQL_ENGINES.includes(engine);

/** Where MySQL and MariaDB pick up the operator's own settings. */
export const MYSQL_CONFIG_PATH = "/etc/mysql/conf.d/opsifier.cnf";

/**
 * By default MySQL measures itself, which takes some 230 MB of memory in each server, and writes every
 * change a second time to binary logs that it keeps for thirty days. MariaDB does neither.
 */
const LEAN_MYSQL = `# Set by the panel, to use less memory and disk. The lines after these have the last word.
[mysqld]
performance_schema=OFF
skip-log-bin
`;

/**
 * The file mounted there, or null when there is nothing to say. The operator's lines come last in the same
 * file, since MySQL keeps the last value it reads and doesn't promise in which order it reads several files.
 */
export function configFileContent({
  engine,
  lean,
  configFile,
}: {
  engine: DatabaseEngine;
  lean: boolean;
  configFile: string;
}): string | null {
  const own = supportsConfigFile(engine) && configFile.trim() !== "" ? configFile : null;
  if (!lean || !databaseEngineInfo[engine].canBeLean) {
    return own;
  }
  return own === null ? LEAN_MYSQL : `${LEAN_MYSQL}\n${own}`;
}
