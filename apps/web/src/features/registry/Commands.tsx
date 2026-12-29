import { useTranslation } from "react-i18next";
import { CopyButton } from "../../ui";

/** Commands to run in a terminal: each whole, whatever its length, with a button that copies it alone. */
export function Commands({ label, commands }: { label: string; commands: readonly string[] }) {
  const { t } = useTranslation("registry");
  return (
    <div className="grid min-w-0 content-start gap-1.5">
      <h3 className="text-sm font-medium">{label}</h3>
      <ul className="grid gap-1.5">
        {commands.map((command) => (
          <li key={command} className="flex items-start gap-1 rounded-sm bg-wash py-1.5 pr-1.5 pl-3">
            <code className="min-w-0 flex-1 py-1 font-mono text-xs [overflow-wrap:anywhere] select-all">
              {command}
            </code>
            <CopyButton value={command} label={t("copy", { what: command })} />
          </li>
        ))}
      </ul>
    </div>
  );
}

export const loginCommand = (address: string, name: string): string => `docker login ${address} -u ${name}`;
export const pullCommand = (address: string, image: string, tag: string): string =>
  `docker pull ${address}/${image}:${tag}`;

const EXAMPLE = { image: "team/site", tag: "1.2.0", server: "shop-server", build: "build" } as const;

/** Sending an image, step by step, from the machine that has it. */
export function SendingCommands({ address }: { address: string }) {
  const { t } = useTranslation("registry");
  const { image, tag, build } = EXAMPLE;
  return (
    <Commands
      label={t("use.send")}
      commands={[
        loginCommand(address, build),
        `docker tag site:latest ${address}/${image}:${tag}`,
        `docker push ${address}/${image}:${tag}`,
      ]}
    />
  );
}

export function DownloadingCommands({ address }: { address: string }) {
  const { t } = useTranslation("registry");
  const { image, tag, server } = EXAMPLE;
  return (
    <Commands
      label={t("use.download")}
      commands={[loginCommand(address, server), pullCommand(address, image, tag)]}
    />
  );
}
