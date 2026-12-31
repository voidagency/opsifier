import type { Approval } from "@opsifier/contract";
import { useQueryClient } from "@tanstack/react-query";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { useI18n } from "../../i18n/I18nProvider";
import { formatRelative, formatUntil } from "../../lib/format";
import { useServer } from "../../state/ServerContext";
import { useCall, useRefresh, useServerQuery } from "../../state/use-server-query";
import { Banner, Button, Card, Muted, Section, Separator } from "../../ui/components";
import { describeError } from "../../ui/describe-error";
import { Folded, TextField } from "../../ui/kit/fields";
import { QueryScreen } from "../../ui/kit/QueryScreen";
import { Sheet } from "../../ui/kit/sheet";
import { routes, useScreenFocused } from "../../ui/navigation";
import { monoFont, space, usePalette } from "../../ui/theme";
import { useWaitingApprovals } from "./waiting";
import { approvalTone, askerOf, canBeRead, failureOf, groupsOf } from "./words";

/** Beyond these, the addresses are folded: a server can have dozens. */
const ADDRESSES_SHOWN = 5;
const COMMENT_LENGTH = 300;

const keyOf = (id: string) => ["approvals", "one", id] as const;

/** Read again while its answer, or its end, can still come from elsewhere. */
const pace = (approval: Approval | undefined): number | false =>
  approval?.status === "running" ? 1_000 : approval?.status === "waiting" ? 15_000 : false;

/**
 * Where a person answers what a program asked for: what would change comes first, in the panel's own
 * words, then the reason the program gives, as a quote and as text only.
 */
export default function ApprovalScreen() {
  const { t } = useI18n();
  const id = String(useLocalSearchParams<{ id: string }>().id);
  const focused = useScreenFocused();
  const query = useServerQuery(keyOf(id), (api, signal) => api.approval(id, signal), {
    refetchInterval: (approval) => (focused ? pace(approval) : false),
  });
  const asks = query.data?.canAnswer === true;
  return (
    <>
      <Stack.Screen options={{ title: t(asks ? "approvals.question" : "approvals.oneTitle") }} />
      <QueryScreen query={query}>
        {(approval) => <Request key={approval.id} approval={approval} />}
      </QueryScreen>
    </>
  );
}

function Request({ approval }: { approval: Approval }) {
  const { t, language } = useI18n();
  const { server } = useServer();
  const palette = usePalette();
  // The buttons are below the first screen: what came of them shows where they were.
  const [answeredHere, setAnsweredHere] = useState(false);
  const { apiKey, askedBy, askedAt, expiresAt, address, reason, status, canAnswer, refusedBefore } = approval;
  const asks = apiKey === null ? "personAsks" : askedBy === server.email ? "yourKeyAsks" : "keyAsks";
  const asked = t(address === null ? "approvals.asked" : "approvals.askedFrom", {
    who: askerOf(t, approval),
    when: formatRelative(askedAt, language),
    address: address ?? "",
  });
  const ends = t("approvals.ends", { when: formatUntil(expiresAt, language) });
  return (
    <>
      {canAnswer ? (
        <Muted>{t(`approvals.${asks}`, { key: apiKey ?? "", email: askedBy })}</Muted>
      ) : answeredHere ? null : (
        <Ending approval={approval} />
      )}
      {canAnswer && refusedBefore !== null ? (
        <Banner
          tone="busy"
          text={t("approvals.refusedBefore", {
            email: refusedBefore.by,
            when: formatRelative(refusedBefore.at, language),
          })}
        >
          {refusedBefore.comment === null ? null : <Muted>{refusedBefore.comment}</Muted>}
        </Banner>
      ) : null}
      <Changes approval={approval} />
      <Section title={t("approvals.reason")} footer={status === "waiting" ? `${asked} ${ends}` : asked}>
        <Text style={[styles.reason, { color: palette.ink }]} selectable>
          {reason}
        </Text>
      </Section>
      {canAnswer ? (
        <>
          <Answer approval={approval} onAnswered={() => setAnsweredHere(true)} />
          <Muted>{t(apiKey === null ? "approvals.unexpectedPerson" : "approvals.unexpected")}</Muted>
        </>
      ) : (
        <>
          {answeredHere ? <Ending approval={approval} /> : null}
          <Onward id={approval.id} />
        </>
      )}
    </>
  );
}

/** What would change, said once for all that goes together, and how to read the exact calls. */
function Changes({ approval: { calls, status } }: { approval: Approval }) {
  const { t } = useI18n();
  const palette = usePalette();
  return (
    <>
      {groupsOf(t, calls).map(({ key, effect, warnings, places }) => (
        <Card key={key}>
          {places.map(({ key: place, where, addresses, changes }, index) => (
            <View key={place}>
              {index > 0 ? <Separator /> : null}
              <View style={styles.place}>
                {changes.map(({ key: change, title, call }) => (
                  <View key={change} style={styles.change}>
                    <Text style={[styles.title, { color: palette.ink }]} accessibilityRole="header">
                      {title}
                    </Text>
                    {status === "failed" ? (
                      <HowFar failure={failureOf(t, call)} made={call.outcome !== null} />
                    ) : null}
                  </View>
                ))}
                {where === null ? null : <Muted>{t("approvals.onServer", { server: where })}</Muted>}
                <Addresses addresses={addresses} />
              </View>
            </View>
          ))}
          <View style={[styles.effect, { backgroundColor: palette.wash, borderTopColor: palette.rule }]}>
            {warnings.map((warning) => (
              <Banner key={warning} tone="busy" text={warning} />
            ))}
            <Text style={[styles.text, { color: palette.ink }]}>{effect ?? t("approvals.newer")}</Text>
          </View>
        </Card>
      ))}
      <Folded title={t("approvals.exact", { count: calls.length })}>
        <Text style={[styles.exact, { color: palette.ink, backgroundColor: palette.raised }]} selectable>
          {calls
            .map(({ method, path, body }) =>
              [`${method} ${path}`, ...(body === null ? [] : [JSON.stringify(body, null, 2)])].join("\n"),
            )
            .join("\n\n")}
        </Text>
      </Folded>
    </>
  );
}

/** How far a request got that failed on the way: which of its changes were made, and which were not. */
function HowFar({ failure, made }: { failure: string | null; made: boolean }) {
  const { t } = useI18n();
  return failure === null ? (
    <Muted>{t(made ? "approvals.made" : "approvals.notMade")}</Muted>
  ) : (
    <Banner tone="bad" text={failure} />
  );
}

function Addresses({ addresses }: { addresses: readonly string[] }) {
  const { t } = useI18n();
  const palette = usePalette();
  const list = (shown: readonly string[]) =>
    shown.map((address) => (
      <Text key={address} style={[styles.address, { color: palette.muted }]} selectable>
        {address}
      </Text>
    ));
  const others = addresses.slice(ADDRESSES_SHOWN);
  return addresses.length === 0 ? null : (
    <View accessibilityLabel={t("approvals.addresses")}>
      {list(addresses.slice(0, ADDRESSES_SHOWN))}
      {others.length === 0 ? null : (
        <Folded title={t("approvals.otherAddresses", { count: others.length })}>{list(others)}</Folded>
      )}
    </View>
  );
}

function Answer({ approval, onAnswered }: { approval: Approval; onAnswered: () => void }) {
  const { t } = useI18n();
  const { server } = useServer();
  const queryClient = useQueryClient();
  const refresh = useRefresh();
  const [refusing, setRefusing] = useState(false);
  const [comment, setComment] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const { id, revision } = approval;
  // Only what was read can be approved. One that changes under the eyes of who reads it is read again first.
  const [read, setRead] = useState(revision);
  const isChanged = read !== revision;
  const answered = {
    onDone: (answer: Approval) => {
      onAnswered();
      queryClient.setQueryData([server.id, ...keyOf(id)], answer);
      refresh(["approvals"], ["actions"]).catch(() => undefined);
    },
    onError: (error: unknown) => {
      setProblem(describeError(error, t));
      // Somebody else may have answered, or its time may be up: the page then says so, where the buttons were.
      onAnswered();
      refresh(["approvals"]).catch(() => undefined);
      return true;
    },
  };
  const approve = useCall((api) => api.approveApproval(id, read), answered);
  const refuse = useCall((api) => api.refuseApproval(id, comment.trim()), answered);
  const busy = approve.isPending || refuse.isPending;
  const changed = isChanged ? <Banner tone="busy" text={t("refusals.approval_changed")} /> : null;
  const failed = problem === null ? null : <Banner tone="bad" text={problem} />;
  const send = (call: typeof approve) => {
    setProblem(null);
    call.mutate(undefined);
  };
  return (
    <>
      {/* Once it changed, why it could not be approved no longer matters. Why it could not be refused does. */}
      {refusing ? null : (changed ?? failed)}
      {isChanged ? (
        <Button
          label={t("approvals.readAgain")}
          variant="secondary"
          disabled={busy}
          onPress={() => {
            setRead(revision);
            setProblem(null);
          }}
        />
      ) : canBeRead(t, approval) ? (
        <Button
          label={t("approvals.approve")}
          loading={approve.isPending}
          disabled={busy}
          onPress={() => send(approve)}
        />
      ) : null}
      <Button
        label={t("approvals.refuse")}
        variant="secondary"
        disabled={busy}
        onPress={() => {
          setRefusing(true);
          setProblem(null);
        }}
      />
      {refusing ? (
        <Sheet
          title={t("approvals.refuseIt")}
          onClose={() => setRefusing(false)}
          footer={
            <Button
              label={t("approvals.refuseIt")}
              variant="danger"
              loading={refuse.isPending}
              disabled={busy}
              onPress={() => send(refuse)}
            />
          }
        >
          {changed}
          {failed}
          <TextField
            label={t("approvals.comment")}
            hint={t("approvals.commentHint")}
            value={comment}
            onChangeText={setComment}
            maxLength={COMMENT_LENGTH}
            autoCapitalize="sentences"
            autoCorrect
            multiline
            autoFocus
          />
        </Sheet>
      ) : null}
    </>
  );
}

/** What became of it, once nothing is left to decide. */
function Ending({ approval }: { approval: Approval }) {
  const { t } = useI18n();
  const { server } = useServer();
  const { status, answeredBy, comment } = approval;
  const tone = approvalTone(approval);
  if (status === "waiting") {
    return <Banner tone={tone} text={t("approvals.notYours")} />;
  }
  const email = answeredBy ?? "";
  if (status === "done" || status === "failed") {
    return (
      <Banner tone={tone} text={t(`approvals.ended.${status}`)}>
        <Muted>
          {email === server.email ? t("approvals.ended.byYou") : t("approvals.ended.bySomebody", { email })}
        </Muted>
      </Banner>
    );
  }
  return (
    <Banner tone={tone} text={t(`approvals.ended.${status}`, { email })}>
      {status === "running" ? null : <Muted>{t("approvals.ended.nothing")}</Muted>}
      {comment === null ? null : <Muted>{comment}</Muted>}
    </Banner>
  );
}

/** The next request when there is one, and the way to all of them. */
function Onward({ id }: { id: string }) {
  const { t } = useI18n();
  const { server } = useServer();
  const router = useRouter();
  const next = useWaitingApprovals().find((one) => one.id !== id);
  return (
    <>
      {next === undefined ? null : (
        <Button
          label={t("approvals.next")}
          onPress={() => router.replace(routes.approval(server.id, next.id))}
        />
      )}
      <Button
        label={t("approvals.seeAll")}
        variant="secondary"
        onPress={() => router.replace(routes.serverPage(server.id, "approvals"))}
      />
    </>
  );
}

const styles = StyleSheet.create({
  place: { padding: space.lg, gap: space.md },
  change: { gap: space.sm },
  title: { fontSize: 17, lineHeight: 23, fontWeight: "600" },
  address: { fontFamily: monoFont, fontSize: 13, lineHeight: 20 },
  effect: { padding: space.lg, gap: space.md, borderTopWidth: StyleSheet.hairlineWidth },
  text: { fontSize: 15, lineHeight: 21 },
  reason: { fontSize: 15, lineHeight: 21, padding: space.lg },
  exact: { fontFamily: monoFont, fontSize: 12, lineHeight: 18, padding: space.md },
});
