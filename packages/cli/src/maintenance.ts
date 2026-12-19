import { ClientError } from "@opsifier/client";
import { maintenanceRequest } from "@opsifier/contract";
import { asPerson } from "./accounts";
import { argument, type Command, noMoreArguments, usage } from "./shared";
export const MAINTENANCE_COMMAND: Command = {
  name: "readiness",
  group: "everyday",
  args: "preview <project>",
  verbs: ["preview", "evaluate", "show", "invalidate", "restore", "start", "status", "cancel", "resume"],
  more: [
    "readiness start <project> <order> <plan>",
    "readiness status <project> <id>",
    "readiness resume <project> <id>",
    "readiness cancel <project> <id>",
    "readiness evaluate <project> <rule>",
    "readiness show <project> <id>",
    "readiness invalidate <project> <id>",
    "readiness restore <project> <id>",
  ],
  async run(c) {
    const op = argument(c, 0, "operation"),
      project = argument(c, 1, "project");
    noMoreArguments(c, op === "preview" ? 2 : op === "start" ? 4 : 3);
    const input = maintenanceRequest.safeParse(
      op === "start"
        ? { op, order: c.positionals[2], plan: c.positionals[3] }
        : op === "preview"
          ? { op }
          : op === "evaluate"
            ? { op, rule: c.positionals[2] }
            : { op, id: c.positionals[2] },
    );
    if (!input.success) throw usage(c.t("cmd.readiness"));
    const { api } = await asPerson(c);
    const data = await api.readiness(project, input.data);
    const current = data.decisions[0];
    if (op === "evaluate" && (current?.verdict !== "pass" || current.changes.at(-1)?.invalid)) {
      c.print(JSON.stringify(data, null, 2));
      throw new ClientError("tests_failed", c.t("cmd.readiness"));
    }
    return { data, text: () => JSON.stringify(data, null, 2) };
  },
};
