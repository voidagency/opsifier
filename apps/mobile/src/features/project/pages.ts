import type { RouteName } from "@opsifier/client";
import type { ComponentType } from "react";
import type { IconName } from "../../ui/kit/menu";
import { MembersPage } from "./MembersPage";
import { SecurityPage } from "./SecurityPage";
import { SharedVariablesPage } from "./SharedVariablesPage";

export interface ProjectPage {
  key: "environment" | "members" | "security";
  icon: IconName;
  /** The call that fills it: without the right to it, the page isn't offered. */
  reads: RouteName;
  Screen: ComponentType<{ project: string }>;
}

/** The pages of a project, in the order they are offered. */
export const PROJECT_PAGES: readonly ProjectPage[] = [
  { key: "environment", icon: "key-outline", reads: "projectEnv", Screen: SharedVariablesPage },
  { key: "members", icon: "people-outline", reads: "projectMembers", Screen: MembersPage },
  { key: "security", icon: "shield-half-outline", reads: "projectSecurity", Screen: SecurityPage },
];
