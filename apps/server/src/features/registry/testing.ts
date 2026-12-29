import type {
  RegistryAccessWithPassword,
  RegistryOverview,
  ServiceDetail,
  UpdateRegistryAccessRequest,
} from "@opsifier/contract";
import { expect } from "vitest";
import type { TestContextOptions } from "../../testing/harness";
import { type DatabaseTestContext, PROJECT, setupDatabaseTests } from "../databases/testing";
import { findService } from "../services/repo";
import { simulatedZotOf } from "./fake";
import type { SimulatedZot, ZotAnswer } from "./simulated-zot";

export { PROJECT };
export const REGISTRY = "images";
export const REGISTRY_URL = `/projects/${PROJECT}/services/${REGISTRY}/registry`;

export interface RegistryTestContext extends DatabaseTestContext {
  /** Creates the registry and waits for its first deployment. */
  deployRegistry(name?: string): Promise<ServiceDetail>;
  /** The stand-in behind it, to put images in and to ask as anyone. */
  zot(name?: string): SimulatedZot;
  overview(): Promise<RegistryOverview>;
  createAccess(name: string, access: UpdateRegistryAccessRequest): Promise<RegistryAccessWithPassword>;
  /** What the registry answers to one of its users, over the network. */
  as(user: string, password: string, method: string, path: string): ZotAnswer;
}

export async function setupRegistryTests(options: TestContextOptions = {}): Promise<RegistryTestContext> {
  const base = await setupDatabaseTests(options);
  const { api, waitFor, context } = base;

  const zot: RegistryTestContext["zot"] = (name = REGISTRY) => {
    const id = findService(context.deps.db, PROJECT, name)?.id;
    if (id == null) {
      throw new Error(`There is no service named ${name}`);
    }
    return simulatedZotOf(context.deps, id);
  };

  return {
    ...base,
    zot,
    deployRegistry: async (name = REGISTRY) => {
      const created = await api<ServiceDetail>(`/projects/${PROJECT}/registries`, "POST", { name });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const deployment = created.body.activeAction;
      if (deployment === null) {
        throw new Error("Creating a registry should have started a deployment");
      }
      const finished = await waitFor(deployment.id);
      expect(finished.status, finished.log).toBe("succeeded");
      return (await api<ServiceDetail>(`/projects/${PROJECT}/services/${name}`)).body;
    },
    overview: async () => {
      const read = await api<RegistryOverview>(REGISTRY_URL);
      expect(read.status, JSON.stringify(read.body)).toBe(200);
      return read.body;
    },
    createAccess: async (name, access) => {
      const made = await api<RegistryAccessWithPassword>(`${REGISTRY_URL}/accesses`, "POST", {
        name,
        ...access,
      });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      return made.body;
    },
    as: (user, password, method, path) =>
      zot().answer({
        method,
        path,
        headers: { authorization: `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}` },
        body: "",
      }),
  };
}
