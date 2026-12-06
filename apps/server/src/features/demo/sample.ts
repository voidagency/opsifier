import { randomBytes } from "node:crypto";
import { nanoid } from "nanoid";
import { hashPassword } from "../../core/auth";
import type { AppDeps } from "../../core/context";
import { users } from "../../core/db/schema";
import { insertUser } from "../access/repo";
import { createProject } from "../projects/service";
import { setServerPurpose } from "../server-purpose/service";
import { enqueueInstallDeploy, installTemplate } from "../templates/service";

/** Projects a visitor finds, each with templates from the catalogue and the names of their services. */
const SAMPLE_PROJECTS: readonly {
  project: string;
  templates: readonly { id: string; services: Record<string, string> }[];
}[] = [
  { project: "blog", templates: [{ id: "ghost", services: { db: "ghost-db", app: "ghost" } }] },
  { project: "monitoring", templates: [{ id: "uptime-kuma", services: { app: "uptime-kuma" } }] },
  {
    project: "apps",
    templates: [
      { id: "it-tools", services: { app: "it-tools" } },
      { id: "umami", services: { db: "umami-db", app: "umami" } },
    ],
  },
];

/**
 * The demonstration's accounts, made before anything checks whether the panel has been claimed. The
 * visitors' account is an administrator, so the whole panel can be seen, without two-factor
 * authentication: its password is public and nothing can be changed with it but the services. The
 * owner exists because every panel has one, with a password nobody knows: no visitor gets the rights
 * over the server itself that only the owner holds.
 */
export async function seedDemoAccounts(deps: Pick<AppDeps, "db" | "config" | "now">): Promise<void> {
  const demo = deps.config.demo;
  if (demo === null || deps.db.select({ id: users.id }).from(users).limit(1).get() !== undefined) {
    return;
  }
  const domain = demo.email.slice(demo.email.lastIndexOf("@") + 1);
  const ownerEmail = demo.email === `owner@${domain}` ? `panel-owner@${domain}` : `owner@${domain}`;
  const now = new Date(deps.now());
  insertUser(deps.db, {
    id: nanoid(),
    email: ownerEmail,
    name: "Owner",
    passwordHash: await hashPassword(randomBytes(32).toString("base64url")),
    role: "admin",
    isOwner: true,
    createdAt: now,
    updatedAt: now,
  });
  insertUser(deps.db, {
    id: nanoid(),
    email: demo.email,
    name: "Demo",
    passwordHash: await hashPassword(demo.password),
    role: "admin",
    createdAt: now,
    updatedAt: now,
  });
}

/**
 * The sample projects, installed from the catalogue and deployed on the simulated driver, on a server
 * already said to be in production: otherwise the panel would ask every visitor what it is for, and
 * refuse their answer.
 */
export async function seedDemoProjects(deps: AppDeps): Promise<void> {
  const actor = deps.config.demo?.email;
  // Before any project: nothing is published yet, which is what the confirmation counts.
  await setServerPurpose(deps, { purpose: "production", confirm: "PUBLIC 0" }, actor);
  for (const { project, templates } of SAMPLE_PROJECTS) {
    await createProject(deps, { name: project }, actor);
    for (const template of templates) {
      const install = await installTemplate(
        deps,
        project,
        {
          source: { type: "catalogue", id: template.id },
          services: Object.fromEntries(
            Object.entries(template.services).map(([key, name]) => [key, { name }]),
          ),
        },
        actor,
      );
      enqueueInstallDeploy(deps, project, install.id, { scope: "all" }, actor);
    }
  }
}
