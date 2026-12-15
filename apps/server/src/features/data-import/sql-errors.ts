/**
 * What to do about an error of a database's own client, for the ones people meet when they bring in a
 * file made elsewhere. The first that matches is the one shown, so the most precise come first.
 */
const HINTS: ReadonlyArray<{ says: RegExp; hint: string; unlessEmptied?: boolean }> = [
  {
    says: /schema "public" already exists/,
    hint: "The file was made with --schema=public, which creates that schema as well. Make it again without that option.",
  },
  {
    says: /already exists|duplicate (?:entry|key)/i,
    hint: "The database already holds this. Import the file again and choose to empty the database first.",
    unlessEmptied: true,
  },
  {
    says: /role "[^"]*" does not exist/,
    hint: "The file gives what it creates to accounts this server does not have. Make it again with --no-owner --no-privileges.",
  },
  {
    says: /(?:CREATE|DROP) DATABASE cannot (?:run|be executed)/,
    hint: "The file creates its own database. Make it again without --create.",
  },
  {
    says: /cannot (?:run|be executed) (?:inside|from) .*transaction/i,
    hint: "An import runs as one transaction, so that a file that fails changes nothing, and this statement cannot be part of one. Take it out of the file and run it afterwards.",
  },
  {
    says: /read-only transaction/,
    hint: "The file connects to another database, and an import stays in the one it was given. Make it again for a single database, without --create.",
  },
  {
    says: /unrecognized configuration parameter|invalid command \\(?:un)?restrict/,
    hint: "The file was made by a newer version than this server runs. Use a newer version of the database, or make the file again with the older tool.",
  },
  {
    says: /extension "[^"]*" is not available|could not open extension control file/,
    hint: "The file uses an extension that this database's image does not have. Choose an image that has it.",
  },
  {
    says: /unknown (?:collation|character set)/i,
    hint: "MySQL 8 and MariaDB do not know each other's newest collations. Use the same server the file comes from, or replace that collation in the file.",
  },
  {
    says: /gone away|max_allowed_packet|lost connection/i,
    hint: "Either one line of the file is larger than the server accepts, which max_allowed_packet sets, or the server ran out of memory.",
  },
];

export function hintForSqlError(line: string, emptied: boolean): string | null {
  const known = HINTS.find(({ says }) => says.test(line));
  return known === undefined || (emptied && known.unlessEmptied === true) ? null : known.hint;
}
