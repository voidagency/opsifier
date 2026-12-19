import { panelProfile, projectManifest } from "@opsifier/contract";
import { parseProfileFile } from "@opsifier/contract/profile-files";
import { asPerson } from "./accounts";
import { argument, type Command, type CommandContext, oneArgument, readTextFile, usage } from "./shared";

const print = (data: unknown) => ({ data, text: () => JSON.stringify(data, null, 2) });
async function fromFile(c: CommandContext, file: string, manifest: boolean) {
  const text = await readTextFile(c, file);
  try {
    if (Buffer.byteLength(text) > 128 * 1024) throw Error();
    const value = parseProfileFile(text);
    const result = (manifest ? projectManifest : panelProfile).safeParse(value);
    if (result.success) return result.data;
    const missing = result.error.issues.map((i) => i.path.join(".")).filter((p) => /^[a-zA-Z0-9.]+$/.test(p));
    throw usage([c.t("profile.invalid"), ...missing].join(" "));
  } catch (e) {
    if (e instanceof Error && e.message.startsWith(c.t("profile.invalid"))) throw e;
    throw usage(c.t("profile.invalid"));
  }
}
export const MANIFEST_COMMAND: Command = {
  name: "manifest",
  group: "everyday",
  verbs: ["validate"],
  args: "validate <file>",
  more: ["manifest validate <project> <branch-id>"],
  async run(c) {
    if (c.positionals[0] !== "validate") throw usage(c.t("profile.invalid"));
    const value = argument(c, 1, "file");
    if (c.positionals.length === 2) return print(await fromFile(c, value, true));
    const branch = oneArgument(c, 2, "branch-id");
    const { api } = await asPerson(c);
    return print(await api.profile.validate(value, branch));
  },
};
export const PROFILE_COMMAND: Command = {
  name: "project",
  group: "everyday",
  verbs: ["profile"],
  args: "profile get <project>",
  more: ["project profile set <project> <file>"],
  async run(c) {
    if (c.positionals[0] !== "profile") throw usage(c.t("profile.invalid"));
    if (c.positionals[1] === "get") return print(await c.api.profile.get(oneArgument(c, 2, "project")));
    if (c.positionals[1] !== "set") throw usage(c.t("profile.invalid"));
    const project = argument(c, 2, "project");
    const data = await fromFile(c, oneArgument(c, 3, "file"), false);
    const { api } = await asPerson(c);
    return print(await api.profile.set(project, panelProfile.parse(data)));
  },
};
