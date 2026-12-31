import { DEFAULT_PLAYWRIGHT_VERSION, type TestNote } from "@opsifier/contract";
import type { ActionContext } from "../../../core/actions";
import type { AppDeps } from "../../../core/context";
import type { ServiceRecord } from "../../services/repo";
import type { ServiceTarget } from "../../services/service";
import { runTestContainer, type TestFolder } from "./container";
import { endedWith, lastWords } from "./docker";
import { ensureTestImage, newestTestImage } from "./image";
import { type Outcome, readPagesOutcome } from "./results";
import { simulatePages } from "./simulated";
import { gateCookies, isShownElsewhere, routeToSite, type Site, sitePassword } from "./site";

const MINUTE_MS = 60_000;
/** What the check gives itself, short of what the panel gives it: it ends with what it has seen. */
const BUDGET_MS = 8 * MINUTE_MS;
const TIMEOUT_MS = 10 * MINUTE_MS;
/** How long a site that was just deployed gets to answer, before its pages are judged. */
export const SETTLE_MS = 45_000;

export interface PagesCheck {
  site: Site;
  paths: readonly string[];
  /** How long the first of these pages gets to answer, for a site that was just deployed. */
  settleMs: number;
  /** Other addresses that share that time, whole or as paths of the site: its pages count on what is there. */
  awaited?: readonly string[];
}

/**
 * Opens pages of a site in a browser, on a computer's screen and on a phone's, and reports what is
 * wrong with them. It opens them as a visitor does, and presses nothing.
 */
export async function checkPages(
  deps: AppDeps,
  ctx: ActionContext,
  target: ServiceTarget,
  record: ServiceRecord,
  { site, paths, settleMs, awaited = [] }: PagesCheck,
  folder: TestFolder,
): Promise<{ outcome: Outcome; playwright: string; startedAt: number }> {
  const playwright = newestTestImage(await deps.docker.listImages())?.version ?? DEFAULT_PLAYWRIGHT_VERSION;
  const image = await ensureTestImage(deps, ctx, playwright);
  const route = await routeToSite(deps, target, site);
  const password = sitePassword(deps, record);
  const notes: TestNote[] = password === "unknown" ? [{ code: "password-unknown", detail: null }] : [];

  const startedAt = deps.now();
  ctx.phase("tests-pages");
  ctx.log(
    `Opening ${paths.length} ${paths.length === 1 ? "page" : "pages"} of ${site.origin}, on a computer's screen and on a phone's.`,
  );
  const result = await runTestContainer(deps, ctx, folder, {
    image,
    script: "pages.mjs",
    input: {
      origin: site.origin,
      address: route.proxy,
      certificateElsewhere: isShownElsewhere(deps, site),
      ownHosts: site.hosts,
      paths,
      devices: ["desktop", "phone"],
      cookies: gateCookies(deps, site),
      credentials: password === "unknown" ? null : password,
      settleMs,
      awaited,
      budgetMs: BUDGET_MS,
    },
    network: route.network,
    readOnly: true,
    timeoutMs: TIMEOUT_MS,
  });
  if (deps.tools.kind === "fake" && result.exitCode === 0) {
    await simulatePages(folder.output, site, paths, record.deployed?.image ?? null);
  }
  const { outcome, problem } = await readPagesOutcome(folder.output, notes, result.exitCode);
  if (outcome === null) {
    throw new Error(
      problem === null
        ? `The browser stopped before it could open a page (${endedWith(result.exitCode)}). ${lastWords(result.tail)}`.trim()
        : `The browser could not open a page. ${problem}`,
    );
  }
  return { outcome, playwright, startedAt };
}
