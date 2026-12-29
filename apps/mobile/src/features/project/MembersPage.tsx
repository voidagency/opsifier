import {
  effectiveProjectRole,
  type ProjectMember,
  type ProjectMemberRole,
  type ProjectRole,
  projectRoleRank,
  projectRoles,
} from "@opsifier/contract";
import { useState } from "react";
import { type Translate, useI18n } from "../../i18n/I18nProvider";
import { useCall, useMay, useServerQuery } from "../../state/use-server-query";
import { Button, EmptyRow, Muted, Row, Section } from "../../ui/components";
import { ChoiceRows } from "../../ui/kit/fields";
import { confirm, showMenu } from "../../ui/kit/menu";
import { QueryPart } from "../../ui/kit/QueryPart";
import { QueryScreen } from "../../ui/kit/QueryScreen";
import { Rows } from "../../ui/kit/Rows";
import { Sheet } from "../../ui/kit/sheet";

const rankOf = (role: ProjectMemberRole | null): number =>
  role === "admin" ? projectRoles.length + 1 : projectRoleRank(role);

/** Who reaches the project, and with what role. */
export function MembersPage({ project }: { project: string }) {
  const { t } = useI18n();
  const may = useMay();
  const [adding, setAdding] = useState(false);
  const key = ["project-members", project];
  const members = useServerQuery(key, (api) => api.server.members(project));
  const change = useCall(
    (api, { user, role }: { user: string; role: ProjectRole | null }) =>
      api.server.setMember(project, user, role),
    { refresh: [key], done: t("project.members.saved") },
  );
  const mayChange = may("setProjectMember", project);

  const give = async (member: ProjectMember, role: ProjectRole | null) => {
    const after = effectiveProjectRole(member.allProjects, role);
    // Less than before cuts the person off at once: that is asked first.
    if (rankOf(after) < rankOf(member.role)) {
      const sure = await confirm(t, {
        title: t(after === null ? "project.members.removeTitle" : "project.members.lowerTitle", {
          email: member.email,
          project,
        }),
        body: t("project.members.lowerText"),
        action: t(after === null ? "project.members.remove" : "project.members.lower"),
        destructive: true,
      });
      if (!sure) {
        return;
      }
    }
    change.mutate({ user: member.id, role });
  };
  const choose = (member: ProjectMember) =>
    showMenu(
      t,
      [
        ...projectRoles
          .filter((role) => role !== member.grant)
          .map((role) => ({
            label: t(`project.members.roles.${role}`),
            onPress: () => {
              give(member, role).catch(() => undefined);
            },
          })),
        member.grant === null
          ? null
          : {
              label: t("project.members.remove"),
              destructive: true,
              onPress: () => {
                give(member, null).catch(() => undefined);
              },
            },
      ],
      member.email,
    );

  return (
    <QueryScreen query={members}>
      {(data) => (
        <>
          <Muted>{t("project.members.lead")}</Muted>
          {mayChange ? <Button label={t("project.members.add")} onPress={() => setAdding(true)} /> : null}
          <Section>
            <Rows items={data.members} keyOf={(member) => member.id}>
              {(member) => (
                <Row
                  title={member.name === "" ? member.email : member.name}
                  subtitle={[
                    member.name === "" ? null : member.email,
                    howOf(t, member),
                    member.active ? null : t("project.members.inactive"),
                  ]
                    .filter((part) => part !== null)
                    .join(" · ")}
                  right={<Muted>{t(`project.members.roles.${member.role}`)}</Muted>}
                  onPress={mayChange && !member.administrator ? () => choose(member) : undefined}
                />
              )}
            </Rows>
          </Section>
          {adding ? (
            <AddMember
              project={project}
              there={data.members}
              busy={change.isPending}
              onAdd={(user, role) => {
                change.mutate({ user, role });
                setAdding(false);
              }}
              onClose={() => setAdding(false)}
            />
          ) : null}
        </>
      )}
    </QueryScreen>
  );
}

const howOf = (t: Translate, member: ProjectMember): string =>
  member.administrator
    ? t("project.members.asAdministrator")
    : member.grant !== null
      ? t("project.members.ownRole")
      : t("project.members.everyProject", {
          role: member.allProjects === null ? "–" : t(`project.members.roles.${member.allProjects}`),
        });

function AddMember({
  project,
  there,
  busy,
  onAdd,
  onClose,
}: {
  project: string;
  there: readonly ProjectMember[];
  busy: boolean;
  onAdd: (user: string, role: ProjectRole) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const users = useServerQuery(["users"], (api) => api.users());
  const [user, setUser] = useState<string | null>(null);
  const [role, setRole] = useState<ProjectRole>("viewer");
  const known = new Set(there.map((member) => member.id));
  return (
    <Sheet
      title={`${t("project.members.add")} · ${project}`}
      onClose={onClose}
      footer={
        <Button
          label={t("project.members.add")}
          loading={busy}
          disabled={user === null}
          onPress={() => user !== null && onAdd(user, role)}
        />
      }
    >
      <Section title={t("project.members.account")}>
        <QueryPart query={users}>
          {(data) => {
            const others = data.users.filter((one) => !known.has(one.id));
            return others.length === 0 ? (
              <EmptyRow text={t("project.members.nobody")} />
            ) : (
              <ChoiceRows
                options={others.map((one) => ({
                  value: one.id,
                  label: one.name === "" ? one.email : one.name,
                  detail: one.name === "" ? undefined : one.email,
                }))}
                value={user}
                onChange={setUser}
              />
            );
          }}
        </QueryPart>
      </Section>
      <Section title={t("project.members.role")}>
        <ChoiceRows
          options={projectRoles.map((value) => ({
            value,
            label: t(`project.members.roles.${value}`),
            detail: t(`project.members.about.${value}`),
          }))}
          value={role}
          onChange={setRole}
        />
      </Section>
    </Sheet>
  );
}
