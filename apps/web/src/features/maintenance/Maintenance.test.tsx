// @vitest-environment jsdom
import "../../testing/browser-stubs";
import { fireEvent, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { installFakeServer, renderApp, resetApp } from "../../testing/appHarness";

afterEach(resetApp);

it("shows the selected event count even with zero 5xx and keeps an unconfigured copy blocked", async () => {
  const from = "2026-01-01T00:00:00.000Z",
    to = "2026-01-02T00:00:00.000Z";
  const project = { name: "shop", createdAt: from, services: [] };
  installFakeServer({
    "GET /projects": { projects: [project] },
    "GET /projects/shop": project,
    "GET /projects/shop/env": { names: [] },
    "GET /projects/shop/schema": { services: [] },
    "GET /projects/shop/members": { members: [] },
    "POST /maintenance/review": {
      rows: [
        {
          id: "c".repeat(64),
          ref: "case-1",
          observedAt: from,
          expiresAt: to,
          project: null,
          serviceId: null,
          sourceId: null,
          state: "absent",
          reason: "no_target",
          role: "administrator",
          nextAction: "check_inventory",
          canExecute: false,
          missing: ["identity"],
        },
      ],
    },
    "POST /projects/shop/maintenance": {
      preview: {
        id: "plan",
        actor: "operator",
        projectCreatedAt: from,
        source: "primary",
        target: "test",
        family: "mysql",
        version: "8.0.35",
        revision: "r1",
        connection: "web",
        policy: "sample",
        exclusions: [],
        estimatedBytes: 100,
        availableBytes: 200,
        expiresAt: to,
        blockers: [],
      },
      preparation: {
        state: "blocked",
        authorized: false,
        reason: "engine_rule_unavailable",
        role: "server_operator",
        nextAction: "configure_engine_rule",
        prerequisite: "matching_engine_rule",
      },
      rules: ["missing"],
      copies: [],
      decisions: [
        {
          id: "a".repeat(64),
          rule: "missing",
          ruleVersion: "v2",
          source: "gateway",
          target: "web",
          environment: "production",
          revision: "r1",
          kind: "logs",
          observedAt: to,
          expiresAt: to,
          recordedAt: to,
          verdict: "fail",
          reason: "threshold_reached",
          changes: [],
          values: {
            from,
            to,
            zone: "UTC",
            metric: "errorRate",
            filter: "public-v2",
            event: 404,
            threshold: 2,
            unit: "percent",
            operator: "<",
            expected: 24,
            covered: 24,
            rejected: 0,
            events: 49,
            errors: 0,
            requests: 855,
            percent: "5.73",
          },
        },
      ],
    },
  });
  renderApp("/projects/shop/settings");
  fireEvent.click(await screen.findByText("Review multiple projects"));
  fireEvent.change(screen.getByLabelText(/Paste a JSON request/), {
    target: {
      value: JSON.stringify({
        op: "targets",
        rows: [
          {
            ref: "case-1",
            trackerProject: "store",
            provider: "gitlab",
            repository: "examplelabs/shop",
            branch: "main",
            role: "staging",
            environment: "staging",
            service: "web",
            serviceId: "11111111-1111-4111-8111-111111111111",
          },
        ],
      }),
    },
  });
  fireEvent.click(screen.getByRole("button", { name: "Review" }));
  expect(await screen.findByText(/no_target/, { selector: "p" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Add reference to profile" })).toBeNull();
  fireEvent.click(await screen.findByRole("button", { name: "Preview staging copy" }));
  expect(await screen.findByText(/Ask the server operator to configure/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Start approved copy" })).toBeNull();
  expect(screen.getByText(/49 of 855 \(5\.73%\)/)).toBeTruthy();
  expect(screen.getByText(/UTC.*404.*< 2%/, { selector: "span" })).toBeTruthy();
});
