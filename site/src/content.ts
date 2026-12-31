export type Locale = "en" | "fr";

export const REPOSITORY = "https://github.com/voidagency/opsifier";
export const YOUTUBE = "https://www.youtube.com/@Opsifier";
export const REPORT_VULNERABILITY = `${REPOSITORY}/security/advisories/new`;
export const REPORT_ABUSE = `${REPOSITORY}/issues/new?title=Abuse%20report`;

const NB = " ";

const en = {
  meta: {
    title: "Opsifier: an open-source control panel for your own server",
    description:
      "Self-hosted, open-source control panel that deploys apps and databases on your own server, with Docker Swarm and Traefik. Apache 2.0.",
    /** The structured data's description, worded as the README's first sentence and llms.txt. */
    definition:
      "Opsifier is an open-source, self-hosted control panel that deploys apps and databases on your own server from a web interface, using Docker Swarm and Traefik.",
    imageAlt: "Opsifier: deploy apps and databases on your own server.",
    locale: "en_US",
  },
  nav: {
    skip: "Skip to content",
    label: "Main",
    what: "What it runs",
    status: "Where it stands",
    demo: "Demo",
    videos: "Videos",
    docs: "Docs",
    github: "GitHub",
    switchLabel: "Français",
    switchLang: "fr",
    home: "Opsifier home",
    menu: "Menu",
  },
  hero: {
    question: "Is everything running?",
    lead: "Opsifier is an open-source control panel for your own servers, one or several. It deploys your apps and databases, and tells you how they are doing before you read a word.",
    primary: "Read the code on GitHub",
    secondary: "See what it runs",
    demo: "Try the demo",
    early: "Before 1.0, usable in production.",
    scroll: "Scroll to deploy",
    boardLabel:
      "A board of status lights. As you scroll, every light settles on running and the summary reads All clear.",
    clear: "All clear",
    deploying: "Deploying",
    problem: "problem",
    problems: "problems",
    states: {
      failed: "Failed",
      degraded: "Degraded",
      unknown: "Unknown",
      progress: "In progress",
      running: "Running",
      stopped: "Stopped",
    },
  },
  glance: {
    title: "The answer comes before the words.",
    body: "Open the panel and you already know. Every service has one light, and each of the six states has its own colour, shape and motion, so nothing depends on colour alone.",
    rule: "Only work in progress moves. A problem flashes three times, then holds still until you deal with it.",
    alt: "The Opsifier overview, with a summary of every state, the gauges of two servers and a list of projects",
    caption: "A demo server with sample data.",
  },
  runs: {
    title: "It runs what you already run.",
    rows: [
      ["app", "Apps", "From a Docker image, a Git repository, GitHub, a Dockerfile or an uploaded archive."],
      ["postgres", "Databases", "Postgres, MySQL, MariaDB, MongoDB and Redis, with credentials and backups handled for you."],
      ["compose", "Compose stacks", "Bring your compose file and keep it."],
      ["template", "Templates", "Ready-made apps, installed in a few clicks."],
      ["box", "Box", "A runtime with the languages you pick and an editor in the browser."],
      ["schedule", "Scripts", "On a schedule, with a time limit, a real cancel and a history of every run."],
    ],
  },
  servers: {
    title: "One panel, several servers.",
    label: "Two servers side by side. The service called search can go from one to the other.",
    memory: "Memory",
    percent: "%",
    link: "Encrypted",
    lanes: [
      {
        name: "main",
        place: "Paris",
        use: [82, 67],
        rows: [
          ["shop/web", "0.9 GB"],
          ["shop/db", "2.1 GB"],
          ["shop/search", "1.2 GB"],
          ["blog/site", "1.1 GB"],
        ],
      },
      {
        name: "edge",
        place: "Frankfurt",
        use: [24, 39],
        rows: [
          ["stats/umami", "0.5 GB"],
          ["stats/db", "0.6 GB"],
        ],
      },
    ],
    go: "Move search to edge",
    back: "Move search to main",
    says: {
      before: "main is 82% full, and edge has room.",
      moving: "search is stopped while its data is copied.",
      after: "search runs on edge. The rest of shop still calls it by the same name.",
      returned: "search runs on main again.",
    },
    body: "Add a server with one command, then choose where each service runs. Those of a project call each other by the same names over an encrypted network. When a server fills up, move a service or a whole project to another, with its data.",
    safe: "A move that goes wrong puts everything back as it was. And if the panel is away, each server carries on without it.",
    more: "How several servers work",
  },
  back: {
    title: "Every deployment is a version you can return to.",
    body: "Opsifier records the exact image each deployment ran and keeps its settings, five versions per service by default. When a release of an app goes wrong, one action puts the previous one back, and your volumes stay as they were.",
    failed: "If an update fails on its own, the version before it comes back without you asking. Have your pages opened before and after, and it also comes back, with its databases, when one of them got worse.",
    alt: "The deployments of a service, with the active version and earlier versions you can go back to",
  },
  address: {
    title: "An address, on request.",
    body: "Ask for one from the panel. Once a person has approved it, your server gets its own name and one wildcard certificate for everything under it, with no DNS to set up. You can always use your own domain instead.",
    another: "Another example",
    note: "An example of what a server's address looks like.",
    apps: "Your apps appear under it",
  },
  roles: {
    title: "Say what the server is for.",
    body: "Until you decide, every site stays behind a password and out of search engines. Going to production takes a typed confirmation.",
    label: "Server role",
    items: [
      {
        id: "development",
        name: "Development",
        rows: ["Every site asks for a password", "robots.txt tells crawlers to stay away", "Nothing gets indexed"],
        lock: true,
      },
      {
        id: "staging",
        name: "Staging",
        rows: ["Password required, for your clients too", "Closed to crawlers by robots.txt", "Invisible to search engines"],
        lock: true,
      },
      {
        id: "production",
        name: "Production",
        rows: ["Sites are open to everyone", "Crawlers are welcome", "Made to be indexed"],
        lock: false,
      },
    ],
  },
  terminal: {
    title: "From a terminal, or from an agent.",
    body: "The command line and the MCP server use the same API keys and the same rights as the API, so neither can do what the key could not.",
    label: "Commands of the Opsifier command line",
  },
  status: {
    title: "Where it stands.",
    body: "Opsifier is before 1.0 and usable in production, for sites that can live on one server each. A new version can still change how something works: its release notes say what.",
    worksTitle: "Works today",
    works: [
      "A one-line installer",
      "Deployments and going back",
      "Domains and HTTPS",
      "Databases, backups and restoring a whole server",
      "Several servers, and moving from one to another",
      "Alerts by e-mail, Slack, Discord or Telegram",
      "Logs, console and metrics",
      "Two-factor sign-in and project roles",
    ],
    notYetTitle: "Not yet",
    notYet: ["WordPress sites", "One service spread over several servers", "Cloudflare tunnels"],
    production: "What to set up before a site that matters",
  },
  start: {
    title: "Read it, run it, change it.",
    body: "Apache 2.0, with every feature included and no paid tiers. Development mode uses a simulated Docker, so it changes nothing on your machine.",
    copy: "Copy",
    copied: "Copied",
    serverTitle: "On a server",
    serverNeeds:
      "Ubuntu or Debian, x86_64 or arm64, 2 GB of memory, and ports 80, 443 and 3000 free. It ends with a one-time link to create the first account.",
    localTitle: "On your machine, in development mode",
    needs: "You need Bun and Node.js 22.13 or later.",
    cta: "Open the repository",
  },
  footer: {
    license: "Apache 2.0",
    vulnerability: "Report a vulnerability",
    abuse: "Report abuse",
    privacy: "Privacy",
    support: "App support",
    independent: "An independent project, not affiliated with any other control panel vendor.",
  },
  privacy: {
    title: "Privacy policy of the Opsifier app",
    description:
      "What the Opsifier app for iPhone and Android handles, where it sends it, and what it keeps on your phone. It collects nothing for us.",
    lead: "The Opsifier app for iPhone and Android connects your phone to the Opsifier panels you run on your own servers. It collects no data for us, and none for anyone else.",
    sections: [
      {
        title: "What the app sends, and where",
        body: [
          "The app talks only to the panels you add, and to your own projects' addresses when you open one in the Studio's preview. It sends a panel what you ask for, such as a list of services, logs, a deployment or a message to the Studio's agent, over HTTPS and with the session that panel gave it. The preview never gets that session.",
          "Nothing goes to VOID, who publishes the app, or to anyone else: no analytics, no advertising, no crash reporting service.",
          "The Studio's agent runs on your server, with the models your panel's administrator added. When an outside provider runs the one you use, your panel sends it the conversation and what you join to it: the app shows the model and the provider's address above each conversation, and asks you before your first message to that provider.",
        ],
      },
      {
        title: "Photos, camera and files",
        body: [
          "You choose the pictures and files you join to a message, or take a picture on the spot. The app never looks through your photos. It sends your panel a smaller copy of each picture, without the place where it was taken, and each file as it is.",
          "A page of your own project, open in the preview, can also ask you for a picture or a file, as it would in a browser. The microphone is only for a video you film for such a page.",
        ],
      },
      {
        title: "What stays on your phone",
        body: [
          "The address of each panel, the email of your account on it, your language and whether the lock is on.",
          "Each panel's session is kept in the phone's secure storage, the Keychain on iPhone and the Keystore on Android. It opens only while the phone is unlocked and is never part of a backup.",
          "The pictures and files you join to a message pass through the app's cache. They leave it once they are sent, or at the latest when the app next starts. The preview keeps nothing from one opening to the next.",
        ],
      },
      {
        title: "What your panel records",
        body: [
          "Your panel keeps its own records on your server: the actions you start from the app, and the phone among the places your account is signed in, with its model name and network address.",
          "You can sign the phone out from the app, or from the panel's Settings, Authentication.",
        ],
      },
      {
        title: "Face ID, Touch ID and fingerprints",
        body: [
          "When you turn the lock on, the phone recognises your face or fingerprint itself. The app only learns whether it succeeded.",
        ],
      },
      {
        title: "Deleting your data",
        body: [
          "Signing out of a server in the app ends its session and deletes everything the app kept about it. Removing the app deletes the rest.",
          "The app creates no account: accounts belong to your panel and its administrator.",
        ],
      },
      {
        title: "Children",
        body: ["The app is meant for people who run servers. It is not directed at children."],
      },
      {
        title: "Changes and contact",
        body: [
          "We update this page whenever the app changes what it handles. Questions go to the project's issue tracker on GitHub.",
        ],
      },
    ],
    contact: "Ask a question",
    updated: "Last updated on 31 December 2026.",
    back: "Back to the home page",
  },
  support: {
    title: "Help with the Opsifier app",
    description:
      "How to sign the Opsifier app for iPhone and Android in to your panel, fix what usually goes wrong, and ask for help.",
    lead: "The Opsifier app follows and runs the services of Opsifier panels you host yourself. Here is how to get started, and where to ask when something goes wrong.",
    beforeTitle: "Before you start",
    before: [
      "An Opsifier panel reachable over HTTPS. Version 0.24 or later keeps the app signed in for 30 days at a time.",
      "An account on that panel. The app creates none: ask the panel's administrator.",
    ],
    install: "Install Opsifier on a server",
    signInTitle: "Signing in",
    signIn: [
      "In the app, choose Add a server and enter your panel's address.",
      "The panel opens in your browser. Sign in there as usual, with your two-factor code if you use one.",
      "Check that the panel shows the same code as the app, then approve. The app signs in by itself.",
    ],
    problemsTitle: "When something goes wrong",
    problems: [
      {
        title: "No Opsifier panel answers at this address",
        body: "Use the panel's https:// address, and check that your phone can reach it, on mobile data as well as on Wi-Fi.",
      },
      {
        title: "Your session has ended",
        body: "Sessions last 30 days and start over each day you use the app. Choose Sign in again to approve the phone once more.",
      },
      {
        title: "A lost or stolen phone",
        body: "From a computer, open your panel, go to Settings, Authentication, and sign the phone out in Where your account is signed in.",
      },
    ],
    helpTitle: "Ask for help",
    help: "Open an issue on GitHub with what you did and what you saw. Issues are public, so leave out addresses, names and anything secret.",
    action: "Open an issue",
    security: "Report a vulnerability privately",
    back: "Back to the home page",
  },
  abuse: {
    title: "Report abuse of an opsifier.dev address",
    description: "How to report phishing, malware or other abuse on an opsifier.dev address.",
    lead: "Names under opsifier.dev are issued on request to people running Opsifier on their own servers. We don't host what those servers publish, and we can take a name away.",
    howTitle: "How to report it",
    how: "Open an issue on GitHub with the address and what you saw. Issues are public, so leave out anything personal.",
    action: "Open an issue",
    includeTitle: "What to include",
    include: ["The full address, such as abc12345.opsifier.dev", "What you saw and when", "A link or a screenshot, if you have one"],
    afterTitle: "What happens next",
    after: "We can disable an address. That removes its records, and the name is never issued again.",
    back: "Back to the home page",
  },
  notFound: {
    title: "This address isn't running",
    description: "This page does not exist.",
    body: "There is nothing deployed here. It may have moved, or it may never have existed.",
    back: "Back to the home page",
  },
  demo: {
    title: "Opsifier demo: try the control panel in your browser",
    description:
      "Deploy an app from a Docker image, read its live logs, add a domain with HTTPS and go back a version, in a simulated Opsifier panel that runs in your browser.",
    eyebrow: "Interactive demo",
    heading: "Try the panel, right here.",
    lead: "A simulated Opsifier that runs in your browser. Deploy an app, read its logs, give it a domain and go back a version. Nothing is sent anywhere and nothing is deployed.",
    note: "Simulation: the server, its apps and their numbers are made up.",
    windowLabel: "Simulated Opsifier panel",
    stepsTitle: "Five things to try",
    steps: [
      { title: "Deploy an app", hint: "In the shop project, add a service from a Docker image." },
      { title: "Read its logs", hint: "Open the Logs tab, then filter them." },
      { title: "Give it a domain", hint: "Add a domain. The certificate comes by itself." },
      { title: "Go back a version", hint: "In Deployments, go back to an earlier version." },
      { title: "Back up a database", hint: "Run a backup of the shop's Postgres." },
    ],
    show: "Show me",
    done: "Done",
    reset: "Start over",
    allDone: "That's the tour. The real panel installs on your own server with one command.",
    install: "Install it",
    noscript: "This demo needs JavaScript. The home page shows screenshots of the real panel.",
    watch: "Rather watch it? See the videos",
  },
  videos: {
    title: "Opsifier videos: the control panel at work, in 20 seconds",
    description:
      "Short videos of Opsifier filmed on a demo server: deploy a Docker image, build a Dockerfile, read logs, share behind a password, back up a database, and edit a site with the Studio.",
    eyebrow: "Videos",
    heading: "Watch it work, one task at a time.",
    lead: "Filmed for real on a demo server, from the click to the result: a few step-by-step videos, then short ones that show a single task.",
    note: "Voice-overs are generated with AI. The apps and their data are samples.",
    language: "",
    seconds: (n: string) => `${n} s`,
    tryDemo: "Rather try it yourself? Open the demo",
    capsules: {
      name: "Step by step",
      lead: "A sample app, from its first deployment to its backups, then the command line, in three to six minutes each. They open on YouTube.",
      channel: "The Opsifier channel on YouTube",
      items: [
        { id: "2tRgRd_V1Dg", file: "capsule-1-voting-app", title: "Five services, one server", text: "Postgres, Redis, Python, .NET and Node.js: a whole voting app, from an empty project to its public address.", length: "5 min 48" },
        { id: "ayKOX2ADzMo", file: "capsule-2-deleted-database", title: "A deleted database, restored", text: "Back a database up, delete every vote, then bring them back.", length: "2 min 54" },
        { id: "MKEje938Yew", file: "capsule-3-git-push", title: "Git push, and it is live", text: "Every push goes live by itself. A broken commit brings the previous version back, and the app never stops.", length: "4 min 36" },
        { id: "k8KdrLwgJqE", file: "capsule-4-compose-file", title: "Templates, and any Compose file", text: "An app in three clicks, then five containers from one Docker Compose file.", length: "5 min 03" },
        { id: "Q3ZgFv0zeL8", file: "capsule-5-terminal-ai", title: "The terminal, and an AI agent", text: "Push a folder, restart, roll back. Then a build fails, and Claude Code finds out why with a key that can only read.", length: "4 min 39" },
      ],
    },
    series: [
      {
        name: "Opsifier for DevOps",
        lead: "Deploy, debug, share and back up, from a web interface on your own server.",
        items: [
          { file: "devops-00-overview", title: "The whole workflow", text: "Paste an image or build a Dockerfile, deploy, read the logs, open a terminal, get HTTPS, share, protect and back up.", length: "34" },
          { file: "devops-01-docker-image", title: "From Docker image to HTTPS link", text: "A Docker image, a new service, Deploy: 27 seconds later it is live on HTTPS.", length: "24" },
          { file: "devops-02-dockerfile", title: "Build from your Dockerfile", text: "Opsifier builds the image on your server, and every git push redeploys.", length: "20" },
          { file: "devops-03-logs-terminal", title: "Logs and terminal", text: "Search the live logs, then open a terminal in the container, from your browser.", length: "21" },
          { file: "devops-05-basic-auth", title: "Share it, behind a password", text: "Copy the HTTPS link, then add a username and a password in one step.", length: "19" },
          { file: "devops-06-backups", title: "Backups that restore", text: "Pick a destination and a schedule. Restoring takes a safety copy first.", length: "22" },
        ],
      },
      {
        name: "Opsifier Studio",
        lead: "Change a website by asking, with the model of your choice, and watch the preview follow.",
        items: [
          { file: "studio-00-no-cms", title: "No CMS needed", text: "Ask for a change in plain words: 36 seconds later, it is in the preview.", length: "23" },
          { file: "studio-01-change-a-text", title: "Change a text on the page", text: "Click a text, type the new one, and the agent writes it in the code.", length: "18" },
          { file: "studio-02-point-at-it", title: "Point at an element", text: "Pick a button in the preview and ask: only that one changes.", length: "20" },
          { file: "studio-03-share-with-a-designer", title: "Share with a designer", text: "Share one project with an account that sees nothing else on the server.", length: "19" },
        ],
      },
    ],
  },
};

export type Content = typeof en;

const fr: Content = {
  meta: {
    title: "Opsifier : un panneau de contrôle open source pour votre serveur",
    description:
      "Panneau de contrôle open source et auto-hébergé : déployez applications et bases de données sur votre serveur, avec Docker Swarm et Traefik. Apache 2.0.",
    definition:
      "Opsifier est un panneau de contrôle open source et auto-hébergé qui déploie applications et bases de données sur votre propre serveur depuis une interface web, avec Docker Swarm et Traefik.",
    imageAlt: "Le logo Opsifier et la phrase « Deploy apps and databases on your own server. »",
    locale: "fr_FR",
  },
  nav: {
    skip: "Aller au contenu",
    label: "Principale",
    what: "Ce qu'il fait tourner",
    status: "Où il en est",
    demo: "Démo",
    videos: "Vidéos",
    docs: "Docs",
    github: "GitHub",
    switchLabel: "English",
    switchLang: "en",
    home: "Accueil Opsifier",
    menu: "Menu",
  },
  hero: {
    question: `Est-ce que tout tourne${NB}?`,
    lead: "Opsifier est un panneau de contrôle open source pour vos propres serveurs, un seul ou plusieurs. Il déploie vos applications et vos bases de données, et vous dit comment elles vont avant que vous ayez lu un mot.",
    primary: "Lire le code sur GitHub",
    secondary: "Voir ce qu'il fait tourner",
    demo: "Essayer la démo",
    early: "Avant la 1.0, utilisable en production.",
    scroll: "Faites défiler pour déployer",
    boardLabel:
      "Un tableau de voyants. Au défilement, chaque voyant se stabilise sur En marche et le résumé indique Tout va bien.",
    clear: "Tout va bien",
    deploying: "Déploiement",
    problem: "problème",
    problems: "problèmes",
    states: {
      failed: "En échec",
      degraded: "Dégradé",
      unknown: "Inconnu",
      progress: "En cours",
      running: "En marche",
      stopped: "Arrêté",
    },
  },
  glance: {
    title: "La réponse arrive avant les mots.",
    body: "Ouvrez le panneau et vous savez déjà. Chaque service a un seul voyant, et chacun des six états a sa couleur, sa forme et son mouvement, pour que rien ne dépende de la couleur seule.",
    rule: "Seul le travail en cours bouge. Un problème clignote trois fois, puis reste immobile jusqu'à ce que vous vous en occupiez.",
    alt: "La vue d'ensemble d'Opsifier, avec le résumé de chaque état, les jauges de deux serveurs et la liste des projets",
    caption: "Un serveur de démonstration avec des données d'exemple.",
  },
  runs: {
    title: "Il fait tourner ce que vous faites déjà tourner.",
    rows: [
      ["app", "Applications", "Depuis une image Docker, un dépôt Git, GitHub, un Dockerfile ou une archive envoyée."],
      ["postgres", "Bases de données", "Postgres, MySQL, MariaDB, MongoDB et Redis, avec les accès et les sauvegardes gérés pour vous."],
      ["compose", "Stacks Compose", "Apportez votre fichier compose et gardez-le."],
      ["template", "Modèles", "Des applications prêtes à l'emploi, installées en quelques clics."],
      ["box", "Box", "Un environnement avec les langages de votre choix et un éditeur dans le navigateur."],
      ["schedule", "Scripts", "Planifiés, avec une durée maximale, une vraie annulation et l'historique de chaque exécution."],
    ],
  },
  servers: {
    title: "Un panneau, plusieurs serveurs.",
    label: "Deux serveurs côte à côte. Le service nommé search peut passer de l'un à l'autre.",
    memory: "Mémoire",
    percent: `${NB}%`,
    link: "Chiffré",
    lanes: [
      {
        name: "main",
        place: "Paris",
        use: [82, 67],
        rows: [
          ["shop/web", "0,9 Go"],
          ["shop/db", "2,1 Go"],
          ["shop/search", "1,2 Go"],
          ["blog/site", "1,1 Go"],
        ],
      },
      {
        name: "edge",
        place: "Francfort",
        use: [24, 39],
        rows: [
          ["stats/umami", "0,5 Go"],
          ["stats/db", "0,6 Go"],
        ],
      },
    ],
    go: "Déplacer search vers edge",
    back: "Déplacer search vers main",
    says: {
      before: `main est plein à 82${NB}%, et edge a de la place.`,
      moving: "search est arrêté le temps de copier ses données.",
      after: "search tourne sur edge. Le reste de shop le joint toujours par le même nom.",
      returned: "search tourne de nouveau sur main.",
    },
    body: "Ajoutez un serveur avec une commande, puis choisissez où tourne chaque service. Ceux d'un même projet se joignent par les mêmes noms, sur un réseau chiffré. Quand un serveur se remplit, déplacez un service ou un projet entier vers un autre, avec ses données.",
    safe: "Un déplacement qui tourne mal remet tout comme avant. Et si le panneau est absent, chaque serveur continue sans lui.",
    more: "Comment gérer plusieurs serveurs",
  },
  back: {
    title: "Chaque déploiement est une version où revenir.",
    body: "Opsifier enregistre l'image exacte de chaque déploiement et conserve ses réglages, cinq versions par service par défaut. Quand une version d'une application tourne mal, une seule action remet la précédente, et vos volumes restent tels quels.",
    failed: `Si une mise à jour échoue d'elle-même, la version d'avant revient sans que vous ayez à le demander. Faites ouvrir vos pages avant et après${NB}: elle revient aussi, avec ses bases, si l'une d'elles est moins bonne.`,
    alt: "Les déploiements d'un service, avec la version active et les versions précédentes où revenir",
  },
  address: {
    title: "Une adresse, sur demande.",
    body: "Demandez-la depuis le panneau. Une fois validée par une personne, votre serveur reçoit son propre nom et un certificat wildcard pour tout ce qui se trouve dessous, sans DNS à configurer. Vous pouvez toujours utiliser votre propre domaine à la place.",
    another: "Un autre exemple",
    note: "Un exemple de ce à quoi ressemble l'adresse d'un serveur.",
    apps: "Vos applications apparaissent dessous",
  },
  roles: {
    title: "Dites à quoi sert le serveur.",
    body: "Tant que vous n'avez pas choisi, chaque site reste derrière un mot de passe et hors des moteurs de recherche. Passer en production demande une confirmation écrite.",
    label: "Rôle du serveur",
    items: [
      {
        id: "development",
        name: "Développement",
        rows: ["Chaque site demande un mot de passe", "robots.txt éloigne les robots d'indexation", "Rien n'est indexé"],
        lock: true,
      },
      {
        id: "staging",
        name: "Préproduction",
        rows: ["Mot de passe exigé, pour vos clients aussi", "Fermé aux robots par robots.txt", "Invisible des moteurs de recherche"],
        lock: true,
      },
      {
        id: "production",
        name: "Production",
        rows: ["Les sites sont ouverts à tous", "Les robots d'indexation sont les bienvenus", "Fait pour être indexé"],
        lock: false,
      },
    ],
  },
  terminal: {
    title: "Depuis un terminal, ou depuis un agent.",
    body: "La ligne de commande et le serveur MCP utilisent les mêmes clés d'API et les mêmes droits que l'API : aucun des deux ne peut faire ce que la clé ne permet pas.",
    label: "Commandes de la ligne de commande Opsifier",
  },
  status: {
    title: "Où il en est.",
    body: "Opsifier n'en est pas encore à la 1.0 et s'utilise en production, pour des sites qui peuvent tenir chacun sur un serveur. Une nouvelle version peut encore changer un fonctionnement : ses notes de version le disent.",
    worksTitle: "Fonctionne aujourd'hui",
    works: [
      "L'installation en une ligne",
      "Les déploiements et le retour en arrière",
      "Les domaines et HTTPS",
      "Les bases, les sauvegardes et la restauration d'un serveur entier",
      "Plusieurs serveurs, et le passage de l'un à l'autre",
      "Les alertes par e-mail, Slack, Discord ou Telegram",
      "Les journaux, la console et les métriques",
      "La connexion à deux facteurs et les rôles par projet",
    ],
    notYetTitle: "Pas encore",
    notYet: ["Les sites WordPress", "Un service réparti sur plusieurs serveurs", "Les tunnels Cloudflare"],
    production: "Que préparer avant un site qui compte",
  },
  start: {
    title: "Lisez-le, lancez-le, modifiez-le.",
    body: "Apache 2.0, toutes les fonctionnalités incluses et aucune offre payante. Le mode développement utilise un Docker simulé : rien ne change sur votre machine.",
    copy: "Copier",
    copied: "Copié",
    serverTitle: "Sur un serveur",
    serverNeeds:
      "Ubuntu ou Debian, x86_64 ou arm64, 2 Go de mémoire, et les ports 80, 443 et 3000 libres. Il se termine par un lien à usage unique pour créer le premier compte.",
    localTitle: "Sur votre machine, en mode développement",
    needs: "Il vous faut Bun et Node.js 22.13 ou plus récent.",
    cta: "Ouvrir le dépôt",
  },
  footer: {
    license: "Apache 2.0",
    vulnerability: "Signaler une vulnérabilité",
    abuse: "Signaler un abus",
    privacy: "Confidentialité",
    support: "Aide de l'app",
    independent: "Un projet indépendant, sans lien avec un autre éditeur de panneau de contrôle.",
  },
  privacy: {
    title: "Politique de confidentialité de l'app Opsifier",
    description:
      "Ce que l'app Opsifier pour iPhone et Android traite, où elle l'envoie et ce qu'elle garde sur votre téléphone. Elle ne collecte rien pour nous.",
    lead: "L'app Opsifier pour iPhone et Android relie votre téléphone aux panneaux Opsifier que vous faites tourner sur vos propres serveurs. Elle ne collecte aucune donnée pour nous, ni pour personne d'autre.",
    sections: [
      {
        title: "Ce que l'app envoie, et où",
        body: [
          "L'app ne parle qu'aux panneaux que vous ajoutez, et aux adresses de vos propres projets quand vous en ouvrez un dans l'aperçu du Studio. Elle envoie à un panneau ce que vous demandez, par exemple une liste de services, des logs, un déploiement ou un message à l'agent du Studio, en HTTPS et avec la session que ce panneau lui a donnée. L'aperçu ne reçoit jamais cette session.",
          "Rien ne part chez VOID, qui publie l'app, ni chez personne d'autre : ni mesure d'audience, ni publicité, ni service de rapports de plantage.",
          "L'agent du Studio tourne sur votre serveur, avec les modèles ajoutés par l'administrateur de votre panneau. Quand un fournisseur extérieur fait tourner celui que vous utilisez, votre panneau lui envoie la conversation et ce que vous y joignez : l'app affiche le modèle et l'adresse du fournisseur au-dessus de chaque conversation, et vous demande votre accord avant votre premier message à ce fournisseur.",
        ],
      },
      {
        title: "Photos, appareil photo et fichiers",
        body: [
          "Vous choisissez les images et les fichiers que vous joignez à un message, ou prenez une photo sur le moment. L'app ne parcourt jamais vos photos. Elle envoie à votre panneau une copie réduite de chaque image, sans le lieu où elle a été prise, et chaque fichier tel quel.",
          "Une page de votre propre projet, ouverte dans l'aperçu, peut aussi vous demander une image ou un fichier, comme dans un navigateur. Le micro ne sert qu'à une vidéo que vous filmez pour une telle page.",
        ],
      },
      {
        title: "Ce qui reste sur votre téléphone",
        body: [
          "L'adresse de chaque panneau, l'e-mail de votre compte sur celui-ci, votre langue et l'état du verrou.",
          "La session de chaque panneau est gardée dans le stockage sécurisé du téléphone : le trousseau sur iPhone, le Keystore sur Android. Elle ne s'ouvre que téléphone déverrouillé et n'entre jamais dans une sauvegarde.",
          "Les images et les fichiers que vous joignez à un message passent par le cache de l'app. Ils en sortent une fois envoyés, ou au plus tard au prochain démarrage de l'app. L'aperçu ne garde rien d'une ouverture à l'autre.",
        ],
      },
      {
        title: "Ce que votre panneau enregistre",
        body: [
          "Votre panneau tient ses propres registres sur votre serveur : les actions que vous lancez depuis l'app, et le téléphone parmi les endroits où votre compte est connecté, avec son modèle et son adresse réseau.",
          "Vous pouvez déconnecter le téléphone depuis l'app, ou depuis le panneau, dans Réglages, Authentification.",
        ],
      },
      {
        title: "Face ID, Touch ID et empreintes",
        body: [
          "Quand vous activez le verrou, c'est le téléphone qui reconnaît votre visage ou votre empreinte. L'app apprend seulement si c'est réussi.",
        ],
      },
      {
        title: "Supprimer vos données",
        body: [
          "Se déconnecter d'un serveur dans l'app ferme sa session et efface tout ce que l'app en gardait. Supprimer l'app efface le reste.",
          "L'app ne crée aucun compte : les comptes appartiennent à votre panneau et à son administrateur.",
        ],
      },
      {
        title: "Enfants",
        body: ["L'app s'adresse aux personnes qui gèrent des serveurs. Elle ne vise pas les enfants."],
      },
      {
        title: "Changements et contact",
        body: [
          "Nous mettons cette page à jour dès que l'app change ce qu'elle traite. Les questions vont au suivi des tickets du projet sur GitHub.",
        ],
      },
    ],
    contact: "Poser une question",
    updated: "Dernière mise à jour le 31 décembre 2026.",
    back: "Retour à l'accueil",
  },
  support: {
    title: "Aide pour l'app Opsifier",
    description:
      "Comment connecter l'app Opsifier pour iPhone et Android à votre panneau, régler ce qui coince le plus souvent et demander de l'aide.",
    lead: "L'app Opsifier suit et pilote les services des panneaux Opsifier que vous hébergez vous-même. Voici comment démarrer, et où demander quand quelque chose ne va pas.",
    beforeTitle: "Avant de commencer",
    before: [
      "Un panneau Opsifier joignable en HTTPS. À partir de la version 0.24, l'app reste connectée 30 jours d'affilée.",
      "Un compte sur ce panneau. L'app n'en crée aucun : demandez à l'administrateur du panneau.",
    ],
    install: "Installer Opsifier sur un serveur",
    signInTitle: "Se connecter",
    signIn: [
      "Dans l'app, choisissez Ajouter un serveur et indiquez l'adresse de votre panneau.",
      "Le panneau s'ouvre dans votre navigateur. Connectez-vous comme d'habitude, avec votre code de double authentification si vous en avez un.",
      "Vérifiez que le panneau affiche le même code que l'app, puis approuvez. L'app se connecte d'elle-même.",
    ],
    problemsTitle: "Quand quelque chose ne va pas",
    problems: [
      {
        title: "Aucun panneau Opsifier ne répond à cette adresse",
        body: "Utilisez l'adresse https:// du panneau, et vérifiez que votre téléphone peut le joindre, en données mobiles comme en Wi-Fi.",
      },
      {
        title: "Votre session a pris fin",
        body: "Les sessions durent 30 jours et repartent chaque jour où vous utilisez l'app. Choisissez Se reconnecter pour approuver le téléphone de nouveau.",
      },
      {
        title: "Un téléphone perdu ou volé",
        body: "Depuis un ordinateur, ouvrez votre panneau, allez dans Réglages, Authentification, et déconnectez le téléphone dans Où votre compte est connecté.",
      },
    ],
    helpTitle: "Demander de l'aide",
    help: "Ouvrez un ticket sur GitHub avec ce que vous avez fait et ce que vous avez vu. Les tickets sont publics : n'y mettez ni adresses, ni noms, ni rien de secret.",
    action: "Ouvrir un ticket",
    security: "Signaler une vulnérabilité en privé",
    back: "Retour à l'accueil",
  },
  abuse: {
    title: "Signaler un abus sur une adresse opsifier.dev",
    description: "Comment signaler un hameçonnage, un logiciel malveillant ou un autre abus sur une adresse opsifier.dev.",
    lead: "Les noms sous opsifier.dev sont attribués sur demande aux personnes qui font tourner Opsifier sur leur propre serveur. Nous n'hébergeons pas ce que ces serveurs publient, et nous pouvons retirer un nom.",
    howTitle: "Comment le signaler",
    how: "Ouvrez un ticket sur GitHub avec l'adresse et ce que vous avez vu. Les tickets sont publics : n'y mettez rien de personnel.",
    action: "Ouvrir un ticket",
    includeTitle: "Ce qu'il faut indiquer",
    include: ["L'adresse complète, par exemple abc12345.opsifier.dev", "Ce que vous avez vu et quand", "Un lien ou une capture d'écran, si vous en avez"],
    afterTitle: "Ce qui se passe ensuite",
    after: "Nous pouvons désactiver une adresse. Ses enregistrements sont supprimés, et le nom n'est jamais réattribué.",
    back: "Retour à l'accueil",
  },
  notFound: {
    title: "Cette adresse ne tourne pas",
    description: "Cette page n'existe pas.",
    body: "Rien n'est déployé ici. La page a peut-être changé de place, ou n'a jamais existé.",
    back: "Retour à l'accueil",
  },
  demo: {
    title: "Démo d'Opsifier : essayez le panneau dans votre navigateur",
    description:
      "Déployez une app depuis une image Docker, lisez ses logs en direct, ajoutez un domaine en HTTPS et revenez à une version précédente, dans un panneau Opsifier simulé qui tourne dans votre navigateur.",
    eyebrow: "Démo interactive",
    heading: "Essayez le panneau, ici même.",
    lead: "Un Opsifier simulé, qui tourne dans votre navigateur. Déployez une app, lisez ses logs, donnez-lui un domaine et revenez à une version précédente. Rien n'est envoyé, rien n'est déployé.",
    note: `Simulation${NB}: le serveur, ses apps et leurs chiffres sont inventés.`,
    windowLabel: "Panneau Opsifier simulé",
    stepsTitle: "Cinq choses à essayer",
    steps: [
      { title: "Déployer une app", hint: "Dans le projet shop, ajoutez un service depuis une image Docker." },
      { title: "Lire ses logs", hint: "Ouvrez l'onglet Logs, puis filtrez-les." },
      { title: "Lui donner un domaine", hint: "Ajoutez un domaine. Le certificat arrive tout seul." },
      { title: "Revenir à une version", hint: "Dans Déploiements, revenez à une version précédente." },
      { title: "Sauvegarder une base", hint: "Lancez une sauvegarde du Postgres de shop." },
    ],
    show: "Montrez-moi",
    done: "Fait",
    reset: "Recommencer",
    allDone: "C'est tout pour le tour. Le vrai panneau s'installe sur votre serveur en une commande.",
    install: "L'installer",
    noscript: "Cette démo a besoin de JavaScript. La page d'accueil montre des captures du vrai panneau.",
    watch: `Plutôt regarder${NB}? Voir les vidéos`,
  },
  videos: {
    title: "Vidéos d'Opsifier : le panneau à l'œuvre, en 20 secondes",
    description:
      "De courtes vidéos d'Opsifier filmées sur un serveur de démo : déployer une image Docker, construire un Dockerfile, lire les logs, partager derrière un mot de passe, sauvegarder une base et modifier un site avec le Studio.",
    eyebrow: "Vidéos",
    heading: "Regardez-le travailler, une tâche à la fois.",
    lead: `Filmées pour de vrai sur un serveur de démo, du clic au résultat${NB}: quelques vidéos pas à pas, puis des courtes qui montrent une seule tâche.`,
    note: "Les voix sont générées par IA. Les applications et leurs données sont des exemples.",
    language: "Vidéos en anglais, sous-titrées en anglais.",
    // A plain no-break space: the duration is set in the mono face, which has no narrow one.
    seconds: (n: string) => `${n}\u00a0s`,
    tryDemo: `Plutôt essayer vous-même${NB}? Ouvrir la démo`,
    capsules: {
      name: "Pas à pas",
      lead: "Une application d'exemple, de son premier déploiement à ses sauvegardes, puis la ligne de commande, en trois à six minutes par vidéo. Elles s'ouvrent sur YouTube.",
      channel: "La chaîne Opsifier sur YouTube",
      items: [
        { id: "2tRgRd_V1Dg", file: "capsule-1-voting-app", title: "Cinq services, un serveur", text: `Postgres, Redis, Python, .NET et Node.js${NB}: toute une application de vote, d'un projet vide à son adresse publique.`, length: "5\u00a0min\u00a048" },
        { id: "ayKOX2ADzMo", file: "capsule-2-deleted-database", title: "Une base effacée, puis restaurée", text: "Sauvegarder une base, effacer tous les votes, puis les faire revenir.", length: "2\u00a0min\u00a054" },
        { id: "MKEje938Yew", file: "capsule-3-git-push", title: "Un git push, et c'est en ligne", text: "Chaque push passe en ligne tout seul. Un commit cassé ramène la version d'avant, et l'application ne s'arrête jamais.", length: "4\u00a0min\u00a036" },
        { id: "k8KdrLwgJqE", file: "capsule-4-compose-file", title: "Des modèles, et n'importe quel fichier Compose", text: "Une application en trois clics, puis cinq conteneurs depuis un seul fichier Docker Compose.", length: "5\u00a0min\u00a003" },
        { id: "Q3ZgFv0zeL8", file: "capsule-5-terminal-ai", title: "Le terminal, et un agent IA", text: "Envoyer un dossier, redémarrer, revenir en arrière. Puis une construction échoue, et Claude Code trouve pourquoi avec une clé qui ne fait que lire.", length: "4\u00a0min\u00a039" },
      ],
    },
    series: [
      {
        name: "Opsifier pour les DevOps",
        lead: "Déployer, déboguer, partager et sauvegarder, depuis une interface web sur votre propre serveur.",
        items: [
          { file: "devops-00-overview", title: "Tout le parcours", text: "Collez une image ou construisez un Dockerfile, déployez, lisez les logs, ouvrez un terminal, obtenez le HTTPS, partagez, protégez et sauvegardez.", length: "34" },
          { file: "devops-01-docker-image", title: "De l'image Docker au lien HTTPS", text: `Une image Docker, un nouveau service, Déployer${NB}: 27 secondes plus tard, c'est en ligne en HTTPS.`, length: "24" },
          { file: "devops-02-dockerfile", title: "Construire depuis votre Dockerfile", text: "Opsifier construit l'image sur votre serveur, et chaque git push redéploie.", length: "20" },
          { file: "devops-03-logs-terminal", title: "Logs et terminal", text: "Cherchez dans les logs en direct, puis ouvrez un terminal dans le conteneur, depuis le navigateur.", length: "21" },
          { file: "devops-05-basic-auth", title: "Partager derrière un mot de passe", text: "Copiez le lien HTTPS, puis ajoutez un identifiant et un mot de passe en une étape.", length: "19" },
          { file: "devops-06-backups", title: "Des sauvegardes qui se restaurent", text: "Choisissez une destination et une planification. La restauration prend d'abord une copie de sécurité.", length: "22" },
        ],
      },
      {
        name: "Opsifier Studio",
        lead: "Modifiez un site en le demandant, avec le modèle de votre choix, et l'aperçu suit.",
        items: [
          { file: "studio-00-no-cms", title: "Pas besoin de CMS", text: `Demandez un changement avec vos mots${NB}: 36 secondes plus tard, il est dans l'aperçu.`, length: "23" },
          { file: "studio-01-change-a-text", title: "Changer un texte sur la page", text: "Cliquez un texte, tapez le nouveau, et l'agent l'écrit dans le code.", length: "18" },
          { file: "studio-02-point-at-it", title: "Pointer un élément", text: `Choisissez un bouton dans l'aperçu et demandez${NB}: seul celui-là change.`, length: "20" },
          { file: "studio-03-share-with-a-designer", title: "Partager avec un designer", text: "Partagez un seul projet avec un compte qui ne voit rien d'autre du serveur.", length: "19" },
        ],
      },
    ],
  },
};

export const content: Record<Locale, Content> = { en, fr };
