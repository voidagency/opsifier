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

A domain can also route a path only, such as `/api`. Redirects, basic authentication and maintenance mode have tabs of their own: **Redirects**, **Security** and **Maintenance**. A password under **Security** can spare some requests, such as the forms a front end sends: see [Let some requests skip a service's password](DOMAINS.md#let-some-requests-skip-a-services-password).

Each domain also shows, after →, the address the project's other apps reach this one at, such as `http://demo_web:80/`. It goes straight over the project's own network, without the proxy, so no basic authentication or redirect applies there: see [Reach a service from another one](DOMAINS.md#reach-a-service-from-another-one).

## 7. Change it, and go back

Change a setting, such as the image tag or a variable on the **Environment** tab, under **Configuration**, then deploy again. The **Deployments** tab lists what is waiting for the next deployment before you press the button.

Each successful deployment is kept as a version, with its exact image and settings: five per service by default. On the **Deployments** tab, **Versions** lists them, and **Go back** puts one back in service. Going back never pulls, builds or fetches anything, and volumes stay as they are: data written since is kept, and database migrations are not undone. To have the panel open the site's pages before and after, and take everything back by itself when one got worse, databases included, use [**Deploy and check**](PRODUCTION.md#deploy-and-go-back-if-the-site-got-worse).

## Deploy from a repository

Choose **Git** on the **Source** tab, under **Delivery**, and enter the repository's address (`https://`, `ssh://` or `user@host:path`), a branch, a tag or a commit, and the folder to build from. **GitHub** does the same with a repository written as `owner/repository`, and private repositories need a token, added under **Settings, GitHub**. A private repository over SSH uses a deploy key, and its host has to be in **Settings, Known hosts**.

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
