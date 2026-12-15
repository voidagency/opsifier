# Run a public demonstration

A demonstration is an Opsifier panel that anyone can sign in to, with an account shown on its sign-in page. Its services are simulated: nothing runs and nothing can be broken. It starts again from its sample data every night, so whatever visitors did is gone by the morning. It suits a public demo, or a panel for app store reviewers to test the Opsifier app with.

## What visitors get

- An account shown on the sign-in page, with a button that fills in the form. It is an administrator without two-factor sign-in, so the whole panel can be seen.
- Three sample projects, deployed from the catalogue: `blog` (Ghost and its MySQL database), `monitoring` (Uptime Kuma) and `apps` (IT Tools, and Umami with its Postgres database). Ghost, Uptime Kuma and IT Tools write plausible traffic to their logs, so following logs live shows something.
- A notice on every screen that the panel is a demonstration, and when it starts again.

Visitors can deploy, restart, stop and start services, scan their images for vulnerabilities, whose findings are made up, and cancel what is running. They can sign in from a browser, the command line (`opsifier login --web`) or the Opsifier app. Every other change is refused with a message that says why: the panel stays the same for everyone until it starts again. In particular, no one can change the account's password or email, turn on two-factor sign-in, sign out other sessions or create API keys, so no visitor can lock the others out.

## What it guarantees

- **Nothing runs.** A demonstration always uses the simulated Docker driver, and refuses to start with `OPSIFIER_DRIVER=dockerode`. Deployments, logs and consoles are played by the panel itself. The server's own figures, its processor, memory and disk, are those of a simulated server too: visitors never see the machine the demonstration runs on.
- **Nothing is called outside.** The address service, the release feed and the Docker version check are off, whatever else is configured. Notifications, backups to storage providers, GitHub and the Studio need settings that visitors cannot change, so they never run.
- **No real data is ever touched.** A demonstration empties its data directory every time it starts. It only empties a directory it made itself, which holds a file named `opsifier-demo`. It refuses to start on a directory that holds anything else, so pointing it at a real panel's data by mistake costs nothing.
- **Nobody holds the server.** The panel's owner exists, with a random password nobody knows. Visitors never get the rights that only the owner holds, like the server's shell.
- **The account cannot be locked.** Failed sign-ins still slow down an address that keeps trying, but they never lock the account itself: its password is public, so there is nothing to protect by locking it.

Run it with no route out to the internet as well, as shown below. The panel does not need one, and then nothing it does can reach anything, whatever changes in it later.

## Running one

The panel's image runs a demonstration with `OPSIFIER_DEMO=1`. It needs no Docker socket, no volume and no installer:

```bash
docker network create --internal opsifier-demo
```

```bash
docker run -d --name opsifier-demo --restart unless-stopped \
  --network opsifier-demo \
  -e OPSIFIER_DEMO=1 \
  -e OPSIFIER_DATA_DIR=/var/lib/opsifier-demo \
  -e OPSIFIER_TRUSTED_PROXIES=172.16.0.0/12 \
  ghcr.io/voidagency/opsifier:latest
```

The `--internal` network has no route out. Put the reverse proxy that serves the demonstration's domain over HTTPS on that network as well as on its own, and have it forward to `http://opsifier-demo:3000`. The Opsifier app only connects to panels served over HTTPS. `OPSIFIER_TRUSTED_PROXIES` names the addresses the proxy's requests come from, here any address Docker gives a network by default: set it to the subnet of `opsifier-demo` (`docker network inspect opsifier-demo`). The panel then limits failed sign-ins by the visitor's address rather than the proxy's.

Every night the panel stops itself and starts again from nothing, which takes a few seconds. It needs a restart policy that restarts it whatever its exit code, such as `unless-stopped` or `always`, or a Swarm service. With `on-failure` it would stay stopped after its first night.

## Settings

| Variable                 | Default             |                                                                                |
| ------------------------ | ------------------- | ------------------------------------------------------------------------------ |
| `OPSIFIER_DEMO`          | off                 | `1`, `true` or `on` makes the panel a demonstration.                           |
| `OPSIFIER_DEMO_EMAIL`    | `demo@opsifier.com` | The visitors' account. No email is ever sent to it.                            |
| `OPSIFIER_DEMO_PASSWORD` | `opsifier-demo`     | Its password, at least 12 characters. It is public: the sign-in page shows it. |
| `OPSIFIER_DEMO_RESET_AT` | `03:00`             | When the panel starts again each day, as `HH:MM` in UTC.                       |

The other settings of the panel apply as usual, except those for the driver and for calls outside, which a demonstration ignores.

## Trying one locally

From a clone of the repository, once `bun run build` has built the web app, in `apps/server`:

```bash
OPSIFIER_DEMO=1 OPSIFIER_DATA_DIR=.data/demo OPSIFIER_PORT=3917 OPSIFIER_WEB_DIR=../web/dist bun run dev
```

Then open `http://127.0.0.1:3917`. Every restart, and every change to the server's code while it runs, starts the demonstration again from nothing.
