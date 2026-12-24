import type { DatabaseAvailability, DatabaseCredentials, ServiceDetail } from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { Lamp, MonoValue, Tooltip, type VisualState } from "../../../../ui";
import { databaseAvailabilityQuery } from "../../../databases/api";
import { useDatabaseParams } from "../../../databases/DatabaseLayout";
import { OtherServersRow } from "../../../private-network/PrivateAddress";
import { ConnectionRow } from "../../ConnectionRow";
import { serviceState, serviceStateLabel } from "../../serviceState";

/** A process can be up with a server that refuses everyone, so this is its own lamp and its own word. */
function signInState(availability: DatabaseAvailability | undefined): {
  state: VisualState;
  word: DatabaseAvailability["signIn"] | "not-running";
} {
  if (availability === undefined) {
    return { state: "unknown", word: "unknown" };
  }
  if (availability.process === "not-running") {
    return { state: "stopped", word: "not-running" };
  }
  const state: VisualState =
    availability.signIn === "accepted" ? "running" : availability.signIn === "refused" ? "failed" : "unknown";
  return { state, word: availability.signIn };
}

/** Whether the database can be reached, from where, and at what address. */
export function ConnectionPanel({
  detail,
  credentials,
}: {
  detail: ServiceDetail;
  credentials: DatabaseCredentials;
}) {
  const { t } = useTranslation(["service-credentials", "services", "visual", "activity"]);
  const { project, engine, service } = useDatabaseParams();
  const { internal, external, rotationUnresolved } = credentials;
  const running = <Lamp state={serviceState(detail)} label={serviceStateLabel(detail, t)} />;
  const { data: availability } = useQuery(databaseAvailabilityQuery(project, service));
  const signIn = signInState(availability);

  return (
    <section className="grid gap-3">
      <h2 className="eyebrow">{t("connection.heading")}</h2>
      <div className="max-w-[900px] border-t">
        <ConnectionRow lamp={running} pictogram="node" label={t("internalGroup")}>
          <MonoValue
            value={`${internal.host}:${internal.port}`}
            copy
            copyLabel={t("copy", { field: t("internalHost") })}
            truncate
            className="text-sm"
          />
        </ConnectionRow>
        <OtherServersRow project={project} service={service} />
        <ConnectionRow
          lamp={<Lamp state={signIn.state} label={t(`connection.signInState.${signIn.word}`)} />}
          pictogram="access"
          label={t("connection.signIn")}
        >
          <Tooltip content={availability?.detail ?? t("connection.signInHint")}>
            <span className="text-sm">{t(`connection.signInState.${signIn.word}`)}</span>
          </Tooltip>
        </ConnectionRow>
        <ConnectionRow
          lamp={external === null ? <Lamp state="stopped" label={t("connection.notExposed")} /> : running}
          pictogram="domain"
          label={t("externalGroup")}
        >
          {external === null ? (
            <Link
              to="/projects/$project/$engine/$service/expose"
              params={{ project, engine, service }}
              className="text-sm text-muted underline-offset-4 hover:text-ink hover:underline"
            >
              {t("connection.notExposed")}
            </Link>
          ) : (
            <MonoValue
              value={`${external.host}:${external.port}`}
              copy
              copyLabel={t("copy", { field: t("externalHost") })}
              truncate
              className="text-sm"
            />
          )}
        </ConnectionRow>
        {rotationUnresolved && (
          <ConnectionRow
            lamp={<Lamp state="degraded" label={t("connection.passwordUnconfirmed")} />}
            pictogram="access"
            label={t("connection.passwordUnconfirmed")}
          >
            <Link
              to="/projects/$project/$engine/$service/credentials"
              params={{ project, engine, service }}
              className="text-sm text-muted underline-offset-4 hover:text-ink hover:underline"
            >
              {t("rotation.check")}
            </Link>
          </ConnectionRow>
        )}
      </div>
    </section>
  );
}
