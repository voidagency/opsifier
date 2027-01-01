import type { Mention } from "../../compose/inspect";
import type { ServiceRecord } from "../../services/repo";

/** A variable called after a database, or after how to reach one. */
const NAMES_A_DATABASE =
  /(?:DB|DATABASE)S?(?:_?NAME)?(?:_|$)|CONN(?:ECTION)?_?STR|DATA_?SOURCE|(?:^|_)(?:SCHEMA|DSN|MYSQL|PG|POSTGRES(?:QL)?|MONGO)(?:_|$)/i;
/** One that says who connects, where, or how: a server's own database is often called as its account is. */
const NAMES_A_CONNECTION =
  /_(?:USER(?:NAME)?|LOGIN|OWNER|PASS(?:WORD|WD)?|PWD|HOST(?:NAME)?|SERVER|SERVICE|PORT|SOCKET|DRIVER|CONNECTION|TYPE|KIND|VENDOR|DIALECT|CLIENT|ENGINE|ADAPTER|ROLE|CHARSET|ENCODING|COLLATION|TIMEZONE|VERSION|PREFIX|SSL\w*)$/i;
/** A command or a file that speaks of databases. The words of any other are its own, such as a folder's. */
const SPEAKS_OF_ONE = /\b(?:db|database|mysql|mariadb|postgres|pg_|psql|mongo)/i;

/** An address: its scheme, then whose account on which server, then what of that server. */
const ADDRESS = /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*):\/\/[^\s/?#"'`]*([^\s"'`<>]*)/gi;
/** The schemes that lead to a database, whatever driver they name: `postgresql+asyncpg`, `mongodb+srv`. */
const LEADS_TO_ONE = /sql|maria|postg|pg|mongo|ecto|db/i;

/** These say which engine it is. One of them is also what Postgres calls a database of its own. */
const ENGINES = new Set(["mysql", "mariadb", "postgres", "postgresql", "mongo", "mongodb"]);
const SEPARATORS = /[^A-Za-z0-9_$-]+/;

interface Text {
  text: string;
  /** Any of its words may be a database's name. Otherwise only what a database's address leads to is. */
  whole: boolean;
}

const spoken = (text: string): Text => ({ text, whole: SPEAKS_OF_ONE.test(text) });

/**
 * The words that may be the name of a database the service uses: what the address of a database leads to,
 * wherever it is written, and what is said by a variable, a command or a file that is about databases.
 * Where a site is, or a cache, says nothing of them.
 */
export function databaseWords(
  mentions: readonly Mention[],
  { spec }: Pick<ServiceRecord, "spec">,
): Set<string> {
  const texts = [
    ...mentions.map(({ key, value }) =>
      key === null
        ? spoken(value)
        : { text: value, whole: NAMES_A_DATABASE.test(key) && !NAMES_A_CONNECTION.test(key) },
    ),
    ...spec.mounts.flatMap((mount) => (mount.type === "file" ? [spoken(mount.content)] : [])),
  ];
  const words = texts.flatMap(({ text, whole }) => {
    const led: string[] = [];
    const rest = text.replace(ADDRESS, (_address, scheme: string, path: string) => {
      led.push(...(LEADS_TO_ONE.test(scheme) ? path.split(SEPARATORS) : []));
      return " ";
    });
    const said = whole ? rest.split(SEPARATORS).filter((word) => !ENGINES.has(word.toLowerCase())) : [];
    return [...led, ...said];
  });
  return new Set(words.filter(Boolean));
}
