import { grantRequest } from "@opsifier/contract";
import { asPerson } from "./accounts";
import { argument, type Command, oneArgument, readTextFile, usage } from "./shared";

const permission = grantRequest.omit({ credential: true });
const print = (data: unknown) => ({ data, text: () => JSON.stringify(data, null, 2) });
export const PUBLICATION_COMMAND: Command = {
  name: "publication",
  group: "everyday",
  verbs: ["get", "grant", "revoke"],
  args: "get <project>",
  more: ["publication grant <project> <file>", "publication revoke <project> <branch-id>"],
  async run(c) {
    const method = c.positionals[0],
      api = (await asPerson(c)).api.publication;
    if (method === "get") return print(await api.get(oneArgument(c, 1, "project")));
    const project = argument(c, 1, "project");
    if (method === "revoke") return print(await api.revoke(project, oneArgument(c, 2, "branch-id")));
    if (method !== "grant") throw usage(c.t("cmd.publication"));
    const raw = await readTextFile(c, oneArgument(c, 2, "file"));
    let value: ReturnType<typeof permission.parse>;
    try {
      value = permission.parse(JSON.parse(raw));
    } catch {
      throw usage(c.t("publication.invalidFile"));
    }
    // Refuse a key or a missing session before collecting a host credential.
    await api.get(project);
    const credential = await c.readSecret(c.t("publication.prompt", { project }));
    const request = grantRequest.safeParse({ ...value, credential });
    if (!request.success) throw usage(c.t("publication.invalidCredential"));
    return print(await api.grant(project, request.data));
  },
};
