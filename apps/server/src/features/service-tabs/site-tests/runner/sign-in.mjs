/**
 * Runs inside the test container, never in the panel: signs in to a site with the account it was given for this once,
 * and looks at what opens with the password alone, with a wrong code, and with the right one. One wrong code is
 * typed, and never a wrong password. None of what it is given is printed or written down.
 *
 *   node sign-in.mjs <input.json> <output folder>
 */
import { readFile } from "node:fs/promises";
import { authenticator } from "./one-time-code.mjs";
import { runCheck } from "./points.mjs";
import { cut, NAVIGATION_MS, newVisitor, ownBy, picture } from "./visitor.mjs";

const [inputPath, outputDir] = process.argv.slice(2);
const input = JSON.parse(await readFile(inputPath, "utf8"));

const site = new URL(input.origin);
const isOwn = ownBy(input);

const QUIET_MS = 4_000;
/** How long a site gets to answer what was typed. */
const ANSWER_MS = 20_000;
const FIELD_MS = 10_000;
/** A code typed in its last seconds may be late when it gets there. */
const CODE_LEFT_MS = 6_000;

/** Finds a field or a button of a sign-in page. Runs in the page. */
function findPart({ part, given }) {
  const isShown = (element) => {
    const box = element.getBoundingClientRect();
    return (
      box.width > 1 &&
      box.height > 1 &&
      !element.disabled &&
      (element.checkVisibility?.({ checkVisibilityCSS: true }) ?? true)
    );
  };
  const roots = [document];
  for (let at = 0; at < roots.length && roots.length < 200; at += 1) {
    for (const element of roots[at].querySelectorAll("*")) {
      if (element.shadowRoot) {
        roots.push(element.shadowRoot);
      }
    }
  }
  const all = (selector) => roots.flatMap((root) => [...root.querySelectorAll(selector)]).filter(isShown);
  if (given !== null) {
    return all(given)[0] ?? null;
  }
  const named = (element) =>
    [
      element.name,
      element.id,
      element.placeholder,
      element.getAttribute("aria-label"),
      element.getAttribute("autocomplete"),
      element.labels?.[0]?.innerText,
    ]
      .join(" ")
      .normalize("NFD")
      .replace(/\p{M}+/gu, "")
      .toLowerCase();
  const typed = () =>
    all("input").filter(({ type }) => ["text", "email", "tel", "number", "password", ""].includes(type));
  const password = all('input[type="password"]')[0] ?? null;
  const CODE =
    /one-time-code|\botp\b|totp|\b2fa\b|\btfa\b|\bmfa\b|authenti(?:cator|fication)[ _-]?code|(?:verif|secur|valid)\w*[ _-]?code|code[ _-]?(?:de )?(?:verif|secur|valid|auth)|^code\b|[\s_[-]code\b|\bpin\b|\btoken\b/;
  const code =
    all('input[autocomplete~="one-time-code"]')[0] ??
    typed().find((element) => element !== password && CODE.test(named(element))) ??
    // A code can be hidden as it is typed, as a password is.
    (password !== null &&
    CODE.test(named(password)) &&
    !/pass(?:word|e)?\b|mot de passe/.test(named(password))
      ? password
      : null);
  if (part === "code") {
    return code;
  }
  if (part === "password") {
    return password === code ? null : password;
  }
  if (part === "user") {
    const fields = typed().filter((element) => element.type !== "password" && element !== code);
    return (
      fields.find((element) => /username|\bemail\b/.test(element.getAttribute("autocomplete") ?? "")) ??
      fields.find((element) =>
        /user|login|identif|e-?mail|courriel|account|compte|\bname\b|\bnom\b/.test(named(element)),
      ) ??
      fields.find(
        (element) => password !== null && element.form !== null && element.form === password.form,
      ) ??
      null
    );
  }
  return null;
}

/** The button that sends what a field is in. Runs in the page. */
function findSubmit(field) {
  const isShown = (element) => {
    const box = element.getBoundingClientRect();
    return (
      box.width > 1 && box.height > 1 && (element.checkVisibility?.({ checkVisibilityCSS: true }) ?? true)
    );
  };
  const said = (element) =>
    `${element.innerText || element.value || element.getAttribute("aria-label") || ""}`
      .normalize("NFD")
      .replace(/\p{M}+/gu, "")
      .trim()
      .toLowerCase();
  const isOther = (element) =>
    /resend|renvoy|cancel|annul|back|retour|forgot|oubli|google|facebook|microsoft|apple|register|inscri|create|creer|show|affich|send|recover|recup/.test(
      said(element),
    ) && !/sign in|log in|connexion|connecter/.test(said(element));
  const around = field.form ?? field.closest("main, section, article, dialog, [role=dialog]") ?? document;
  const buttons = [
    ...around.querySelectorAll('button, input[type="submit"], input[type="image"], [role="button"]'),
  ].filter((element) => isShown(element) && !isOther(element));
  return (
    buttons.find((element) => element.type === "submit" && !element.disabled) ??
    buttons.find((element) =>
      /sign in|log ?in|connexion|connecter|continu|next|suivant|verif|valid|submit|envoyer|ok/.test(
        said(element),
      ),
    ) ??
    null
  );
}

/** What the page tells the person, such as why it refused. Runs in the page. */
function readMessage() {
  const shown = (element) => element.getBoundingClientRect().height > 1;
  const found = [
    ...document.querySelectorAll(
      '[role="alert"], [aria-live="assertive"], .messages--error, .alert-danger, .error-message, .invalid-feedback, [class*="error" i]',
    ),
  ]
    .filter(shown)
    .map((element) => element.innerText?.replace(/\s+/g, " ").trim() ?? "")
    .find((text) => text.length > 2);
  return found ?? null;
}

async function partOf(page, part) {
  const given = input.fields?.[part] ?? null;
  for (const frame of page.frames()) {
    const handle = await frame.evaluateHandle(findPart, { part, given }).catch(() => null);
    const element = handle?.asElement() ?? null;
    if (element !== null) {
      return element;
    }
  }
  return null;
}

async function waitForPart(page, parts, limitMs) {
  const until = Date.now() + limitMs;
  for (;;) {
    for (const part of parts) {
      const found = await partOf(page, part);
      if (found !== null) {
        return { part, found };
      }
    }
    if (Date.now() >= until) {
      return { part: null, found: null };
    }
    await page.waitForTimeout(300);
  }
}

const settle = async (page) => {
  await page.waitForLoadState("load", { timeout: ANSWER_MS }).catch(() => undefined);
  await page.waitForLoadState("networkidle", { timeout: QUIET_MS }).catch(() => undefined);
};

async function send(page, field) {
  const given = input.fields?.submit ?? null;
  const button =
    given === null
      ? ((await field.evaluateHandle(findSubmit).catch(() => null))?.asElement() ?? null)
      : await page.$(given).catch(() => null);
  if (button === null) {
    await field.press("Enter").catch(() => undefined);
  } else {
    await button.click({ timeout: 5_000 }).catch(() => field.press("Enter").catch(() => undefined));
  }
}

/** Types as a person does, which pages written with a framework expect, and a code spread over several fields needs. */
async function type(page, field, text) {
  const isSplit = (await field.getAttribute("maxlength").catch(() => null)) === "1" && text.length > 1;
  if (isSplit) {
    await field.click();
    await page.keyboard.type(text, { delay: 60 });
    return;
  }
  await field.fill("");
  (await field.pressSequentially?.(text, { delay: 15 })) ?? (await field.type(text, { delay: 15 }));
}

/** Where an address leads, without what is asked of it or a slash at its end. */
const placeOf = (address) => {
  const { host, pathname } = new URL(address, site);
  return `${host}${pathname.replace(/\/+$/, "")}`;
};

/**
 * Whether the page that only somebody signed in can open is open to this browser: it answers without an error and
 * stays away from the sign-in page, asks for neither a password nor a code, and has the words that were given for it.
 */
async function isOpen(page, signInPlaces) {
  const response = await page
    .goto(new URL(input.page, site).href, { waitUntil: "load", timeout: NAVIGATION_MS })
    .catch(() => null);
  await settle(page);
  const status = response?.status() ?? null;
  const at = (() => {
    try {
      const { pathname, host } = new URL(page.url());
      return isOwn(page.url()) ? pathname : host + pathname;
    } catch {
      return input.page;
    }
  })();
  const asks = (await partOf(page, "password")) !== null || (await partOf(page, "code")) !== null;
  const text =
    input.shows === null ? null : await page.evaluate(() => document.body?.innerText ?? "").catch(() => "");
  const shows = text === null || text.toLowerCase().includes(input.shows.toLowerCase());
  const answers = status !== null && status < 400 && isOwn(page.url()) && !asks && shows;
  // A sign-in page can ask for the name alone, and has nothing of its own then but where it is.
  const isMoved = placeOf(page.url()) !== placeOf(input.page);
  const open = answers && !(isMoved && (await signInPlaces()).has(placeOf(page.url())));
  return { open, seen: `${input.page}: ${status ?? "no answer"}${at === input.page ? "" : `, ${at}`}` };
}

/** Gives the name and the password, on one page or on two. Says what came after: a code to give, or nothing. */
async function givePassword(page) {
  await page
    .goto(new URL(input.path, site).href, { waitUntil: "load", timeout: NAVIGATION_MS })
    .catch(() => undefined);
  const { found: user } = await waitForPart(page, ["user"], FIELD_MS);
  if (user === null) {
    return { stage: "no-form" };
  }
  await settle(page);
  // A page that comes alive once loaded may have put another field in its place.
  const name = (await partOf(page, "user")) ?? user;
  await type(page, name, input.user);
  let password = await partOf(page, "password");
  if (password === null) {
    await send(page, name);
    password = (await waitForPart(page, ["password"], FIELD_MS)).found;
    if (password === null) {
      return { stage: "no-form" };
    }
  }
  await type(page, password, input.password);
  return { stage: "ready", password };
}

async function submitPassword(page, password) {
  const answered = page
    .waitForResponse((response) => response.request().method() !== "GET", { timeout: ANSWER_MS })
    .catch(() => undefined);
  await send(page, password);
  await Promise.race([answered, page.waitForTimeout(ANSWER_MS)]);
  await settle(page);
  const { found: code } = await waitForPart(page, ["code"], 2_500);
  return code;
}

async function giveCode(page, field, code) {
  await type(page, field, code);
  await page.waitForTimeout(300);
  // Many pages send the code by themselves once it is whole.
  const answered = page
    .waitForResponse((response) => response.request().method() !== "GET", { timeout: 6_000 })
    .catch(() => undefined);
  if (await field.isVisible().catch(() => false)) {
    await send(page, field);
  }
  await answered;
  await settle(page);
}

await runCheck(input, outputDir, input.path, async ({ browser, points }) => {
  const say = (code, outcome, more) => points.say(code, "desktop", outcome, more);
  const shot = (page) => picture(page, outputDir, points.nextPicture(), { whole: false });
  /** A browser of its own for each try: what one left behind would answer for the next. */
  const withVisitor = async (work) => {
    const context = await newVisitor(browser, input, "desktop");
    try {
      const page = await context.newPage();
      page.on("dialog", (dialog) => dialog.dismiss().catch(() => undefined));
      return await work(page, context);
    } finally {
      await context.close().catch(() => undefined);
    }
  };

  let known = null;
  /** Where the sign-in page is: the address that was given, and the one it sends somebody new to. */
  const signInPlaces = () => {
    known ??= withVisitor(async (page) => {
      await page
        .goto(new URL(input.path, site).href, { waitUntil: "load", timeout: NAVIGATION_MS })
        .catch(() => undefined);
      await settle(page);
      return new Set([placeOf(input.path), placeOf(page.url())]);
    });
    return known;
  };
  const closed = await withVisitor(async (page) => {
    const { open, seen } = await isOpen(page, signInPlaces);
    await say("closed-to-visitors", open ? "failed" : "passed", {
      reason: open ? "page-open" : null,
      seen: [seen],
      pictures: [await shot(page)],
    });
    return !open;
  });
  if (!closed) {
    // What opens to anybody proves nothing of a password or of a code.
    for (const code of ["needs-a-code", "refuses-a-wrong-code", "opens-with-the-code"]) {
      await say(code, "undone", { reason: "page-open" });
    }
    return;
  }

  const asked = await withVisitor(async (page, context) => {
    const { stage, password } = await givePassword(page);
    if (stage === "no-form") {
      await say("needs-a-code", "undone", { reason: "no-form", pictures: [await shot(page)] });
      return "no-form";
    }
    const code = await submitPassword(page, password);
    const pictures = [await shot(page)];
    const message = await page.evaluate(readMessage).catch(() => null);
    const said = await page.evaluate(() => document.body?.innerText ?? "").catch(() => "");
    const isBack = code === null && (await partOf(page, "password")) !== null;
    // Beside the page that asks for the code, which has to stay as it is.
    const other = code === null ? page : await context.newPage();
    const { open, seen } = await isOpen(other, signInPlaces);
    const lines = [seen, ...(message === null ? [] : [cut(message, 300)])];
    if (open) {
      await say("needs-a-code", "failed", {
        reason: "password-enough",
        seen: lines,
        pictures: [...pictures, await shot(other)],
      });
      return "password-enough";
    }
    if (code === null) {
      // Refused for want of a second step, or for a wrong password: only the site's own words can tell.
      const isSaid =
        input.refusal !== null &&
        `${message ?? ""} ${said}`.toLowerCase().includes(input.refusal.toLowerCase());
      const reason = isSaid ? "refused-as-told" : isBack ? "form-again" : "no-code-field";
      await say("needs-a-code", isSaid ? "passed" : "undone", { reason, seen: lines, pictures });
      return reason;
    }
    await say("needs-a-code", "passed", { seen: lines, pictures });
    if (other !== page) {
      await other.close();
    }
    if (input.secret === null) {
      return "no-key";
    }
    const keys = authenticator(input.secret);
    await giveCode(page, (await partOf(page, "code")) ?? code, keys.wrongAt(Date.now()));
    const wrong = [await shot(page)];
    const refusal = await page.evaluate(readMessage).catch(() => null);
    const after = await isOpen(page, signInPlaces);
    await say("refuses-a-wrong-code", after.open ? "failed" : "passed", {
      reason: after.open ? "wrong-code-enough" : null,
      seen: [after.seen, ...(refusal === null ? [] : [cut(refusal, 300)])],
      pictures: wrong,
    });
    return null;
  });
  if (asked !== null) {
    // An account that the site refuses for want of a second step has no code to give, and neither has one without its key.
    const outcome = asked === "no-key" || asked === "refused-as-told" ? "skipped" : "undone";
    for (const code of ["refuses-a-wrong-code", "opens-with-the-code"]) {
      await say(code, outcome, { reason: asked });
    }
    return;
  }

  await withVisitor(async (page) => {
    const { stage, password } = await givePassword(page);
    const code = stage === "ready" ? await submitPassword(page, password) : null;
    if (code === null) {
      await say("opens-with-the-code", "undone", {
        reason: stage === "ready" ? "no-code-field" : "no-form",
        pictures: [await shot(page)],
      });
      return;
    }
    const keys = authenticator(input.secret);
    const left = keys.leftAt(Date.now());
    if (left < CODE_LEFT_MS) {
      await page.waitForTimeout(left + 500);
    }
    await giveCode(page, (await partOf(page, "code")) ?? code, keys.codeAt(Date.now()));
    const message = await page.evaluate(readMessage).catch(() => null);
    const { open, seen } = await isOpen(page, signInPlaces);
    await say("opens-with-the-code", open ? "passed" : "failed", {
      reason: open ? null : "still-closed",
      seen: [seen, ...(message === null ? [] : [cut(message, 300)])],
      pictures: [await shot(page)],
    });
  });
});
