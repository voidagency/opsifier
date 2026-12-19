import { scenarioDecision, startScenario } from "@opsifier/contract";
import { asPerson } from "./accounts";
import { argument, type Command, type CommandContext, oneArgument, readTextFile, usage } from "./shared";

function ref(c: CommandContext, n: number) {
  const [project, id, ...extra] = oneArgument(c, n, "project/id").split("/");
  if (!project || !id || extra.length) throw usage(c.t("execution.invalid"));
  return { project, id };
}
const show = (data: unknown) => ({ data, text: () => JSON.stringify(data, null, 2) });
export const APPROVE_COMMAND: Command = {
  name: "approve",
  group: "everyday",
  args: "<project/id> --comment <reason> [--refuse]",
  options: {
    comment: { type: "string", description: "flag.comment" },
    refuse: { type: "boolean", description: "flag.refuse" },
  },
  async run(c) {
    const { project, id } = ref(c, 0);
    const parsed = scenarioDecision.safeParse({ approve: c.flags.refuse !== true, comment: c.flags.comment });
    if (!parsed.success) throw usage(c.t("execution.invalid"));
    const { api } = await asPerson(c);
    return show(await api.executions.decide(project, id, parsed.data.approve, parsed.data.comment));
  },
};
export const EXECUTIONS_COMMAND: Command = {
  name: "executions",
  group: "everyday",
  args: "list <project>",
  verbs: ["list", "start", "show", "export", "resume", "abandon"],
  more: [
    "executions start <project> <file>",
    "executions show <project/id>",
    "executions export <project/id>",
    "executions resume <project/id>",
    "executions abandon <project/id>",
  ],
  async run(c) {
    const mode = argument(c, 0, "mode"),
      api = c.api.executions;
    if (mode === "list") return show(await api.list(oneArgument(c, 1, "project")));
    if (mode === "start") {
      const project = argument(c, 1, "project"),
        file = await readTextFile(c, oneArgument(c, 2, "file"));
      let input: ReturnType<typeof startScenario.parse>;
      try {
        input = startScenario.parse(JSON.parse(file));
      } catch {
        throw usage(c.t("execution.invalid"));
      }
      const person = await asPerson(c);
      return show(await person.api.executions.start(project, input));
    }
    const { project, id } = ref(c, 1);
    if (mode === "show") return show(await api.get(project, id));
    if (mode === "resume" || mode === "abandon") {
      const person = await asPerson(c);
      return show(await person.api.executions.control(project, id, mode));
    }
    if (mode === "export") {
      const data = await api.archive(project, id);
      return { data, text: () => data.jsonl };
    }
    throw usage(c.t("execution.invalid"));
  },
};
