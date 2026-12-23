import { ClientError } from "@opsifier/client";
import { linkRequest, maintenanceRequest, reviewRequest } from "@opsifier/contract";
import { asPerson } from "./accounts";
import {
  argument,
  type Command,
  noMoreArguments,
  readTextFile,
  requireYes,
  usage,
  yesOption,
} from "./shared";
export const MAINTENANCE_COMMAND: Command = {
  name: "readiness",
  group: "everyday",
  options: yesOption,
  args: "preview <project>",
  verbs: [
    "review",
    "link",
    "preview",
    "evaluate",
    "show",
    "invalidate",
    "restore",
    "start",
    "status",
    "cancel",
    "resume",
  ],
  more: [
    "readiness review <file>",
    "readiness link <file> --yes",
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
    if (op === "review" || op === "link") {
      noMoreArguments(c, 2);
      const text = await readTextFile(c, project);
      let raw: unknown;
      try {
        if (Buffer.byteLength(text) > 256 * 1024) throw Error();
        raw = JSON.parse(text);
      } catch {
        throw usage(c.t("profile.invalid"));
      }
      const { api } = await asPerson(c);
      if (op === "link") {
        const parsed = linkRequest.safeParse(raw);
        if (!parsed.success) throw usage(c.t("profile.invalid"));
        requireYes(c, c.t("confirm.linkTarget"));
        const data = await api.linkTarget(parsed.data);
        return { data, text: () => JSON.stringify(data, null, 2) };
      }
      const parsed = reviewRequest.safeParse(raw);
      if (!parsed.success) throw usage(c.t("profile.invalid"));
      const data = await api.review(parsed.data);
      return { data, text: () => JSON.stringify(data, null, 2) };
    }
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
