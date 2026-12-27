# Install Opsifier on a server

Opsifier installs on one Linux server with a single command. The installer checks the server, adds Docker when it is missing, sets up Docker Swarm, Traefik and the panel, then prints a one-time link to create the first account.

> **For sites that matter**, read [Run a server in production](PRODUCTION.md) too: what to set up before the first one, what happens when something breaks, and what Opsifier doesn't do.

## What the server needs

- Linux on x86_64 or arm64. The installer adds Docker by itself on Ubuntu and Debian. On the [Red Hat family](#on-the-red-hat-family), install Docker first.
- At least 2 GB of memory.
- Ports 80, 443 and 3000 free. Traefik takes 80 and 443, the panel takes 3000.
- Root access, for example through `sudo`.
- Docker 26 or later, or no Docker at all. The installer adds Docker from Docker's own repository when it is missing. It never upgrades a Docker that is already there, nor changes its settings: an older one stops it before anything has changed, with the reason.
- Docker's `live-restore` option off, as it is unless someone turned it on. Swarm doesn't work with it, so the installer stops there and says how to turn it off. Leave it off afterwards too: turned on later, Docker doesn't start any more, and every site of the server is down until it is off again.

Whoever controls an Opsifier panel has root-equivalent access to its server through the Docker socket, so treat its accounts and API keys accordingly.

## Install

```bash
curl -fsSL https://raw.githubusercontent.com/voidagency/opsifier/main/scripts/install.sh | sudo bash
```

The installer:

1. Checks the system, the processor, the memory and the ports, and stops before its first change if something is missing.
2. Adds Docker when it is not there, and starts it.
3. Downloads the panel's image, `ghcr.io/voidagency/opsifier`, and runs its `setup` command with the Docker socket and `/var/lib/opsifier` mounted.
4. Initializes Swarm, creates the `opsifier` overlay network, and starts the panel as the Swarm service `opsifier`, published on port 3000, and the proxy as the container `opsifier-traefik`, published on ports 80 and 443. The proxy joins each project's network while it runs, so creating or removing a project never interrupts the sites already served.

It ends like this:

```text
Opsifier is running.
Open one of these addresses to create the administrator account. The code in it works once:
  http://<server-ip>:3000/setup?token=...
  https://panel.<server-ip>.sslip.io/setup?token=...
```

Open one of them, choose the email and password of the first account, and you are in. That account is the owner of the panel. If the link is lost, the setup code is also in the panel's log, on the line with `/setup?token=`, and in the file `/var/lib/opsifier/setup-token`.

Running the installer again changes nothing that is already right, and never updates Docker or the panel.

## Options

Options go after `bash -s --` when the script comes through a pipe:

```bash
curl -fsSL https://raw.githubusercontent.com/voidagency/opsifier/main/scripts/install.sh | sudo bash -s -- --version 0.3.2
```

| Option                  | What it does                                                                                                       |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `--version <tag>`       | Installs this release instead of the latest one, for example `0.3.2`.                                              |
| `--image <ref>`         | Installs this image reference instead of the official one.                                                         |
| `--advertise-addr <ip>` | The address Swarm advertises. Otherwise it is worked out from the default route.                                   |
| `--server-ip <ip>`      | The address people reach the server on, when it differs from its own, as behind NAT.                               |
| `--force`               | Replaces what is in the way, such as a service named `opsifier` that the installer did not create. Off by default. |
| `--clean-up`            | Installs nothing. Shows what an install that stopped partway made, and what stays because it was not its own.      |
| `--yes`                 | With `--clean-up`, removes what it lists. Docker itself and the panel's image stay.                                |
| `--restore`             | Puts a server backup back first, then installs: see [Restore a whole server](BACKUPS.md#restore-a-whole-server).   |
| `--snapshot <id>`       | With `--restore`, which backup. The latest one otherwise.                                                          |
| `--join <address>`      | Makes this server a node of another panel, which gives the whole command: see [Several servers](NODES.md).         |
| `--leave`               | Makes a node a panel of its own again. Its projects, services and backups stay.                                    |

## On the Red Hat family

Opsifier runs on Red Hat Enterprise Linux and the systems made from it, such as AlmaLinux and Rocky Linux, with SELinux enforcing. Install Docker first, [the way Docker documents it](https://docs.docker.com/engine/install/rhel/), then run the installer above.

By default, Docker doesn't confine its containers with SELinux, and there is nothing else to do. When its `selinux-enabled` option is on, the installer:

- labels `/var/lib/opsifier` so that containers may use it. Install `policycoreutils-python-utils` before you run it: the label then becomes a rule of the server's own policy, and is still there after the whole system is labelled again;
- lets the panel out of that confinement, since a confined container can't talk to Docker. The proxy, which visitors reach, your apps and your databases stay confined.

If you turn `selinux-enabled` on later, run the installer again: it does both, and leaves the rest as it is. Then restart Traefik from **Settings, General**, which confines the proxy as well: every site is away for a few seconds, or half a minute with many projects running.

## If the install stops partway

Run the same command again: it carries on from where it stopped. To undo it instead, look first, then remove:

```bash
curl -fsSL https://raw.githubusercontent.com/voidagency/opsifier/main/scripts/install.sh | sudo bash -s -- --clean-up
curl -fsSL https://raw.githubusercontent.com/voidagency/opsifier/main/scripts/install.sh | sudo bash -s -- --clean-up --yes
```

Only what that install made goes, and only for an install that never finished on a panel nobody has claimed. A Swarm it started is left alone when anything else runs on it.

## After the install

- **Say what the server is for.** The panel asks on first use: development, staging or production. Until the server is in production, every site on it asks for the server's password and stays out of search engines, except when you open it from the panel. The password is shown once when you choose, and managed under **Settings, Purpose**.
- **Start with the guide.** The **Overview** opens with a **Get started** guide: where apps will answer, a sample app deployed in one click, the ready-made apps, and your own. **Take the tour** shows the panel one part at a time. See [Deploy your first app](FIRST-APP.md#the-quickest-way-a-sample-app).
- **Addresses work from the start.** New services get names under `sslip.io`, made from the server's IP, such as `shop-web.<server-ip>.sslip.io`, with HTTPS and nothing to set up in DNS. On a cloud server behind NAT, the server only sees a private IP on its own network: when you create the first account from its public IP, as `http://<public-ip>:3000/setup?token=...`, that IP becomes the server's. Otherwise give it with `--server-ip` at install, or under **Settings, General**, in the **Panel** menu, with **Set the IP by hand**; the guide says so when the IP it has is private.
- **Give it a name of its own, if you like.** You can ask for a free `<id>.opsifier.dev` address under **Settings, Address**: a person approves each request, and the server then gets its own name and one wildcard certificate. You can always use your own domains instead, on each service's **Domains** tab, under **Access**.
- **Turn on two-factor sign-in** under **Settings, Authentication**, and invite the people who need access from **Settings, Users**.
- **Deploy something.** [Deploy your first app](FIRST-APP.md) goes from an empty panel to a running app with HTTPS.

## Updates

The top bar shows the running version and offers new releases. An update saves the panel's database and key first. If the new version does not start, Swarm brings the old one back and the saved data is restored. Your services keep running while the panel restarts.

## Where things are on the server

| Path                           | What it holds                                                                                    |
| ------------------------------ | ------------------------------------------------------------------------------------------------ |
| `/var/lib/opsifier`            | The panel's data: its SQLite database, `secret.key`, the proxy's files, and each project's files |
| `/var/lib/opsifier/secret.key` | The key that seals secrets at rest. Keep it with any copy of the data directory                  |

A [node](NODES.md), a server another panel manages, has two more: `/var/lib/opsifier-link`, with the key of that panel and the socket it opens, and `/etc/ssh/sshd_config.d/00-opsifier-link.conf`, the SSH settings of the account it signs in to.

The [server backup](BACKUPS.md#back-up-the-whole-server) copies what matters in there to another place, `secret.key` included, along with an export of each database.
