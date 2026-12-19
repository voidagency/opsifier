import type { BranchSpec } from "@opsifier/contract";
import { z } from "zod";

/** Provider endpoints are code-owned. A branch can never supply an API host. */
interface Reader {
  base(repository: string): string;
  head(encodedBranch: string): string;
  commit(response: unknown): string;
  file(path: string, commit: string): string;
  accept: string;
}
const sha = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/);
export const readers: Record<BranchSpec["provider"], Reader> = {
  github: {
    base: (repo) => "https://api.github.com/repos/" + repo,
    head: (branch) => "/branches/" + branch,
    commit: (data) => z.object({ commit: z.object({ sha }) }).parse(data).commit.sha,
    file: (path, ref) => "/contents/" + path + "?ref=" + ref,
    accept: "application/vnd.github.raw+json",
  },
  bitbucket: {
    base: (repo) => "https://api.bitbucket.org/2.0/repositories/" + repo,
    head: (branch) => "/refs/branches/" + branch,
    commit: (data) => z.object({ target: z.object({ hash: sha }) }).parse(data).target.hash,
    file: (path, ref) => "/src/" + ref + "/" + path,
    accept: "*/*",
  },
  gitlab: {
    base: (repo) => "https://gitlab.com/api/v4/projects/" + encodeURIComponent(repo) + "/repository",
    head: (branch) => "/branches/" + branch,
    commit: (data) => z.object({ commit: z.object({ id: sha }) }).parse(data).commit.id,
    file: (path, ref) => "/files/" + encodeURIComponent(path) + "/raw?ref=" + ref,
    accept: "*/*",
  },
};
