/** Source-side only. Never import this module in the control plane. */
export type Cell = string | number | null;
export type Snapshot = Record<string, Record<string, Cell>[]>;
type Transform = { key: string } | { reference: string } | { constant: Cell } | { alias: "email" | "label" };
export type Policy = Record<string, Record<string, Transform> | "exclude">;
export type Dataset = Record<string, { columns: string[]; rows: Record<string, unknown>[] }>;
function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Unsupported data or incomplete policy.");
}
function names(actual: string[], expected: string[]) {
  check(actual.length === expected.length && new Set(actual).size === actual.length);
  for (const name of actual)
    check(
      /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(name) &&
        !Object.hasOwn(Object.prototype, name) &&
        expected.includes(name),
    );
}

/** No pass-through transform. Keys are re-numbered consistently before any rows can leave. */
export function sanitize(data: Dataset, policy: Policy, exclusions: string[]): Snapshot {
  names(Object.keys(data), Object.keys(policy));
  for (const table of exclusions) check(policy[table] === "exclude");
  const ids = new Map<string, Map<string, number>>();
  const result: Snapshot = Object.create(null);
  let total = 0;
  for (const [table, { columns, rows }] of Object.entries(data)) {
    const rules = policy[table];
    check(rules);
    if (rules === "exclude") continue;
    names(columns, Object.keys(rules));
    total += rows.length;
    check(total <= 100000);
    for (const row of rows) names(Object.keys(row), columns);
    for (const [field, t] of Object.entries(rules)) {
      if (!("key" in t)) continue;
      check(!ids.has(t.key));
      const lookup = new Map<string, number>();
      for (const row of rows) {
        const raw = row[field];
        check((typeof raw === "string" && raw.length > 0) || Number.isSafeInteger(raw));
        check(!lookup.has(String(raw)));
        lookup.set(String(raw), lookup.size + 1);
      }
      ids.set(t.key, lookup);
    }
  }
  for (const [table, { rows }] of Object.entries(data)) {
    const rules = policy[table];
    check(rules);
    if (rules === "exclude") continue;
    result[table] = rows.map((row, i) => {
      const out: Record<string, Cell> = Object.create(null);
      for (const [field, t] of Object.entries(rules)) {
        if ("constant" in t) out[field] = t.constant;
        else if ("alias" in t)
          out[field] = t.alias === "email" ? "member-" + (i + 1) + "@example.invalid" : "Sample " + (i + 1);
        else {
          const raw = row[field];
          if ("reference" in t && raw === null) {
            out[field] = null;
            continue;
          }
          check(typeof raw === "string" || Number.isSafeInteger(raw));
          const value = ids.get("key" in t ? t.key : t.reference)?.get(String(raw));
          check(value !== undefined);
          out[field] = value;
        }
      }
      return out;
    });
  }
  check(Object.keys(result).length > 0);
  return result;
}

/** Supply a dedicated read-only connection to the application database. */
export interface DatabaseReader {
  rows(sql: string): Promise<Record<string, unknown>[]>;
}
export async function mysqlSnapshot(db: DatabaseReader, policy: Policy, exclusions: string[]) {
  await db.rows("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
  await db.rows("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY");
  try {
    const tables = await db.rows(
      "SELECT TABLE_NAME AS name, ENGINE AS engine FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()",
    );
    const list = tables.map((t) => String(t.name));
    names(list, Object.keys(policy));
    const data: Dataset = Object.create(null);
    let left = 100000;
    for (const t of tables) {
      const table = String(t.name);
      const rule = policy[table];
      check(rule);
      if (rule === "exclude") {
        data[table] = { columns: [], rows: [] };
        continue;
      }
      check(t.engine === "InnoDB");
      const quoted = String.fromCharCode(96) + table + String.fromCharCode(96);
      const columns = (await db.rows("SHOW COLUMNS FROM " + quoted)).map((c) => String(c.Field));
      names(columns, Object.keys(rule));
      // Select only keys that need remapping. Do not read the text being replaced.
      const projection = columns.map((c) => {
        const transform = rule[c];
        check(transform);
        const name = String.fromCharCode(96) + c + String.fromCharCode(96);
        return "key" in transform || "reference" in transform ? name : "NULL AS " + name;
      });
      const rows = await db.rows(
        "SELECT " + projection.join(",") + " FROM " + quoted + " LIMIT " + (left + 1),
      );
      left -= rows.length;
      check(left >= 0);
      data[table] = { columns, rows };
    }
    return sanitize(data, policy, exclusions);
  } finally {
    await db.rows("ROLLBACK");
  }
}
