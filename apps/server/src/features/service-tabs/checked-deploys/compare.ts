import type {
  CheckedPage,
  CheckedPageView,
  PageProblem,
  PageProblemCode,
  PageWorseCode,
  TestDevice,
} from "@opsifier/contract";

/** One page on one screen, as it was seen once. */
export interface SeenPage {
  service: string;
  path: string;
  device: TestDevice;
  view: CheckedPageView;
}

/** A page of fewer words is a form or a message: losing half of them says nothing. */
const FEW_WORDS = 20;

/** The errors that leave nothing of a page to look at. */
const HIDES_THE_PAGE: ReadonlySet<PageProblemCode> = new Set([
  "unreachable",
  "timeout",
  "crashed",
  "http-status",
  "blank",
  "download",
]);

const isError = ({ level }: PageProblem): boolean => level === "error";

const isHidden = ({ problems }: CheckedPageView): boolean =>
  problems.some((problem) => isError(problem) && HIDES_THE_PAGE.has(problem.code));

/**
 * Whether the browser got to read a page, or knows what kept it from showing. One that moves on for as long as
 * it is open has no error to show, and nothing that says it is well.
 */
const wasRead = (view: CheckedPageView): boolean => view.words !== null || isHidden(view);

/** Whether the page itself was there, whatever was wrong in it: one that never shows is no ground to compare. */
export const wasThere = (view: CheckedPageView): boolean => wasRead(view) && !isHidden(view);

/** Where a page ended up, without what changes from one visit to the next: its query and its fragment. */
function placeOf(url: string | null): string | null {
  if (url === null || !URL.canParse(url)) {
    return null;
  }
  const { protocol, host, pathname } = new URL(url);
  return protocol === "http:" || protocol === "https:" ? `${host}${pathname.replace(/\/+$/, "")}` : null;
}

/**
 * What stays of a message or of an address from one build to the next. The names that a build makes up, of a
 * file or of a variable, change each time: they are short, or have digits or capitals in the middle.
 */
const lasting = (text: string): string =>
  text.replace(/[A-Za-z0-9_$]+/g, (word) =>
    /\d|[a-z][A-Z]/.test(word) ? "#" : word.length <= 3 ? "_" : word,
  );

const ADDRESS = /\bhttps?:\/\/[^\s"'<>)]+/g;

/** What a problem is about, in words that are the same at the next look if it is still the same one. */
function subjectOf({ code, detail, url }: PageProblem): string {
  if (code === "script-error") {
    return lasting((detail ?? "").replace(ADDRESS, "@"));
  }
  if ((code === "request-status" || code === "request-failed") && url !== null && URL.canParse(url)) {
    const { host, pathname } = new URL(url);
    return `${host}${lasting(pathname)}`;
  }
  return "";
}

const nameOf = (problem: PageProblem): string =>
  [problem.code, problem.status ?? "", subjectOf(problem)].join(" ");

const errorsOf = (view: CheckedPageView): Set<string> => new Set(view.problems.filter(isError).map(nameOf));

function hasNewError(before: CheckedPageView, after: CheckedPageView): boolean {
  const known = errorsOf(before);
  return [...errorsOf(after)].some((error) => !known.has(error));
}

const isAmong = (url: string | null, hosts: ReadonlySet<string>): boolean =>
  url !== null && URL.canParse(url) && hosts.has(new URL(url).hostname);

/** A page says no more than this many problems, errors first: past it, the others are not known. */
const MOST_PROBLEMS = 20;

/**
 * What a page asks the project's own sites for and does not get: they failed to answer it, or nothing did. An
 * answer that says no, such as one to somebody who is not signed in, is an answer.
 */
const failingRequests = ({ problems }: CheckedPageView, hosts: ReadonlySet<string>): Set<string> =>
  new Set(
    problems
      .filter(
        ({ code, status, url }) =>
          (code === "request-failed" || (code === "request-status" && (status ?? 0) >= 500)) &&
          isAmong(url, hosts),
      )
      // Not by its status: what answered 502 before and 500 now failed both times.
      .map(subjectOf),
  );

/**
 * Whether something it needs from the project's own sites fails now, and did not before. A page can look well
 * to a browser when all that would fill it is gone, since only what it is asked to run can tell.
 */
function hasNewFailure(before: CheckedPageView, after: CheckedPageView, hosts: ReadonlySet<string>): boolean {
  const known = failingRequests(before, hosts);
  return (
    before.problems.length < MOST_PROBLEMS &&
    [...failingRequests(after, hosts)].some((request) => !known.has(request))
  );
}

const isEmptied = (before: number | null, after: number | null): boolean =>
  before !== null && after !== null && before >= FEW_WORDS && after * 2 < before;

/**
 * What got worse between two looks at a page. `steady` says that its address led to one same place on every
 * screen before: a site that sends each visit somewhere else says nothing by doing it again.
 */
function worseIn(
  before: CheckedPageView,
  after: CheckedPageView,
  { steady, hosts }: { steady: boolean; hosts: ReadonlySet<string> },
): PageWorseCode[] {
  const [from, to] = [placeOf(before.url), placeOf(after.url)];
  return [
    ...(after.status === "failed" && before.status === "passed" ? (["broken"] as const) : []),
    ...(before.status === "failed" && hasNewError(before, after) ? (["new-error"] as const) : []),
    ...(steady && from !== null && to !== null && from !== to ? (["moved"] as const) : []),
    ...(isEmptied(before.words, after.words) ? (["emptied"] as const) : []),
    ...(hasNewFailure(before, after, hosts) ? (["failing-requests"] as const) : []),
  ];
}

const pageKey = ({ service, path }: Pick<SeenPage, "service" | "path">): string => `${service} ${path}`;
const viewKey = (page: Pick<SeenPage, "service" | "path" | "device">): string =>
  `${pageKey(page)} ${page.device}`;

/**
 * The pages on every screen, side by side, those that got worse first. One that nobody could read again was not
 * seen again. `hosts` are the addresses of the project's own services.
 */
export function comparePages(
  before: readonly SeenPage[],
  after: readonly SeenPage[],
  hosts: ReadonlySet<string>,
): CheckedPage[] {
  const later = new Map(after.filter(({ view }) => wasRead(view)).map((page) => [viewKey(page), page.view]));
  const places = new Map<string, Set<string | null>>();
  for (const page of before) {
    const known = places.get(pageKey(page)) ?? new Set();
    places.set(pageKey(page), known.add(placeOf(page.view.url)));
  }
  const compared = before.map((page): CheckedPage => {
    const view = later.get(viewKey(page)) ?? null;
    const steady = places.get(pageKey(page))?.size === 1;
    return {
      service: page.service,
      path: page.path,
      device: page.device,
      before: page.view,
      after: view,
      worse: view === null ? [] : worseIn(page.view, view, { steady, hosts }),
    };
  });
  return [
    ...compared.filter(({ worse }) => worse.length > 0),
    ...compared.filter(({ worse }) => worse.length === 0),
  ];
}

/** A second look takes the place of the first at the same page, on the same screen. */
export function withSecondLook(first: readonly SeenPage[], second: readonly SeenPage[]): SeenPage[] {
  const again = new Map(second.map((page) => [viewKey(page), page]));
  const seen = new Set(first.map(viewKey));
  return [
    ...first.map((page) => again.get(viewKey(page)) ?? page),
    ...second.filter((page) => !seen.has(viewKey(page))),
  ];
}

/** Pages to look at again before anything is decided: those that got worse, and those nobody saw since. */
export const doubtful = (pages: readonly CheckedPage[]): CheckedPage[] =>
  pages.filter(({ before, after, worse }) => worse.length > 0 || (after === null && wasThere(before)));

/** What a page asks the project's own sites for that they answer with an error now, and did not before. */
function newErrors(
  before: CheckedPageView,
  after: CheckedPageView,
  hosts: ReadonlySet<string>,
): Set<PageProblem> {
  const known = failingRequests(before, hosts);
  return new Set(
    after.problems.filter(
      (problem) =>
        problem.code === "request-status" && isAmong(problem.url, hosts) && !known.has(subjectOf(problem)),
    ),
  );
}

/** What a proxy answers for a program behind it that is gone, or that has not finished to start. */
const NOT_READY: ReadonlySet<number | null> = new Set([502, 503, 504]);
/** Nothing answered at all: a program can take visits long before it is ready to answer them. */
const NO_ANSWER: ReadonlySet<PageProblemCode> = new Set(["timeout", "unreachable"]);

/**
 * The addresses a proxy answered for, or nothing did, among what got worse in a page: its own, or those of what
 * it asks the project's sites for. Only a program that is ready answers there for itself, so they are worth
 * waiting on before anything is decided. What fails in any other way is judged as it is.
 */
export function notReadyIn(
  { path, before, after, worse }: CheckedPage,
  hosts: ReadonlySet<string>,
): string[] {
  if (after === null || worse.length === 0) {
    return [];
  }
  const asked = newErrors(before, after, hosts);
  return after.problems.flatMap((problem) => {
    if (NO_ANSWER.has(problem.code)) {
      return [path];
    }
    if (!NOT_READY.has(problem.status)) {
      return [];
    }
    if (problem.code === "http-status") {
      return [path];
    }
    return asked.has(problem) && problem.url !== null ? [problem.url] : [];
  });
}

/**
 * The errors behind what got worse in a page, each with its address: what the page answers now and did not
 * before, a page that is gone included, and what the project's sites fail to give it. What a proxy answers for a
 * program that is not ready is not among them: that one said nothing yet.
 */
export function errorsIn(
  { before, after, worse }: CheckedPage,
  hosts: ReadonlySet<string>,
): (readonly [address: string, status: number])[] {
  if (after === null || worse.length === 0) {
    return [];
  }
  const own = after.httpStatus === before.httpStatus ? [] : [{ url: after.url, status: after.httpStatus }];
  const asked = [...newErrors(before, after, hosts)].filter(({ status }) => (status ?? 0) >= 500);
  return [...own, ...asked].flatMap(({ url, status }) =>
    url !== null && status !== null && status >= 400 && !NOT_READY.has(status) && isAmong(url, hosts)
      ? [[url, status] as const]
      : [],
  );
}

/**
 * Pages that go on showing what the version that left showed, now that the one before runs again. What they say is
 * word for word what they said then, and is not what they said at first: something outside the databases keeps
 * them, such as a cache. A screen on which both versions say the same tells nothing, and one on which the page says
 * anything else tells that it was made anew. One that changes by itself, between a few ways of saying things, can
 * come back to the same one by chance: this is a hint for a person, and decides nothing.
 */
export function stillShown(left: readonly CheckedPage[], now: readonly CheckedPage[]): string[] {
  const then = new Map(left.map((page) => [viewKey(page), page.after?.fingerprint ?? null]));
  const [kept, anew] = [new Set<string>(), new Set<string>()];
  for (const page of now) {
    // Not known of a page that an earlier version of the panel looked at.
    const [first, last] = [page.before.fingerprint ?? null, then.get(viewKey(page)) ?? null];
    const current = page.after?.fingerprint ?? null;
    if (first !== null && last !== null && current !== null && first !== last) {
      (current === last ? kept : anew).add(pageKey(page));
    }
  }
  return [...kept].filter((page) => !anew.has(page));
}

/** Pages, whichever the screen, by the service and the path a person knows them by. */
export const namesOf = (pages: readonly Pick<CheckedPage, "service" | "path">[]): string[] => [
  ...new Set(pages.map(pageKey)),
];

export function countPages(pages: readonly CheckedPage[]): { compared: number; worse: number } {
  return {
    compared: namesOf(pages.filter(({ after }) => after !== null)).length,
    worse: namesOf(pages.filter(({ worse }) => worse.length > 0)).length,
  };
}
