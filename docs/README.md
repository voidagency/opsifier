# Opsifier documentation

Opsifier is an open-source, self-hosted control panel that deploys apps and databases on your own server from a web interface, using Docker Swarm and Traefik. It is before 1.0 and usable in production: [Run a server in production](PRODUCTION.md) says what to set up first, and what it doesn't do.

## Guides

- [Install on a server](INSTALL.md): requirements, the one-line installer, its options, and the first steps after it.
- [Run a server in production](PRODUCTION.md): what to set up first, what is told when something breaks, and what Opsifier doesn't do.
- [Deploy your first app](FIRST-APP.md): a project, an app from an image or a repository, its domain, a database, and going back to an earlier version.
- [Run a database](DATABASES.md): Postgres, MySQL, MariaDB, MongoDB and Redis, their credentials, a public port, web admin tools and new versions.
- [Keep your own container images](REGISTRY.md): a registry on your server, who can download and send images, rules for the old versions, a copy on another server that can take its place, and a disk of its own for them.
- [Build images for other servers](IMAGES.md): images made from your Git repositories, their names and versions, and the registries they go to.
- [Let a program deliver to staging](PIPELINES.md): a key that builds and deploys where you said it may, and can never touch what is in production.
- [Let a program try things in a copy](SANDBOXES.md): a copy of a project on a closed network, which goes by itself with all it holds, and a key that opens nothing else.
- [Keep an eye on a site that runs elsewhere](OUTSIDE-SITES.md): say what to expect of it, and be told when that changes, without touching it.
- [Put new versions online on somebody else's server](OUTSIDE-DELIVERIES.md): a program there asks this panel once a minute, and a version that costs the site anything does not stay.
- [Count what the access log of a site elsewhere says](OUTSIDE-LOGS.md): the errors of a day, the pages that were not found, what a robot was answered, in numbers that are made on its own server.
- [Hand a version over to whoever installs it](OUTSIDE-HANDOVERS.md): for a site that somebody else puts online, the document to give them, and whether that version is there since.
- [Read the mail of a project instead of sending it](HELD-MAIL.md): a copy whose forms and imports write to nobody, and the messages to read in the panel or from a script.
- [Look at cookies, sign-in and refused scripts](SITE-CHECKS.md): what a site sends before a visitor chooses, whether its second step holds, and what its content policy refuses, in a real browser.
- [Measure an app under load](LOAD-CHECKS.md): how many pages a second one copy gives, and two, on a copy of the project, and what visitors see when a copy ends at once.
- [Run the same checks on several projects](SERIES.md): one recipe, on copies that leave nothing behind, and one table of what holds in each project, before a change and after it.
- [Domains and HTTPS](DOMAINS.md): default addresses, your own domains, where their DNS leads, certificates, paths, wildcards and destinations outside the panel.
- [See who attacks your sites](ATTACK_WATCH.md): what CrowdSec would block on a server, whom it would block by mistake, and what it doesn't see.
- [Back up databases and whole servers](BACKUPS.md): destinations, schedules, retention, downloads, restores, rebuilding a server from its backup, and bringing in databases and files made elsewhere.
- [Manage several servers](NODES.md): adding servers to a panel, a project on two of them, updates, and what it doesn't do yet.
- [Change a project by talking to an agent](STUDIO.md): the optional Studio, its agent server, its previews and its limits.
- [Run a public demonstration](DEMO.md): a panel anyone can sign in to, with simulated services, that starts again every night.

## Reference

- [Builders](BUILDERS.md): how source code becomes an image, and what each builder supports.
- [Command line](CLI.md): the `opsifier` command, its output for scripts and its exit codes.
- [MCP server](MCP.md): connecting an AI agent to a panel, its tools and its confirmations.
- [API](API.md): API keys, roles, errors and the OpenAPI document.
- [Architecture](ARCHITECTURE.md): how the panel is built, decision by decision.
- [Roadmap](ROADMAP.md): what is likely to come, and what was looked at and left out.
