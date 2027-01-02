/**
 * The tools that measure visitors or follow them from one site to another, by what anybody's browser shows of them:
 * where their script comes from, where they send what they saw, and the names of what they keep. A tag manager
 * measures nothing by itself: it starts the others.
 *
 * `loads` and `sends` are looked for in an address without its scheme, such as `example.com/collect?id=1`.
 */
const TOOLS = [
  {
    name: "Google Tag Manager",
    manager: true,
    loads: [/^www\.googletagmanager\.com\/(?!gtag\/js)/],
  },
  {
    name: "Google Analytics",
    loads: [/^www\.googletagmanager\.com\/gtag\/js/, /^(?:www|ssl)\.google-analytics\.com\/[a-z]+\.js/],
    // A site can have them go through a name of its own: the address of the page that collects stays the same.
    sends: [
      /^(?:[\w-]+\.)*(?:google-analytics|analytics\.google)\.com\/(?!.*\.js(?:\?|$))/,
      /^[^/]+\/(?:[\w-]+\/)*g\/collect\?(?:.*&)?tid=G-/,
    ],
    keeps: [/^_ga(?:_|$)/, /^_gid$/, /^_gat/, /^__utm/],
  },
  {
    name: "Google Ads",
    loads: [/^www\.googleadservices\.com\/.*\.js/, /^[\w-]+\.googlesyndication\.com\/.*\.js/],
    sends: [
      /^(?:[\w-]+\.)*doubleclick\.net\//,
      /^www\.googleadservices\.com\/(?!.*\.js(?:\?|$))/,
      /^www\.google\.[a-z.]+\/(?:pagead|ccm\/collect|ads\/|rmkt\/)/,
      /^[\w-]+\.googlesyndication\.com\/(?!.*\.js(?:\?|$))/,
    ],
    keeps: [/^_gcl_/, /^IDE$/, /^test_cookie$/, /^__gads$/, /^__gpi/],
  },
  {
    name: "Meta",
    loads: [/^connect\.facebook\.net\//],
    sends: [/^www\.facebook\.com\/(?:tr|privacy_sandbox)\b/],
    keeps: [/^_fbp$/, /^_fbc$/, /^fr$/],
  },
  {
    name: "LinkedIn",
    loads: [/^snap\.licdn\.com\//],
    sends: [/^(?:px|dc)\d*\.ads\.linkedin\.com\//, /^www\.linkedin\.com\/(?:px|li\/track)/],
    keeps: [/^li_(?:fat_id|sugr)$/, /^bcookie$/, /^lidc$/, /^UserMatchHistory$/, /^AnalyticsSyncHistory$/],
  },
  {
    name: "TikTok",
    loads: [/^analytics\.tiktok\.com\/.*\.js/],
    sends: [/^analytics\.tiktok\.com\/(?!.*\.js(?:\?|$))/],
    keeps: [/^_ttp$/, /^_tt_/, /^ttcsid/],
  },
  {
    name: "Hotjar",
    loads: [/^(?:static|script)\.hotjar\.com\//],
    sends: [/^(?!static\.|script\.)(?:[\w-]+\.)+hotjar\.(?:com|io)\//],
    keeps: [/^_hj/],
  },
  {
    name: "Microsoft Clarity",
    loads: [/^(?:www|scripts)\.clarity\.ms\//],
    sends: [/^(?!www\.|scripts\.)[\w-]+\.clarity\.ms\//],
    keeps: [/^_cl(?:ck|sk)$/, /^CLID$/],
  },
  {
    name: "Microsoft Advertising",
    loads: [/^bat\.bing\.(?:com|net)\/(?:bat\.js|p\/)/],
    sends: [/^bat\.bing\.(?:com|net)\/action/],
    keeps: [/^_uet(?:sid|vid|msclkid)/, /^MUID$/],
  },
  {
    name: "X",
    loads: [/^static\.ads-twitter\.com\//],
    sends: [/^analytics\.twitter\.com\//, /^t\.co\/(?:1\/)?i\/adsct/],
    keeps: [/^muc_ads$/, /^personalization_id$/],
  },
  {
    name: "Pinterest",
    loads: [/^s\.pinimg\.com\/ct\//],
    sends: [/^ct\.pinterest\.com\//],
    keeps: [/^_pin_unauth$/, /^_pinterest_ct/, /^_derived_epik$/],
  },
  {
    name: "Snapchat",
    loads: [/^sc-static\.net\/scevent/],
    sends: [/^tr\d?\.snapchat\.com\//],
    keeps: [/^_scid/, /^_sctr$/],
  },
  {
    name: "Matomo",
    loads: [/^[^?]*\/(?:matomo|piwik)\.js/, /^cdn\.matomo\.cloud\//],
    sends: [/^[^?]*\/(?:matomo|piwik)\.php/],
    keeps: [/^_pk_/],
  },
  {
    name: "Piano Analytics",
    loads: [/^tag\.aticdn\.net\//],
    sends: [/^(?:[\w-]+\.)*xiti\.com\//, /^[\w-]+\.pa-cd\.com\//],
    keeps: [/^atuserid$/, /^atidvisitor$/, /^xt(?:vrn|an|ant)$/, /^_pcid$/, /^pa_/],
  },
  {
    name: "Adobe Analytics",
    loads: [/^assets\.adobedtm\.com\//],
    sends: [/^(?:[\w-]+\.)*(?:demdex|omtrdc|2o7)\.net\//],
    keeps: [/^AMCV_/, /^s_(?:cc|sq|vi|fid|ecid)$/, /^demdex$/],
  },
  {
    name: "HubSpot",
    loads: [/^js(?:-[a-z0-9]+)?\.(?:hs-scripts|hs-analytics|hsadspixel)\.(?:com|net)\//],
    sends: [/^track(?:-[a-z0-9]+)?\.hubspot\.com\//, /^forms\.hubspot\.com\/collected/],
    keeps: [/^hubspotutk$/, /^__hs(?:tc|sc|src)$/],
  },
  {
    name: "Segment",
    loads: [/^cdn\.segment\.com\//],
    sends: [/^api\.segment\.io\//],
    keeps: [/^ajs_/],
  },
  {
    name: "Mixpanel",
    loads: [/^cdn\.mxpnl\.com\//],
    sends: [/^api(?:-\w+)?\.mixpanel\.com\//],
    keeps: [/^mp_/],
  },
  {
    name: "Amplitude",
    loads: [/^cdn\.amplitude\.com\//],
    sends: [/^api\d?(?:\.\w+)?\.amplitude\.com\//],
    keeps: [/^amp(?:litude)?_/, /^AMP_/],
  },
  {
    name: "Contentsquare",
    loads: [/^t\.contentsquare\.net\//],
    sends: [/^(?!t\.)[\w-]+\.(?:\w+\.)*contentsquare\.net\//],
    keeps: [/^_cs_/],
  },
  {
    name: "AB Tasty",
    loads: [/^try\.abtasty\.com\//],
    sends: [/^ariane\.abtasty\.com\//],
    keeps: [/^ABTasty/],
  },
  {
    name: "Yandex Metrica",
    loads: [/^mc\.yandex\.(?:ru|com)\/metrika\/.*\.js/],
    sends: [/^mc\.yandex\.(?:ru|com)\/(?!metrika\/.*\.js)/],
    keeps: [/^_ym_/, /^yandexuid$/],
  },
  {
    name: "Criteo",
    loads: [/^(?:static|dynamic)\.criteo\.(?:net|com)\//],
    sends: [/^(?:sslwidget|gum|widget)\.criteo\.com\//],
    keeps: [/^cto_/],
  },
  {
    name: "Taboola",
    loads: [/^cdn\.taboola\.com\//],
    sends: [/^trc(?:-\w+)?\.taboola\.com\//],
    keeps: [/^t_gid$/, /^taboola/],
  },
  {
    name: "FullStory",
    loads: [/^edge\.fullstory\.com\//],
    sends: [/^rs\.fullstory\.com\//],
    keeps: [/^fs_/],
  },
];

/** What to allow for Google's tools to run before a choice, as long as they say that nobody agreed. */
const CONSENT_MODE = "google consent mode";

/** Whether what a request carries says itself that the visitor has not agreed, as Google's tools have it. */
export function isWithoutConsent(address) {
  return new URL(address).searchParams.get("gcs") === "G100";
}

const host = (address) => new URL(address).hostname.toLowerCase();

const toolAt = (address) => {
  const short = address.replace(/^[a-z]+:\/\//i, "");
  for (const { name, manager = false, loads = [], sends = [] } of TOOLS) {
    if (sends.some((one) => one.test(short))) {
      return { name, manager, does: "send" };
    }
    if (loads.some((one) => one.test(short))) {
      return { name, manager, does: "load" };
    }
  }
  return null;
};

/**
 * Knows those tools, but for what the site's owner allows before a choice: a tool by its name, a site by its host, or
 * something kept by its name. `Google consent mode` allows what says itself that nobody agreed.
 */
export function trackersBut(allowed = []) {
  const names = allowed.map((name) => name.trim().toLowerCase());
  // Google's tools, told that the visitor has not agreed, keep nothing and say so in what they send.
  const isConsentModeAllowed = names.includes(CONSENT_MODE);
  const allows = (address) => {
    const at = host(address);
    const found = toolAt(address);
    if (
      isConsentModeAllowed &&
      (isWithoutConsent(address) || (found?.does === "load" && /^Google/.test(found.name)))
    ) {
      return true;
    }
    const tool = found?.name.toLowerCase();
    return names.some(
      (name) => name === tool || name === at || at.endsWith(`.${name.replace(/^\*?\./, "")}`),
    );
  };
  return {
    allows,
    /** What a request is to one of them: `load`, `send`, or null for any other request. */
    of: (address) => (allows(address) ? null : toolAt(address)),
    /** Which of them keeps something under that name, or null. */
    keeping(key) {
      const tool = TOOLS.find(({ keeps = [] }) => keeps.some((one) => one.test(key)))?.name ?? null;
      return tool === null || names.includes(key.toLowerCase()) || names.includes(tool.toLowerCase())
        ? null
        : tool;
    },
  };
}

/** How a request is written down: where it goes, without what it carries but for the consent Google puts in it. */
export function shortAddress(address) {
  const url = new URL(address);
  const consent = url.searchParams.get("gcs");
  return `${url.host}${url.pathname}${consent === null ? "" : ` (gcs=${consent})`}`;
}
