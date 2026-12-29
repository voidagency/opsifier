import { useT } from "../../i18n/I18nProvider";
import { Section } from "../../ui/components";
import { ChoiceRows } from "../../ui/kit/fields";
import { useServers } from "../nodes/servers";

/** On which server something new goes. Nothing is asked while the panel has one alone. */
export function ServerField({ value, onChange }: { value: string; onChange: (server: string) => void }) {
  const t = useT();
  const { servers } = useServers();
  if (servers.length < 2) {
    return null;
  }
  return (
    <Section title={t("create.server")}>
      <ChoiceRows
        options={servers
          .filter((server) => server.shut === null)
          .map((server) => ({
            value: server.key,
            label: server.label,
            detail: server.place ?? undefined,
          }))}
        value={value}
        onChange={onChange}
      />
    </Section>
  );
}
