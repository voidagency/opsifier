// @vitest-environment jsdom
import "../../testing/browser-stubs";
import type { SeriesDetail, SeriesFinding, SeriesPoint, SeriesRecipe, SeriesRow } from "@opsifier/contract";
import { seriesRecipe } from "@opsifier/contract";
import * as files from "@opsifier/contract/series-file";
import { readSeriesFile } from "@opsifier/contract/series-file";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "../../i18n";
import * as clipboard from "../../lib/clipboard";
import * as downloads from "../../lib/download";
import {
  type FakeRoute,
  installFakeServer,
  renderApp,
  resetApp,
  SIGNED_IN,
  withStatus,
} from "../../testing/appHarness";
import { recipeExamples } from "./examples";

vi.mock("../../ui/CodeEditor", () => ({
  CodeEditor: ({
    value,
    onChange,
    label,
  }: {
    value: string;
    onChange: (value: string) => void;
    label: string;
  }) => <textarea aria-label={label} value={value} onChange={(event) => onChange(event.target.value)} />,
}));

beforeEach(async () => {
  await i18n.changeLanguage("en");
});
afterEach(resetApp);

const RECIPE = seriesRecipe.parse({
  name: "Contact form",
  ticket: "71234",
  projects: ["shop", { project: "blog", values: { site: "front" } }],
  values: { site: "web" },
  checks: [
    { name: "Form", in: "{{site}}", script: "echo ok" },
    { name: "Pages", in: "{{site}}", pages: ["/"] },
  ],
  change: [{ in: "{{site}}", image: "example/site:2" }],
});

const point = (name: string, more: Partial<SeriesPoint> = {}): SeriesPoint => ({
  name,
  outcome: "passed",
  note: null,
  problem: null,
  ready: null,
  ...more,
});
function finding(check: string, points: SeriesPoint[]): SeriesFinding {
  const count = (outcome: SeriesPoint["outcome"]) => points.filter((one) => one.outcome === outcome).length;
  const counts = {
    passed: count("passed"),
    failed: count("failed"),
    skipped: count("skipped"),
    undone: count("undone"),
  };
  const outcome = counts.failed > 0 ? "failed" : counts.undone > 0 ? "undone" : "passed";
  return { check, outcome, counts, points, omitted: 0, seconds: 1 };
}
const row = (project: string, more: Partial<SeriesRow> = {}): SeriesRow => ({
  project,
  state: "passed",
  doing: null,
  copy: null,
  before: null,
  after: null,
  error: null,
  startedAt: "2026-12-31T10:00:00.000Z",
  finishedAt: "2026-12-31T10:05:00.000Z",
  ...more,
});
function series(more: Partial<SeriesDetail> = {}): SeriesDetail {
  const rows = more.rows ?? [
    row("shop", {
      before: [
        finding("Form", [point("has a label", { outcome: "failed" })]),
        finding("Pages", [point("/")]),
      ],
      after: [finding("Form", [point("has a label")]), finding("Pages", [point("/")])],
    }),
    row("blog", {
      state: "failed",
      before: [finding("Form", [point("has a label")]), finding("Pages", [point("/")])],
      after: [
        finding("Form", [point("has a label")]),
        finding("Pages", [
          point("/", {
            outcome: "failed",
            problem: { level: "error", code: "http-status", detail: null, url: null, status: 500, count: 1 },
          }),
        ]),
      ],
    }),
  ];
  const count = (state: SeriesRow["state"]) => rows.filter((one) => one.state === state).length;
  return {
    id: "s1",
    name: RECIPE.name,
    ticket: "71234",
    on: "copies",
    state: "failed",
    askedBy: "admin@example.com",
    createdAt: "2026-12-31T10:00:00.000Z",
    finishedAt: "2026-12-31T10:10:00.000Z",
    actionId: "a1",
    counts: {
      waiting: count("waiting"),
      running: count("running"),
      passed: count("passed"),
      failed: count("failed"),
      skipped: count("skipped"),
      undone: count("undone"),
      stopped: count("stopped"),
    },
    recipe: JSON.parse(JSON.stringify(RECIPE)),
    ...more,
    rows,
  };
}

const PAGE = "/settings/series";
const press = (name: string | RegExp, within_ = screen as Pick<typeof screen, "getByRole">) =>
  fireEvent.click(within_.getByRole("button", { name }));
const write = (text: string) =>
  fireEvent.change(screen.getByLabelText("Recipe"), { target: { value: text } });
const summary = ({ recipe: _recipe, rows: _rows, ...one }: SeriesDetail) => one;

async function expectAccessible() {
  const { violations } = await axe.run(document.body, { rules: { "color-contrast": { enabled: false } } });
  const wcag = violations.filter(({ tags }) => tags.some((tag) => tag.startsWith("wcag")));
  expect(wcag.flatMap(({ id, nodes }) => nodes.map(({ html }) => `${id}: ${html.slice(0, 160)}`))).toEqual(
    [],
  );
}

describe("the series there were", () => {
  it("are listed with what was found, and lead to their page", async () => {
    installFakeServer({
      "GET /series": {
        series: [
          summary(series()),
          summary(series({ id: "s2", name: "Weekend", on: "services", state: "passed", ticket: null })),
        ],
      },
      "GET /series/s1": series(),
    });
    const { location } = renderApp(PAGE);
    const first = within(
      (await screen.findByRole("link", { name: "Contact form" })).closest("tr") as HTMLElement,
    );
    expect(first.getByText("2 projects: 1 fails, 1 passes.")).toBeTruthy();
    expect(first.getByText("ticket 71234")).toBeTruthy();
    expect(first.getByRole("img", { name: "Failed" })).toBeTruthy();
    const second = within(screen.getByRole("link", { name: "Weekend" }).closest("tr") as HTMLElement);
    expect(second.getByText("checked in place")).toBeTruthy();
    await expectAccessible();

    fireEvent.click(screen.getByRole("link", { name: "Contact form" }));
    await waitFor(() => expect(location()).toBe(`${PAGE}/s1`));
  });

  it("say what they are for when there is none, and what went wrong when they can't be read", async () => {
    const server = installFakeServer({ "GET /series": { series: [] } });
    const { queryClient } = renderApp(PAGE);
    expect(await screen.findByText("No series yet")).toBeTruthy();
    expect(screen.getByRole("link", { name: "New series" }).getAttribute("href")).toBe(`${PAGE}/new`);

    server.set({ "GET /series": withStatus(403, { error: { code: "forbidden", message: "No." } }) });
    queryClient.clear();
    renderApp(PAGE);
    expect(await screen.findByRole("alert")).toBeTruthy();
  });

  it("are not in the menu of whoever is not an administrator", async () => {
    installFakeServer({
      "GET /auth/session": { ...SIGNED_IN, user: { ...SIGNED_IN.user, role: "member", hostAdmin: false } },
    });
    renderApp("/settings/about");
    expect(await screen.findByRole("link", { name: "About" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Series of checks" })).toBeNull();
  });
});

describe("a new series", () => {
  it.each(["en", "fr"] as const)("begins with a recipe that can be followed, in %s", (language) => {
    const { recipe, issues } = readSeriesFile(recipeExamples[language]);
    expect(issues).toEqual([]);
    expect(recipe).toMatchObject({ on: "copies", checks: [{ pages: ["/", "/contact"] }, {}] });
    expect(recipe?.change).toHaveLength(1);
  });

  it("is sent as it is written, then shown", async () => {
    const server = installFakeServer({
      "POST /series": withStatus(202, series({ state: "waiting", finishedAt: null })),
      "GET /series/s1": series({ state: "waiting", finishedAt: null }),
      "GET /series": { series: [] },
    });
    const { location } = renderApp(`${PAGE}/new`);
    await screen.findByLabelText("Recipe");
    await expectAccessible();
    write("name: Contact\nprojects: [shop]\nchecks: [{ name: Up, in: web, run: up }]\n");
    press("Run the series");
    await waitFor(() => expect(location()).toBe(`${PAGE}/s1`));
    const sent = server.calls.find(({ method, path }) => method === "POST" && path === "/series")?.body;
    expect(sent).toEqual({
      name: "Contact",
      on: "copies",
      projects: [{ project: "shop", values: {} }],
      values: {},
      prepare: [],
      checks: [{ name: "Up", in: "web", run: "up" }],
      change: [],
      keepFailed: false,
    } satisfies SeriesRecipe);
  });

  it("says on which line it is wrong, in the language of the page, and sends nothing", async () => {
    const server = installFakeServer({});
    renderApp(`${PAGE}/new`);
    await screen.findByLabelText("Recipe");
    write("name: Contact\nprojects: [shop]\nchecks:\n  - name: Up\n    run: up\n");
    press("Run the series");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("This recipe can't be followed as it is");
    expect(within(alert).getByRole("listitem").textContent).toBe("Line 4: checks.0.in Required");
    expect(server.calls.some(({ method }) => method === "POST")).toBe(false);

    await i18n.changeLanguage("fr");
    await waitFor(() =>
      expect(within(screen.getByRole("alert")).getByRole("listitem").textContent).toBe(
        "Ligne 4 : checks.0.in À remplir",
      ),
    );
  });

  it("says on which line the panel refuses something, and keeps what was written", async () => {
    const server = installFakeServer({
      "POST /series": withStatus(400, {
        error: {
          code: "validation_failed",
          message: "Some fields need attention.",
          fields: { "projects.1": "There is no project moon" },
        },
      }),
    });
    renderApp(`${PAGE}/new`);
    await screen.findByLabelText("Recipe");
    const text = "name: Contact\nprojects:\n  - shop\n  - moon\nchecks: [{ name: Up, in: web, run: up }]\n";
    write(text);
    press("Run the series");
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByRole("listitem").textContent).toBe(
      "Line 4: projects.1 There is no project moon",
    );
    expect((screen.getByLabelText("Recipe") as HTMLTextAreaElement).value).toBe(text);

    server.set({
      "POST /series": withStatus(429, { error: { code: "too_many", message: "Wait a little." } }),
    });
    press("Run the series");
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Wait a little."));
    expect(screen.queryByRole("listitem", { name: /moon/ })).toBeNull();
  });

  it("says each thing that is wrong at one place on a line of its own, in the language of the page", async () => {
    const message = "There is no service web in shop\nThere is no value for site in moon";
    installFakeServer({
      "POST /series": withStatus(400, {
        error: {
          code: "validation_failed",
          message: "Some fields need attention.",
          fields: { "checks.0.in": message },
        },
      }),
    });
    await i18n.changeLanguage("fr");
    renderApp(`${PAGE}/new`);
    fireEvent.change(await screen.findByLabelText("Recette"), {
      target: { value: "name: a\nprojects: [shop]\nchecks: [{ name: Up, in: web, run: up }]\n" },
    });
    press("Lancer la série");
    const said = within(await screen.findByRole("alert")).getByRole("listitem");
    expect(said.textContent).toContain(
      "Il n'y a pas de service web dans shop\nIl n'y a pas de valeur pour site dans moon",
    );
    expect(said.className).toContain("whitespace-pre-line");
  });

  it("says so when what reads a recipe can't be fetched, and can be sent again", async () => {
    const server = installFakeServer({
      "POST /series": withStatus(202, series({ state: "waiting", finishedAt: null })),
      "GET /series/s1": series({ state: "waiting", finishedAt: null }),
    });
    vi.spyOn(files, "readSeriesFile").mockImplementationOnce(() => {
      throw new TypeError("Failed to fetch dynamically imported module");
    });
    const { location } = renderApp(`${PAGE}/new`);
    await screen.findByLabelText("Recipe");
    press("Run the series");
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(server.calls.some(({ method }) => method === "POST")).toBe(false);

    press("Run the series");
    await waitFor(() => expect(location()).toBe(`${PAGE}/s1`));
  });
});

describe("one series", () => {
  const pages = (detail: SeriesDetail, routes: FakeRoute = {}): FakeRoute => ({
    "GET /series/s1": detail,
    "GET /series": { series: [summary(detail)] },
    ...routes,
  });
  const cells = (project: string) =>
    within(screen.getByRole("link", { name: project }).closest("tr") as HTMLElement)
      .getAllByRole("cell")
      .map((cell) => cell.textContent);

  it("has a row for each project, before the change and after it, and what does not hold below", async () => {
    installFakeServer(pages(series()));
    renderApp(`${PAGE}/s1`);
    expect(await screen.findByRole("heading", { name: "Contact form" })).toBeTruthy();
    expect(screen.getAllByRole("columnheader").map((head) => head.textContent)).toEqual([
      "Project",
      "Result",
      "Form",
      "Pages",
    ]);
    expect(cells("shop")).toEqual(["shop", "passes", "0/1 → 1/1 holds", "1/1 → 1/1 holds"]);
    expect(cells("blog")).toEqual(["blog", "fails", "1/1 → 1/1 holds", "1/1 → 0/1 fails"]);

    const flaws = within(screen.getByRole("region", { name: "What does not hold" }));
    expect(flaws.getAllByRole("listitem")).toHaveLength(1);
    const [flaw] = flaws.getAllByRole("listitem");
    expect(flaw?.textContent).toContain("/ · Pages");
    expect(flaw?.textContent).toContain("broken by the change");
    expect(flaw?.textContent).toContain("500");
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Resume" })).toBeNull();
    await expectAccessible();
  });

  it("says how many more don't hold, where there are too many to describe", async () => {
    const form = finding("Form", [point("field 1", { outcome: "failed" })]);
    const many = { ...form, counts: { ...form.counts, failed: 13 }, omitted: 12 };
    installFakeServer(pages(series({ rows: [row("shop", { state: "failed", before: [many] })] })));
    renderApp(`${PAGE}/s1`);
    const flaws = within(await screen.findByRole("region", { name: "What does not hold" }));
    expect(flaws.getAllByRole("listitem").map(({ textContent }) => textContent)).toEqual([
      expect.stringContaining("field 1 · Form"),
      "Form · 12 more do not hold",
    ]);
    await expectAccessible();
  });

  it("says what each project is at while it runs, and can be stopped", async () => {
    const running = series({
      state: "running",
      finishedAt: null,
      rows: [
        row("shop", { state: "running", doing: "copy", copy: "shop-try-1", finishedAt: null }),
        row("blog", { state: "waiting", startedAt: null, finishedAt: null }),
        row("news", { doing: "remove", copy: "news-try-1" }),
      ],
    });
    const stopped = series({
      state: "stopped",
      rows: [
        row("shop", { state: "stopped" }),
        row("blog", { state: "undone", error: "The server is full." }),
      ],
    });
    const server = installFakeServer(pages(running, { "POST /series/s1/stop": stopped }));
    renderApp(`${PAGE}/s1`);
    expect(await screen.findByText("being copied")).toBeTruthy();
    expect(screen.getByText("passes, copy being removed")).toBeTruthy();
    expect(screen.getByRole("link", { name: "shop-try-1" }).getAttribute("href")).toBe(
      "/projects/shop-try-1",
    );
    expect(cells("blog")).toEqual(["blog", "waiting", "–", "–"]);
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Run it again" })).toBeNull();

    server.set({ "GET /series/s1": stopped, "POST /series/s1/resume": running });
    press("Stop");
    expect(await screen.findByRole("button", { name: "Resume" })).toBeTruthy();
    expect(screen.getByText("The server is full.")).toBeTruthy();
    server.set({ "GET /series/s1": running });
    press("Resume");
    expect(await screen.findByRole("button", { name: "Stop" })).toBeTruthy();
  });

  it("can be copied as Markdown and kept as CSV, in the language of the page", async () => {
    const copied = vi.spyOn(clipboard, "copyText").mockResolvedValue(true);
    const kept = vi.spyOn(downloads, "downloadCsv").mockImplementation(() => undefined);
    installFakeServer(pages(series({ name: "Étiquettes : le formulaire" })));
    renderApp(`${PAGE}/s1`);
    await screen.findByRole("heading", { name: "Étiquettes : le formulaire" });
    press("Copy as Markdown");
    expect(await screen.findByRole("button", { name: "Copied" })).toBeTruthy();
    expect(copied.mock.calls[0]?.[0]).toContain("| shop | passes | 0/1 → 1/1 | 1/1 → 1/1 |");
    press("CSV");
    expect(kept).toHaveBeenCalledWith(
      "etiquettes-le-formulaire-2026-12-31.csv",
      expect.stringContaining('"blog","failed","Pages","/","passed","failed","broken"'),
    );
  });

  it("shows its recipe, and gives it back to be run again", async () => {
    const server = installFakeServer(
      pages(series(), { "POST /series": withStatus(202, series({ id: "s1" })) }),
    );
    renderApp(`${PAGE}/s1`);
    await screen.findByRole("heading", { name: "Contact form" });
    const details = screen.getByText("Recipe").closest("details") as HTMLDetailsElement;
    details.open = true;
    fireEvent(details, new Event("toggle"));
    expect(await screen.findByText(/^name: Contact form ticket: "71234" projects: - shop/)).toBeTruthy();

    fireEvent.click(screen.getByRole("link", { name: "Run it again" }));
    const editor = (await screen.findByLabelText("Recipe")) as HTMLTextAreaElement;
    expect(readSeriesFile(editor.value).recipe).toEqual(RECIPE);
    press("Run the series");
    await waitFor(() =>
      expect(server.calls.find(({ method }) => method === "POST")?.body).toEqual(
        JSON.parse(JSON.stringify(RECIPE)),
      ),
    );
  });

  it("is forgotten once that is confirmed", async () => {
    const server = installFakeServer(pages(series(), { "DELETE /series/s1": {} }));
    const { location } = renderApp(`${PAGE}/s1`);
    await screen.findByRole("heading", { name: "Contact form" });
    press("Delete");
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByText(/The projects are not touched/)).toBeTruthy();
    server.set({ "GET /series": { series: [] } });
    press("Delete", dialog);
    await waitFor(() => expect(location()).toBe(PAGE));
    expect(await screen.findByText("No series yet")).toBeTruthy();
  });

  it("is told as soon as it ends", async () => {
    const running = series({
      state: "running",
      finishedAt: null,
      rows: [row("shop", { state: "running", doing: "before" })],
    });
    const server = installFakeServer(pages(running));
    const { emit } = renderApp(`${PAGE}/s1`);
    expect(await screen.findByText("being checked")).toBeTruthy();
    server.set(pages(series()));
    emit("actions", { type: "series.run", id: "a1", status: "failed" });
    await waitFor(() => expect(cells("shop")[1]).toBe("passes"));
  });

  it("says that it is not there when it is not", async () => {
    installFakeServer({});
    renderApp(`${PAGE}/nothing`);
    expect(await screen.findByRole("alert")).toBeTruthy();
  });
});
