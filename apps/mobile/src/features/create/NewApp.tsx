import { MAIN_NODE, saveSourceRequest } from "@opsifier/contract";
import { useState } from "react";
import { useI18n } from "../../i18n/I18nProvider";
import { Button, Row, Section } from "../../ui/components";
import { SwitchRow, TextField } from "../../ui/kit/fields";
import { NameField } from "../../ui/kit/NameField";
import { Sheet } from "../../ui/kit/sheet";
import { PickRepository } from "../service/SourcePage";
import { ServerField } from "./ServerField";
import { isServiceName, nameFrom, useNewApp } from "./use-new-service";

/** An app that runs an image, or that the panel builds from a repository. */
export function NewApp({
  project,
  from,
  onClose,
}: {
  project: string;
  from: "image" | "repository";
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [image, setImage] = useState("");
  const [repository, setRepository] = useState({ name: "", ref: "" });
  const [path, setPath] = useState("/");
  // Follows the image or the repository until someone writes another.
  const [named, setNamed] = useState<string | null>(null);
  const [server, setServer] = useState<string>(MAIN_NODE);
  const [deploy, setDeploy] = useState(true);
  const [picking, setPicking] = useState(false);
  const name = named ?? nameFrom(from === "image" ? image : repository.name);
  const source = saveSourceRequest.safeParse(
    from === "image"
      ? { type: "image", image: image.trim() }
      : { type: "github", repository: repository.name, ref: repository.ref, path: path.trim() },
  );
  const add = useNewApp(onClose);
  return (
    <Sheet
      title={t(from === "image" ? "create.image.row" : "create.repository.row")}
      onClose={onClose}
      footer={
        <Button
          label={t("create.submit")}
          loading={add.isPending}
          disabled={!source.success || !isServiceName(name.trim())}
          onPress={() => {
            if (source.success) {
              add.mutate({
                target: { project, service: name.trim() },
                source: source.data,
                server,
                deploy,
              });
            }
          }}
        />
      }
    >
      {from === "image" ? (
        <TextField
          label={t("create.image.image")}
          hint={t("create.image.imageHint")}
          value={image}
          onChangeText={setImage}
          keyboardType="url"
          mono
          autoFocus
        />
      ) : (
        <>
          <Section title={t("work.source.repository")}>
            <Row
              title={repository.name === "" ? t("create.repository.pick") : repository.name}
              subtitle={repository.ref === "" ? undefined : repository.ref}
              onPress={() => setPicking(true)}
            />
          </Section>
          <TextField
            label={t("create.repository.path")}
            hint={t("create.repository.pathHint")}
            value={path}
            onChangeText={setPath}
            mono
          />
        </>
      )}
      <NameField of="service" label={t("create.name")} value={name} onChange={setNamed} />
      <ServerField value={server} onChange={setServer} />
      <Section>
        <SwitchRow title={t("create.deployNow")} value={deploy} onChange={setDeploy} />
      </Section>
      {picking ? (
        <PickRepository
          onPick={(picked, ref) => {
            setRepository({ name: picked, ref });
            setPicking(false);
          }}
          onClose={() => setPicking(false)}
        />
      ) : null}
    </Sheet>
  );
}
