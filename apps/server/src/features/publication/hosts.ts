import {
  gitBranch,
  type PanelProfile,
  type PublicationGrant,
  type PullRecord,
  versionJump,
} from "@opsifier/contract";
import { z } from "zod";
import { readLimited } from "../dependency-watch/source";

const deny = (): never => {
  throw new Error("Publication was refused. Check the grant, branch and provider status.");
};
export function permits(
  grant: PublicationGrant,
  source: string,
  branch: string,
  base: string,
  protectedBranch: boolean,
  now: number,
) {
  return (
    grant.sourceId === source &&
    Date.parse(grant.expiresAt) > now &&
    !protectedBranch &&
    gitBranch.safeParse(branch).success &&
    !["main", "master", "prod", "preprod", "develop", base.toLowerCase()].includes(branch.toLowerCase()) &&
    grant.prefixes.some((prefix) => branch.startsWith(prefix.slice(0, -1)))
  );
}
export function inWindow(profile: PanelProfile, at: Date) {
  const hhmm = at.toISOString().slice(11, 16),
    day = at.getUTCDay() || 7;
  const match = (v: PanelProfile["windows"][number]) =>
    v.days.includes(day) && v.start <= hhmm && v.end > hhmm;
  return !profile.blackouts.some(match) && (!profile.windows.length || profile.windows.some(match));
}
export function eligible(
  profile: PanelProfile,
  evidence: {
    tests: boolean;
    checks: boolean;
    ci: boolean;
    approved: boolean;
    security: boolean;
    changes: { from: string; to: string }[];
  },
) {
  if (
    !evidence.tests ||
    !evidence.checks ||
    !evidence.ci ||
    profile.merge === "never" ||
    !evidence.security ||
    !evidence.changes.length
  )
    return false;
  if (["paused", "no_production", "on_site"].includes(profile.autonomy)) return false;
  if (profile.autonomy !== "production" && !evidence.approved) return false;
  if (profile.merge === "approval") return evidence.approved;
  return evidence.changes.every((c) => ["patch", "minor"].includes(versionJump(c.from, c.to) ?? ""));
}
type Provider = PullRecord["provider"];
export function transport(
  provider: Provider,
  repository: string,
  authorization: string,
  guard: () => AbortSignal,
  request: typeof fetch = fetch,
) {
  const base =
    (provider === "github"
      ? "https://api.github.com/repos/"
      : "https://api.bitbucket.org/2.0/repositories/") + repository;
  return async (path: string, method = "GET", body?: unknown, missing = false): Promise<unknown> => {
    try {
      const form = body instanceof FormData;
      const response = await request(base + path, {
        method,
        headers: {
          authorization,
          accept: "application/json",
          ...(!form && body ? { "content-type": "application/json" } : {}),
        },
        body: form ? body : body ? JSON.stringify(body) : undefined,
        redirect: "error",
        signal: AbortSignal.any([guard(), AbortSignal.timeout(30000)]),
      });
      if (missing && response.status === 404) {
        await response.body?.cancel();
        return null;
      }
      if (
        response.status === 204 ||
        (response.status === 201 && provider === "bitbucket" && path === "/src")
      ) {
        await response.body?.cancel();
        return {};
      }
      const data = await readLimited(response, 4 * 1024 * 1024);
      return JSON.parse(data.toString("utf8"));
    } catch {
      return deny();
    }
  };
}
type Api = ReturnType<typeof transport>;
const sha = z.string().regex(/^[0-9a-f]{40}$/);
const ghRef = z.object({ protected: z.boolean(), commit: z.object({ sha }) });
const bbRef = z.object({ target: z.object({ hash: sha }) });
const pullNumber = z.number().int().positive();
const bbPage = z.object({ values: z.array(z.unknown()), next: z.string().nullish() });
interface Proposal {
  provider: Provider;
  repository: string;
  branch: string;
  base: string;
  commit: string;
  advisory: string;
  project: string;
  runId: string;
  description: string;
  files: Map<string, string>;
  prior?: PullRecord;
  now: () => number;
  grant: PublicationGrant;
  sourceId: string;
}
function matchesPattern(pattern: string, branch: string) {
  let cursor = 0;
  const parts = pattern.split("*");
  if (!branch.startsWith(parts[0] ?? "") || !branch.endsWith(parts.at(-1) ?? "")) return false;
  for (const part of parts) {
    const at = branch.indexOf(part, cursor);
    if (at === -1) return false;
    cursor = at + part.length;
  }
  return true;
}
async function protectedTarget(api: Api, p: Proposal) {
  const branch = encodeURIComponent(p.branch);
  if (p.provider === "github") {
    const rules = z.array(z.unknown()).parse(await api(`/rules/branches/${branch}`));
    return rules.length > 0;
  }
  const page = bbPage.parse(await api("/branch-restrictions?pagelen=100"));
  if (page.next) return true;
  return page.values.some((rule) => {
    const { branch_match_kind, pattern } = z
      .object({ branch_match_kind: z.string(), pattern: z.string() })
      .parse(rule);
    return branch_match_kind !== "glob" || matchesPattern(pattern, p.branch);
  });
}
async function openPull(api: Api, p: Proposal) {
  if (p.provider === "github") {
    const owner = p.repository.split("/")[0];
    const pulls = z
      .array(
        z.object({
          number: pullNumber,
          head: z.object({ ref: z.string(), repo: z.object({ full_name: z.string() }) }),
          base: z.object({ ref: z.string() }),
        }),
      )
      .parse(await api(`/pulls?state=open&head=${encodeURIComponent(owner + ":" + p.branch)}&per_page=100`));
    if (pulls.length > 1) return deny();
    const found = pulls[0];
    if (
      found &&
      (found.head.ref !== p.branch ||
        found.head.repo.full_name.toLowerCase() !== p.repository.toLowerCase() ||
        found.base.ref !== p.base)
    )
      return deny();
    return found?.number;
  }
  const page = bbPage.parse(
    await api(`/pullrequests?state=OPEN&q=${encodeURIComponent('source.branch.name="' + p.branch + '"')}`),
  );
  if (page.next || page.values.length > 1) return deny();
  if (!page.values.length) return undefined;
  const info = z
    .object({
      id: pullNumber,
      source: z.object({
        branch: z.object({ name: z.string() }),
        repository: z.object({ full_name: z.string() }),
      }),
      destination: z.object({ branch: z.object({ name: z.string() }) }),
    })
    .parse(page.values[0]);
  if (
    info.source.branch.name !== p.branch ||
    info.source.repository.full_name.toLowerCase() !== p.repository.toLowerCase() ||
    info.destination.branch.name !== p.base
  )
    return deny();
  return info.id;
}
export async function propose(api: Api, p: Proposal): Promise<PullRecord> {
  const gh = p.provider === "github";
  const assert = (protectedBranch = false) => {
    if (!permits(p.grant, p.sourceId, p.branch, p.base, protectedBranch, p.now())) deny();
  };
  assert();
  if (
    p.prior &&
    (p.prior.advisory !== p.advisory ||
      p.prior.repository !== p.repository ||
      p.prior.provider !== p.provider ||
      p.prior.branch !== p.branch ||
      p.prior.base !== p.base)
  )
    deny();
  const readRef = async (name: string, optional = false) => {
    const data = await api(
      (gh ? "/branches/" : "/refs/branches/") + encodeURIComponent(name),
      "GET",
      undefined,
      optional,
    );
    if (data === null) return null;
    if (!gh) return bbRef.parse(data).target.hash;
    const ref = ghRef.parse(data);
    if (name === p.branch && ref.protected) deny();
    return ref.commit.sha;
  };
  if ((await readRef(p.base)) !== p.commit) deny();
  const current = await readRef(p.branch, true);
  assert(await protectedTarget(api, p));
  const existing = await openPull(api, p);
  // Provider policy and both refs may change while preparing a commit.
  const recheck = async (expected: string | null) => {
    if ((await readRef(p.base)) !== p.commit || (await readRef(p.branch, true)) !== expected) deny();
    assert(await protectedTarget(api, p));
  };
  const title = `Fix ${p.advisory} in ${p.project}`;
  const message = title + "\n\nExecution " + p.runId;
  let head = current;
  if (current && (!p.prior || current !== p.prior.head || p.prior.baseSha !== p.commit)) deny();
  if (existing && (!current || p.prior?.id !== existing)) deny();
  if (!(current && current === p.prior?.head && p.prior.runId === p.runId)) {
    if (!p.files.size) deny();
    const parent = current ?? p.commit;
    if (gh) {
      // Keep history linear, but build only from the validated base and this run's files.
      const { tree } = z.object({ tree: z.object({ sha }) }).parse(await api("/git/commits/" + p.commit));
      const treeId = z.object({ sha }).parse(
        await api("/git/trees", "POST", {
          base_tree: tree.sha,
          tree: Array.from(p.files, ([path, content]) => ({ path, mode: "100644", type: "blob", content })),
        }),
      ).sha;
      head = z
        .object({ sha })
        .parse(await api("/git/commits", "POST", { message, parents: [parent], tree: treeId })).sha;
      await recheck(current);
      if (current) await api("/git/refs/heads/" + p.branch, "PATCH", { sha: head, force: false });
      else await api("/git/refs", "POST", { ref: "refs/heads/" + p.branch, sha: head });
    } else {
      const form = new FormData();
      form.set("message", message);
      form.set("branch", p.branch);
      form.set("parents", parent);
      for (const [path, text] of p.files) form.set("/" + path, new Blob([text]), path.split("/").at(-1));
      await recheck(current);
      await api("/src", "POST", form);
      head = await readRef(p.branch);
      if (!head || head === parent) deny();
    }
  }
  if (!head || (await openPull(api, p)) !== existing) return deny();
  await recheck(head);
  const payload = gh
    ? { title, body: p.description, ...(existing ? {} : { head: p.branch, base: p.base }) }
    : {
        title,
        description: p.description,
        source: { branch: { name: p.branch } },
        destination: { branch: { name: p.base } },
      };
  const url = (gh ? "/pulls" : "/pullrequests") + (existing ? "/" + existing : "");
  const response = await api(url, existing ? (gh ? "PATCH" : "PUT") : "POST", payload);
  const id = gh
    ? z.object({ number: pullNumber }).parse(response).number
    : z.object({ id: pullNumber }).parse(response).id;
  if (existing && id !== existing) deny();
  return {
    id,
    provider: p.provider,
    repository: p.repository,
    branch: p.branch,
    base: p.base,
    baseSha: p.commit,
    head,
    advisory: p.advisory,
    runId: p.runId,
    state: "open",
    updatedAt: new Date(p.now()).toISOString(),
  };
}

/** Only merge with an atomic expected-head condition. Bitbucket Cloud stays at review. */
export async function mergeGreen(api: Api, p: PullRecord) {
  if (p.provider !== "github") return "manual";
  const path = "/pulls/" + p.id;
  const inspect = async () => {
    const pull = z
      .object({
        merged: z.boolean(),
        draft: z.boolean(),
        head: z.object({ sha, ref: z.string(), repo: z.object({ full_name: z.string() }) }),
        base: z.object({ sha, ref: z.string() }),
        state: z.string(),
        mergeable_state: z.string(),
      })
      .parse(await api(path));
    if (
      pull.head.sha !== p.head ||
      pull.head.ref !== p.branch ||
      pull.head.repo.full_name.toLowerCase() !== p.repository.toLowerCase() ||
      pull.base.ref !== p.base
    )
      return "failed";
    if (pull.merged) return "merged";
    if (pull.draft || pull.state !== "open" || pull.base.sha !== p.baseSha) return "failed";
    return pull.mergeable_state === "clean" ? "ready" : "waiting";
  };
  const initial = await inspect();
  if (initial === "failed" || initial === "merged") return initial;
  const runs = z
    .object({
      total_count: z.number(),
      check_runs: z.array(z.object({ head_sha: sha, status: z.string(), conclusion: z.string().nullable() })),
    })
    .parse(await api("/commits/" + p.head + "/check-runs?per_page=100"));
  const status = z
    .object({ state: z.string(), total_count: z.number(), sha })
    .parse(await api("/commits/" + p.head + "/status"));
  if (
    runs.total_count !== runs.check_runs.length ||
    status.sha !== p.head ||
    runs.check_runs.some(
      (v) => v.head_sha !== p.head || (v.status === "completed" && v.conclusion !== "success"),
    ) ||
    ["error", "failure"].includes(status.state)
  )
    return "failed";
  if (!runs.total_count && !status.total_count) return "manual";
  if (
    runs.check_runs.some((v) => v.status !== "completed") ||
    (status.total_count && status.state !== "success")
  )
    return "waiting";
  const latest = await inspect();
  if (latest !== "ready") return latest;
  const result = z.object({ merged: z.boolean() }).parse(await api(path + "/merge", "PUT", { sha: p.head }));
  return result.merged ? "merged" : "failed";
}
