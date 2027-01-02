/**
 * Finds the two buttons a visitor is asked to choose between, whatever shows them: those of the tools that many
 * sites use, by the names they give them, then any button that says so, in a part of the page about cookies.
 */

const KNOWN = {
  accept: [
    "#onetrust-accept-btn-handler",
    "#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll",
    "#CybotCookiebotDialogBodyButtonAccept",
    "#didomi-notice-agree-button",
    "#axeptio_btn_acceptAll",
    "#tarteaucitronPersonalize2",
    ".tarteaucitronCTAButton.tarteaucitronAllow",
    '[data-testid="uc-accept-all-button"]',
    ".cky-btn-accept",
    ".cmplz-btn.cmplz-accept",
    ".osano-cm-accept-all",
    ".iubenda-cs-accept-btn",
    ".klaro .cm-btn-success",
    ".eu-cookie-compliance-banner .agree-button",
    "#truste-consent-button",
    ".cc-window .cc-allow",
  ],
  refuse: [
    "#onetrust-reject-all-handler",
    ".ot-close-icon.onetrust-close-btn-handler.banner-close-button",
    "#CybotCookiebotDialogBodyButtonDecline",
    "#didomi-notice-disagree-button",
    ".didomi-continue-without-agreeing",
    "#axeptio_btn_dismiss",
    "#tarteaucitronAllDenied2",
    ".tarteaucitronCTAButton.tarteaucitronDeny",
    '[data-testid="uc-deny-all-button"]',
    ".cky-btn-reject",
    ".cmplz-btn.cmplz-deny",
    ".osano-cm-denyAll",
    ".iubenda-cs-reject-btn",
    ".klaro .cn-decline",
    ".klaro .cm-btn-decline",
    ".eu-cookie-compliance-banner .decline-button",
    "#truste-consent-required",
    ".cc-window .cc-deny",
  ],
};

/** Without accents, in small letters. To refuse comes first: « Continuer sans accepter » is not to accept. */
const WORDS = {
  refuse:
    "refus|reject|declin|\\bden(?:y|ied)\\b|disagree|sans accept|without accept|(?:only|uniquement|seulement) .{0,30}(?:necess|essen)|(?:necess|essen)\\w* .{0,12}(?:only|uniquement|seulement)|rechaz|ablehn|rifiut|recus|weiger|رفض",
  settings:
    "param|person|custom|setting|prefer|manage|gerer|option|choi[sx]|configur|einstell|gestion|select|more|savoir|polic|politique",
  accept:
    "accept|accord\\b|autoris|\\ballow|\\bagree|^ok\\b|got it|acept|akzept|zustimm|einverstanden|accett|aceit|akkoord|قبول|موافق",
};

/** Runs in the page. Gives back the button, or null. */
function findButton({ role, known, words, given }) {
  const isShown = (element) => {
    const box = element.getBoundingClientRect();
    if (box.width < 2 || box.height < 2) {
      return false;
    }
    return element.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) ?? true;
  };
  const roots = [document];
  for (let at = 0; at < roots.length && roots.length < 200; at += 1) {
    for (const element of roots[at].querySelectorAll("*")) {
      if (element.shadowRoot) {
        roots.push(element.shadowRoot);
      }
    }
  }
  const all = (selector) => {
    try {
      return roots.flatMap((root) => [...root.querySelectorAll(selector)]).filter(isShown);
    } catch {
      return [];
    }
  };
  const plain = (text) =>
    String(text ?? "")
      .normalize("NFD")
      .replace(/\p{M}+/gu, "")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  const said = (element) =>
    plain(element.innerText || element.value || "") ||
    plain(element.getAttribute("aria-label") || element.title);
  const buttons = () => all('button, [role="button"], input[type="button"], input[type="submit"], a');
  if (given !== null) {
    const wanted = plain(given);
    const byWords = buttons();
    return (
      byWords.find((element) => said(element) === wanted) ??
      byWords.find((element) => said(element).includes(wanted)) ??
      (/[#.[]/.test(given) ? all(given)[0] : undefined) ??
      null
    );
  }
  for (const selector of known) {
    const [found] = all(selector);
    if (found !== undefined) {
      return found;
    }
  }
  const above = (element) => element.parentElement ?? element.getRootNode().host ?? null;
  const ABOUT = /cookie|consent|rgpd|gdpr|traceur|tracker|\bcmp\b|كوكي|ملفات تعريف/;
  /** Whether it is in a part of the page that asks about cookies, and not in an article about them. */
  const asksAboutCookies = (element) => {
    for (let part = element, level = 0; part !== null && level < 12; part = above(part), level += 1) {
      if (part === document.body || part === document.documentElement) {
        return false;
      }
      const named = plain(
        [
          part.id,
          part.className?.baseVal ?? part.className,
          part.getAttribute("data-testid"),
          part.getAttribute("aria-label"),
        ].join(" "),
      );
      if (ABOUT.test(named)) {
        return true;
      }
      const style = getComputedStyle(part);
      const isOver =
        style.position === "fixed" ||
        style.position === "sticky" ||
        /dialog/.test(part.getAttribute("role") ?? "") ||
        part.tagName === "DIALOG";
      if (isOver) {
        return ABOUT.test(plain(part.innerText).slice(0, 5_000));
      }
    }
    return false;
  };
  const is = Object.fromEntries(Object.entries(words).map(([name, text]) => [name, new RegExp(text, "u")]));
  const fits = (text) =>
    role === "refuse"
      ? is.refuse.test(text)
      : is.accept.test(text) && !is.refuse.test(text) && !is.settings.test(text);
  return (
    buttons()
      .filter((element) => {
        const text = said(element);
        return text !== "" && text.length < 80 && fits(text) && asksAboutCookies(element);
      })
      // « Tout accepter » before « Accepter la sélection ».
      .sort(
        (one, other) =>
          Number(/\b(?:all|tout|tous|toutes)\b/.test(said(other))) -
          Number(/\b(?:all|tout|tous|toutes)\b/.test(said(one))),
      )[0] ?? null
  );
}

/** The button as it is now, in the page or in a frame of it, or null. */
export async function choiceButton(page, role, given = null) {
  for (const frame of page.frames()) {
    const handle = await frame
      .evaluateHandle(findButton, { role, known: KNOWN[role], words: WORDS, given })
      .catch(() => null);
    const element = handle?.asElement() ?? null;
    if (element !== null) {
      return element;
    }
    await handle?.dispose().catch(() => undefined);
  }
  return null;
}

/** Waits for the banner, which many sites show a moment after their page. Null for either button it doesn't have. */
export async function waitForChoice(page, { accept = null, refuse = null }, limitMs) {
  const until = Date.now() + limitMs;
  for (;;) {
    const found = {
      accept: await choiceButton(page, "accept", accept),
      refuse: await choiceButton(page, "refuse", refuse),
    };
    if (found.accept !== null || Date.now() >= until) {
      return found;
    }
    await page.waitForTimeout(400);
  }
}

export const wordsOf = (button) =>
  button
    .evaluate((element) =>
      (element.innerText || element.value || element.getAttribute("aria-label") || element.title || "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 80),
    )
    .catch(() => "");

/** Presses it as a visitor does, or as the page itself would when something lies over it. */
export async function press(button) {
  await button.click({ timeout: 5_000 }).catch(() => button.evaluate((element) => element.click()));
}
