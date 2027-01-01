import type { ActionEntry, OutsideReading, OutsideSite } from "@opsifier/contract";
import { fireEvent, screen, within } from "@testing-library/react";
import axe from "axe-core";
import { expect } from "vitest";

/** Sites as the server answers them, and what the tests of their pages do there. */

export type Finding = OutsideReading["findings"][number];

export const EARLIER = "2026-05-02T09:00:00.000Z";
export const LAST = "2026-05-04T09:00:00.000Z";

export const site = (more: Partial<OutsideSite> = {}): OutsideSite => ({
  id: "s1",
  host: "www.shop.example",
  name: "Shop",
  project: null,
  reference: null,
  witness: "/",
  expectations: [{ kind: "closed", path: "/admin" }],
  schedule: null,
  notify: true,
  nextAt: null,
  reading: null,
  atWork: null,
  last: null,
  changedBy: "admin@example.com",
  changedAt: "2026-05-01T08:00:00.000Z",
  ...more,
});

export const last = (
  more: Partial<NonNullable<OutsideSite["last"]>> = {},
): NonNullable<OutsideSite["last"]> => ({
  at: LAST,
  verdict: "held",
  held: 1,
  broken: 0,
  unmeasured: 0,
  ...more,
});

export const closed: Finding = {
  key: "closed /admin",
  kind: "closed",
  state: "held",
  seen: "closed",
  params: { path: "/admin", status: 403 },
  since: EARLIER,
  changed: false,
};
export const open: Finding = {
  ...closed,
  state: "broken",
  seen: "open",
  params: { path: "/admin", status: 200 },
  since: LAST,
  changed: true,
};
export const answers: Finding = {
  key: "page /",
  kind: "page",
  state: "held",
  seen: "answers",
  params: { path: "/", status: 200 },
  since: EARLIER,
  changed: false,
};

export const action = (more: Partial<ActionEntry> = {}): ActionEntry => ({
  id: "a1",
  type: "outside.read",
  title: "Read Shop from outside",
  status: "queued",
  phase: null,
  projectName: null,
  serviceName: null,
  createdAt: LAST,
  startedAt: null,
  finishedAt: null,
  error: null,
  hasLog: false,
  actorEmail: "admin@example.com",
  origin: "session",
  originDetail: null,
  ...more,
});

export const refusal = (code: string, message: string, fields?: Record<string, string>) => ({
  error: { code, message, ...(fields && { fields }) },
});

type Scope = Pick<typeof screen, "getByRole" | "getByLabelText">;
export const press = (name: string, scope: Scope = screen) =>
  fireEvent.click(scope.getByRole("button", { name }));
export const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
export const dialog = async () => within(await screen.findByRole("dialog"));
export const isOff = (button: HTMLElement) => button.getAttribute("aria-disabled") === "true";
/** What is said under a control that has a problem. */
export const problemOf = (label: string) => {
  const control = screen.getByLabelText(label);
  return control.getAttribute("aria-invalid") === "true"
    ? document.getElementById(control.getAttribute("aria-describedby") ?? "")?.textContent
    : undefined;
};

export async function expectNoViolation(): Promise<void> {
  const { violations } = await axe.run(document.body, { rules: { "color-contrast": { enabled: false } } });
  const wcag = violations.filter(({ tags }) => tags.some((tag) => tag.startsWith("wcag")));
  expect(wcag.flatMap(({ id, nodes }) => nodes.map(({ html }) => `${id}: ${html.slice(0, 160)}`))).toEqual(
    [],
  );
}
