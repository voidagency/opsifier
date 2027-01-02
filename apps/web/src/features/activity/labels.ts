import type { ActionEntry } from "@opsifier/contract";
import type { TFunction } from "i18next";
import type { PictogramName } from "../../ui";

const typePictograms: Readonly<Record<string, PictogramName>> = {
  "service.deploy": "deployment",
  "service.rollback": "restore",
  "service.checked-deploy": "deployment",
  "service.checked-revert": "restore",
  "service.checked-deploy-settings": "settings",
  "service.source": "git",
  "service.env": "environment",
  "project.env": "environment",
  "service.env-reveal": "environment",
  "project.env-reveal": "environment",
  "project.duplicate": "duplicate",
  "project.move": "node",
  "project.expiry": "schedule",
  "service.domains": "domain",
  "service.redirects": "redirect",
  "service.security": "access",
  "service.security-reveal": "access",
  "service.maintenance": "maintenance",
  "service.console": "console",
  "service.scripts": "console",
  "service.script": "console",
  "service.resources": "cpu",
  "service.mounts": "volume",
  "service.file-source": "node",
  "service.files-compare": "volume",
  "service.files-copy": "volume",
  "service.deploy-settings": "settings",
  "service.ports": "port",
  "service.scan": "vulnerability",
  "service.pages-check": "test",
  "service.ready-check": "test",
  "service.load-check": "test",
  "service.tests-run": "test",
  "service.tests-settings": "test",
  "box.dependencies-check": "dependency",
  "box.dependencies-update": "dependency",
  "box.repository": "git",
  "box.repository-clone": "git",
  "box.repository-pull": "git",
  "box.repository-switch": "git",
  "box.repository-commit": "git",
  "box.repository-push": "git",
  "dns.account": "access",
  "database.password": "access",
  "database.password-recovery": "access",
  "database.reveal": "access",
  "database.expose": "port",
  "database.settings": "settings",
  "registry.access": "access",
  "registry.access-ended": "access",
  "registry.share": "access",
  "studio.settings": "settings",
  "server.attack-watch": "vulnerability",
  "image.reveal": "environment",
  "image.secret": "access",
  "image.key": "access",
  "service.mailbox": "mailbox",
  "pipeline.settings": "settings",
  "pipeline.project": "settings",
  "pipeline.environment": "settings",
  "pipeline.refused": "access",
  "pipeline.stop": "maintenance",
  "sandbox.settings": "settings",
  "outside.read": "test",
  "outside.deliver": "deployment",
  "outside.version": "test",
  "outside.program": "settings",
  "outside.count": "test",
  "series.run": "test",
  "panel.update": "deployment",
  "panel.rollback": "restore",
};

const familyPictograms: Readonly<Record<string, PictogramName>> = {
  auth: "user",
  project: "template",
  service: "app",
  database: "postgres",
  registry: "registry",
  backup: "backup",
  domain: "domain",
  dns: "domain",
  "direct-visitors": "domain",
  certificate: "certificate",
  template: "template",
  compose: "compose",
  system: "node",
  node: "node",
  "private-network": "network",
  pipeline: "deployment",
  sandbox: "box",
  outside: "domain",
  studio: "editor",
  image: "image",
};

/** What an action is about, drawn: by its type, then by the kind of thing it acts on. */
export function actionPictogram(type: string): PictogramName {
  return typePictograms[type] ?? familyPictograms[type.split(".")[0] ?? ""] ?? "activity";
}

/** The interface's words for an action, falling back to the title stored with it. */
export function actionLabel(action: Pick<ActionEntry, "type" | "title">, t: TFunction): string {
  return t(`types.${action.type}`, { ns: "activity", defaultValue: action.title });
}

/** The step an action is on, or the last one it reached. Null for work too short to have steps. */
export function actionPhase(action: Pick<ActionEntry, "phase">, t: TFunction): string | null {
  return action.phase === null
    ? null
    : t(`phases.${action.phase}`, { ns: "activity", defaultValue: action.phase });
}

export function actionTarget(action: Pick<ActionEntry, "projectName" | "serviceName">): string | null {
  return action.projectName === null
    ? null
    : action.serviceName === null
      ? action.projectName
      : `${action.projectName}/${action.serviceName}`;
}
