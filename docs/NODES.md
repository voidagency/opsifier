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
- For services to [reach each other across servers](#6-let-services-reach-each-other-across-servers): Linux 5.6 or later on each, and one UDP port open between two of them.

In the server's firewall, let visitors in on ports 80 and 443, and the panel in on the SSH port. A server that can't open 443, or whose 443 belongs to another program, can still [have its visitors through the panel](#a-server-closed-to-visitors). Docker Swarm also listens on ports 2377, 7946 and 4789, as it does on the panel's own server. Nothing outside needs them: keep them closed to the internet.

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

Point the service's domain at the node, whose IP address the **Domains** page gives, or at the panel's own server. The panel looks up each domain, and passes on the visitors of those that lead to it, over an encrypted connection to the node's port 443. So a name for everything the panel serves, such as `*.apps.example.com`, also works for services on its nodes, and a project keeps its addresses when you [move it](#7-move-to-another-server).

- The name that leads to the node itself is the shorter way, and doesn't depend on the panel's server. With your DNS account connected, [the panel sees to it](#send-visitors-straight-to-a-node).
- A site passed on asks for the password of the panel's server, or of its node when the panel's server is in production, and never for both. It still sees each visitor's own IP address. The node's check doesn't: an exemption there for an IP range only counts for visitors who go straight to the node.
- A site passed on that has users of its own, under **Security**, asks for their password and no other, as it does anywhere else. Its exceptions work too, except those for an IP range: they only count for visitors who go straight to the node.
- A domain behind a service such as a CDN isn't recognised, since its name leads there. Point the CDN at the node.
- A domain on the panel's server can only be used by one project, wherever that project runs.

### Send visitors straight to a node

By default, visitors come through the panel's server, and its sites stop when that server does. With your [DNS account connected](DOMAINS.md#point-a-name-here-from-the-panel), the panel can send them straight to the node instead. Under **Settings, Nodes**, open the menu of the node and choose **Way of the visitors**. It takes an administrator.

- **Send sites straight** does it for every site of the node, and for those that come later. **Bring all back through the panel** undoes it. Each forgets what was chosen for one site alone.
- **Send straight** and **Through the panel**, beside a site, do it for that one, whatever the rest of the server does.

For each name, the panel first gives the node the certificate that visitors get today, checks that the node shows it, and only then changes the DNS record. Visitors who still follow the old record keep coming through the panel, so the site answers all along. The node renews the certificate itself when its time comes. The change is listed with the others under **Settings, DNS**.

The list says which way each site takes, and why one stays with the panel's server:

- No connected DNS account holds its domain, or the domain uses other name servers.
- It is a wildcard, or another server answers on it too.
- The node can't be reached from outside on ports 80 and 443, or runs another version than the panel.

A name that didn't go is tried again a day later, or when you ask.

**The password** follows. Visitors are asked for the same one as on the panel's server, with the same exemptions. A node in production asks for none: its sites would open to everybody, so the panel only sends them once you tick **Open these sites without a password**.

When a project [moves](#7-move-to-another-server) away from a node, its names come back to the panel's server before anything stops, then go straight to the new server if it is set that way. The move first waits until nobody is sent to the old address any more, usually about six minutes, with the project still running.

A site reached straight no longer needs the panel's server. It still needs Opsifier on its own server for one thing: letting in a visitor who gives the password for the first time.

### A server closed to visitors

A server behind a router or a firewall may let the panel in over SSH and nobody on port 443, or another program may already have that port. The panel tries it about once a minute. When it doesn't answer as that server, the panel brings visitors there through its own SSH link, and nothing has to be opened. This is also how a site keeps its visitors when you [move it](#7-move-to-another-server) to such a server.

- **Point the domains of its services at the panel's own server.** A name that leads to the server itself finds the closed port. The **Domains** page gives the address to use. For the addresses made for new services, give that server a [service domain](DOMAINS.md) that leads to the panel, under **Settings, General**.
- **Those sites depend on the panel.** When it restarts, as during its updates, their visitors wait a few seconds for the page. When it stays down, or its link is cut, they get an error after about ten seconds.
- **Pages take a little longer**, and large files share the link with what the panel does on that server.

**Settings, Nodes** says when a server is reached this way, and so does `opsifier nodes`. Open port 443 to the panel's server, on that server and on its router, and visitors go straight there again within a minute, without a cut.

### Servers with different processors

Two servers can have different processors, x86_64 on one and arm64 on the other. A program is made for one of them, so at each deployment the panel looks at what the service starts, and sees to it that it runs where it is:

- **An app built from its code** is built for its server's processor. It is built again when it moves to a server with the other one.
- **An image made for both processors**, as most public ones are, is fetched as it is made for that server.
- **An image made for the other processor only** runs through an emulator. The panel installs it on the server the first time a service needs it, before it replaces anything, and puts it back when the server restarts. It is slower, often several times, so the service is marked **Emulated**. Have its image made for this processor too, or deploy the service from its code, and it runs without.

The emulator is QEMU, installed as [Docker's documentation](https://docs.docker.com/build/building/multi-platform/#install-qemu-manually) does it, with a container that hands it to the server's kernel. It changes nothing for programs made for the server's own processor.

### A CMS and its front end on two servers

1. Create the project, then the CMS with its database on **Main server**. An app and its database are best on the same server.
2. Create the front end on the node.
3. Give each a domain, and point each name at its own server or at the panel's.
4. In the front end's variables, set the address of the CMS. That can be its private one, such as `API_URL=http://shop_cms:80`, once [the project's servers are connected](#6-let-services-reach-each-other-across-servers), or its public one, such as `https://cms.example.com`. What runs in the visitors' browsers needs the public one.
5. If the CMS's server isn't in production yet, its public address asks the front end for a password, as it does everyone. Under **Settings, Purpose, Exemptions**, on that server, let the front end's server through to the CMS by its IP address. The private address never asks.

## 5. See one server, or all of them

The list at the top of the panel shows every node, or only one: the overview, the projects, the activity and the domains then keep to it. A service on a node carries its name wherever it is listed.

With every node shown, the overview gives administrators the processor, memory, disk and network of each server on a line of its own. Click a server's name to show only that one, with the curves of its last hours. A node that can't be reached says since when, and the others keep their readings.

The choice is in the page's address, so a link you share opens on the same server, and each browser tab keeps its own.

**See the servers side by side**, in the same list, puts every server on one page: where it is, how full it is, and each project it runs with the memory it uses, the heaviest first. Under **Settings, Nodes**, give each server a place, such as a town or a data centre. The panel's own server can have a name too.

Pages about a server, such as **Monitor**, **Certificates** and **Purpose**, show one at a time and have a **Server** list to choose it.

### Keep a full server from filling up

When you create something on a server that already uses 80% of its memory, the form says so and names one that has more room. To go further, choose **Close to new services** in the server's menu: what runs there goes on and can be deployed, and nothing new can be put on it until you open it again.

A server can also hold back the projects that have a date to go when it is busy: **Settings, General** has the limits of the server shown. The panel's own server starts with 80% of its memory, processor and disk. A node holds nothing back until you turn it on there.

## 6. Let services reach each other across servers

On one server, the services of a project call each other by name: an app reaches the database `db` of the project `shop` at `shop_db:5432`. With the project's **private network** on, that same address works from every server the project is on. What they say to each other goes through an encrypted WireGuard tunnel between those servers, and none of it has to be opened to the internet.

1. In the project's settings, under **Private network**, turn on **Connect its services from one server to another**. It takes an administrator.
2. The same place lists the private address of each service, the server it runs on and those it is reached from. A service's own page gives it too, under **Private address**, ready to copy.
3. When two servers don't meet, the panel says which UDP port to open: 51820 of one of the two, to the other. One is enough, so a server behind NAT only needs the other one to be open.

So for an app on **Main server** to use the database `db` that runs on `edge`, put the address of that database in the app's variables, as for a database next to it:

```text
DATABASE_URL=postgresql://app:<password>@shop_db:5432/app
```

The address stays the same if the database [moves](#7-move-to-another-server). Under **Settings, Nodes**, **Private network** says how each server stands, which ones meet, and lets you choose another UDP port for each. From the command line, `opsifier network shop` lists the addresses of a project, and `opsifier network` the servers.

What to know before you count on it:

- **An app far from its database is slower.** Each request takes the time to go to the other server and back, and one page can make hundreds: at 10 milliseconds away, that is seconds. Keep an app and its database together when its pages need it, and separate what calls less often, such as a front end and its CMS.
- **Only services of the same project reach each other**, as on one server. A server only meets those it shares such a project with.
- **A Compose stack can call the project's other services**, on any server. Only services of its own server can call it.
- **Two servers that both sit behind NAT don't meet**, even when a third one meets both: open the port of one of them.
- **A service sees calls from another server as coming from its own**: the address it logs isn't the caller's.
- Calls go on while the panel is down or being updated. When a new version changes how the network itself works, its notes say so: calls are then cut for a few seconds, and an app that keeps connections open may need a restart.
- It takes the addresses `10.212.0.0/20` and `10.213.0.0/16`. A server that already uses them for something else can't take part.

## 7. Move to another server

A service can go to another server alone, or with everything the project has on the one it is on. Opsifier takes along the version that runs, its variables and secrets, its files, its databases, its domains, its schedules and its settings. It takes an administrator.

- **One service**: open its page and choose **Move to another server** in its menu.
- **The whole project**: on the page of the servers, **Move** is beside each project. It is also in the project's settings, under **Change servers**.

1. Choose the server it goes to. The panel looks at the servers, and says what will be different and what stands in the way, if anything.
2. Type the name it asks for and press **Move to** that server. Its log says where it is at, and closing it doesn't stop the move.
3. The images are fetched first, while everything still runs. Then what moves stops, its files and databases are copied, and it starts on the other server.
4. Once its sites answer there as they did before, it belongs to that server. A site whose main page was there, and is refused or missing after the move, isn't one that does: everything goes back. Its volumes stay on the one it left: delete them from **Monitor** when you are sure.

Until that last step, anything that goes wrong puts everything back as it was, whether an image that won't start there, a cut link or a restart of the panel. The sites are then checked again, and one that doesn't answer as before is named. You can also cancel. If a server is away at that moment, the panel finishes when it is back. Nothing can be changed in the project meanwhile, and its schedules wait.

The copies are then deleted from the other server, except what may have been written to there before the move went back. The panel says what it kept: delete it from **Monitor** once nobody needs it.

A database that is stopped moves with its data: it is started for as long as it is read, and is stopped on the other server as it was here.

What moves is away for as long as the copy takes: count the size of its files over the speed between the two servers, and a few minutes to export and load a large database. An image registry can go without being away: [make a copy of it there, then put it in its place](REGISTRY.md#keep-a-copy-on-another-server).

Domains that lead to the panel's own server go on working by themselves. One that leads straight to the node it leaves is brought back to the panel's server first, when the panel can change its DNS record: the plan says so, and it takes about ten minutes more, with the site up. Otherwise you have to point it at the other server, and the panel names it.

When the two servers have [different processors](#servers-with-different-processors), the plan says so, with what it changes for each service. What is built from code is built again for the new one, databases are exported and loaded, and an image that only exists for the old one gets its emulator while everything still runs. Files in a volume are copied as they are: programs that were compiled into one, such as the native modules of a `node_modules` folder kept there, have to be made again.

### When one service goes alone

It goes on calling the rest of the project by the same addresses, and the rest goes on calling it. The move turns on [the project's private network](#6-let-services-reach-each-other-across-servers) for that. It makes sure that the servers meet before it stops anything, and names the port to open if they don't.

With a third server in the project, only those that the panel knows to call each other hold the move back. The end of the log gives the address of the service, and names a server that can't reach it yet with the port to open.

The apps that call it stop while its data is copied, so that none of them writes to the old one, and their visitors see a page that says so. They start again once it answers where it went, and the plan names them first. The panel finds them by the addresses in their variables, their commands and the files it holds for them.

- It doesn't see an address written inside an image or a volume. An app that has one goes on running, and can need a restart afterwards.
- An app that takes the password of its database from the panel keeps today's once the two are apart. If you change that password later, write the new one in the app's variables.
- For a service that has nothing to do with the others, untick **Keep the services connected across servers** and nothing is opened between them.

### What it doesn't move

- Compose stacks, boxes and apps of the Studio, and a service that was given a folder of its server or rights over it. The panel says which.
- What a Redis database holds: it can't be exported, so Redis starts empty.
- The web tools of a database, such as phpMyAdmin: open them again on its page.
- Backups already made: they stay where they are. A schedule goes on if the other server was given its destination.

### From the command line

```sh
opsifier move shop/db --to edge --check         # what would happen
opsifier move shop/db --to edge --yes --wait    # one service
opsifier move shop --to edge --yes --wait       # everything the project has on its server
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

**If something was moving off that server when it was lost**, the move waits for it. Once you know that it won't come back, [remove the node](#remove-a-node): what had arrived on the other server stays there and is that server's from then on. The log of the move says whether all of it had arrived. If not, look at the data before you start anything.

## Updates

Nodes take the panel's version by themselves, one after the other, once the panel has run it for a moment without a problem. A node that doesn't start on the new version goes back to the one it had, says why under **Settings, Nodes**, and waits for you to try again.

When the panel goes back to an earlier version, its nodes keep the newer one, and their sites keep running. Take each of them back too, under **Settings, Nodes**.

Until a node has the panel's version, its services can be started, stopped, restarted and deployed, but not changed.

## Remove a node

Under **Settings, Nodes**, **Remove** takes a server out of the panel, unless it has a part in a move that is under way. Its sites, databases and schedules go on, and so do the backups on its own disk. The server drops the panel's key and the access you had given it: backups that went to the panel's destinations stop. If its services use images of a [registry of the panel](REGISTRY.md#what-it-cant-know), write a rule that keeps these first: the registry's clean-up won't know of them any more. Those that took them [with no password](REGISTRY.md#open-it-to-your-projects) go on running, and need an access of the registry for their next deployment. A copy of a registry that runs there gets nothing new from then on. If it [builds images](IMAGES.md), the window says which server takes its place, and how many images wait until you choose another one for them.

If the server can't be told, the panel says so, and what it was given stays there until you run the command below on it. If you no longer control that server, change those passwords and that token instead.

To use it as a panel of its own from then on, run the command you are given on the server:

```bash
curl -fsSL https://raw.githubusercontent.com/voidagency/opsifier/main/scripts/install.sh | sudo bash -s -- --leave
```

Its projects, its services and the backups on its own disk stay. The accounts and the access that came from the panel go, and it prints a link to create its first account.

You can also add it again, to the same panel or to another one. A panel takes in nothing from a server by itself. **Settings, Nodes** names the projects this server runs that nobody brought to the panel, and **Bring in** takes the ones you choose, creating those the panel doesn't have. The server then receives the variables and the members each of them has on the panel, and its services use those variables from their next deployment.

## What it doesn't do yet

- A panel manages 32 nodes at most, and lists 1,000 services on each at most.
- A service runs on one server: its replicas can't be spread over several, and no server takes over when another one stops.
- Nothing warns you when two nodes use the same domain: DNS decides which one answers.
- The nightly security watch looks at the services of a node once you turn it on for that node, on the **Security** page. The scanner takes about 2 GB of disk there, and memory while it works.
- Some functions only know the services on the panel's own server, and say so where they appear: tracked branches, a project's exported schema, its publication, maintenance, checks and events. The Studio works on the panel's own server.
- What happens on a node is [notified](PRODUCTION.md#be-told-when-something-goes-wrong) like the rest: its deployments, backups and cleanups, a service of it that is down, its disk filling up, a certificate close to its end, a new vulnerability in what it runs, a script that fails or a page that no longer opens after a deployment, and the node itself when it can't be reached. A script that missed its time there is not: look at the service's page.

## Security

- **Whoever controls the panel controls its nodes.** They hold whatever its administrators put on them, and do what it asks.
- **Whoever controls a node holds what you gave it**, and nothing else of the panel's: the variables and the members' addresses of the projects brought there, the GitHub account and the backup destinations you ticked. A node you let [build images](IMAGES.md) is sent, for each build, the files of that commit, the image's arguments and secrets, and the accounts of its registries, with the account of the registry that stands in for Docker Hub. It never gets what opens the repository. What a node says is believed about its own services only. If one falls into other hands, remove it, then change what it held.
- **On the private network, a server only reaches what it shares.** Each has a key of its own, which never leaves it. One meets only the servers it shares a connected project with, and what comes in is only let through to the services of the projects the two share. Whoever controls a node can therefore call those services too, databases included, and still needs their passwords.
- **The panel's key opens one thing.** It signs in to an account of its own, `opsifier-link`, with no password, no shell and no right on Docker, and can only open Opsifier's private socket. For [a server closed to visitors](#a-server-closed-to-visitors), Opsifier joins that socket to the server's own proxy, and to nothing else on the server or behind it. The key is sealed in the panel's database.
- **The server's SSH settings gain one file**, `/etc/ssh/sshd_config.d/00-opsifier-link.conf`. It is only about that account: it holds it to that socket whatever the key says, and lets it in on a server whose settings allow other accounts only. The command says when it writes it, checks the settings before and after, and takes the file out if the SSH server refuses it. `--leave` removes the file, the key and the account.
- **People sign in on the panel only.** A node knows who may do what, without their passwords, sessions or API keys, and checks it again before it acts.
- **Secrets only travel inside the SSH connection**, and each server seals them again with a key of its own.
- **The one-time code of the command is never sent.** It signs what the two servers tell each other before there is a key between them. It stops working at the node's first connection, and after an hour in any case.
- **Until then, whoever reads the command can put a server of theirs in the place of yours.** Don't leave it in a chat, and know that every account of the server can read it in the list of processes while it runs. The first server that uses it keeps it, so yours would stop at « Another server has already used this command »: remove the node, then add it again. Under **Settings, Nodes**, the address and the SSH identity of a node say which server it is. A new node holds nothing yet: check it before you bring a project there or give it an access.

## Next

- [Command line](CLI.md#several-servers): nodes from a terminal.
- [API](API.md#nodes): nodes from a program.
- [Architecture](ARCHITECTURE.md#nodes): how the link works, and why.
