import { expect } from "vitest";
import { call, signInMember, TEST_ORIGIN } from "../../../testing/harness";
import { PROJECT, REGISTRY, type RegistryTestContext } from "../testing";
import { type Finished, type Send, sharing } from "./testing";

type Role = "viewer" | "operator" | "maintainer";

/** What the tests of one server do with its registry and with the apps of other projects. */
export function workingOn(test: () => RegistryTestContext) {
  const send: Send = <T>(method: string, path: string, body?: unknown) => test().api<T>(path, method, body);
  const { setImage } = sharing(send);

  const makeApp = async (path: string): Promise<void> => {
    const [project = "", name = ""] = path.split("/");
    await send("POST", "/projects", { name: project });
    const made = await send("POST", `/projects/${project}/services`, { name });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
  };

  const deploy = async (path: string, body?: unknown): Promise<Finished> => {
    const [project, name] = path.split("/");
    return (await test().run(`/projects/${project}/services/${name}/deploy`, "POST", body)) as Finished;
  };

  return {
    send,
    makeApp,
    deploy,

    /** An app that runs an image, saved and deployed. */
    running: async (path: string, image: string, more?: object): Promise<Finished> => {
      await makeApp(path);
      const saved = await setImage(path, image, more);
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
      const deployed = await deploy(path);
      expect(deployed.status, deployed.log).toBe("succeeded");
      return deployed;
    },

    /** Has the registry answer on these addresses and no other, the first of them its main one. */
    answerOn: async (...hosts: string[]): Promise<void> => {
      const url = `/projects/${PROJECT}/services/${REGISTRY}/domains`;
      const { domains } = (await send<{ domains: Array<{ id: string }> }>("GET", url)).body;
      for (const { id } of domains) {
        expect((await send("DELETE", `${url}/${id}`)).status).toBeLessThan(300);
      }
      for (const host of hosts) {
        const added = await send("POST", url, { host, port: 5000 });
        expect(added.status, JSON.stringify(added.body)).toBe(201);
      }
    },

    /** Somebody with these roles, and what they can do. */
    member: async (...projects: Array<[string, Role]>): Promise<Send> => {
      const cookie = await signInMember(
        test().context.app,
        test().cookie,
        `${projects.map((pair) => pair.join("-")).join("-")}@example.com`,
        projects.map(([project, role]) => ({ project, role })),
      );
      return <T>(method: string, path: string, body?: unknown) =>
        call<T>(test().context.app, `/api/v1${path}`, { method, body, cookie, origin: TEST_ORIGIN });
    },
  };
}
