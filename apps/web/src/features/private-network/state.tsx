import type { PrivateLink, PrivateServer, PrivateServerState } from "@opsifier/contract";
import { useTranslation } from "react-i18next";
import { formatRelativeTime } from "../../lib/format";
import { Lamp, type VisualState } from "../../ui";
import { useServerName } from "../nodes/servers";

const LAMP_OF: Record<PrivateServerState, VisualState> = {
  off: "stopped",
  starting: "progress",
  up: "running",
  failed: "failed",
  unknown: "unknown",
};

export const isServerSettling = ({ state }: PrivateServer): boolean => state === "starting";

/** Where one server stands, in a lamp and a word. */
export function ServerState({ server }: { server: PrivateServer }) {
  const { t } = useTranslation("private-network");
  return <Lamp state={LAMP_OF[server.state]} label={t(`state.${server.state}`)} showLabel />;
}

/** What keeps a server off the network, and what somebody can do about it. */
export function useServerProblem(): (server: PrivateServer) => string | null {
  const { t } = useTranslation("private-network");
  const nameOf = useServerName();
  return ({ server, port, problem }) =>
    problem === null
      ? null
      : [
          t(`problem.${problem.code}`, { server: nameOf(server), port }),
          // Whoever may not look after the servers isn't told what the program said.
          problem.code === "no_wireguard" ? null : problem.detail,
        ]
          .filter((part) => part !== null)
          .join(" ");
}

const LAMP_OF_LINK = {
  unknown: "unknown",
  meet: "running",
  starting: "progress",
  apart: "failed",
} as const satisfies Record<string, VisualState>;

function saidOf(
  { connected }: PrivateLink,
  states: ReadonlyArray<PrivateServerState | undefined>,
): keyof typeof LAMP_OF_LINK {
  if (connected === null) {
    return "unknown";
  }
  if (connected) {
    return "meet";
  }
  return states.includes("starting") && !states.includes("failed") ? "starting" : "apart";
}

/** Whether two servers meet. When they don't, what to open so that they do. */
export function LinkState({ link, servers }: { link: PrivateLink; servers: readonly PrivateServer[] }) {
  const { t, i18n } = useTranslation("private-network");
  const nameOf = useServerName();
  const [one, other] = link.servers;
  const names = { one: nameOf(one), other: nameOf(other) };
  const portOf = (name: string) => servers.find(({ server }) => server === name)?.port;
  const states = link.servers.map((name) => servers.find(({ server }) => server === name)?.state);
  const said = saidOf(link, states);
  return (
    <div className="flex gap-2 text-sm">
      <span className="flex h-5 shrink-0 items-center">
        <Lamp state={LAMP_OF_LINK[said]} decorative />
      </span>
      <div className="grid min-w-0 gap-1">
        <span className="flex flex-wrap gap-x-2 gap-y-0.5">
          <span>{t(`link.${said}`, names)}</span>
          {link.lastSeenAt !== null && (
            <span className="text-muted">
              {t("link.seen", { when: formatRelativeTime(link.lastSeenAt, i18n.language) })}
            </span>
          )}
        </span>
        {/* One that says what is wrong with it is not a matter of ports. */}
        {said === "apart" && states.every((state) => state === "up") && (
          <p className="max-w-[70ch] text-muted">
            {t("link.door", { ...names, onePort: portOf(one), otherPort: portOf(other) })}
          </p>
        )}
      </div>
    </div>
  );
}

/** The sentences of what is wrong, then each pair of servers. */
export function NetworkLinks({
  servers,
  links,
}: {
  servers: readonly PrivateServer[];
  links: readonly PrivateLink[];
}) {
  const problemOf = useServerProblem();
  const problems = servers.flatMap((server) => problemOf(server) ?? []);
  if (links.length === 0 && problems.length === 0) {
    return null;
  }
  return (
    <div className="grid gap-3">
      {problems.map((problem) => (
        <p key={problem} role="alert" className="max-w-[70ch] text-sm text-bad">
          {problem}
        </p>
      ))}
      {links.map((link) => (
        <LinkState key={link.servers.join(" ")} link={link} servers={servers} />
      ))}
    </div>
  );
}
