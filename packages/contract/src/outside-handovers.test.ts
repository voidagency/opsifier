import { describe, expect, it } from "vitest";
import {
  describeOutsideHandover,
  holdsSecret,
  type OutsideHandover,
  type OutsideHandoverStanding,
  outsideHandoverPage,
  type SaveOutsideHandoverRequest,
  saveOutsideHandoverRequest,
  standingOfSigns,
  writeOutsideHandover,
} from "./outside-handovers";

const GIVEN: SaveOutsideHandoverRequest = {
  version: "prod-1.3.19",
  brings: "A banner that asks before any cookie.",
  reference: "TICKET-12",
  steps: [
    { text: "Note the image that runs now." },
    { text: "Deploy the new one.", commands: "docker compose pull\ndocker compose up -d" },
  ],
  checks: [{ gesture: "Open the site for the first time", expected: "The banner | no cookie" }],
  back: "Put the image noted first back.",
  proofs: [{ text: "Nine runs out of nine", url: "https://reports.example/12" }],
  signs: [{ kind: "page", path: "/", contains: ["Manage cookies"] }],
};
const refusalsOf = (change: Partial<SaveOutsideHandoverRequest>): string[] => {
  const read = saveOutsideHandoverRequest.safeParse({ ...GIVEN, ...change });
  return read.success ? [] : read.error.issues.map(({ path, message }) => `${path.join(".")}: ${message}`);
};

describe("a version handed over", () => {
  it("is never without steps, a check and a way back", () => {
    expect(refusalsOf({})).toEqual([]);
    expect(refusalsOf({ steps: [] })).toEqual(["steps: Say how to install it"]);
    expect(refusalsOf({ checks: [] })).toEqual(["checks: Say what to look at afterwards"]);
    expect(refusalsOf({ back: "  " })).toEqual(["back: Required"]);
  });

  it("is told by what a visitor sees, each thing once", () => {
    expect(refusalsOf({ signs: [{ kind: "certificate" }] })).toEqual([
      "signs.0: This says nothing of a version",
    ]);
    const closed = { kind: "closed" as const, path: "/old" };
    expect(refusalsOf({ signs: [closed, closed] })).toEqual(["signs.1: This is expected twice"]);
    expect(refusalsOf({ signs: [] })).toEqual([]);
  });

  it("takes no secret along, and lets one be read from elsewhere", () => {
    const made = (...parts: string[]) => parts.join("");
    for (const text of [
      made("-----BEGIN OPENSSH ", "PRIVATE KEY-----"),
      made("git clone https://somebody:", "hunter2hunter2@git.example/site.git"),
      made("DB_PASSWORD=", "hunter2hunter2"),
      made("api_key: ", "'0123456789abcdef'"),
      made("export KEY=AKIA", "ABCDEFGHIJKLMNOP"),
      made("gh", "p_0123456789abcdefghij"),
    ]) {
      expect([text, holdsSecret(text)]).toEqual([text, true]);
    }
    for (const text of [
      "DB_PASSWORD=$DB_PASSWORD docker compose up",
      "password: <the one in your vault>",
      "Change the password of the console.",
      "Open https://shop.example/login?token=",
      "ssh deploy@shop.example",
      "The token: see your vault",
    ]) {
      expect([text, holdsSecret(text)]).toEqual([text, false]);
    }
    expect(refusalsOf({ back: made("mysql --password=", "hunter2hunter2") })).toEqual([
      "back: This looks like it holds a secret, and the document leaves this panel",
    ]);
  });

  it("takes no password given to the client of a database, however short, and lets it ask for one", () => {
    const made = (...parts: string[]) => parts.join("");
    for (const text of [
      made("mysqldump -u root -p", "MotDePasse shop > shop.sql"),
      made("mysql -uroot -p'", "a b' shop"),
      made('/usr/bin/mysqladmin "-p', 'hunter2" status'),
      made("docker compose exec db mariadb-dump -h db \\\n  -p", "hunter2 shop"),
      made("mariadb -P3306 -p", "1234 shop"),
      made("mysqldump --password=", "abc shop"),
      made("MYSQL_PWD=", "abc mysql shop"),
      made("PGPASSWORD=", "abc pg_dump -p 5432 shop"),
      made("psql 'host=db user=shop password=", "abc'"),
      made('psql "postgresql://shop:', 'abc@db/shop"'),
    ]) {
      expect([text, holdsSecret(text)]).toEqual([text, true]);
    }
    for (const text of [
      "mysqldump -u root -p shop > shop.sql",
      "mysql -u root -p",
      "mysql -u root -p\\\n  shop",
      'mysqldump -u root -p"$DB_PASSWORD" shop',
      'sh -c "mysqldump -p\\$MYSQL_ROOT_PASSWORD shop"',
      "mysqldump -p`cat /run/secrets/db` shop",
      "mysql -p<the one in your vault> shop",
      "mysqldump --password shop",
      "mysqldump --password= shop",
      "mysqldump --password=$DB_PASSWORD --port=3306 shop",
      "mysql -h db -P3306 -p shop",
      "mysqldump -p shop | ssh -p2222 backup.example 'cat > shop.sql'",
      "pg_dump -h db -p5432 -U shop -W shop",
      "psql --password --port=5432 shop",
      'PGPASSWORD="$PGPASSWORD" pg_dump -p 5432 shop',
      "createdb --password-file=/run/secrets/db shop",
      "docker run -d -p8080:80 mysql:8",
      "docker run -d --name mysql -p3306:3306 -p127.0.0.1:33060:33060 mysql:8",
      "ssh deploy@mysql-server -p2222",
      "mkdir -p/var/www/shop",
    ]) {
      expect([text, holdsSecret(text)]).toEqual([text, false]);
    }
  });

  it("reads a long text in a moment", () => {
    const started = Date.now();
    for (const text of [
      "mysql ".repeat(700),
      `mysql ${"-p ".repeat(1300)}`,
      `mysql ${"\\\n".repeat(1900)}`,
    ]) {
      expect(holdsSecret(text)).toBe(false);
    }
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("is there when every sign is, and unknown when one could not be seen", () => {
    const states = (...all: Array<"held" | "broken" | "unmeasured">) =>
      standingOfSigns(all.map((state) => ({ state })));
    expect(states("held", "held")).toBe("installed");
    expect(states("held", "broken")).toBe("missing");
    expect(states("unmeasured", "broken")).toBe("missing");
    expect(states("held", "unmeasured")).toBe("unknown");
    expect(states()).toBe("unknown");
  });

  it("reads as a document, which nothing that is typed in it breaks", () => {
    const given = saveOutsideHandoverRequest.parse({
      ...GIVEN,
      steps: [...GIVEN.steps, { text: "Two\nlines", commands: "echo '```'" }],
    });
    const text = writeOutsideHandover({ name: "Shop", host: "shop.example" }, given, "fr");
    expect(text).toMatchInlineSnapshot(`
      "# Shop : installer prod-1.3.19

      Site : https://shop.example  
      Référence : TICKET-12

      ## Ce que cette version apporte

      A banner that asks before any cookie.

      ## Dans cet ordre

      1. Note the image that runs now.
      2. Deploy the new one.

         \`\`\`sh
         docker compose pull
         docker compose up -d
         \`\`\`
      3. Two
         lines

         \`\`\`\`sh
         echo '\`\`\`'
         \`\`\`\`

      ## Contrôle

      | Geste | Attendu |
      |---|---|
      | Open the site for the first time | The banner \\| no cookie |

      ## Retour arrière

      Put the image noted first back.

      ## Ce qui a été essayé

      - Nine runs out of nine (<https://reports.example/12>)
      "
    `);
    expect(writeOutsideHandover({ name: "Shop", host: "shop.example" }, given, "en")).toContain(
      "## Going back",
    );
  });

  it("reads as a page as well, where nothing that was typed is taken for markup", () => {
    const given = saveOutsideHandoverRequest.parse({
      ...GIVEN,
      brings: "One <script>alert(1)</script>\n\nTwo & three",
      proofs: [{ text: "Runs", url: 'https://reports.example/?a="><b>&c' }],
    });
    const page = outsideHandoverPage({ name: "Shop <b>", host: "shop.example" }, given, "en");
    expect(page).toContain("<title>Shop &lt;b&gt;: installing prod-1.3.19</title>");
    expect(page).toContain("<p>One &lt;script&gt;alert(1)&lt;/script&gt;</p>\n<p>Two &amp; three</p>");
    expect(page).toContain('href="https://reports.example/?a=&quot;&gt;&lt;b&gt;&amp;c"');
    expect(page).not.toMatch(/<script|<b>|src=/);
  });

  it("says how it stands", () => {
    const at = "2027-01-02T00:00:00.000Z";
    const said = (
      standing: OutsideHandoverStanding | null,
      changes: { running?: string; signs?: OutsideHandover["signs"]; handedAt?: null } = {},
    ) =>
      describeOutsideHandover(
        {
          version: "1.2",
          handedAt: at,
          signs: [{ kind: "closed", path: "/old" }],
          seen: standing === null ? null : { at, standing, running: changes.running ?? null, findings: [] },
          ...changes,
        },
        "en",
      );
    expect([
      said(null, { handedAt: null }),
      said(null),
      said("installed"),
      said("passed"),
      said("missing"),
      said("missing", { running: "1.1" }),
      said("unknown"),
      said("unknown", { signs: [] }),
    ]).toEqual([
      "1.2 was not handed over yet.",
      "1.2 was handed over. The site was not looked at since.",
      "1.2 is online.",
      "A version handed over later took the place of 1.2.",
      "1.2 is not online.",
      "1.2 is not online: 1.1 is.",
      "Nobody can tell whether 1.2 is online.",
      "Nothing says what tells 1.2 from the version before.",
    ]);
  });
});
