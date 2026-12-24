import { describe, expect, it } from "vitest";
import { usesIn } from "./uses";

const SERVICES = [
  { name: "db", names: ["shop_db", "shop-db", "db"] },
  { name: "cache", names: ["shop_cache", "shop-cache", "cache", "press_cache"] },
  { name: "api", names: ["shop_api", "shop-api", "api"] },
];
const inFile = (content: string) => [...usesIn([], [content], "shop", SERVICES)].sort();
const inVariable = (key: string, value: string) => [...usesIn([{ key, value }], [], "shop", SERVICES)].sort();

describe("what a service is told to connect to", () => {
  it.each([
    ["DATABASE_URL", "postgres://app:p%40ss@shop_db:5432/app", ["db"]],
    ["DATABASE_URL", "mysql://root:x@db/app", ["db"]],
    ["REDIS", "cache:6379", ["cache"]],
    ["DB_HOST", "shop-db", ["db"]],
    ["DB_HOST", "db", ["db"]],
    // Any name in full is one, whatever the variable is called.
    ["SOMETHING", "shop_api", ["api"]],
    ["CACHE_URL", "redis://press_cache:6379", ["cache"]],
    // However a driver spells it.
    ["DB_DSN", "mysql:host=shop_db;dbname=app", ["db"]],
    ["DB_DSN", "pgsql:host=db;port=5432;dbname=app", ["db"]],
    ["DATABASE", "Server=db;Port=3306;Database=app", ["db"]],
    ["DATABASE", "app:x@tcp(shop-db:3306)/app", ["db"]],
    ["SETTINGS", '{"db":{"host":"db","user":"app"}}', ["db"]],
    ["REDIS_HOSTS", "cache, db", ["cache", "db"]],
    // A short one can be anything else.
    ["DB_NAME", "db", []],
    ["TITLE", "Our api and its cache", []],
    ["OTHER", "postgres://app@shop_db2:5432/app", []],
    ["OTHER", "https://db.example.com", []],
    ["DATABASE", "Server=db.example.com;Database=db", []],
    ["HOSTS", "db.example.com,api.example.com", []],
  ])("reads %s=%s", (key, value, expected) => {
    expect(inVariable(key, value)).toEqual(expected);
  });

  it.each([
    [`$databases['default']['default'] = ['host' => 'db', 'port' => 3306];`, ["db"]],
    [`"hostname": "cache"`, ["cache"]],
    ["upstream api { server shop_api:3000; }", ["api"]],
    ["proxy_pass http://api:3000/;", ["api"]],
    ["host: db\nport: 5432", ["db"]],
    ["# talks to shop-db", ["db"]],
    ["the db of the api", []],
    ["db.example.com:5432", []],
    ["ratio 10:30", []],
  ])("reads a file that says %s", (content, expected) => {
    expect(inFile(content)).toEqual(expected);
  });

  it("takes no longer for a file that is made to be slow to read", () => {
    const size = 700_000;
    const began = performance.now();
    const parts = [
      "x",
      "a.",
      "host ",
      "host",
      "a://",
      "a:",
      "host\n\n",
      "host = ",
      "server",
      "addr ",
      "data source",
    ];
    for (const part of parts) {
      inFile(part.repeat(Math.ceil(size / part.length)));
      inVariable("HOST", part.repeat(Math.ceil(size / part.length)));
    }
    inFile(`host${" ".repeat(size)}`);
    inFile(`a://${"b@".repeat(size / 2)}`);
    expect(performance.now() - began).toBeLessThan(10_000);
  });
});
