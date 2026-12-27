// @vitest-environment jsdom
import "../../../testing/browser-stubs";
import type { Certificate, CertificateCheck } from "@opsifier/contract";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { i18n } from "../../../i18n";
import {
  type FakeRoute,
  type FakeServer,
  installFakeServer,
  renderApp,
  resetApp,
  withStatus,
} from "../../../testing/appHarness";
import { managedNode } from "../../../testing/nodes";
import { chooseNode } from "../../nodes/chosen";

afterEach(async () => {
  resetApp();
  await i18n.changeLanguage("en");
});

const PAGE = "/settings/server/certificates";
const DAY = 24 * 3600 * 1000;
const inDays = (days: number) => new Date(Date.now() + days * DAY).toISOString();

const TEXTS = {
  certificate: "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n",
  key: "-----BEGIN PRIVATE KEY-----\nMIGH\n-----END PRIVATE KEY-----\n",
};

const HELD: Certificate = {
  id: "0123456789abcdef",
  domain: "bank.example",
  sans: [],
  resolver: "letsencrypt",
  issuer: "Let's Encrypt",
  notBefore: inDays(-10),
  notAfter: inDays(80),
  state: "valid",
  imported: false,
  handed: false,
};

const IMPORTED: Certificate = {
  id: "fedcba9876543210",
  domain: "shop.example",
  sans: ["*.shop.example"],
  resolver: "imported",
  issuer: "Example Authority",
  notBefore: inDays(-65),
  notAfter: inDays(300),
  state: "valid",
  imported: true,
  handed: false,
};

const ACTION = {
  id: "a",
  type: "proxy.restart",
  title: "Restart the proxy",
  status: "queued",
  projectName: null,
  serviceName: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  startedAt: null,
  finishedAt: null,
  error: null,
  hasLog: false,
  actorEmail: null,
};

const found = (over: Partial<CertificateCheck> = {}): CertificateCheck => ({
  names: ["shop.example", "*.shop.example"],
  issuer: "Example Authority",
  notBefore: IMPORTED.notBefore as string,
  notAfter: IMPORTED.notAfter as string,
  warnings: [],
  replaces: [],
  overlaps: [],
  takesOver: [],
  restartsProxy: false,
  ...over,
});

const sent = (server: FakeServer, path = "/certificates") =>
  server.calls.filter((call) => call.method === "POST" && call.path === path).map(({ body }) => body);

/** Opens the page and its dialog, with both texts pasted. */
async function openDialog(routes: FakeRoute, texts: Partial<typeof TEXTS> = TEXTS) {
  const server = installFakeServer({ "GET /certificates": { certificates: [] }, ...routes });
  renderApp(PAGE);
  fireEvent.click(await screen.findByRole("button", { name: "Import a certificate" }));
  const dialog = within(await screen.findByRole("dialog"));
  const fields = {
    certificate: dialog.getByLabelText("Certificate"),
    key: dialog.getByLabelText("Private key"),
  };
  for (const [name, text] of Object.entries(texts)) {
    fireEvent.change(fields[name as keyof typeof fields], { target: { value: text } });
  }
  const press = (name: string) => fireEvent.click(dialog.getByRole("button", { name }));
  return { server, dialog, fields, press };
}

describe("importing a certificate", () => {
  it("shows what was read before it can be imported, then lists it", async () => {
    const { server, dialog, press } = await openDialog({
      "POST /certificates/check": () => found(),
      "POST /certificates": () => withStatus(201, { certificate: IMPORTED, restart: null }),
    });
    const submit = dialog.getByRole("button", { name: "Import" });
    expect(submit.getAttribute("aria-disabled")).toBe("true");
    press("Import");
    expect(sent(server)).toEqual([]);

    press("Check");
    expect(await dialog.findByText("shop.example, *.shop.example")).toBeTruthy();
    expect(dialog.getByText("Example Authority")).toBeTruthy();
    expect(dialog.getByText("The proxy reads it by itself, without a restart.")).toBeTruthy();
    expect(sent(server, "/certificates/check")).toEqual([TEXTS]);

    server.set({ "GET /certificates": { certificates: [IMPORTED] } });
    press("Import");
    expect(await screen.findByText("Certificate imported")).toBeTruthy();
    expect(sent(server)).toEqual([TEXTS]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByText("shop.example")).toBeTruthy();
  });

  it("warns of what browsers will say, of what it replaces and of the restart", async () => {
    const { server, dialog, press } = await openDialog({
      "POST /certificates/check": () =>
        found({
          warnings: ["intermediate_missing", "not_yet_valid", "expires_soon", "self_signed"],
          replaces: [{ id: "1", domain: "shop.example", sans: ["www.shop.example"], notAfter: inDays(5) }],
          overlaps: [
            {
              id: "2",
              domain: "a.shop.example",
              sans: ["bank.example"],
              notAfter: inDays(9),
              common: ["a.shop.example"],
            },
          ],
          takesOver: [
            {
              id: "3",
              domain: "b.shop.example",
              sans: ["panel.example"],
              notAfter: null,
              left: ["panel.example"],
            },
          ],
          restartsProxy: true,
        }),
      "POST /certificates": () => withStatus(201, { certificate: IMPORTED, restart: ACTION }),
    });
    press("Check");
    expect(await dialog.findByText("The intermediate certificate is missing")).toBeTruthy();
    expect(dialog.getByText("It isn't valid yet")).toBeTruthy();
    expect(dialog.getByText("It ends within 30 days")).toBeTruthy();
    expect(dialog.getByText("No authority signed it")).toBeTruthy();
    expect(
      dialog.getByText(
        /^Replaces the one imported earlier for shop\.example, www\.shop\.example, which ends on /,
      ),
    ).toBeTruthy();
    expect(
      dialog.getByText(
        /^The one for a\.shop\.example, bank\.example stays, .* serving it for a\.shop\.example\./,
      ),
    ).toBeTruthy();
    expect(
      dialog.getByText(
        "Takes the place of the one the proxy asked for: b.shop.example, panel.example. The proxy asks for a new one for panel.example if needed.",
      ),
    ).toBeTruthy();
    expect(
      dialog.getByText(
        "Every site of this server is unreachable for a few seconds, or half a minute with many projects running.",
      ),
    ).toBeTruthy();
    expect(dialog.queryByText(/without a restart/)).toBeNull();

    press("Import");
    expect(await screen.findByText("Certificate imported, proxy restarting")).toBeTruthy();
    expect(sent(server)).toHaveLength(1);
  });

  it("asks for another check once a text has changed", async () => {
    const { server, dialog, fields, press } = await openDialog({ "POST /certificates/check": () => found() });
    press("Check");
    await dialog.findByText("What was read");
    fireEvent.change(fields.key, { target: { value: `${TEXTS.key}\n` } });
    expect(dialog.queryByText("What was read")).toBeNull();
    press("Import");
    expect(sent(server)).toEqual([]);
  });

  it("says on the field what is wrong with it, and keeps what was pasted", async () => {
    const message = "This private key is not the one of the certificate. Take the one it was requested with.";
    const { dialog, fields, press } = await openDialog({
      "POST /certificates/check": () =>
        withStatus(400, {
          error: { code: "certificate_key_mismatch", message, fields: { key: message } },
        }),
    });
    press("Check");
    expect(await dialog.findByText(message)).toBeTruthy();
    expect(fields.key.getAttribute("aria-invalid")).toBe("true");
    expect(fields.certificate.getAttribute("aria-invalid")).toBeNull();
    expect((fields.key as HTMLTextAreaElement).value).toBe(TEXTS.key);
    expect(dialog.getByRole("button", { name: "Import" }).getAttribute("aria-disabled")).toBe("true");
  });

  it("says it in French to whoever reads the panel in French", async () => {
    await i18n.changeLanguage("fr");
    installFakeServer({
      "GET /certificates": { certificates: [] },
      "POST /certificates/check": () =>
        withStatus(400, {
          error: {
            code: "certificate_key_encrypted",
            message: "In English.",
            fields: { key: "In English." },
          },
        }),
    });
    renderApp(PAGE);
    fireEvent.click(await screen.findByRole("button", { name: "Importer un certificat" }));
    const dialog = within(await screen.findByRole("dialog"));
    fireEvent.change(dialog.getByLabelText("Certificat"), { target: { value: TEXTS.certificate } });
    fireEvent.change(dialog.getByLabelText("Clé privée"), { target: { value: TEXTS.key } });
    fireEvent.click(dialog.getByRole("button", { name: "Vérifier" }));
    expect(await dialog.findByText(/^Cette clé privée est protégée par un mot de passe\. /)).toBeTruthy();
    expect(dialog.queryByText(/In English/)).toBeNull();
  });

  it("stays open with the reason when the import itself fails", async () => {
    const { dialog, press } = await openDialog({
      "POST /certificates/check": () => found(),
      "POST /certificates": () =>
        withStatus(500, { error: { code: "certificate_not_applied", message: "In other words." } }),
    });
    press("Check");
    await dialog.findByText("What was read");
    press("Import");
    expect(
      await dialog.findByText(/^The proxy's files could not be written, so nothing changed\./),
    ).toBeTruthy();
    // It can be tried again as it is.
    expect(dialog.getByRole("button", { name: "Import" }).getAttribute("aria-disabled")).toBeNull();
  });

  it("sends nothing while a text is missing or too long", async () => {
    const { server, dialog, fields, press } = await openDialog({}, { certificate: "  \n" });
    press("Check");
    expect(await dialog.findAllByText("Paste the text here, or choose its file.")).toHaveLength(2);
    fireEvent.change(fields.certificate, { target: { value: "x".repeat(64 * 1024 + 1) } });
    fireEvent.change(fields.key, { target: { value: "x".repeat(16 * 1024 + 1) } });
    press("Check");
    expect(await dialog.findByText("Too large: 64 KB at most.")).toBeTruthy();
    expect(dialog.getByText("Too large: 16 KB at most.")).toBeTruthy();
    expect(server.calls.filter(({ method }) => method === "POST")).toEqual([]);
  });

  it("takes the texts from files, which it reads itself", async () => {
    const { server, dialog, fields } = await openDialog({}, {});
    const choose = (label: string, ...files: File[]) =>
      fireEvent.change(dialog.getByLabelText(label), { target: { files } });

    choose("Choose the certificate's files", new File(["first\n"], "shop.crt"), new File(["then"], "ca.crt"));
    await waitFor(() => expect((fields.certificate as HTMLTextAreaElement).value).toBe("first\n\nthen"));

    choose("Choose the key's file", new File(["x".repeat(16 * 1024 + 1)], "disk.img"));
    expect(await dialog.findByText("Too large: 16 KB at most.")).toBeTruthy();
    expect((fields.key as HTMLTextAreaElement).value).toBe("");
    choose("Choose the key's file", new File([TEXTS.key], "shop.key"));
    await waitFor(() => expect((fields.key as HTMLTextAreaElement).value).toBe(TEXTS.key));
    expect(dialog.queryByText("Too large: 16 KB at most.")).toBeNull();
    expect(server.calls.filter(({ method }) => method === "POST")).toEqual([]);
  });

  it("goes to the server shown, and says which", async () => {
    chooseNode("edge");
    const { server, dialog, press } = await openDialog({
      "GET /nodes": { nodes: [managedNode()] },
      "GET /nodes/edge/certificates": { certificates: [] },
      "POST /nodes/edge/certificates/check": () => found(),
      "POST /nodes/edge/certificates": () => withStatus(201, { certificate: IMPORTED, restart: null }),
    });
    expect(dialog.getByText(/^It goes to edge\. Import it on the server its names lead to/)).toBeTruthy();
    press("Check");
    await dialog.findByText("What was read");
    press("Import");
    await screen.findByText("Certificate imported");
    expect(sent(server, "/nodes/edge/certificates")).toEqual([TEXTS]);
    expect(sent(server)).toEqual([]);
  });
});

describe("the list of certificates", () => {
  const rowOf = async (domain: string) =>
    within((await screen.findByText(domain)).closest("li") as HTMLElement);

  it("marks those that were imported, and measures their time against their own life", async () => {
    installFakeServer({ "GET /certificates": { certificates: [HELD, IMPORTED] } });
    renderApp(PAGE);
    const imported = await rowOf("shop.example");
    expect(imported.getByText("Imported")).toBeTruthy();
    expect(imported.getByText("Example Authority · *.shop.example")).toBeTruthy();
    expect(Math.round(Number(imported.getByRole("meter").getAttribute("aria-valuemax")))).toBe(365);

    const held = await rowOf("bank.example");
    expect(held.queryByText("Imported")).toBeNull();
    expect(held.getByText("Let's Encrypt · letsencrypt")).toBeTruthy();
    expect(held.getByRole("meter").getAttribute("aria-valuemax")).toBe("90");
  });

  it("keeps the marks of a short one on its bar", async () => {
    installFakeServer({
      "GET /certificates": {
        certificates: [{ ...IMPORTED, notBefore: inDays(-1), notAfter: inDays(24), state: "expiring" }],
      },
    });
    renderApp(PAGE);
    const bar = (await rowOf("shop.example")).getByRole("meter");
    const marks = [...bar.querySelectorAll<HTMLElement>("[style*='left']")].map(({ style }) => style.left);
    expect(marks).toHaveLength(2);
    expect(Math.max(...marks.map(Number.parseFloat))).toBeLessThanOrEqual(100);
  });

  it("says from when one that was imported early counts", async () => {
    installFakeServer({
      "GET /certificates": { certificates: [{ ...IMPORTED, sans: [], notBefore: inDays(3) }] },
    });
    renderApp(PAGE);
    expect((await rowOf("shop.example")).getByText(/^Example Authority · valid from /)).toBeTruthy();
  });

  it("reads the list of a server that knows nothing of imports", async () => {
    const { imported: _unknown, ...older } = HELD;
    installFakeServer({ "GET /certificates": { certificates: [older] } });
    renderApp(PAGE);
    expect((await rowOf("bank.example")).queryByText("Imported")).toBeNull();
  });

  it("says that one that was imported goes without a restart", async () => {
    const server = installFakeServer({
      "GET /certificates": { certificates: [IMPORTED] },
      [`DELETE /certificates/${IMPORTED.id}`]: () =>
        withStatus(202, { ...ACTION, type: "proxy.certificate" }),
    });
    renderApp(PAGE);
    fireEvent.click((await rowOf("shop.example")).getByRole("button", { name: "Remove" }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByText(/^The proxy stops serving it, without a restart, /)).toBeTruthy();
    fireEvent.change(dialog.getByRole("textbox"), { target: { value: "shop.example" } });
    fireEvent.click(dialog.getByRole("button", { name: "Remove" }));
    expect(await screen.findByText("Certificate removed")).toBeTruthy();
    expect(server.calls.find(({ method }) => method === "DELETE")?.body).toEqual({ confirm: "shop.example" });
  });
});
