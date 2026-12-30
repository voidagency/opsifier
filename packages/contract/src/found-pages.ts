import type { PageProblem, TestEntry } from "./service-tabs/site-tests";

/** The same problem on both screens is one problem. */
export interface SeenProblem extends PageProblem {
  screens: string[];
}

export interface FoundPage {
  path: string;
  /** The page on each screen: a computer's, then a phone's. */
  views: TestEntry[];
  problems: SeenProblem[];
  failed: boolean;
}

/** What makes two problems the same one, whatever the screen. */
export const problemKey = ({ level, code, detail, url, status }: PageProblem) =>
  JSON.stringify([level, code, detail, url, status]);

/** Each problem of a page once, with the screens it shows on: the errors first. */
export function seenProblems(
  views: readonly { screen: string; problems: readonly PageProblem[] }[],
): SeenProblem[] {
  const problems = new Map<string, SeenProblem>();
  for (const view of views) {
    for (const problem of view.problems) {
      const known = problems.get(problemKey(problem));
      problems.set(problemKey(problem), {
        ...problem,
        count: Math.max(problem.count, known?.count ?? 0),
        screens: [...(known?.screens ?? []), view.screen],
      });
    }
  }
  const all = [...problems.values()];
  return [...all.filter(({ level }) => level === "error"), ...all.filter(({ level }) => level !== "error")];
}

/** What a check of pages found, page by page: a computer and a phone each opened every one. */
export function foundPages(tests: readonly TestEntry[]): FoundPage[] {
  const pages = new Map<string, TestEntry[]>();
  for (const test of tests) {
    pages.set(test.title, [...(pages.get(test.title) ?? []), test]);
  }
  const found = [...pages].map(
    ([path, views]): FoundPage => ({
      path,
      views,
      problems: seenProblems(views.map(({ project, problems }) => ({ screen: project, problems }))),
      failed: views.some(({ status }) => status === "failed"),
    }),
  );
  // What has to be dealt with comes first, and pages keep their order otherwise.
  const rank = (page: FoundPage) => (page.failed ? 0 : page.problems.length > 0 ? 1 : 2);
  return found.sort((one, other) => rank(one) - rank(other));
}
