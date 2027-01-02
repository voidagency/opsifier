import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AppDeps } from "../../core/context";
import { FakeDriver } from "../../core/docker/fake";
import type { MailboxRecord } from "./limits";

/** With `OPSIFIER_DRIVER=fake` nothing runs, so nothing takes mail either: a mailbox is given a little of it. */

const PANEL_IMAGE = "opsifier:simulated";
const filled = new WeakMap<AppDeps, Set<string>>();

const driverOf = ({ config, docker }: Pick<AppDeps, "config" | "docker">): FakeDriver | null =>
  docker instanceof FakeDriver && config.environment !== "test" ? docker : null;

/** What stands for the image of the panel. Null on a real server. */
export function simulatedPanelImage(deps: Pick<AppDeps, "config" | "docker">): string | null {
  const docker = driverOf(deps);
  if (docker === null) {
    return null;
  }
  docker.addLocalImage(PANEL_IMAGE);
  return PANEL_IMAGE;
}

const MESSAGES = [
  {
    ago: 26 * 60_000,
    from: "shop@example.com",
    to: ["claire@example.com"],
    content: [
      "From: The shop <shop@example.com>",
      "To: Claire Martin <claire@example.com>",
      "Subject: Choose a new password",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Hello Claire,",
      "",
      "Somebody asked for a new password for your account. Choose one here:",
      "https://shop.example.com/password/4f1c9e",
      "",
      "If it was not you, there is nothing to do.",
      "",
    ],
  },
  {
    ago: 4 * 60_000,
    from: "shop@example.com",
    to: ["orders@example.com", "stock@example.com"],
    content: [
      "From: The shop <shop@example.com>",
      "To: Orders <orders@example.com>",
      "Subject: =?utf-8?Q?New_order_1042_=E2=80=93_=E2=82=AC_86.00?=",
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="part"',
      "",
      "--part",
      "Content-Type: text/html; charset=utf-8",
      "",
      '<h1 style="font-family:sans-serif">New order</h1><p>Order <b>1042</b> from Claire Martin: two lamps.</p>',
      '<p><a href="https://shop.example.com/orders/1042">See the order</a></p>',
      "--part",
      'Content-Type: text/csv; name="order-1042.csv"',
      'Content-Disposition: attachment; filename="order-1042.csv"',
      "",
      "item,quantity,price",
      "lamp,2,43.00",
      "--part--",
      "",
    ],
  },
];

export async function simulateMail(deps: AppDeps, record: MailboxRecord, folder: string): Promise<void> {
  if (driverOf(deps) === null || record.id == null || record.deployed === null) {
    return;
  }
  const done = filled.get(deps) ?? new Set();
  filled.set(deps, done);
  if (done.has(record.id)) {
    return;
  }
  done.add(record.id);
  await mkdir(folder, { recursive: true });
  for (const [index, { ago, from, to, content }] of MESSAGES.entries()) {
    const id = `${deps.now() - ago}-0000000${index}`;
    await writeFile(join(folder, `${id}.json`), JSON.stringify({ from, to, port: 587, hello: "shop" }));
    await writeFile(join(folder, `${id}.eml`), content.join("\r\n"));
  }
}
