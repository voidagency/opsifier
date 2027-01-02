import { MAIN_NODE } from "@opsifier/contract";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Field, Select } from "../../ui";
import { useServerNode } from "./chosen";
import { useRoom } from "./ServerLoad";
import { type PanelServerEntry, refusalOf, useServers } from "./servers";

/** What a request to create something says of where it goes. Nothing for the panel's own server. */
export const onNode = (node: string): { node?: string } => (node === MAIN_NODE ? {} : { node });

/**
 * Where something new goes, until it is said otherwise: the server the pages are showing, else the panel's
 * own, else the first that takes new services. What only works beside other services is given `among`, the
 * servers that run some. Each opening of the form starts from there again.
 */
export function useNodeForNew(
  open: boolean,
  among: readonly string[] = [],
): [string, (node: string) => void] {
  const shown = useServerNode() ?? MAIN_NODE;
  const [picked, setPicked] = useState<string | null>(null);
  const servers = useServers();
  useEffect(() => {
    if (open) {
      setPicked(null);
    }
  }, [open]);
  const ready = servers.filter((server) => refusalOf(server) === null).map(({ key }) => key);
  const wanted = [shown, MAIN_NODE].filter((key) => among.length === 0 || among.includes(key));
  const first = [...wanted, ...among].find((key) => ready.includes(key)) ?? ready[0];
  return [picked ?? first ?? MAIN_NODE, setPicked];
}

/** The server something new goes on. Asked only on a panel that has several. */
export function NodeField({
  value,
  onChange,
  label,
  hint,
  among,
}: {
  value: string;
  onChange: (node: string) => void;
  label?: string;
  /** What the choice changes, when it isn't where a service runs. */
  hint?: string;
  /** The servers to choose from. All of them otherwise. */
  among?: readonly PanelServerEntry[];
}) {
  const { t } = useTranslation("nodes");
  const all = useServers();
  const servers = among ?? all;
  const room = useRoom(servers, value, servers.length > 0);
  if (servers.length === 0) {
    return null;
  }
  const said = (server: PanelServerEntry): string => {
    const name =
      server.place === null ? server.name : t("field.placed", { node: server.name, place: server.place });
    const refusal = refusalOf(server);
    return refusal === null ? name : t(`field.${refusal}`, { node: name });
  };
  const better = room?.better ?? null;
  return (
    <div className="grid gap-1.5">
      <Field label={label ?? t("field.label")} hint={hint ?? t("field.hint")}>
        <Select
          value={value}
          onValueChange={onChange}
          options={servers.map((server) => ({
            value: server.key,
            label: said(server),
            disabled: refusalOf(server) !== null,
          }))}
        />
      </Field>
      {room !== null && better !== null && (
        <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-sm">
          <p>
            {t("field.full", {
              node: servers.find(({ key }) => key === value)?.name,
              memory: Math.round(room.memory),
              other: better.name,
            })}
          </p>
          <Button size="sm" onClick={() => onChange(better.key)}>
            {t("field.choose", { node: better.name })}
          </Button>
        </div>
      )}
    </div>
  );
}
