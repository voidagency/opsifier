import { SaxesParser } from "saxes";
import { z } from "zod";
import type { AppDeps } from "../../core/context";
import { emitEvent } from "../notifications/service";
import { getSetting, putSetting } from "../system/repo";
import { auditBranch, sources } from "./service";
import { readLimited } from "./source";

const paths = ["", "contrib/", "psa/"] as const;
type Feed = (typeof paths)[number];
const key = "dependency-watch.drupal.v1";
const checkpoint = z.object({
  checked: z.number(),
  seen: z.record(z.string(), z.array(z.string())),
  pending: z.array(z.string()),
  /** Since when a feed can't be read. */
  unreadSince: z.number().optional(),
});
const HOUR = 3600000;
/** A site that is away for an hour or two is read later, and nobody has to hear of it. */
const UNREAD_AFTER = 12 * HOUR;

/** Do not interpret HTML, fetch links, or accept DTDs from a feed. */
export function advisories(feed: Feed, xml: string) {
  const parser = new SaxesParser();
  const items: { id: string; packages: Set<string> }[] = [];
  const stack: string[] = [];
  let id = "",
    description = "";
  function append(text: string) {
    if (stack.length !== 4 || stack[2] !== "item") return;
    if (stack[3] === "guid") id += text;
    if (stack[3] === "description") description += text;
  }
  const invalid = () => {
    throw new Error("Invalid advisory feed.");
  };
  parser.on("doctype", invalid);
  parser.on("text", append);
  parser.on("cdata", append);
  parser.on("opentag", ({ name }) => {
    stack.push(name);
    if (stack.length > 32 || stack[0] !== "rss") invalid();
  });
  parser.on("closetag", () => {
    if (stack.join("/") === "rss/channel/item") {
      if (!id.trim() || id.length > 512 || items.length >= 500) invalid();
      const packages = new Set<string>();
      if (feed === "") packages.add("drupal/core");
      else
        for (const match of description.matchAll(/\/project\/([a-z0-9_]+)(?![a-z0-9_-])/gi)) {
          const name = match[1]?.toLowerCase();
          if (name) packages.add(name === "drupal" ? "drupal/core" : `drupal/${name}`);
        }
      // General announcements and unrecognised module links justify a full Drupal recheck.
      if (feed === "psa/" || !packages.size) packages.add("*");
      items.push({ id: id.trim(), packages });
      id = description = "";
    }
    stack.pop();
  });
  parser.write(xml).close();
  if (!items.length) invalid();
  return items;
}

export async function pollDrupal(
  deps: AppDeps,
  watched: Set<string>,
  signal: AbortSignal,
  request: typeof fetch = fetch,
) {
  if (deps.tools.kind === "fake" && request === fetch) return;
  const now = deps.now();
  const saved = checkpoint.safeParse(getSetting(deps.db, key));
  if (saved.success && now - saved.data.checked < HOUR) return;
  const branches = sources(deps).filter(
    (s) =>
      watched.has(s.projectName) &&
      Date.parse(s.spec.expiresAt) > now &&
      s.inventory.some((p) => p.manager === "composer" && p.name.startsWith("drupal/")),
  );
  if (!branches.length) return;
  const seen = saved.data?.seen ?? {};
  const pending = new Set(saved.data?.pending.filter((id) => branches.some((s) => s.id === id)));
  const changed = new Set<string>();
  const unread: string[] = [];
  for (const feed of paths) {
    try {
      const response = await request(`https://classic.drupal.org/security/${feed}rss.xml`, {
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      });
      const items = advisories(
        feed,
        new TextDecoder("utf-8", { fatal: true }).decode(await readLimited(response, 4 * 1024 * 1024)),
      );
      const previous = seen[feed];
      for (const item of items)
        if (previous && !previous.includes(item.id)) for (const pkg of item.packages) changed.add(pkg);
      seen[feed] = [...new Set([...items.map((i) => i.id), ...(previous ?? [])])].slice(0, 1000);
    } catch {
      signal.throwIfAborted();
      unread.push(`/security/${feed}rss.xml`);
    }
  }
  const unreadSince = unread.length === 0 ? undefined : (saved.data?.unreadSince ?? now);
  if (unreadSince !== undefined && now - unreadSince >= UNREAD_AFTER)
    emitEvent(deps, {
      id: `drupal-feeds:${unreadSince}`,
      name: "depsCheckFailed",
      title: "Drupal's security advisories can't be read",
      body: `Since ${new Date(unreadSince).toISOString()}: ${unread.join(", ")}. The panel tries again every hour.`,
    });
  for (const row of branches)
    if (changed.has("*") || row.inventory.some((p) => changed.has(p.name))) pending.add(row.id);
  const persist = () =>
    putSetting(
      deps.db,
      key,
      { checked: now, seen, pending: [...pending], unreadSince },
      new Date(deps.now()),
    );
  signal.throwIfAborted();
  persist();
  // A restart or a failed audit leaves the affected branch due on the next pass.
  for (const row of branches) {
    if (!pending.has(row.id)) continue;
    signal.throwIfAborted();
    const job = deps.actions.enqueue({
      type: "dependencies.audit",
      projectName: row.projectName,
      title: `Check Drupal advisories on ${row.spec.repository}@${row.spec.branch}`,
      run: async (ctx) => {
        await auditBranch(deps, row.projectName, row.id, ctx);
      },
    });
    await new Promise<void>((resolve) => {
      const dispose = deps.actions.onFinished((action) => {
        if (action.id !== job.id) return;
        if (action.status === "succeeded") pending.delete(row.id);
        finish();
      });
      function finish() {
        dispose();
        signal.removeEventListener("abort", finish);
        resolve();
      }
      signal.addEventListener("abort", finish, { once: true });
    });
    signal.throwIfAborted();
    persist();
  }
}
