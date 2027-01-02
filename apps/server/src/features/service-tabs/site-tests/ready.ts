import {
  DEFAULT_PLAYWRIGHT_VERSION,
  type ReadyCheck,
  readyCheckName,
  type StartReadyRunRequest,
  type TestNote,
} from "@opsifier/contract";
import type { ActionContext } from "../../../core/actions";
import type { AppDeps } from "../../../core/context";
import { Redactor } from "../../../core/tools/redact";
import type { ServiceRecord } from "../../services/repo";
import type { ServiceTarget } from "../../services/service";
import { runTestContainer, type TestFolder, type TestScript } from "./container";
import { endedWith, lastWords } from "./docker";
import { ensureTestImage, newestTestImage } from "./image";
import { SETTLE_MS } from "./pages";
import { type Outcome, readReadyOutcome } from "./results";
import { simulateReady } from "./simulated";
import { gateCookies, isShownElsewhere, routeToSite, type Site, sitePassword } from "./site";

const MINUTE_MS = 60_000;
/** What a check gives itself, short of what the panel gives it: it ends with what it has seen. */
const BUDGET_MS = 8 * MINUTE_MS;
const TIMEOUT_MS = 10 * MINUTE_MS;

const SCRIPT_OF: Record<ReadyCheck, TestScript> = {
  "first-visit": "first-visit.mjs",
  "sign-in": "sign-in.mjs",
  "content-policy": "content-policy.mjs",
};

/** What a check's own program is told of it, each with a value: it has no word for what nobody said. */
function askedOf(request: StartReadyRunRequest, paths: readonly string[]): Record<string, unknown> {
  switch (request.kind) {
    case "first-visit":
      return {
        paths,
        devices: ["desktop", "phone"],
        accept: request.accept ?? null,
        refuse: request.refuse ?? null,
        allow: request.allow ?? [],
      };
    case "sign-in":
      return {
        path: request.path,
        page: request.page,
        user: request.user,
        password: request.password,
        secret: request.secret ?? null,
        shows: request.shows ?? null,
        refusal: request.refusal ?? null,
        fields: request.fields ?? null,
      };
    case "content-policy":
      return {
        paths,
        devices: ["desktop", "phone"],
        policy: request.policy ?? null,
        enforce: request.enforce ?? false,
        accept: !(request.keepUnaccepted ?? false),
        acceptButton: request.accept ?? null,
      };
  }
}

/** Hides what it takes to sign in, wherever a site or a browser would repeat it. */
function redactorOf(request: StartReadyRunRequest, { projectName, serviceName }: ServiceTarget): Redactor {
  const redactor = new Redactor([projectName, serviceName]);
  if (request.kind === "sign-in") {
    redactor.addSecret(request.password);
    if (request.secret !== undefined) {
      redactor.addSecret(request.secret);
    }
  }
  return redactor;
}

/**
 * Looks at one thing that many sites have to get right, in a browser of its own, as a visitor would. It presses the
 * buttons that the check is about and nothing else, and what would be counted as a visit is stopped before it leaves.
 */
export async function runReadyCheck(
  deps: AppDeps,
  ctx: ActionContext,
  target: ServiceTarget,
  record: ServiceRecord,
  { site, request, paths }: { site: Site; request: StartReadyRunRequest; paths: readonly string[] },
  folder: TestFolder,
): Promise<{ outcome: Outcome; playwright: string; startedAt: number }> {
  const playwright = newestTestImage(await deps.docker.listImages())?.version ?? DEFAULT_PLAYWRIGHT_VERSION;
  const image = await ensureTestImage(deps, ctx, playwright);
  const route = await routeToSite(deps, target, site);
  const password = sitePassword(deps, record);
  const notes: TestNote[] = password === "unknown" ? [{ code: "password-unknown", detail: null }] : [];
  const redactor = redactorOf(request, target);

  const startedAt = deps.now();
  ctx.phase("tests-ready");
  ctx.log(`${readyCheckName(request.kind, "en")}: looking at ${site.origin} in a real browser.`);
  const result = await runTestContainer(deps, ctx, folder, {
    image,
    script: SCRIPT_OF[request.kind],
    input: {
      origin: site.origin,
      address: route.proxy,
      certificateElsewhere: isShownElsewhere(deps, site),
      ownHosts: site.hosts,
      cookies: gateCookies(deps, site),
      credentials: password === "unknown" ? null : password,
      settleMs: request.justDeployed ? SETTLE_MS : 0,
      awaited: [],
      budgetMs: BUDGET_MS,
      ...askedOf(request, paths),
    },
    network: route.network,
    readOnly: true,
    timeoutMs: TIMEOUT_MS,
    redact: redactor,
  });
  if (deps.tools.kind === "fake" && result.exitCode === 0) {
    await simulateReady(folder.output, request, paths, record.deployed?.image ?? null);
  }
  const { outcome, problem } = await readReadyOutcome(
    folder.output,
    request.kind,
    notes,
    result.exitCode,
    (text) => redactor.apply(text),
  );
  if (outcome === null) {
    throw new Error(
      problem === null
        ? `The browser stopped before it could look at the site (${endedWith(result.exitCode)}). ${lastWords(result.tail)}`.trim()
        : `The browser could not look at the site. ${problem}`,
    );
  }
  return { outcome, playwright, startedAt };
}
