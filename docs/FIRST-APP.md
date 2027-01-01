# Deploy your first app

This guide takes an empty Opsifier panel to a running app with its own HTTPS address, then shows how to deploy from a Git repository, connect a database and go back to an earlier version. It assumes the panel is installed: see [Install on a server](INSTALL.md).

> **For sites that matter**, read [Run a server in production](PRODUCTION.md) before the first one.

## The quickest way: a sample app

On a fresh panel, the **Overview** opens with a **Get started** guide. It says where apps will answer, and offers three ways to start: **Deploy IT Tools**, a sample app deployed in one click, **Browse the apps**, the ready-made applications, and **Add a service**, which is the path this guide follows.

**Deploy IT Tools** creates a project named `apps`, installs IT Tools in it, deploys it, and follows the deployment to its address, such as `https://apps-it-tools.<server-ip>.sslip.io`, usually in under a minute. Its steps light up as they happen, and once it runs, **Open IT Tools** opens it and **See it in the panel** opens its page. The guide stays until something else than the sample is deployed, or until you hide it, and the account menu brings it back.

**Take the tour** shows the panel in a few stops, one part of the screen at a time: where to start, projects, addresses, the work in progress, who can see the sites, the command palette and your account. It offers itself once, after you have chosen what the server is for, and a shorter one does the same the first time a service's page opens. Both stay in the account menu, and the panel's tour in the command palette.

## 1. Create a project

A project groups services that work together. They share a private network and a set of variables, and no other project can reach them over the network.

On the **Overview**, choose **New project**, give it a name made of lowercase letters, digits and dashes, such as `demo`, and create it.

## 2. Add an app

In the project, choose **Add service**, then **App**, which runs any container image. Give it a name, such as `web`, and add it.

Every new app gets a default address straight away: `<project>-<service>.<address>`, for example `demo-web.<server-ip>.sslip.io`, or a name under your `opsifier.dev` address if the server has one. It comes with HTTPS, and sends visitors to port 80 inside the container.

## 3. Choose what it runs

The app starts empty, so the panel asks what it should run. Pick **Docker image** and enter an image from any registry. When a [registry of your panel](REGISTRY.md#open-it-to-your-projects) is open to the project, you can pick one of its images from a list instead, then its version. For a first try, `nginx:alpine` answers on port 80:

```text
nginx:alpine
```

Save and continue. Saving never touches what is running: settings reach the app at its next deployment.

The other kinds of source are **GitHub**, **Git**, **Dockerfile** and **Upload**. See [Deploy from a repository](#deploy-from-a-repository) below.

## 4. Deploy

Press **Deploy** on the service's page. A deployment pulls the image, starts the new task, and only succeeds once it has stayed running through a short stability window. If it fails, what was running before is put back, and the deployment says why.

Its output streams into the live log drawer at the bottom of the screen, and stays on the **Deployments** tab afterwards. The service's own output is under **Live logs** on its **Overview** tab, with a search mode for older lines.

The rest of a service's page is grouped by what it is for, and a group shows its tabs when you open it: **Delivery** has **Source** and **Deployments**, **Configuration** has **Environment**, **Resources**, **Storage** and **Advanced**, **Access** has **Domains**, **Redirects**, **Security** and **Maintenance**, **Checks** has **Tests** and **Vulnerabilities**. The command palette (`Ctrl K`, or `⌘ K` on a Mac) opens any of them by its name.

## 5. Open it

Press **Open this site**. The certificate can take a moment after the first deployment.

Until the server is in production, every site on it asks for the server's password and stays out of search engines. Opened from the panel, with **Open** or a domain's link, a site lets you in without it. That password, for everyone else, is shown once when you choose the server's purpose, and managed under **Settings, Purpose**. Move the server to production when its sites should be public.

## 6. Use your own domain

Point a DNS `A` record for your domain at the server's IP address. Then, on the app's **Domains** tab, under **Access**, choose **Add domain** and enter the hostname, such as `shop.example.com`, and the port the app listens on inside its container. Keep **HTTPS** on to redirect HTTP and get a certificate for it.

### When nothing answers

A deployment ends by asking the app for an answer on the port of its primary domain, from where the proxy is. When there is none, the app is marked **Not answering**, until it does: one that is only slow to start loses the mark by itself, and so does one whose domain gets the right port. The log of the deployment says where it listens instead, with what to change, when the image has the `cat` command to read it with. So does the app's **Domains** tab for as long as it runs, under each domain that leads to a port nobody listens on:

- **On another port.** Give that one to the domain: **Use port 3000**, or whichever it is, does it at once, without deploying again. An app that started less than two minutes ago isn't offered one yet, since its site may be the last thing it opens. An app that comes with a domain of its own starts with port 80.
- **On `127.0.0.1` only**, which reaches nothing but its own container. Have it listen on `0.0.0.0`: most servers have a setting for it, often a `HOST` variable or a `--host` option.
- **On one address of its container only.** A container is on two networks, its project's and the proxy's, with an address on each. The standalone server of Next.js takes the first one it finds, from the variable `HOSTNAME` that Docker fills in: set `HOSTNAME` to `0.0.0.0` on the **Environment** tab, under **Configuration**. The log warns about this one even when the app does answer, since the next start may pick the other address.
- **On no port yet.** Its own logs say what it is doing. A background worker has nothing to answer with, and can do without a domain.

A domain can also route a path only, such as `/api`. Redirects, basic authentication and maintenance mode have tabs of their own: **Redirects**, **Security** and **Maintenance**. A password under **Security** can spare some requests, such as the forms a front end sends: see [Let some requests skip a service's password](DOMAINS.md#let-some-requests-skip-a-services-password).

Each domain also shows, after →, the address the project's other apps reach this one at, such as `http://demo_web:80/`. It goes straight over the project's own network, without the proxy, so no basic authentication or redirect applies there: see [Reach a service from another one](DOMAINS.md#reach-a-service-from-another-one).

### When it doesn't stay up

An app that ends is started again by Docker, and the version before is put back when a deployment made it so. Its page then says why it ended, whichever tab you are on, and so does the log of the deployment, the start or the restart that failed:

- **It was stopped for lack of memory.** Its own limit, which you can raise on the **Resources** tab, under **Configuration**, or all the server has. When only one of its programs was, some time before it ended, the page says so beside the reason.
- **Its program came to its end, without an error.** A server that restarts ends its programs this way, and Docker starts them again. When it keeps happening, it is the program: a service has to go on running, which the image of a plain system or of a one-off command doesn't. Give it a **start command** that does, on the **Advanced** tab.
- **Its start command isn't in its image, or can't be run.** The page names it when Docker does.
- **Docker could not start it.** Its own words are there: a file that is mounted over a folder, or no room on the server, for example.
- **Its health check failed**, too many times in a row.
- **It stopped on an instruction the processor refused.** Some images need a recent processor, as MongoDB does since its version 5, and a virtual machine often shows an older one than the server has.
- **An error of its own.** Only its logs can tell.

An app that runs again says no more about it, except for a day when it lacked memory or failed its health check, since that can happen again.

## 7. Change it, and go back

Change a setting, such as the image tag or a variable on the **Environment** tab, under **Configuration**, then deploy again. The **Deployments** tab lists what is waiting for the next deployment before you press the button.

Each successful deployment is kept as a version, with its exact image and settings: five per service by default. On the **Deployments** tab, **Versions** lists them, and **Go back** puts one back in service. Going back never pulls, builds or fetches anything, and volumes stay as they are: data written since is kept, and database migrations are not undone. To have the panel open the site's pages before and after, and take everything back by itself when one got worse, databases included, use [**Deploy and check**](PRODUCTION.md#deploy-and-go-back-if-the-site-got-worse).

## Keep the files it writes

What an app writes in its own container goes with it, at the next deployment, restart or stop. Files that people send, an SQLite database and anything else that has to stay belong on a volume: on the **Storage** tab, under **Configuration**, choose **Add a volume** and give the folder the app writes in.

The same tab shows, under **Outside the mounts**, where the app has written since it started. Temporary files, caches and logs are left out, and so is what it writes again each time it starts. **Put on a volume** fills in the form for a folder. The log of a deployment names those folders too, before it replaces anything.

A new volume starts with what is in that folder: the image's files, and those the app wrote. The deployment that adds it copies them while the app goes on, then holds it still to copy them again, until it is stopped for the next version. The versions kept from before get the volume as well, so going back keeps the files.

- **Add it while the app runs, and pick a quiet moment.** What a restart or a stop took away can't be copied any more. What the app writes as it ends isn't on the volume either: the last requests it answers, or what it only keeps in memory until then. That stays in its container, which the log names.
- **With several replicas, only one container's files are copied.** Each has its own, and the log says which one was taken.
- **A copy that takes more than twenty seconds is made while the app goes on**, and the log says that something may be missing. When there is a database among the files, such as SQLite, it is held still for as long as it takes.
- **A volume that holds files already is left as it is.** So is the new one when the next version fails: the version put back has it, with what the failed one may have changed there. The log names the container that still has the files as they were.
- **Give it the folder the image keeps for its data, when it has one**, and not a folder above. The tab names it, and Docker would put an empty one over yours.
- **What the image has there is copied once.** A later version that changes those files won't show them, so mount the folder the app writes in, not the one its code is in.

## Deploy from a repository

Choose **Git** on the **Source** tab, under **Delivery**, and enter the repository's address (`https://`, `ssh://` or `user@host:path`), a branch, a tag or a commit, and the folder to build from. **GitHub** does the same with a repository written as `owner/repository`, and private repositories need a token, added under **Settings, GitHub**. GitHub ends most tokens on the day chosen when they were made: that page shows it, and the panel [tells you](PRODUCTION.md#be-told-when-something-goes-wrong) two weeks before. A private repository over SSH uses a deploy key, and its host has to be in **Settings, Known hosts**.

The code is built on the server, and nothing is pushed anywhere. With no build settings, a `Dockerfile` in the build folder is used if there is one, and Nixpacks otherwise. The **Build** section can choose a Dockerfile, Nixpacks, Railpack or Cloud Native Buildpacks, at a fixed version. [Builders](BUILDERS.md) lists what each one supports.

Runtime variables, build variables and build secrets are kept apart on the **Environment** tab, so a secret meant for the running app never ends up in an image.

To deploy on every push, open the **Deployments** tab:

- **Push webhook** gives an address and a secret for your Git host. Only signed pushes to the repository and branch it was issued for start a deployment.
- **Deployment trigger** gives a token for a CI job, shown once:

```bash
curl -X POST -H "Authorization: Bearer $TOKEN" https://<your-panel>/api/v1/deploy
```

## Connect a database

In the same project, choose **Add service**, then **Postgres**, **MySQL**, **MariaDB**, **Mongo** or **Redis**. Leave the password empty and a strong one is generated. The database starts deploying as soon as it is added.

Its **Credentials** tab shows how to reach it from the project: the internal host, the port and a connection URL. Revealing a password is written to the activity log. Put the connection details in the app's **Environment** tab, then deploy the app again. A database is not reachable from other projects, or from the internet, unless you publish a port on its **Expose** tab.

To keep copies of it, see [Back up databases and whole servers](BACKUPS.md).

## From a terminal

Everything above goes through the panel's API, so it can be scripted. With an API key from **Settings, API keys**:

```bash
export OPSIFIER_URL=https://<your-panel>
export OPSIFIER_API_KEY=opsifier_...
opsifier deploy demo/web
opsifier logs demo/web --since 1h
```

See [the command line](CLI.md), and [the MCP server](MCP.md) for an AI agent.
