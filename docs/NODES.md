# Manage several servers

One panel can manage several servers. Install Opsifier on the first one, then add each of the others with a command. A project can have services on any of them, such as a CMS on one server and its front end on another, and you work on all of them in the same interface.

> **Nodes are recent.** They came with 0.39.0, in December 2026. Start with a site that can wait before you move those that can't, and read [Run a server in production](PRODUCTION.md).

## How it works

Each server you add is a **node**. It has its own Docker, its own proxy, its own certificates and its own data, and runs Opsifier without an interface. The panel reaches it over SSH, with a key that opens Opsifier there and nothing else.

A node doesn't need the panel to keep going. When the panel is down or the link is cut, its sites, backups, scheduled scripts and certificates carry on.

## What the server needs

- What [any server Opsifier installs on](INSTALL.md#what-the-server-needs) needs, except port 3000, which a node leaves alone.
- An SSH server the panel can connect to, on any port. The panel opens the connection, so a node behind NAT needs its SSH port forwarded.
- A way to the panel's own address while the command runs.

In the server's firewall, let visitors in on ports 80 and 443, and the panel in on the SSH port. Docker Swarm also listens on ports 2377, 7946 and 4789, as it does on the panel's own server. Nothing outside needs them: keep them closed to the internet.

## 1. Add the server

1. Under **Settings, Nodes**, choose **Add a node** and give it a name, such as `front`. Its address and SSH port can stay empty: the panel tries the address the server calls from, then those it says it has.
2. Copy the command the panel gives and run it on the other server, in a terminal, as an account that can use `sudo`. It works for an hour, for the first server that runs it and no other, and isn't shown again: **New command** makes another.
3. Wait for the end of the command. It adds Docker when it is missing, sets up the proxy and Opsifier, in the panel's version, then waits for the panel to connect. It ends like this, or says what went wrong:

```text
front is connected to https://panel.example.com.
Its services are created and followed from that panel. This server has no interface of its own.
```

A server behind NAT, as on most clouds, only sees a private address. It takes the public one the panel reaches it at, so that the addresses made for its services work. When visitors come in at another one, add `--server-ip` and that address at the end of the command. To change it later, run the installer on that server again with `--server-ip` alone.

A server that already runs a panel with accounts of its own is refused. A command that doesn't go through leaves nothing of its own behind: run it again, or make another.

## 2. Say what it is for

Each server has a purpose of its own. Until you choose one for the node, every site on it asks for a password that nobody has yet. Press **Choose its role** when the node connects, or open **Settings, Purpose** later and pick the node in the **Server** list. The passwords are the node's own too.

## 3. Say what it can use

The panel's GitHub account and its backup destinations stay on the panel until you give them to a node. Under **Settings, Nodes**, in the node's menu, **Give access** lists them. Tick the ones its services need:

- **The GitHub account**, to deploy private repositories and to deploy on every push. Without it, a node reads public repositories only.
- **A backup destination**, to send the node's backups there. Without any, a node only has its own disk for them.

What you give is copied to that server, and whoever controls the server can use it as they like: read everything the GitHub account can read, and read, change or delete what is kept at the destination, the backups of your other servers included. For a server you share or trust less, make a destination of its own, with its own keys.

Untick one to take it back. Backups that went to that destination stop until you choose another for them.

## 4. Put a service on it

Once a panel has a node, creating a service, a database, a box or a template asks which **Node** it goes on. From the command line, that is `--node`:

```sh
opsifier create shop/front --image nginx:1.27 --node front --deploy --wait
```

The rest is the same as for any other service: its page, address in the panel, logs, console, variables, deployments, backups and scripts. The project's members and variables apply on every server. A name is used once in a project, wherever the service runs.

### Its address

Point the service's domain at the node, whose IP address the **Domains** page gives, or at the panel's own server. The panel looks up each domain, and passes on the visitors of those that lead to it, over an encrypted connection to the node's port 443. So a name for everything the panel serves, such as `*.apps.example.com`, also works for services on its nodes, and a project keeps its addresses when you [move it](#6-move-a-project-to-another-server).

- The name that leads to the node itself is the shorter way, and doesn't depend on the panel's server.
- A site passed on asks for the password of the panel's server, or of its node when the panel's server is in production, and never for both. It still sees each visitor's own IP address.
- A domain behind a service such as a CDN isn't recognised, since its name leads there. Point the CDN at the node.
- A domain on the panel's server can only be used by one project, wherever that project runs.

Two servers can have different processors, x86_64 on one and arm64 on the other. An image has to be made for the one it runs on, or its deployment fails. Some servers run the other kind too, more slowly.

### A CMS and its front end on two servers

1. Create the project, then the CMS with its database on **Main server**. An app and its database go on the same server.
2. Create the front end on the node.
3. Give each a domain, and point each name at its own server or at the panel's.
4. In the front end's variables, set the CMS's public address, such as `API_URL=https://cms.example.com`. Services on two servers only reach each other through their public domains: an internal address such as `http://shop_cms:80/` works between services of the same server.
5. If the CMS's server isn't in production yet, it asks the front end for its password, as it does everyone. Under **Settings, Purpose, Exemptions**, on that server, let the front end's server through to the CMS by its IP address.

## 5. See one server, or all of them

The list at the top of the panel shows every node, or only one: the overview, the projects, the activity and the domains then keep to it. A service on a node carries its name wherever it is listed.

With every node shown, the overview gives administrators the processor, memory, disk and network of each server on a line of its own. Click a server's name to show only that one, with the curves of its last hours. A node that can't be reached says since when, and the others keep their readings.

The choice is in the page's address, so a link you share opens on the same server, and each browser tab keeps its own.

**See the servers side by side**, in the same list, puts every server on one page: where it is, how full it is, and each project it runs with the memory it uses, the heaviest first. Under **Settings, Nodes**, give each server a place, such as a town or a data centre. The panel's own server can have a name too.

Pages about a server, such as **Monitor**, **Certificates** and **Purpose**, show one at a time and have a **Server** list to choose it.

### Keep a full server from filling up

When you create something on a server that already uses 80% of its memory, the form says so and names one that has more room. To go further, choose **Close to new services** in the server's menu: what runs there goes on and can be deployed, and nothing new can be put on it until you open it again.

## 6. Move a project to another server

On the page of the servers, **Move** is beside each project. It is also in the project's settings, under **Change servers**. It takes an administrator. Everything the project has on that server goes along: its services with the version that runs, their variables and secrets, their files, their databases, their domains, their schedules and their settings.

1. Choose the server it goes to. The panel looks at both servers, and says what will be different there and what stands in the way, if anything.
2. Type the project's name and press **Move**. Its log says where it is at, and closing it doesn't stop the move.
3. The images are fetched first, while the project still runs. Then its sites go away, its files and databases are copied, and it starts on the other server.
4. Once its sites answer there as they did before, the project belongs to that server. Its volumes stay on the one it left: delete them from **Monitor** when you are sure.

Until that last step, anything that goes wrong puts everything back as it was, whether an image that won't start there, a cut link or a restart of the panel. You can also cancel. If a server is away at that moment, the panel finishes when it is back. Nothing can be changed in the project meanwhile, and its schedules wait.

Its sites are away for as long as the copy takes: count the size of its files over the speed between the two servers, and a few minutes to export and load a large database.

Domains that lead to the panel's own server go on working by themselves. One that leads straight to the node the project leaves has to be pointed at the other server, and the panel names it.

What it doesn't move:

- Compose stacks, boxes and apps of the Studio, and a service that was given a folder of its server or rights over it. The panel says which.
- What a Redis database holds: it can't be exported, so Redis starts empty.
- Backups already made: they stay where they are. A schedule goes on if the other server was given its destination.

From the command line, `opsifier api GET /projects/shop/move -q to=edge` says what would happen, and this moves the project:

```sh
opsifier api POST /projects/shop/move -d '{"to": "edge", "confirm": "shop"}' --yes
```

## Backups

Backups of a node's databases and volumes go straight from the node to their destination, whether the panel answers or not. A node can choose between its own disk and [the destinations you gave it](#3-say-what-it-can-use). The backup of a whole server is set for each server, under **Settings, Server, Server backup**.

## When a node can't be reached

Its services stay in the panel, greyed, as they were last known, with since when. What runs there keeps running. The panel refuses to change anything on it, keeps nothing to do later, and tries again by itself, at most a minute apart. **Settings, Nodes** says what the problem is, and **Reconnect now** tries at once.

Three problems wait for a person:

- **The server has another SSH identity.** If you reinstalled it, make a new command and run it there. If not, find out what answers in its place before you do.
- **The server refuses this panel's key.** The key was taken out, or the server's SSH settings changed. A new command puts both back.
- **Another Opsifier answers.** The address leads to another node, or to a server another panel manages now. Correct it with **Edit**.

## When a node's server is lost

Set up the backup of each server, to a destination outside it [that you gave it](#3-say-what-it-can-use), and keep the recovery key it gives you: a node that is gone can't show it again.

1. On a new server, put that backup back: see [Restore a whole server](BACKUPS.md#restore-a-whole-server).
2. On the panel, under **Settings, Nodes**, make a new command for that node, and run it on the new server.

The node is back under its name, with its services, their files and their databases, in the projects that the panel had kept. Then point its domains at the new server. The link the restore prints is only for making that server a panel of its own: don't open it here.

## Updates

Nodes take the panel's version by themselves, one after the other, once the panel has run it for a moment without a problem. A node that doesn't start on the new version goes back to the one it had, says why under **Settings, Nodes**, and waits for you to try again.

When the panel goes back to an earlier version, its nodes keep the newer one, and their sites keep running. Take each of them back too, under **Settings, Nodes**.

Until a node has the panel's version, its services can be started, stopped, restarted and deployed, but not changed.

## Remove a node

Under **Settings, Nodes**, **Remove** takes a server out of the panel. Its sites, databases and schedules go on, and so do the backups on its own disk. The server drops the panel's key and the access you had given it: backups that went to the panel's destinations stop.

If the server can't be told, the panel says so, and what it was given stays there until you run the command below on it. If you no longer control that server, change those passwords and that token instead.

To use it as a panel of its own from then on, run the command you are given on the server:

```bash
curl -fsSL https://raw.githubusercontent.com/voidagency/opsifier/main/scripts/install.sh | sudo bash -s -- --leave
```

Its projects, its services and the backups on its own disk stay. The accounts and the access that came from the panel go, and it prints a link to create its first account.

You can also add it again, to the same panel or to another one. A panel takes in nothing from a server by itself. **Settings, Nodes** names the projects this server runs that nobody brought to the panel, and **Bring in** takes the ones you choose, creating those the panel doesn't have. The server then receives the variables and the members each of them has on the panel, and its services use those variables from their next deployment.

## What it doesn't do yet

- There is no private network between servers.
- A panel manages 32 nodes at most, and lists 1,000 services on each at most.
- Everything a project has on a server moves together: one service of it can't move alone. No server takes over when another one stops.
- Nothing warns you when two nodes use the same domain: DNS decides which one answers.
- Some functions only know the services on the panel's own server, and say so where they appear: copying a project, the nightly security watch, tracked branches, a project's exported schema, its publication, maintenance, checks and events. The Studio works on the panel's own server.
- What happens on a node is [notified](PRODUCTION.md#be-told-when-something-goes-wrong) like the rest: its deployments, backups and cleanups, a service of it that is down, its disk filling up, a certificate close to its end, and the node itself when it can't be reached. A script that missed its time there, or a vulnerability found by a scan there, is not: look at the service's page.

## Security

- **Whoever controls the panel controls its nodes.** They hold whatever its administrators put on them, and do what it asks.
- **Whoever controls a node holds what you gave it**, and nothing else of the panel's: the variables and the members' addresses of the projects brought there, the GitHub account and the backup destinations you ticked. What a node says is believed about its own services only. If one falls into other hands, remove it, then change what it held.
- **The panel's key opens one thing.** It signs in to an account of its own, `opsifier-link`, with no password, no shell and no right on Docker, and can only open Opsifier's private socket. The key is sealed in the panel's database.
- **The server's SSH settings gain one file**, `/etc/ssh/sshd_config.d/00-opsifier-link.conf`. It is only about that account: it holds it to that socket whatever the key says, and lets it in on a server whose settings allow other accounts only. The command says when it writes it, checks the settings before and after, and takes the file out if the SSH server refuses it. `--leave` removes the file, the key and the account.
- **People sign in on the panel only.** A node knows who may do what, without their passwords, sessions or API keys, and checks it again before it acts.
- **Secrets only travel inside the SSH connection**, and each server seals them again with a key of its own.
- **The one-time code of the command is never sent.** It signs what the two servers tell each other before there is a key between them. It stops working at the node's first connection, and after an hour in any case.
- **Until then, whoever reads the command can put a server of theirs in the place of yours.** Don't leave it in a chat, and know that every account of the server can read it in the list of processes while it runs. The first server that uses it keeps it, so yours would stop at « Another server has already used this command »: remove the node, then add it again. Under **Settings, Nodes**, the address and the SSH identity of a node say which server it is. A new node holds nothing yet: check it before you bring a project there or give it an access.

## Next

- [Command line](CLI.md#several-servers): nodes from a terminal.
- [API](API.md#nodes): nodes from a program.
- [Architecture](ARCHITECTURE.md#nodes): how the link works, and why.
