import { ClientError } from "@opsifier/client";
import { requestChecks } from "@opsifier/contract";
import { asPerson } from "./accounts";
import { argument, type Command, noMoreArguments, usage } from "./shared";
import { endedAction, followAction } from "./wait";
export const CHECKS_COMMAND: Command = {
  name: "checks",
  group: "everyday",
  verbs: ["run", "baseline", "diff"],
  args: "run <project> <service> <branch-id> [target] [tests]",
  more: [
    "checks baseline <project> <service> <branch-id> [target] [tests]",
    "checks diff <project> <service> <branch-id> [target] [tests]",
  ],
  async run(c) {
    const project = argument(c, 1, "project"),
      service = argument(c, 2, "service"),
      branchId = argument(c, 3, "branch-id");
    const [mode, , , , target, extra = "none"] = c.positionals;
    noMoreArguments(c, 6);
    const input = requestChecks.safeParse({
      mode,
      service,
      branchId,
      target,
      critical: ["critical", "all"].includes(extra),
      suite: ["suite", "all"].includes(extra),
    });
    if (!input.success || !["none", "suite", "critical", "all"].includes(extra))
      throw usage(c.t("cmd.checks"));
    const session = { ...c, ...(await asPerson(c)) };
    const job = await session.api.checks.run(project, input.data);
    const finished = await followAction(session, job, project);
    const data = (await session.api.checks.list(project, job.id)).items.find((r) => r.id === job.id);
    if (!data) return endedAction(c, finished, project);
    if (finished.status !== "succeeded") {
      c.print(JSON.stringify(data, null, 2));
      throw new ClientError("action_failed", c.t("cmd.checks"));
    }
    return { data, text: () => JSON.stringify(data, null, 2) };
  },
};
