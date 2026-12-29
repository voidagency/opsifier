import type { PanelApi } from "@opsifier/client";
import { MAIN_NODE } from "@opsifier/contract";
import { useLocalSearchParams } from "expo-router";
import type { ReactNode } from "react";
import { useState } from "react";
import { Chips } from "../../ui/kit/controls";
import { useServers } from "../nodes/servers";

/**
 * The server a page is about: the panel's own at first, or the one the address names. With several,
 * `choice` lets the person look at another.
 */
export function useOneServer(): {
  /** What its answers are kept under. */
  key: readonly unknown[];
  on: (api: PanelApi) => ReturnType<PanelApi["server"]["on"]>;
  choice: ReactNode;
} {
  const { node } = useLocalSearchParams<{ node?: string }>();
  const { servers } = useServers();
  const [server, setServer] = useState(node ?? MAIN_NODE);
  return {
    key: ["one-server", server],
    on: (api) => (server === MAIN_NODE ? api.server : api.server.on(server)),
    choice:
      servers.length < 2 ? null : (
        <Chips
          options={servers.map(({ key, label }) => ({ value: key, label }))}
          value={server}
          onChange={setServer}
        />
      ),
  };
}
