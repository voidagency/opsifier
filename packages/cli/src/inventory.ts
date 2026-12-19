import { type TrackedBranch, trackBranchRequest } from "@opsifier/contract";
import { asPerson } from "./accounts";
import {
  argument,
  type Command,
  type Form,
  noMoreArguments,
  oneArgument,
  readTextFile,
  requireYes,
  runForm,
  usage,
  yesOption,
} from "./shared";
import { waitForAction } from "./wait";

const branchText = (b: TrackedBranch) =>
  [
    [b.id, b.provider, b.repository, b.branch, b.commit ?? "-", b.checkedAt ?? "-", b.error ?? ""].join("\t"),
    ...b.findings.map((f) =>
      [f.directory, f.name, f.version, f.advisory, f.severity, f.fix ?? f.decision].join("\t"),
    ),
  ].join("\n");

const find: Form = {
  async run(c, start) {
    const commit = c.positionals[0] === "at" ? argument(c, start, "commit") : undefined;
    const n = commit === undefined ? start : start + 1;
    const name = argument(c, n, "package");
    noMoreArguments(c, n + 2);
    const data = await c.api.inventory.find(name, c.positionals[n + 1], commit);
    return {
      data,
      text: () =>
        data.items
          .map((p) =>
            [
              p.projectName,
              p.repository,
              p.branch,
              p.commit,
              p.directory,
              p.name,
              p.version,
              p.kind,
              p.stale ? c.t("inventory.stale") : "",
            ].join("\t"),
          )
          .join("\n") || c.t("inventory.empty"),
    };
  },
};
const forms: Record<string, Form> = {
  find,
  at: find,
  list: {
    async run(c, n) {
      const data = await c.api.inventory.list(oneArgument(c, n, "project"));
      return { data, text: () => data.items.map(branchText).join("\n") || c.t("inventory.empty") };
    },
  },
  add: {
    async run(c, n) {
      const project = argument(c, n, "project");
      const raw = await readTextFile(c, oneArgument(c, n + 1, "file"));
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw usage(c.t("inventory.invalid"));
      }
      const input = trackBranchRequest.safeParse(parsed);
      if (!input.success) throw usage(c.t("inventory.invalid"));
      const { api } = await asPerson(c);
      const data = await api.inventory.add(project, input.data);
      return { data, text: () => branchText(data) };
    },
  },
  remove: {
    flags: ["yes"],
    async run(c, n) {
      const project = argument(c, n, "project");
      const id = oneArgument(c, n + 1, "id");
      requireYes(c, c.t("inventory.confirm"));
      const { api } = await asPerson(c);
      await api.inventory.remove(project, id);
      return { data: { id, removed: true }, text: () => c.t("inventory.removed") };
    },
  },
  audit: {
    async run(c, n) {
      const project = argument(c, n, "project");
      const id = oneArgument(c, n + 1, "id");
      const job = await c.api.inventory.audit(project, id);
      await waitForAction(c, job, project);
      const data = await c.api.inventory.history(project, id);
      return {
        data,
        text: () =>
          data.items
            .map((r) => [r.commit, r.checkedAt, `+${r.added.length}`, `-${r.fixed.length}`].join("\t"))
            .join("\n"),
      };
    },
  },
};
export const INVENTORY_COMMAND: Command = {
  name: "inventory",
  group: "everyday",
  args: "find <package> [range]",
  verbs: Object.keys(forms),
  more: [
    "inventory at <commit> <package> [range]",
    "inventory list <project>",
    "inventory add <project> <file>",
    "inventory audit <project> <id>",
    "inventory remove <project> <id> --yes",
  ],
  options: yesOption,
  run: (c) => runForm(c, "inventory", forms),
};
