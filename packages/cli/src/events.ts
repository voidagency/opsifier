import { ClientError } from "@opsifier/client";
import {
  evidenceCategory,
  evidencePageAfter,
  evidenceRetention,
  subscriptionInput,
} from "@opsifier/contract";
import { asPerson } from "./accounts";
import { argument, type Command, oneArgument, readTextFile, usage } from "./shared";

const subscriptionFile = subscriptionInput.omit({ secret: true });
const print = (data: unknown) => ({ data, text: () => JSON.stringify(data, null, 2) });
export const EVENTS_COMMAND: Command = {
  name: "events",
  group: "everyday",
  verbs: ["list", "subscribe", "unsubscribe", "resend", "retention", "export"],
  args: "list <project>",
  more: [
    "events subscribe <project> <file>",
    "events unsubscribe <project> <id>",
    "events resend <project> <id>",
    "events retention <project> <file>",
    "events export <project> <category>",
  ],
  async run(c) {
    const [verb] = c.positionals,
      api = (await asPerson(c)).api.events;
    if (verb === "list") return print(await api.list(oneArgument(c, 1, "project")));
    const project = argument(c, 1, "project"),
      value = oneArgument(c, 2, "value");
    if (verb === "resend") return print(await api.resend(project, value));
    if (verb === "unsubscribe") return print(await api.remove(project, value));
    if (verb === "export") {
      const category = evidenceCategory.safeParse(value);
      if (!category.success) throw usage(c.t("cmd.events"));
      let after: number | null = 0;
      const lines: unknown[] = [];
      do {
        const cursor: number = after;
        const result = evidencePageAfter(cursor).safeParse(await api.export(project, category.data, cursor));
        if (!result.success) throw new ClientError("invalid_response", c.t("events.invalidPage"));
        const page = result.data;
        if (c.mode === "text") c.write(page.jsonl);
        else for (const line of page.jsonl.split("\n")) if (line) lines.push(JSON.parse(line));
        after = page.next;
      } while (after !== null);
      return c.mode === "text" ? undefined : print(lines);
    }
    if (verb !== "subscribe" && verb !== "retention") throw usage(c.t("cmd.events"));
    const raw = await readTextFile(c, value);
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      throw usage(c.t("cmd.events"));
    }
    if (verb === "subscribe") {
      const file = subscriptionFile.safeParse(body);
      if (!file.success) throw usage(c.t("events.invalidFile"));
      await api.list(project);
      const secret = await c.readSecret(c.t("events.prompt", { project }));
      const request = subscriptionInput.safeParse({ ...file.data, secret });
      if (!request.success) throw usage(c.t("events.invalidSecret"));
      return print(await api.add(project, request.data));
    } else {
      const v = evidenceRetention.safeParse(body);
      if (v.success) return print(await api.retain(project, v.data));
    }
    throw usage(c.t("cmd.events"));
  },
};
