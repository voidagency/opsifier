import type { OutsideDelivery, OutsideProgram, OutsideProgramState } from "@opsifier/contract";
import { EARLIER, LAST } from "../outside-sites/testing";

/** Programs and deliveries as the server answers them, for the tests of these pages. */

export const state = (more: Partial<OutsideProgramState> = {}): OutsideProgramState => ({
  standing: "ready",
  delivers: true,
  counts: false,
  seenAt: LAST,
  version: "1.3.0",
  versionAt: EARLIER,
  versions: "1.*",
  ...more,
});

export const program = (more: Partial<OutsideProgram> = {}): OutsideProgram => ({
  steps: {
    current: "cat current/VERSION",
    prepare: "./backup",
    deliver: './deploy "$VERSION"',
    back: './restore "$SAVED"\n./deploy "$VERSION"',
    logs: null,
  },
  versions: "1.*",
  stepMinutes: 20,
  settleMinutes: 3,
  text: "#!/bin/sh\n# Shop, www.shop.example: puts its new versions online, for Opsifier.\n",
  digest: "ab".repeat(32),
  folder: ".opsifier/www.shop.example",
  source: "https://panel.example.com/api/v1/outside-programs/mine",
  key: { madeAt: EARLIER, madeBy: "ada@example.com" },
  state: state(),
  changedBy: "ada@example.com",
  changedAt: EARLIER,
  ...more,
});

export const delivery = (more: Partial<OutsideDelivery> = {}): OutsideDelivery => ({
  id: "d1",
  kind: "deliver",
  version: "1.3.0",
  previous: "1.2.0",
  status: "delivered",
  reason: null,
  trouble: null,
  params: {},
  worse: [],
  already: [],
  steps: [],
  note: null,
  askedBy: "ada@example.com",
  at: EARLIER,
  endedAt: LAST,
  canGoBack: false,
  ...more,
});

/** One step that is over, and well. */
export const stepDone = (step: OutsideDelivery["steps"][number]["step"]) => ({
  step,
  at: EARLIER,
  endedAt: LAST,
  exitCode: 0,
});
