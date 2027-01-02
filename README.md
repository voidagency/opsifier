<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/opsifier-banner-dark.png" />
    <img src="docs/brand/opsifier-banner-light.png" alt="Opsifier" width="760" />
  </picture>
</p>

<p align="center">
  <a href="https://opsifier.com">Website</a> ·
  <a href="https://opsifier.com/docs/">Documentation</a> ·
  <a href="https://opsifier.com/demo/">Try the demo</a> ·
  <a href="https://www.youtube.com/@Opsifier">Videos</a> ·
  <a href="https://github.com/voidagency/opsifier/releases">Releases</a>
</p>

<p align="center">
  <a href="https://github.com/voidagency/opsifier/releases/latest"><img src="https://img.shields.io/github/v/release/voidagency/opsifier?label=release&color=16264A" alt="Latest release" /></a>
  <a href="https://github.com/voidagency/opsifier/actions/workflows/build.yml"><img src="https://img.shields.io/github/actions/workflow/status/voidagency/opsifier/build.yml?branch=main&label=build" alt="State of the build" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-16264A" alt="Apache 2.0 license" /></a>
</p>

Opsifier is an open-source, self-hosted control panel that deploys apps and databases on your own server from a web interface, using Docker Swarm and Traefik. One panel can manage several servers. It shows the state of everything at a glance. Every feature is included, and there are no paid tiers.

On an Ubuntu or Debian server with 2 GB of memory:

```bash
curl -fsSL https://raw.githubusercontent.com/voidagency/opsifier/main/scripts/install.sh | sudo bash
```

[What the server needs](#install-on-a-server) is further down. To look around first, [try the demo](https://opsifier.com/demo/): it runs in your browser, with nothing to install and no account to create.

> **Status: before 1.0, usable in production.** Each service runs on one server, and a new version can still change how something works: its release notes say what. [Run a server in production](docs/PRODUCTION.md) says what to set up before the first site that matters, and what Opsifier doesn't do.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/overview-dark.png" />
    <img src="docs/screenshots/overview.png" alt="The overview page, with the state of every service, the gauges of two servers and the projects" width="900" />
  </picture>
</p>

## See it work

<table>
  <tr>
    <td width="33%" valign="top"><a href="https://www.youtube.com/watch?v=2tRgRd_V1Dg"><img src="site/public/videos/capsule-1-voting-app.webp" alt="Video: five services on one server" /></a><br /><b>Five services, one server</b><br />5 min 48</td>
    <td width="33%" valign="top"><a href="https://www.youtube.com/watch?v=ayKOX2ADzMo"><img src="site/public/videos/capsule-2-deleted-database.webp" alt="Video: a deleted database comes back from its backup" /></a><br /><b>A deleted database, restored</b><br />2 min 54</td>
    <td width="33%" valign="top"><a href="https://www.youtube.com/watch?v=MKEje938Yew"><img src="site/public/videos/capsule-3-git-push.webp" alt="Video: every git push goes live" /></a><br /><b>Git push, and it is live</b><br />4 min 36</td>
  </tr>
  <tr>
    <td width="33%" valign="top"><a href="https://www.youtube.com/watch?v=k8KdrLwgJqE"><img src="site/public/videos/capsule-4-compose-file.webp" alt="Video: templates, and a Compose file with five containers" /></a><br /><b>Any Docker Compose file</b><br />5 min 03</td>
    <td width="33%" valign="top"><a href="https://www.youtube.com/watch?v=Q3ZgFv0zeL8"><img src="site/public/videos/capsule-5-terminal-ai.webp" alt="Video: the command line, then an AI agent that finds out why a build failed" /></a><br /><b>The terminal, and an AI agent</b><br />4 min 39</td>
  </tr>
</table>

Filmed on a demo server with sample apps. The voice is generated with AI.

## What works today

### Deploy

- Apps from a Docker image, a Git repository, GitHub, an inline Dockerfile or an uploaded archive, with signed webhooks and deployment tokens.
- Compose stacks, and more than thirty ready-made templates, such as Ghost, Nextcloud, Grafana and Uptime Kuma.
- Going back to an earlier release in one action, with the exact image of every deployment recorded.
- Deployments that check themselves: the site's pages are opened in a real browser before and after, and when one got worse, the version from before comes back with its databases.
- Environment variables sealed at rest, with build inputs kept apart from runtime secrets, plus volumes, published ports, resource limits and replicas.
- A copy of a whole project with its variables, databases and volumes, and projects that the panel removes on the date you choose.

### Databases and backups

- Postgres, MySQL, MariaDB, MongoDB and Redis, with managed credentials, optional public ports, and networks kept apart between projects. On a small server, MySQL can be told to use less memory and disk.
- Scheduled backups of databases and volumes to local disk, SFTP, FTP, S3-compatible storage, Dropbox or Google Drive, with retention, and restores that take a safety copy first.
- A backup of the whole server, encrypted, on S3-compatible storage, that brings everything back on a new server: projects, databases, volumes and certificates.
- SQL files and archives made elsewhere, brought into a database or a volume after the same safety copy.
- The files of a folder on another server, copied into a volume over SSH with a key that can only read that folder, after a comparison that says what would change.

### Container images

- An image registry on your own server: an access for each person or server, limited to the images you choose, rules for the old versions, and a copy on another server that can take its place.
- Images built from your Git repositories at each new tag or push, for the processor of the servers they go to, and sent to your registries or to Docker Hub.
- A service takes an image of your registry from a list, with no password to type, once the registry is open to its project.

### Several servers

- Add a server with one command, then choose which one each service of a project runs on.
- An encrypted private network between them, so that an app reaches its database by the same name from any of them.
- Move a project, or a single service, to another server with its data, even one with another processor, or one that lets no visitor in. If anything goes wrong on the way, everything is put back as it was.
- See how full each server is, side by side, and close one to new services. [Manage several servers](docs/NODES.md) says how it all works.

### Domains and access

- Domains with HTTPS through Traefik, with certificates that renew themselves or your own, redirects, basic authentication and maintenance mode.
- Your DNS at AWS Route 53: see where each name leads, send it to one of your servers and put it back.
- A free `<id>.opsifier.dev` address on request, with one wildcard certificate. Someone approves each request, and a server can always use its own domain instead.
- Development, staging and production server roles. Anything that isn't production stays behind a password and out of search engines.
- Sign-in with two-factor authentication and recovery codes, project roles, API keys, and invitations, one or a hundred at a time.

### Know how it goes

- Live status, deployment history and an activity log for every project, live logs with search, an in-browser console and per-service metrics.
- Notifications by e-mail, Slack, Discord, Telegram or webhook, when a service goes down, a server can't be reached, a certificate is close to its end, a backup fails or a disk fills up.
- Known vulnerabilities in the image a service runs, with the version that fixes each one, read on the server by Trivy.
- Who attacks your sites, and with what, seen by [CrowdSec](docs/ATTACK_WATCH.md) on the server. It is off until you turn it on, and only looks: nobody is blocked.
- Tests of your sites, in a real browser on the server: their pages on a computer's screen and on a phone's, after each deployment if you like, and your project's own Playwright tests.

### Work with it

- A command line that takes a folder to a running app with `opsifier push`, and an MCP server, both held to the same rights as the API. [A skill](skills/opsifier-cli/SKILL.md) teaches the command line to AI agents. What is kept for a person, a script or an agent can [ask for](docs/CLI.md#ask-a-person): you read on the panel what would change, on your phone if you like, and approve or refuse it.
- Boxes to develop in: a web server, PHP, Node.js, Python or Ruby, with a browser IDE, package updates, a Git repository, and a database in the same step.
- Scheduled scripts with a run history.
- Updates from the panel itself, from the published releases, with a way back to the previous version.
- English and French, with light and dark themes.

Still to come: WordPress sites, one service spread over several servers, and Cloudflare tunnels. The [roadmap](docs/ROADMAP.md) says what is likely to come next, and what was looked at and left out.

## Screenshots

Taken on a demo server with sample data.

<p align="center">
  <img src="docs/screenshots/servers.png" alt="Two servers side by side, with their gauges and the projects each one runs" width="900" /><br />
  <b>Several servers.</b> How full each one is, what it runs, and a button to move a project to the other.
</p>

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/service.png" alt="A service page" /><br /><b>A service.</b> Its state, resources and live logs on one page.</td>
    <td width="50%"><img src="docs/screenshots/deployments.png" alt="The list of deployments and retained versions" /><br /><b>Deployments.</b> Every version is recorded, and you can go back to it.</td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/project.png" alt="A project and its services" /><br /><b>A project.</b> Each service with a status light, its resources and its recent deployments.</td>
    <td><img src="docs/screenshots/database.png" alt="A managed database" /><br /><b>Databases.</b> Credentials, connection details and backups in one place.</td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/domains.png" alt="The domains of a service" /><br /><b>Domains.</b> HTTPS by default, with the state of each certificate.</td>
    <td><img src="docs/screenshots/environment.png" alt="Environment variables" /><br /><b>Environment.</b> Variables sealed at rest, with build inputs kept apart.</td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/templates.png" alt="The list of templates" /><br /><b>Templates.</b> Ready-made apps to install in a few clicks.</td>
    <td><img src="docs/screenshots/monitor.png" alt="The monitoring page" /><br /><b>Monitoring.</b> The server and every service, with their history.</td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/purpose.png" alt="The server role and its protection" /><br /><b>Server role.</b> Development, staging or production, and proof of what is protected.</td>
    <td><img src="docs/screenshots/address.png" alt="The server's opsifier.dev address" /><br /><b>Your address.</b> A free name under opsifier.dev, on request, with one wildcard certificate.</td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/activity.png" alt="The activity log" /><br /><b>Activity.</b> What happened, who did it and how it ended.</td>
    <td><img src="docs/screenshots/service-dark.png" alt="A service page in the dark theme" /><br /><b>Dark theme.</b> Every screen, in both themes.</td>
  </tr>
</table>

<p align="center">
  <img src="docs/screenshots/phone-overview.png" alt="The overview on a phone" width="260" />
  &nbsp;&nbsp;
  <img src="docs/screenshots/phone-service.png" alt="A service on a phone" width="260" />
</p>

## Install on a server

On an Ubuntu or Debian server, x86_64 or arm64, with at least 2 GB of memory and ports 80, 443 and 3000 free:

```bash
curl -fsSL https://raw.githubusercontent.com/voidagency/opsifier/main/scripts/install.sh | sudo bash
```

The installer adds Docker when it is missing, sets up Swarm, Traefik and the panel, then prints a one-time link to create the first account. Running it again changes nothing that is already right. Each release is a multi-arch image at `ghcr.io/voidagency/opsifier`, and the panel offers new versions itself. [docs/INSTALL.md](docs/INSTALL.md) lists the installer's options, and [docs/FIRST-APP.md](docs/FIRST-APP.md) takes you from there to a running app.

## Run it locally

You need [Bun](https://bun.sh) and Node.js 22.13 or later.

```bash
bun install
bun run dev
```

Open <http://127.0.0.1:5173>. The first-run page asks for a one-time setup code, which the server prints in its log. Development mode uses a simulated Docker driver, so it changes nothing on your machine.

## How it works

Docker Swarm runs the workloads and Traefik routes the traffic. Desired state lives in SQLite, and every deployment compiles it into a Swarm service and a Traefik route. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for details.

A server only calls home if you ask for an address. That is the request, then a daily heartbeat, and nothing else. It is documented in the architecture notes.

## Documentation

The guides below are also published, with search, at [opsifier.com/docs](https://opsifier.com/docs/).

- [Install on a server](docs/INSTALL.md): requirements, the installer and its options, and the first steps after it.
- [Deploy your first app](docs/FIRST-APP.md): a project, an app from an image or a repository, its domain, and going back to an earlier version.
- [Run a server in production](docs/PRODUCTION.md): what to set up first, what is told when something breaks, and what Opsifier doesn't do.
- [Manage several servers](docs/NODES.md): adding one, a project on two of them, the private network, and moving a project or a service.
- [Run a database](docs/DATABASES.md): Postgres, MySQL, MariaDB, MongoDB and Redis, their credentials, a public port and new versions.
- [Keep your own container images](docs/REGISTRY.md): a registry on your server, who can download and send its images, rules for the old versions, and a copy on another server that can take its place.
- [Build images for other servers](docs/IMAGES.md): images made from Git and sent to your registries, at each new tag or push.
- [Let a program deliver to staging](docs/PIPELINES.md): a key that builds and deploys where you said it may, and never touches production.
- [Let a program try things in a copy](docs/SANDBOXES.md): a copy of a project on a closed network, which goes by itself, and a key that opens nothing else.
- [Keep an eye on a site that runs elsewhere](docs/OUTSIDE-SITES.md): what to expect of its pages, headers, certificate and DNS, and an alert when that changes.
- [Put its new versions online](docs/OUTSIDE-DELIVERIES.md) without the panel ever going into that server, and have the one before come back by itself when the site is not as it was.
- [Count what its access log says](docs/OUTSIDE-LOGS.md) of a day: errors, pages not found, what a robot was answered, and no line of the log ever leaves its server.
- [Hand a version over](docs/OUTSIDE-HANDOVERS.md) to whoever installs it: the document to give them, and whether it is online since, looked at from outside.
- [Read the mail of a project instead of sending it](docs/HELD-MAIL.md): a copy whose forms and imports write to nobody, and the messages to read.
- [Look at cookies, sign-in and refused scripts](docs/SITE-CHECKS.md): what a site sends before a visitor chooses, whether its second step holds, and what its content policy refuses.
- [Measure an app under load](docs/LOAD-CHECKS.md): one copy or two, side by side under the same visitors, and what they see when a copy ends.
- [Run the same checks on several projects](docs/SERIES.md): one recipe, on copies that leave nothing behind, and one table of what holds in each.
- [See who attacks your sites](docs/ATTACK_WATCH.md): what CrowdSec would block, and what it doesn't see.
- [Domains and HTTPS](docs/DOMAINS.md): default addresses, your own domains, certificates, paths and wildcards.
- [Back up databases and whole servers](docs/BACKUPS.md): destinations, schedules, retention, downloads, restores, and rebuilding a server from its backup.
- [Builders](docs/BUILDERS.md): how source code becomes an image.
- [Command line](docs/CLI.md) and [MCP server](docs/MCP.md): the panel from a terminal, a script or an AI agent, which has [a skill](skills/opsifier-cli/SKILL.md) of its own.
- [API](docs/API.md): keys, roles, errors and the OpenAPI document.
- [Configure maintenance for your organization](docs/COMMUNITY.md) with your own repository, policies, scenarios and advisories.
- [Architecture](docs/ARCHITECTURE.md): how the panel is built, decision by decision.
- [Roadmap](docs/ROADMAP.md): what is likely to come, and what was looked at and left out.

## FAQ

### What is Opsifier?

An open-source control panel that you install on your own Linux server. From a web interface, it deploys apps from a Docker image, a Git repository, a Dockerfile or an uploaded archive, runs managed Postgres, MySQL, MariaDB, MongoDB and Redis databases and Compose stacks, and takes care of domains and HTTPS, backups, logs and metrics. A command line and an MCP server reach the same API, with the same rights.

### Is it free?

Yes. Opsifier is licensed under Apache 2.0, every feature is included, and there are no paid tiers or license keys. The optional `<id>.opsifier.dev` address is free as well, and issued on request.

### What does it run on?

One Linux server, x86_64 or arm64, with at least 2 GB of memory and ports 80, 443 and 3000 free. On Ubuntu and Debian, the installer adds Docker 26 or later when it is missing. On [the Red Hat family](docs/INSTALL.md#on-the-red-hat-family), with SELinux enforcing, install Docker first. Docker Swarm runs the workloads, Traefik routes the traffic, and the panel keeps its state in a single SQLite file. One panel can [manage several servers](docs/NODES.md), each running its own services. Spreading one service over several servers is still to come.

### Is it ready for production?

Yes, for sites that can live on one server each. Opsifier starts them again when they stop, tells you when a site, a server, a certificate, a disk or a backup needs you, and backs the whole server up to another place, from where a blank one can be brought back. It doesn't keep a site up while its server is down. It is also before 1.0, so a new version can still change how something works. Read [Run a server in production](docs/PRODUCTION.md) before the first site that matters.

### Does it send data anywhere?

There is no telemetry. A server only calls home if you ask for an `opsifier.dev` address: the request, then a daily heartbeat. The release feed, the Docker version check and the database of known vulnerabilities, which is fetched when you scan an image, are public documents that the server only reads, without saying anything about itself. The first time you run tests, the server also downloads a browser and what it needs, from Docker Hub, Debian, npm and Playwright.

## Get in touch

Opsifier is maintained by [VOID](https://github.com/voidagency). A bug, a question or something missing? [Open an issue](https://github.com/voidagency/opsifier/issues): they are read, and they decide what comes next.

## Security

Whoever controls an Opsifier instance has root-equivalent access to its host through the Docker socket, so treat its credentials accordingly. Please report vulnerabilities privately through GitHub security advisories rather than in a public issue.

## License

Apache 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). The panel's image also holds programs and packages from other projects, each under its own license: their texts are in `/usr/share/doc/opsifier/THIRD-PARTY-NOTICES.txt` in the image, and the panel lists them under **Settings, About**. Opsifier is an independent project and is not affiliated with or endorsed by any other control panel vendor.
