# The Opsifier command line

`opsifier` lets people, scripts and AI agents work with a panel from a terminal. It is an ordinary client of the panel's public API under `/api/v1`: it signs every request with an API key, or with your own session, and has no other way in. It never touches the panel's database or Docker, so whatever it can do, the same key can do with `curl`, and nothing more.

## Install

The command line needs Node 22.13 or later, and is one file with no dependencies. With Homebrew, which brings Node along:

```sh
brew trust voidagency/tap      # Homebrew 7 and later ask once before using a tap
brew install --cask voidagency/tap/opsifier
```

Or from the release itself, since 0.5.0:

```sh
curl -fsSL https://github.com/voidagency/opsifier/releases/latest/download/opsifier -o /usr/local/bin/opsifier
chmod +x /usr/local/bin/opsifier
opsifier --version
```

To build it from the sources instead:

```sh
git clone <your fork or the project repository> opsifier
cd opsifier
bun install
bun run --filter '@opsifier/cli' build

# Try it from where it is
node packages/cli/dist/opsifier.mjs --help

# Or put it on your PATH
ln -s "$PWD/packages/cli/dist/opsifier.mjs" /usr/local/bin/opsifier
```

The built file can be copied to any other machine that has Node.

### Its version and the panel's

The command line is released with the panel, under the same number, and either can be a little older than the other. `opsifier --version` says which one you have, `opsifier <command> --help` describes what that one does, and `opsifier api` reaches what its own commands don't cover.

Boxes, their packages and their repository, copies of a project, dates to go, imports and scans came to the command line in 0.29.0, and need a panel 0.28.0 or later; `--allow-broken-patches` needs a panel 0.30.0 or later, `opsifier tests` a command line and a panel 0.31.0 or later, the security watch (`scan history`, `scan diff`, `scan accept`, `scan exceptions` and `opsifier security`) 0.32.0 or later, `deploy --check` with `rollback --with-databases` 0.49.0 or later, `opsifier exemptions`, `opsifier approvals` and `api --ask` 0.51.0 or later, and `opsifier pipeline`, `opsifier builds`, `security list`, `capacity --node`, `action --lines`, and `--image`, `--build`, `--dry-run` and `--request-key` 0.52.0 or later. When a panel older than the command line has no such operation, the error says so, with both versions.

### Shell completion

```sh
eval "$(opsifier completion bash)"    # in ~/.bashrc
eval "$(opsifier completion zsh)"     # in ~/.zshrc
opsifier completion fish > ~/.config/fish/completions/opsifier.fish
```

Commands, their options and their first words complete, and so do service names, which come from the panel the command would talk to: nothing is offered when it can't be reached.

## Connect it to a panel

Create an API key under **Settings, API keys**, then log in once:

```sh
opsifier login https://panel.example.com   # asks for the key without showing it
opsifier whoami
```

The panel checks the key before anything is kept. It is then kept in `~/.config/opsifier/credentials.json` (under `$XDG_CONFIG_HOME` when that is set, `%APPDATA%` on Windows), readable by you only, and `opsifier` warns if that file ever becomes readable by others. Log in to several panels and commands talk to the last one, or to the panel a folder is linked to; logging in again to a panel whose key is kept makes it the current one without asking for the key. `opsifier logout` forgets a panel's key and leaves no panel current until you log in again, so that the next command never lands on another panel unnoticed. The key itself works until it is revoked in the panel.

Scripts and CI jobs set two environment variables instead, which then come first:

```sh
export OPSIFIER_URL=https://panel.example.com
export OPSIFIER_API_KEY=opsifier_...
```

`OPSIFIER_URL` alone uses the key kept for that panel. `OPSIFIER_API_KEY` without `OPSIFIER_URL` is refused, so that a key never goes to a panel it was not meant for.

A key is never read from an argument, because a process's arguments can be seen by others on the same machine: `opsifier login` asks for it, or reads the first line of standard input (`opsifier login https://panel.example.com < key.txt`), or takes `OPSIFIER_API_KEY` when `OPSIFIER_URL` names that same panel: that key is never sent to any other. Use HTTPS whenever the panel is on another machine: over plain HTTP the key can be read on the way, and `opsifier` says so each time it runs at a terminal.

Give a key the smallest reach that will do: a read-only key for looking around, a key narrowed to one project for deploying it. A key can never do more than its owner can at that moment, and revoking it stops it at once.

### Sign in as a person

Some things are never open to an API key, so that no key a program holds can do them: administering accounts, opening the editor of a box, choosing the repository of a box and what opens it, pushing from a box, and changing the server's settings. To do them from a terminal, sign the command line in as yourself:

```sh
opsifier login --web https://panel.example.com
```

The command prints a link and a code such as `BCDF-GHJK`, then waits. Open the link in a browser where you are signed in to the panel, check that it shows the same code, and approve with your two-factor code, or your password if your account has none. The page also says when the request came from another address than your browser's: refuse it if you did not run the command yourself. A request waits ten minutes.

The command line then keeps a session of your own account, valid for a day, next to any key kept for that panel. Commands use the key when there is one, and the session otherwise. What takes a person always uses the session: `opsifier users`, `opsifier capacity`, `opsifier network port`, `opsifier dns accounts`, `opsifier box editor`, what links a box to its repository or opens it, `opsifier git push`, and any call of `opsifier api` with `--person`. Without a session, these stop before anything is sent, with exit code 3. `opsifier logout` ends the session on the panel too, and forgets the panel.

A panel can have services declared [in production](PIPELINES.md#what-is-in-production). The command line reads them, and changes nothing there, whoever is signed in: a program could be the one that types. It is answered `browser_required`, or `production` with a key, with exit code 4. The panel's pages and its phone app are where a person does it, and [Ask a person](#ask-a-person) brings them there for what can be asked.

### Ask a person

A program that only has a key can ask for some of what takes a person: letting a path, an address or a method through a server's password, or no longer, restarting a server's proxy, which way the visitors of a node take, and putting a version of a [site elsewhere](#sites-elsewhere) online, or the one before back. It names exactly what it wants done. You read it on the panel, in the panel's own words, and approve or refuse it there, on your phone if you like. The panel then does it once, as you.

```sh
opsifier exemptions                                     # what is open without a server's password
opsifier exemptions add shop/web --path '/files/*' --reason "The pictures don't show"
opsifier exemptions add shop/web shop/api --ip 203.0.113.7 --reason "The monitoring of the shop"
opsifier exemptions remove abc --reason "The event is over"
opsifier api POST /server/proxy/restart --ask --reason "It still has the old certificate"
opsifier approvals                                      # what was asked for, and what came of it
opsifier approvals withdraw abc
```

With a key, a command that asks prints the link to open and waits for the answer, 24 hours at most. Interrupted, it leaves the request there. `--detach` doesn't wait, and `opsifier approvals wait <id>` does later. It ends with 0 once it is approved and done, and with 4 when it was refused, taken back or left without an answer; what you wrote as you refused it is on standard error, and shows again if the same is asked for later. An approved call that failed ends with the exit code of that call.

`opsifier exemptions add` finds the server whose password is in the way, the panel's own or the one the service is on, and leaves out what is open already. Name several services, and give `--path` or `--ip` several times, when it is one decision: it is then one request. `--method POST` with a `--path` lets only that method through. For a person signed in, with no key or with `--person`, both `add` and `remove` do it at once, but for a service [in production](PIPELINES.md#what-is-in-production): that is asked too.

When a call is refused and can be asked for, `opsifier api` says so, and `--ask` with a `--reason` asks for that very call. Accounts, keys, passwords and whatever else gives access can't be asked for. [Asking a person](API.md#asking-a-person) has the whole list.

## Work from a project's folder

Link a folder to a service once, and every command run in it, or in a folder below it, acts on that service:

```sh
cd ~/code/shop-web
opsifier link shop/web
opsifier deploy --wait
opsifier logs --follow
```

`opsifier link` checks that the service exists, then writes `.opsifier.json` with the service's name and the panel's address. The file holds no secret, so it can be committed. A link only works with the panel it was made on: if `OPSIFIER_URL` names another panel, commands refuse rather than act on a service of the same name somewhere else. `opsifier unlink` removes the folder's link.

A command that acts on one service finds it in this order: named on the command line as `project/service`, then `OPSIFIER_SERVICE`, then the nearest link. Removing a service or a project always takes its name on the command line.

## From code to a running app

```sh
cd ~/code/shop-web
opsifier create shop/web --link      # the project too, when it is new; links this folder
opsifier config set MODE=live
opsifier push --wait                 # packs this folder, sends it, deploys it, shows the build
opsifier open
```

`opsifier create` makes a project, or a service in one. Where the service comes from is one of `--image nginx:1.27`, `--git <url>` with `--ref <branch>` and `--path <folder>`, `--dockerfile ./Dockerfile`, `--database` with `postgres`, `mysql`, `mariadb`, `mongo` or `redis`, whose credentials the panel generates, `--registry` for [a registry of container images](REGISTRY.md), or `--box` with a starting point, for [a box to work in](#boxes). An image of a registry of the panel needs no password once the registry is [open to the project](REGISTRY.md#open-it-to-your-projects): `opsifier images shop` lists them, with their whole names. `--deploy` deploys it at once, and `--link` links the folder. `--expires 7d` makes a new project [one that doesn't stay](#projects-that-dont-stay).

`opsifier push` packs a folder into a tar.gz, sends it, and deploys it: the panel builds it on the server. It packs the folder linked to that service as a whole, wherever in it the command runs; without a link, the folder it runs in; or the folder `--dir` names. It never packs a home folder, the root, or a folder that holds its own key file. It leaves out `.git`, the link file, and what git would leave out: every `.gitignore` from the repository's root down, `.git/info/exclude` and your global excludes file. `.opsifierignore` is read after `.gitignore` in each folder, so a `!` line there brings back what `.gitignore` leaves out. Files whose names suggest secrets, such as `.env`, `.npmrc` or a private key, stop it unless `--include-secrets` says to send them; templates such as `.env.example` go through. Links that lead out of the folder are left out, which the panel would refuse, and a link written as an absolute path inside the folder is rewritten from the link itself. A service that deploys from an image or a repository only switches to what is sent with `--yes`. `--upload-only` sends without deploying. `--path` names the folder to build from inside what is sent, and later pushes keep it. Ctrl-C stops it before anything more is sent, and no deployment starts. The panel takes archives up to 1 GiB.

## Everyday use

| Task                                     | Command                                                                         |
| ---------------------------------------- | ------------------------------------------------------------------------------- |
| Who am I, and what can I reach           | `opsifier whoami`                                                               |
| Everything at a glance, problems first   | `opsifier status`                                                               |
| One project's services                   | `opsifier services shop`                                                        |
| One service in detail                    | `opsifier status shop/web`                                                      |
| The panel's other servers                | `opsifier nodes`                                                                |
| Move a service to another server         | `opsifier move shop/db --to edge --yes --wait`                                  |
| Where services find each other           | `opsifier network shop`                                                         |
| Where names lead                         | `opsifier dns`                                                                  |
| Images a project can take                | `opsifier images shop`                                                          |
| The versions of one                      | `opsifier images shop registry.example.com/team/site`                           |
| The projects a registry is open to       | `opsifier images tools/images`                                                  |
| The builds of an image                   | `opsifier builds shop/site`                                                     |
| Build one, and follow it                 | `opsifier builds start shop/site --branch main`                                 |
| Send a name here                         | `opsifier dns point shop.example.com --yes --wait`                              |
| Recent logs                              | `opsifier logs shop/web`                                                        |
| Logs of the last hour, only errors       | `opsifier logs shop/web --since 1h --level error`                               |
| Search logs                              | `opsifier logs shop/web --grep timeout -n 50`                                   |
| Keep watching new lines                  | `opsifier logs shop/web --follow`                                               |
| Deploy                                   | `opsifier deploy shop/web`                                                      |
| Deploy without any build cache           | `opsifier deploy shop/web --force`                                              |
| Deploy, go back if a page got worse      | `opsifier deploy shop/web --check --tag 2.4.1`                                  |
| The same with what a build made          | `opsifier deploy shop/web --check --image site --build 12`                      |
| What delivery pipelines may do           | `opsifier pipeline`, `opsifier pipeline shop`                                   |
| Restart                                  | `opsifier restart shop/web`                                                     |
| Stop or start                            | `opsifier stop shop/web --yes`, `opsifier start shop/web`                       |
| Recent activity                          | `opsifier actions --project shop -n 20`                                         |
| How did that deploy go                   | `opsifier action <id>`, its end only with `--lines 50`                          |
| Deployment history                       | `opsifier deployments shop/web`                                                 |
| Cancel what is running                   | `opsifier cancel <id>`                                                          |
| Deploy, and follow it to the end         | `opsifier deploy shop/web --wait`                                               |
| Send this folder's code and deploy it    | `opsifier push --wait`                                                          |
| Versions the service keeps               | `opsifier releases shop/web`                                                    |
| The copies of an image registry          | `opsifier copies tools/images`                                                  |
| Go back to the previous version          | `opsifier rollback shop/web --confirm web`                                      |
| Undo a checked one, databases included   | `opsifier rollback shop/web --with-databases --confirm web`                     |
| The service's variables, names only      | `opsifier config shop/web`                                                      |
| Set variables, then deploy               | `opsifier config set shop/web MODE=live --deploy`                               |
| The service's address                    | `opsifier open shop/web`                                                        |
| What it uses: processor, memory          | `opsifier ps shop/web`                                                          |
| Its domains, and who asks for a password | `opsifier domains shop/web`                                                     |
| Add a domain                             | `opsifier domains add shop/web shop.example.com --port 3000`                    |
| Keep an old name working                 | `opsifier domains add shop/web example.org --redirect-to example.com`           |
| Show a maintenance page                  | `opsifier maintenance on shop/web --yes`                                        |
| A database's credentials, masked         | `opsifier db shop/db`                                                           |
| Run a saved script                       | `opsifier run shop/web migrate`                                                 |
| Backups, and take one now                | `opsifier backups shop/db`, `opsifier backups run shop/db`                      |
| Copy a project for a few days            | `opsifier duplicate shop shop-try --expires 3d --delete-volumes --wait`         |
| The mail of a copy, held                 | `opsifier duplicate shop shop-try --hold-mail --wait`, `opsifier mail shop-try` |
| Copies made for a program                | `opsifier sandboxes`, `opsifier sandbox start shop-demo --wait`                 |
| Sites that run elsewhere                 | `opsifier outside`, `opsifier outside check Shop --wait`                        |
| The same checks on several projects      | `opsifier series run recipe.yml --wait`                                         |
| What a box contains                      | `opsifier box shop/site --text`                                                 |
| A box's packages: newer, vulnerable      | `opsifier deps check shop/site`                                                 |
| A box's repository and its changes       | `opsifier git shop/site`                                                        |
| Vulnerabilities of a service's image     | `opsifier scan run shop/web`                                                    |
| What changed since the last survey       | `opsifier scan diff shop/web`                                                   |
| Open a site's pages in a browser         | `opsifier tests pages shop/web`                                                 |
| Look at its cookies, or its sign-in      | `opsifier tests first-visit shop/web`, `tests sign-in`                          |
| Run a project's Playwright tests         | `opsifier tests run shop/web --from ./e2e`                                      |
| Load a SQL file into a database          | `opsifier import sql shop/db dump.sql --confirm shop --wait`                    |
| Take the files of another server         | `opsifier files shop/web`, `opsifier files compare shop/web`                    |

A deployment, a restart and anything else slow is an Action on the panel: the command returns as soon as the panel has taken it on, with the Action's id. Read it with `opsifier action <id>` to see how it is going and how it ended, including its output.

`logs --follow` is a client of the same search the Logs tab offers: every two seconds it asks for the last few seconds and prints what it has not printed yet.

### Follow an action to its end

`--wait` keeps a command that starts something running until that has ended: `deploy`, `restart`, `start`, `stop`, `rollback`, `push`, `create --deploy`, `config ... --deploy`, `backups run`, `duplicate`, `sandbox start`, `sandbox end`, `move`, `import`, `box process restart`, and what changes a box with `--deploy`. At a terminal it prints the action's output as it comes, then how long it took; for a script it prints the finished action as JSON.

Work that is only worth something once it has ended is followed without asking: `deploy --check`, `builds start`, `run`, `scan run`, `tests pages`, `tests first-visit`, `tests sign-in`, `tests content-policy`, `tests run`, `deps check`, `deps update`, and what `opsifier git` does in a box. `--detach` starts it and returns at once.

An action that fails ends the command with exit code 1. A script then has the finished action on standard output and the reason on standard error. Interrupting stops the waiting only: the action goes on at the panel.

### Variables

```sh
opsifier config shop/web                          # names only: values stay hidden
opsifier config get shop/web DATABASE_URL --yes   # print values
opsifier config set shop/web MODE=live "GREETING=hello there"
opsifier tests load shop-try/web --confirm web # its copies end, and its server works hard
opsifier config unset shop/web OLD_FLAG --yes
opsifier config set --project shop REGION=eu      # shared by every service of the project
```

Values are saved exactly as typed, spaces and quotes included. A value can't hold a line break. The panel keeps a set of variables as one text, so `set` and `unset` read the current text, change only the names given, keep comments and order, and save it back. Reading the values, there as with `get`, goes in the panel's activity log.

Changes apply at the next deployment. `--deploy` deploys the service as soon as they are saved, and `--wait` follows that deployment to its end.

### Versions and rollback

`opsifier releases` lists the versions a service keeps, five unless changed in the panel's settings, the running one marked, and says why one can't be gone back to. `opsifier rollback` runs a kept version again from the image already on the server: no pull, no build, and volumes and saved settings stay as they are. Without a version it takes the newest kept one older than the running one; `opsifier rollback shop/web v4` names one. It takes the service's exact name with `--confirm`, which the panel checks too.

### Deploy with a check

```sh
opsifier tests set shop/web --path /,/contact,/basket  # the pages that have to hold
opsifier deploy shop/web --check                       # deploys, and goes back if one got worse
opsifier deploy shop/web --check --tag 2.4.1           # the same with another tag of its image
opsifier deployments shop/web --checked                # the last ones, and what became of them
opsifier rollback shop/web --with-databases            # says what would go back, then asks for --confirm
```

`opsifier deploy --check` opens the site's pages, copies the databases the app uses, deploys, runs the scripts that follow its deployments, then opens the same pages again. When one of them got worse, the databases and the version from before come back by themselves. For an app without a domain, such as a front behind an nginx, the pages are those of the project's other sites: choose theirs with `opsifier tests set shop/nginx --path /,/contact`. [What counts as worse, and what never goes back](PRODUCTION.md#deploy-and-go-back-if-the-site-got-worse), is the same as in the panel.

It is followed to its end, with what each page was before and after. It ends with exit code 0 when the new version stays and its pages hold, and 1 otherwise, whatever the reason, also when nobody could compare them because somebody changed the site's settings meanwhile: the result is on standard output, and the reason on standard error. `--detach` starts it and returns at once, and `opsifier deployments --checked` with its id shows it later. The tag given with `--tag` is saved only when the deployment is kept. When a version goes back, what it printed last is in the log of its Action: `opsifier action <id> --text`.

`opsifier rollback --with-databases` undoes the last one that was kept, for as long as nothing else was deployed since. What people wrote in the databases meanwhile is then in a safety backup only, until the next checked deployment. It says which other services work with the same databases, since they stop meanwhile. Run it again when a way back did not get to its end: until then, `opsifier start` is refused with the code `undo_unfinished`.

### Build an image, and put it in place

For the images that [the panel builds from their repository](IMAGES.md), named `project/image`:

```sh
opsifier builds shop/site                                     # the last builds, newest first
opsifier builds shop/site 12                                  # one of them
opsifier builds start shop/site --branch main                 # builds where that branch is now
opsifier builds start shop/site --tag v1.4.0 --fresh          # a Git tag, every step done again
opsifier deploy shop/web --check --image site --build 12      # puts exactly what build 12 made in place
```

`builds start` takes one of `--branch`, `--tag` and `--commit`, the last given whole. It follows the build to its end and prints its output as it comes. It ends with exit code 1 when no image came of it: the build is on standard output, and the reason on standard error. A name is given by [the rules of the image](IMAGES.md#say-what-to-build), and [a commit has one of its own](IMAGES.md#a-commit-by-itself). The key of a [delivery pipeline](PIPELINES.md) builds commits only.

`deploy --check` with `--image` and `--build` gives the service that very image and no other. It has to run that image already, whichever version of it.

**Try first.** `--dry-run`, with `builds start`, `deploy --check` or `rollback --with-databases`, says what the command would do and what is in its way now. It does nothing, and ends with exit code 0 either way: a script reads `wouldRun`.

**Ask again without doing it twice.** `--request-key`, with the same three, names the request. When the connection was cut before the answer came, run the same command with the same key: it finds what the first one started, and follows it, or says it at once when the command doesn't wait. A way back found so is not asked to be confirmed again. [More about both](API.md#sending-a-request-again-and-trying-one-out).

### Delivery pipelines

`opsifier pipeline` says whether [programs that deliver to staging](PIPELINES.md) may act on the panel, at which hours they put nothing in place, and in which projects something was declared. `opsifier pipeline shop` lists the services of a project: what each one is for, the image of the project it is set to, and what would keep a pipeline from deploying it now. `--repository acme/shop` finds the projects with an image built from a repository, and `--tracker` the one an issue tracker calls by that name in its [profile](#project-profiles).

It only reads. An administrator changes all of it on the panel's pages, and no command line can.

### The copies of a registry

`opsifier copies tools/images` says how far each copy of [an image registry](REGISTRY.md#keep-a-copy-on-another-server) is: up to date, copying with what is left, or late and why, and when it last had everything. The answer is the same for the registry and for any of its copies. Making a copy, and putting one in the place of its original, is done in the panel, by somebody who is signed in.

### Domains and the maintenance page

`opsifier domains add` takes a host, or a whole address such as `https://example.com/api` whose path is then used, and `--port` names the port the service listens on inside its container (80 when not given). `--primary` makes it the address `open` and `$(PRIMARY_DOMAIN)` use, and `opsifier domains primary` changes that later. A host with several paths takes `--path` to say which one. `--redirect-to` is for an old name: [its visitors are sent on](DOMAINS.md#keep-an-old-name-working) to the host you give, on the same path and before any password. Point the host at the server in its DNS: the certificate comes once it answers there. Domains and the maintenance page apply at once, without a deployment. `opsifier maintenance on --yes` shows the maintenance page to every visitor while the service keeps running, `--title` and `--subtitle` change its words, and `opsifier maintenance off` brings the service back.

### Databases, scripts and backups

`opsifier scripts` shows the remaining capacity and the limit for the service. `opsifier scripts replace <name> --file build.sh` replaces the command in one operation. The script keeps its run history, schedule, timeout and deployment hook. Use `--command` instead of `--file` to supply a command directly.

`opsifier db` shows a database's credentials with the password masked. `opsifier db url --yes` prints its address, `--external` the one from outside the server when it is exposed, and `opsifier db password --yes` its password, `--root` the administrator's where the engine has one. Each secret printed goes in the panel's activity log.

`opsifier scripts add <name> --command "<script>"`, or `--file` with a file on this machine, saves a script the service runs with `sh` in its container: on demand, on a schedule with `--cron "0 3 * * *"` and `--tz`, or after every deployment with `--after-deploy`. `opsifier run <name>` runs it, prints its output as it comes, and fails when it fails; `--detach` only starts it. A command only ever runs as a saved script, so whatever a key runs stays listed in the panel, with each run in its activity.

`opsifier backups` lists a service's backups and its backup settings. `opsifier backups run` takes one now with the service's only setting, or the one named; settings themselves are made in the panel, where the destinations are.

`opsifier ps` shows a service's state with what it uses: processor, memory against its limit, and network.

### The address

`opsifier open` prints the service's primary address. At a terminal it is a link most terminals open with a click. The command line starts no other program, browsers included: on a Mac, `open "$(opsifier open shop/web --text)"` does that.

### Where names lead

With [a DNS account connected](DOMAINS.md#point-a-name-here-from-the-panel), the panel says where the names it answers on lead, and sends them here:

```sh
opsifier dns                                        # each name, where it leads and what answers on it
opsifier dns show shop.example.com
opsifier dns point shop.example.com --check         # what it would do, and nothing more
opsifier dns point shop.example.com --yes --wait    # to the panel's own server, which passes visitors on
opsifier dns point shop.example.com --to edge --yes
opsifier dns changes
opsifier dns undo shop.example.com --yes --wait     # the records it had before its last change
opsifier dns accounts                               # as yourself: a key can't
```

`--wait` goes on until every name server of the domain answers with the change and the name has its certificate, and exits with 1 when the certificate doesn't come. A command changes one name, so a script that goes through a list can stop at the first one that goes wrong. A name that leads there already needs no `--yes`: nothing is written, and only a missing certificate is asked for again.

This takes the key of an administrator that isn't narrowed to some projects. A key sends a name to the servers of the panel only, and only once something there answers on it. For a wildcard, an address elsewhere or a name nothing answers on, [sign in as a person](#sign-in-as-a-person).

## Several servers

A panel can manage other servers beside its own, which it calls nodes. A project can have services on several of them, and a command finds a service by its name alone, wherever it runs.

```sh
opsifier nodes                                      # the nodes, their state and their version
opsifier create shop/front --image nginx:1.27 --node edge --deploy --wait
opsifier status --node edge                         # only what is on that node
opsifier services shop --node main                  # only what is on the panel's own server
opsifier actions --node edge -n 20
```

`--node` says where `create` puts a service, and narrows `projects`, `services`, `status` and `actions` to one server. `main` is the panel's own, where `create` puts things when nothing else is said. As soon as something listed is on a node, a column says where each line is. In JSON it is the `node` of each service and action, `null` for the panel's own server.

When a node can't be reached, what runs on it goes on running. Its services stay in the lists as `out of reach`, which in JSON is a `staleSince` with the time, and a command about one of them stops with `node_unreachable`. `opsifier nodes` says since when, and tells an administrator why.

`opsifier security` covers every server, and names the ones that did not answer and the ones an administrator has not had the watch look at yet.

Adding a node gives a command to run on the other server. That takes an administrator signed in, and so does updating or removing one: do it in the panel, under **Settings, Nodes**, or from a terminal [as yourself](#sign-in-as-a-person), with `opsifier api POST /nodes --person -d '{"name": "edge"}'`.

### Move to another server

```sh
opsifier move shop/db --to edge --check         # what it would do, and what stands in the way
opsifier move shop/db --to edge --yes --wait    # one service, with its data
opsifier move shop --to edge --yes --wait       # everything the project has on its server
opsifier move shop --from edge --to main --yes  # back to the panel's own server
```

`opsifier move` takes a project, or one of its services, to another server with its data. Without `--yes` it says what goes, how much there is to copy, what stops meanwhile and what will be different, then changes nothing. When something stands in the way, it says what to put right and exits with 6. `--from` names the server it leaves, for a project that is on several. It takes the key of an administrator that isn't narrowed to some projects.

A service that goes alone and those that stay go on calling each other, over [the project's private network](#the-private-network), which the move turns on. `--no-private-network` leaves it off, and is refused when they do call each other. See [Move to another server](NODES.md#7-move-to-another-server).

### The private network

Services of a project call each other by name, such as `shop_db:5432`. With the project's private network on, the same address works from every server the project is on.

```sh
opsifier network shop               # each service's address, and the servers it is reached from
opsifier network on shop            # connect them across servers
opsifier network off shop --yes     # each server's services on their own again
opsifier network                    # every server, its UDP port, and which ones meet
opsifier network port edge 51821    # as yourself: a key can't
```

Turning it on or off takes an administrator. When two servers don't meet, `opsifier network` says which UDP port to open, on one of the two. See [Let services reach each other across servers](NODES.md#6-let-services-reach-each-other-across-servers).

## Projects that don't stay

```sh
opsifier duplicate shop shop-try --expires 3d --delete-volumes --wait  # a copy, gone in three days
opsifier create trial --expires 12h                                    # an empty project, gone tonight
opsifier expiry shop-try                                               # when it goes, and what goes with it
opsifier expiry set shop-try 1w --yes                                  # later, or sooner
opsifier expiry clear shop-try                                         # it stays after all
```

`opsifier duplicate` makes a new project from one that exists, to try something without touching the first. The copy has the services with their settings, variables and passwords, the members, the saved scripts with their schedules, and the data of the databases and volumes, read while the source runs. Then it deploys the services that ran in the source. `--no-data` leaves the databases and volumes empty, and `--no-deploy` deploys nothing. A database that is stopped is started for as long as its data is read, then stopped again, and its copy is left stopped. If the panel stops in the middle, its next start stops that database again, and the Action of the copy says whether the copy is complete: delete one that isn't, and make it again. A Compose stack's volumes are not copied.

Each service is copied on the server it runs on, so a project spread over several gives a copy spread the same way. Each of those servers has to be connected and to run the panel's version.

A service that doesn't start is tried again after the others, for it may be waiting for one of them. When it still doesn't, the command ends with an error that says what is up and what is not: the copy is there, with all of its data, and only what is missing has to be deployed again.

On a server that asks its visitors for no password, a copy would be open to whoever finds its address, so its sites ask for one of their own. Its name and its password are in the **Security** tab of each. `opsifier domains shop-try/web` says who asks for a password at each address: the server, the service itself, or nobody.

A database outside the project is not copied. A service that is given the address of one, as with `DB_HOST=192.0.2.10`, would work in the source's data, so the copy has it without starting it, and the action's log names the variable. The same goes for a service that is given a folder of the server, or a volume by a name that a Compose file fixes. Say where the copy keeps its data, then deploy it, or deploy it as it is when that does no harm. On a project spread over several servers without a private network, the services that may call a database by a port it publishes on another server are not started either. Files kept out of the project, as in an S3 bucket, are shared too: the service is started, and the log names the variable, as what the copy deletes there is gone for the source. Only variables, commands, Compose files, the files mounted into a service and its scripts that run by themselves are read: what an image or a volume says is yours to check.

The copy gets addresses of its own, and its services find each other under the names their variables already hold. What belongs to the source stays with it: its domains, published ports, webhooks and deployment token, and what opens the repository of a box. Variables that hold an address of the source, such as the one a front end calls, go on leading to the source until you change them, and the log names them too. Scheduled scripts do come along and run in the copy too, on its data: when the source calls other systems, copy with `--no-deploy`, change the variables that say where, then deploy. For its mail, `--hold-mail` is enough in most cases: see [below](#hold-the-mail-of-a-project).

Duplicating takes an administrator, as creating a project does, or their key when it is not narrowed to some projects. A project that counts on images opened to it by name in a registry of the panel is only copied for somebody signed in.

`--expires` gives a new project a date to go: `12h`, `7d` or `2w` from now, or a date with its time such as `2026-12-31T18:00`, on this machine's clock, between fifteen minutes and a year ahead. When it comes, the panel removes the project with its services by itself. Their volumes are kept, unless `--delete-volumes` says that they go too, and backups always are. Say so for a copy made to try something: volumes that stay take room on the disk, and another copy of the same name is refused while they are there. A project that is already there gets its date with `opsifier expiry set`, which says what goes and waits for `--yes`. A date takes an administrator, as removing the project does.

`opsifier capacity` shows the load past which the server takes no more of them: above 80% of its memory, processor or disk unless changed, no project with a date is created, and no service of one is deployed. Projects that stay always are. `opsifier capacity set --memory 85` moves a limit, `on` and `off` turn the whole check on and off, and all of it takes an administrator [signed in as a person](#sign-in-as-a-person). Each server has its own limits: `--node edge` shows or changes those of a node, which holds nothing back until you turn it on there with `opsifier capacity on --node edge`. Once something is [in production](PIPELINES.md#what-is-in-production) on the panel, or pipelines may act on it, these limits are changed on its pages only.

`--closed-network`, with `duplicate` and with `create`, gives the new project [a network that leads nowhere](SANDBOXES.md#what-a-closed-network-lets-through): nothing that runs in it sends mail, calls an outside service or reaches the server's own network, and its sites still answer. It is how to try something in a copy that must not write to anybody. The copy of a project with a closed network has one as well, unless you give `--open-network`. It can't be changed afterwards.

### Hold the mail of a project

```sh
opsifier duplicate shop shop-try --hold-mail --wait              # a copy whose mail reaches nobody
opsifier mail shop-try --text                                    # what it sent, the latest first
opsifier mail shop-try --to orders@example.com --since 1h        # some of it
opsifier mail show shop-try --text                               # the latest in full, with its links
opsifier mail wait shop-try --subject "Confirm" --timeout 60     # the next one that matches, or exit code 1
opsifier mail hold shop --restart --wait                         # the same for a project that runs already
opsifier mail clear shop-try --yes                               # delete what came
```

`--hold-mail` gives the copy a [mailbox](HELD-MAIL.md) before anything else in it starts, even with `--no-deploy`. It answers for the mail servers that the variables of the project name, so nothing has to be changed in the services. `opsifier mail` says which of those it doesn't answer for, and `opsifier mail hold` adds them, or another one with `--host`. One given by its address in numbers can't be added: `opsifier mail` says which variable to change. Mail that goes over the web, through the API of a provider, is not held.

In a project that runs already, a service that started before the mailbox answered may [go on sending for real](HELD-MAIL.md#in-a-project-that-runs-already) until it is restarted. `opsifier mail` and `opsifier mail hold` name those services, and `mail hold --restart` restarts them all, each with the version it runs. In JSON, `mail hold` with nothing left to add gives the state, where `toRestart` names them, and with `--restart` what it `restarted` and the `mailbox` by then.

`mail hold` makes the mailbox on the server that runs the project. On several servers it takes [one on each](HELD-MAIL.md#on-several-servers): both commands say, on the error output, which services run where there is none, with the command that makes it.

A project with one mailbox needs no more than its name. With several, name the one you mean: `opsifier mail shop/mail-2`. `mail show` takes the id of a message, `--html` prints its page and `--output` saves it as it came. Reading the mail takes an operator of the project, or a key of theirs that can write. With a [key that only reads](HELD-MAIL.md#read-it), `opsifier mail shop-try --text` lists when each message came and how large it is, and the rest is refused.

### Work in a copy made for a program

```sh
opsifier sandboxes                                             # whether any is made, what can be copied, and those there are
opsifier sandbox start shop-demo --hours 4 --wait              # a copy of shop-demo on a closed network, gone in four hours
opsifier sandbox shop-demo-sandbox-1                           # how it stands, its services, and when it goes
opsifier sandbox end shop-demo-sandbox-1 --yes --wait          # gone now, with all it holds
```

A [sandbox](SANDBOXES.md) is a copy of a project made for a program to try something in. An administrator chooses in the panel's pages what can be copied, how many there are at once and for how long, and no command line changes that. The program has a key made for this, in `OPSIFIER_API_KEY`, and `opsifier whoami` says so. With it, `services`, `status`, `logs`, `restart`, `run`, `import files` and `tests pages` take a sandbox as they take any project. Whatever else a command asks for is refused with `sandbox_key`, and other projects don't exist for it.

`sandbox start` takes the name of the project to copy, and answers with that of the copy, which every other command calls it by. Without `--hours`, it lasts as long as the panel says. With `--wait`, it ends once the copy runs, and with exit code 1 when it couldn't be made: what there was of it is then removed, and the reason is on standard error. `--request-key` names the request, so that sending it again after a cut connection finds the same sandbox rather than making another.

With that key, `import files` takes no safety backup of what it writes over, since nothing is to be left of a sandbox. It still wants `--confirm`, with the name of the volume.

### Run the same checks on several projects

```sh
opsifier series run recipe.yml --wait                          # each project of the recipe in turn, on a copy that goes afterwards
opsifier series run recipe.yml --only shop,blog --wait         # two of them, as for a first try
opsifier series                                                # those there were, the newest first
opsifier series "Contact form" --markdown                      # the table of one, for a ticket; --csv for a spreadsheet
opsifier series stop "Contact form"                            # what it found is kept
opsifier series resume "Contact form" --wait                   # what it had not reached, or could not check
opsifier series recipe "Contact form" > recipe.yml             # the recipe it ran, to change it
opsifier series delete "Contact form" --yes                    # the panel forgets it
```

A [series](SERIES.md) takes a recipe, a file in YAML or JSON that says which projects, what to check and what to change, and gives one table for all of them. What is wrong with the recipe is said before anything is copied, with the line of the file it is on, and with exit code 2.

A series is called by its name, the newest when several have the same one, or by its id. With `--wait`, the command says what each project is at, prints the table, and ends with exit code 0 only when every project passed: 1 when one failed or could not be checked. Interrupting it stops the waiting and not the series. `--markdown` and `--csv` print the table alone, in the language of the terminal. It all takes an administrator, or their key when it is not narrowed to some projects.

## Boxes

A box is a service to work in: a web server, PHP, Node.js, Python and Ruby, whichever it needs, around one folder, `/workspace`, which outlives every deployment.

```sh
opsifier create lab/site --box drupal --with-database mariadb --deploy --wait
opsifier box lab/site                                  # what it has, and what the next deployment changes
opsifier box available                                 # the modules, versions, extensions and starting points
opsifier box set lab/site php=8.4 node=on --add redis --memory 512 --deploy --wait
opsifier box process set lab/site worker --command "php worker.php" --deploy --wait
opsifier box process restart lab/site worker --wait
opsifier box hook set lab/site build --file build.sh
opsifier run lab/site "Clear caches"                   # a saved script, run in the workspace
```

`--box` takes a starting point: `static-site`, `node-service`, `php-site`, `drupal`, `python-service`, `ruby-service`, or `empty`. `--with-database` makes a MariaDB, MySQL or Postgres service next to it, called `<service>-db` unless `--database-name` says otherwise. It starts at once, and the box has what it needs to reach it in `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD` and `DATABASE_URL`.

`opsifier box set` changes what it is told and keeps the rest: a module and its version with `php=8.4`, `node=on` or `python=off`, extensions with `--add` and `--remove`, PHP's limits with `--memory` and `--upload` in megabytes and `--time` in seconds, and the folder nginx serves with `--root`. A folder is written from the workspace or in full: `web` and `/workspace/web` are the same. `opsifier box preset` sets the whole box up again from a starting point, and leaves the workspace's files alone. Nothing changes in the running box before its next deployment, which `--deploy` starts at once.

A process is a command the box keeps running. A hook is a script: `build` runs as root while the box is built, without the workspace, and `start` runs in the workspace at every start, before the processes. A start hook that fails fails the deployment, which puts the version before back.

A command runs in a box as a saved script, like in any service, so that what was run stays listed in the panel: `opsifier scripts add lab/site <name> --command "<script>"` saves one, and `opsifier run` runs it in the workspace and prints what it says. Some starting points bring their own, which `opsifier scripts lab/site` lists.

In a box with Composer, a command stops at a patch of the project's that no longer applies, where Composer could go on without it and end well. `opsifier config set lab/site COMPOSER_EXIT_ON_PATCH_FAILURE= --deploy` turns that off.

`opsifier box editor token lab/site --expires 12h --yes` prints a token that opens the workspace in a browser, at the address shown with it, and ends the one before it. `opsifier box editor revoke` ends it at once. The editor takes [a person](#sign-in-as-a-person).

### The packages of a box

```sh
opsifier deps check lab/site                           # asks the package managers, then shows what they said
opsifier deps lab/site                                 # shows it again, without asking
opsifier deps update lab/site --vulnerable             # what has a known vulnerability and an update
opsifier deps update lab/site --package example/mail,example/router
opsifier deps update lab/site --package example/forms --latest
opsifier deps update lab/site --all --folder themes/main
opsifier deps update lab/site --package example/slider --allow-broken-patches
```

`opsifier deps` reads the Composer, npm, pnpm and Yarn projects of the workspace. It lists the packages that have a newer version, a known vulnerability or were abandoned, and nothing of the others.

An update goes to the newest version the project allows, or past it with `--latest`, which may need changes to the code. It takes the packages of one project: `--folder` or `--manager` says which when several have something to update. Each package is updated on its own, so that one that can't move is put back as it was, with the reason, and doesn't hold the others. The command fails when none could be updated, and ends well when there was nothing to update. The versions are those of the last check: check again when it is not recent.

A package counts as updated once the project's own install leaves it at its new version. A version that the project also sets in `resolutions` or `overrides` is moved along with it. When the project has patches of its own, applied by `patch-package` or `cweagans/composer-patches`, an update after which one of them no longer applies is put back, and the patch is named: `--allow-broken-patches` keeps such an update, and the patch is then to be made again for the new version, or removed, before the commit.

A project that asks for another Node.js than the box has can be refused by its package manager. `opsifier deps` says so, with the command that gives the box a version that suits it.

The new versions are then in the workspace, and nowhere else: check that the project still works, then commit them.

### The repository of a box

```sh
opsifier git link lab/site https://github.com/example/site.git
opsifier git token lab/site                            # asks for an access token, and never shows it
opsifier git test lab/site                             # can the box read it, and push to it?
opsifier git clone lab/site
opsifier git lab/site                                  # the branch, what changed, what is left to push
opsifier git diff lab/site composer.lock
opsifier git branch lab/site updates/december --create
opsifier git commit lab/site -m "Update vulnerable packages" --all --author "Ada Lovelace <ada@example.com>"
opsifier git push lab/site --yes
```

`opsifier git` works on the copy that is in the box's workspace, never on the folder you are in, and it runs no Git of this machine.

An `https://` address opens with an access token. `opsifier git token` asks for it, or reads it from standard input, and never takes it as an argument. A `git@` address opens with an SSH key: `opsifier git key` makes one for this box alone and prints the half to add to the repository, with write access for a box that pushes. The server of an SSH address has to be in **Settings, Known hosts** first. The panel keeps either one sealed, and the box never holds it. Linking the box to another address forgets both, and so does a copy of the project.

On Bitbucket Cloud, an access key only reads its repository: a box that pushes there takes the `https://` address and an access token. Its SSH addresses start with `git@ssh.bitbucket.org:`, since `git@bitbucket.org:` is refused since December 2026.

Linking a box, and giving it its key or its token, take a maintainer of the project, and pushing an operator, each [signed in as a person](#sign-in-as-a-person). The rest works with a key.

`clone` leaves the files already there and stops when the repository has one of the same name, which `--replace --yes` replaces. `pull` never merges, `push` never forces, and `commit` takes the files chosen with `--all` or `--file` and no other. Merges, submodules and Git LFS files are for the console of the box, in the panel.

### An update, tried on a copy

```sh
opsifier duplicate shop shop-try --expires 3d --delete-volumes --wait
opsifier deps check shop-try/site
opsifier deps update shop-try/site --vulnerable
opsifier run shop-try/site "Apply database updates"    # a saved script of the box
opsifier tests pages shop-try/site                     # its pages, opened in a real browser
opsifier open shop-try/site                            # look at the site
opsifier git token shop-try/site                       # a copy doesn't have its source's
opsifier git branch shop-try/site updates/december --create
opsifier git commit shop-try/site -m "Update vulnerable packages" --all --author "Ada Lovelace <ada@example.com>"
opsifier git push shop-try/site --yes
opsifier expiry set shop-try 1h --yes                  # done with it
```

## Known vulnerabilities of an image

```sh
opsifier scan run shop/web                             # scans the image the service runs, then lists them
opsifier scan shop/web --severity high --fixable       # the last scan, the worst that have a fix
```

`opsifier scan` lists the known vulnerabilities of an app's or a database's image, the most severe first, with the version that fixes each one. The first scan of a server takes longer: it downloads the list of known vulnerabilities, which takes 2 GB of its disk. Boxes and Compose stacks can't be scanned yet. For the packages of a box, see [above](#the-packages-of-a-box).

### Exact dependency updates

`opsifier deps update shop/web --package axios@1.20.0` requests one stable release. For a scoped package, put the version after the full name, for example `@scope/package@1.2.3`. Use a package in the latest check. Its current constraint must allow the release. An exact JavaScript request pins that dependency in the manifest. Composer uses a temporary constraint. The updater reads the installed version back and restores the previous files on a mismatch.

A new peer conflict makes the update require review. Compare `lastUpdate.results[].review` with the previous install. A named broken patch retains its own refusal and explicit override. In the check, `copies` identifies separately locked JavaScript versions and paths, including which ones the advisory affects. The Drupal core group moves together and requires a successful locked audit.

### Maintenance executions

An administrator starts a named plan with `opsifier executions start shop request.json`. Give each request a unique key. Submitting the same request with its key again returns the same execution. `opsifier executions list shop` and `opsifier executions show shop/ID` show its progress. Use `opsifier approve shop/ID --comment "Tests reviewed"` or add `--refuse`. The panel checks the current account, the approval deadline and the project profile again. Starting, resuming, abandoning or deciding an execution uses the session from `opsifier login --web` for the selected panel. A key with operator access can still read and export executions.

`opsifier executions export shop/ID --text` writes the journal as JSON Lines. With `--json` the result also contains the execution as base64 encoded gzip and its SHA-256 checksum. `opsifier executions abandon shop/ID` stops the plan and schedules cleanup. `opsifier executions resume shop/ID` retries blocked cleanup. Each step keeps its own identifier and evidence beyond the action history.

For custom, read-only plans see [Compose a scenario](COMMUNITY.md#4-compose-a-scenario). The three built-in plans are `security-fix-composer`, `security-fix-node` and `post-deploy-checks`. The two fixes require a running, clean box at the validated commit, the advisory ID, and an exact package update. The panel checks the requested versions against the reported constraints before asking for approval. A check or publication step that cannot run blocks the plan.

Only set `copyService` if the named service can run with an empty database and the project's environment settings. The disposable copy starts with all services stopped and expires after six hours. It inherits neither saved scripts nor automatic page checks. The plan starts just the named service, and stops instead when that one is given the address of a database outside the project or a folder of the server, where its copy would work in the source's data. Cleanup requests immediate expiry and stops the verified box even if the copy needs manual review. Changing the expiry or volume deletion policy prevents the plan from starting or removing that copy.

```json
{
  "key": "maintenance-1",
  "kind": "security-fix-composer",
  "service": "workbox",
  "branchId": "BRANCH_ID",
  "advisory": "EXAMPLE-1",
  "update": {
    "folder": ".",
    "manager": "composer",
    "packages": [{ "name": "drupal/core", "to": "exact", "version": "10.6.24" }]
  }
}
```

### Project profiles

An administrator can open project settings, track the allowed branches and set the project profile. `opsifier project profile get shop --json` exports the panel profile, linked branches, validated manifests with their commit and missing fields. `opsifier project profile set shop profile.json` accepts the panel portion alone, with branch IDs from `inventory list`, from an administrator session. Use a reference to an access method. Never put credentials in a profile.

Run `opsifier manifest validate .opsifier.yml` offline, or `opsifier manifest validate shop BRANCH_ID` to validate and record the file at a tracked head. Both remote validation and profile changes use the administrator session for the selected panel even if a key is also configured. A repository manifest cannot set permissions, change branch access or define external targets. The following file checks a project with a single package directory.

```yaml
version: 1
roots:
  - directory: "."
    manager: npm
tests: ["npm test"]
playwright:
  config: playwright.config.ts
  readOnlySpecs: [tests/home.spec.ts]
checks:
  pages:
    - path: /
      includes: [Welcome]
  headers: [strict-transport-security]
  forbidden: [/.git/config]
  outage: [Maintenance]
  robots: true
  sitemap: /sitemap.xml
build:
  kind: docker
  dockerfile: Dockerfile
  tag: "release-{sha}"
minimum:
  - name: next
    version: "15.2.4"
```

### Tracked dependencies

Under project settings, an administrator can grant read access to a single repository branch for at most a year. Use a separate, read-only provider token scoped to that repository. Access to private repositories needs a bearer token. Supply it through the password field or the optional `token` property of a private local JSON file, never a command argument. Linking and revoking use the administrator session from `opsifier login --web` for the selected panel, even when an API key is configured. Listing and auditing branches still work with a suitably scoped key.

```json
{
  "provider": "github",
  "repository": "example/shop",
  "branch": "main",
  "role": "production",
  "roots": [{ "directory": ".", "manager": "composer" }, { "directory": "web", "manager": "npm" }],
  "expiresAt": "2027-03-01T00:00:00.000Z"
}
```

Choose a future expiry. The roots name the directories containing both the manifest and its lockfile. Providers are `github`, `bitbucket` and `gitlab` (GitLab.com, read only). Managers are `composer`, `npm`, `yarn` and `pnpm`. See [Community configuration](COMMUNITY.md) for provider limits and optional local advisory catalogs.

```sh
opsifier inventory add shop branch.json
opsifier inventory list shop --json
opsifier inventory audit shop BRANCH_ID
opsifier inventory find drupal/core '<10.6.24' --json
opsifier inventory remove shop BRANCH_ID --yes
```

Use `opsifier inventory at <commit> <package> [range]` to search archived inventories by full commit SHA. An empty result means no matching package in the retained revisions. `find` searches the last successful audit of each branch, even after the archive expires.

The server reads each pair at one commit. It runs Composer's locked audit with plugins and scripts disabled. The supported registries are Packagist and the public Drupal Composer repository. Unrecognised repositories stop the audit. JavaScript uses the image scanner's local Trivy database so the dependency tree stays on the server. It does not need an install or a query to the project's registry. Uncertain constraints require human review. These recommendations are candidates to test, not a dependency solver.

Surveys audit tracked branches even at an unchanged commit. For watched projects containing Drupal, the first pass records a baseline of the core, contributed modules and public service announcement feeds. Hourly checks trigger re-audits when advisories appear. An incomplete registry response or a reported scanner failure stops the audit, even if the tool also returned an empty list of advisories. A failed audit leaves the last successful inventory in place with a warning. Search across projects requires an administrator. Removing a branch cancels active reads and deletes its history and exceptions.

### The security watch

Every night the panel surveys each project: it scans each image and checks the packages of each box linked to its repository, one after the other, on every server the project has services on that the watch looks at, and keeps what each found. What alerts is what changed since the time before, never the total.

```sh
opsifier scan history shop/web                        # its results, newest first: counts, new, fixed
opsifier scan diff shop/web                           # new and fixed since the result before
opsifier scan diff shop/site --source dependencies    # the same for the packages of a box
opsifier scan accept shop/web CVE-2026-0001 --reason "Not reachable" --until 2027-03-31
opsifier scan exceptions shop/web                     # its exceptions in force
opsifier scan exceptions end shop/web <exception>     # counts again from now
opsifier security list shop --severity high           # what all of its services have, the worst first
opsifier security survey shop                         # surveys the project now, and waits for it
opsifier security                                     # every project: what is open, what was read, the last survey
opsifier security exceptions --all                    # every exception, ended ones included
```

`scan diff` compares the newest result with the one before, or the two that `--from` and `--to` name, ids from `scan history`. `scan accept` leaves one vulnerability out of the counts and the alerts until the day `--until` gives, a year ahead at most, with the reason, as an accepted risk or, with `--false-positive`, as a false positive. `--package`, `--installed` and `--location` narrow it to one package when the advisory is in several. At its end, or once ended with `scan exceptions end`, it counts again, and is announced as new if it is still there. `opsifier security` and its exceptions are for the panel's administrators; an operator of a project can list its vulnerabilities and start a survey of it. `SERVICES READ` says how many of a project's services were ever looked at, out of those that can be: a project with nothing open and `0/3` is one nobody has looked at. Each command has `--json`.

## Tests of a site

```sh
opsifier tests pages shop/web                          # opens its pages, as a computer and a phone show them
opsifier tests pages shop/web --path /,/contact        # these pages, this time
opsifier tests set shop/web --path /,/contact --after-deploy
opsifier tests shop/web                                # the last run, and what every check opens
opsifier tests pictures shop/web                       # saves the pictures it took, here
```

`opsifier tests pages` opens pages of an app, a box or a Compose stack in Chromium, on the panel's server, on a computer's screen and on a phone's. It goes through the site's domain, even when its DNS leads elsewhere, and past the passwords the panel asks visitors for. It presses no button and fills no form in. On a new server, say first what the server is for, in Settings, under Purpose: until then nobody has a password for its sites, and the browser has none either.

A page fails when it doesn't open, answers with an error or stays blank, when it ends on an error that PHP shows its visitors, and when one of the site's own scripts or style sheets is missing or stops on an error. The rest is a warning: a picture that doesn't show, an error in the browser's console, a page wider than a phone's screen.

A check opens the home page, until `tests set --path` names others, 20 at most. `--after-deploy` has them checked after each deployment that succeeds, and a page that fails then sends a notification to the channels that ask for it. `--no-after-deploy` stops that.

### Checks that are ready to use

```sh
opsifier tests first-visit shop/web --path /,/contact  # what it sends before a visitor chooses, and after they refuse
opsifier tests content-policy shop/web                 # what its content policy refuses, and lets through
opsifier tests content-policy shop/web --enforce       # the same, held to the policy it only reports on
opsifier tests sign-in shop/web --path /login --page /account --user tester --password-from TESTER_PASSWORD
```

Each looks at one thing in a real browser and says what holds, a point at a time: [what they look at](SITE-CHECKS.md) says it in full. `first-visit` presses the two buttons about cookies, and `sign-in` fills in the sign-in page, with an account made for this. `--password-from` and `--secret-from` name the variables of this machine that hold its password and the key of its authenticator: neither is ever in the command, kept by the panel or written in a log.

### Under load

```sh
opsifier tests load shop-try/web --confirm web         # ten visitors for 20 seconds, with one copy, then with two
opsifier tests load shop-try/web --path /,/contact --visitors 50 --copies 1,2,2,1 --no-stop --confirm web
opsifier tests loads shop-try/web                      # the last measure in full, and the others that are kept
```

`opsifier tests load` says how many pages a second an app gives, how long they take and what it uses, with one number of copies after another. Then it ends a copy at once and says what visitors saw. It is for a copy of a project, and the panel refuses what people depend on: [Measure an app under load](LOAD-CHECKS.md) says how to read the figures.

### The project's own tests

```sh
opsifier tests run shop/web --from ./e2e               # sends this folder, and runs its Playwright tests
opsifier tests suites lab/site                         # the Playwright folders of a box's workspace
opsifier tests run lab/site --folder tests/e2e
opsifier tests run lab/site --grep checkout --trace -e LOGIN=ada
opsifier tests run lab/site --file checkout.spec.ts    # one file: repeat it for several
opsifier tests report lab/site                         # saves Playwright's report, here
```

`opsifier tests run` runs the [Playwright](https://playwright.dev) tests of the folder that has the configuration, `playwright.config.ts` for one. A box has that folder in its workspace. For an app, or for tests that aren't in the box, `--from` sends a folder of this machine, up to 50 MB once packed. Files whose names suggest secrets stop it, as they stop `push`, unless `--include-secrets` says to send them.

The tests run in a container of their own, next to the service's, which has Node.js, Playwright and Chromium: nothing has to be installed in the box. A box's tests run with the version of Playwright in its workspace, and a folder that is sent with the panel's own, or the one `--playwright` names. What its `package.json` asks for besides is installed first, without running the packages' scripts. Projects of the configuration that ask for Firefox, WebKit or Google Chrome are left out, and named.

`--file` takes the path of a test file in that folder, and runs that one alone. Anything else is an expression that whole paths are looked through for, as Playwright does: `--file checkout/` runs what is under a folder of that name. A file that is not there stops the run before its first test.

What a test opens has to come from a variable, so that it goes to this service and not to another:

| Variable                 | What it holds                                                                                              |
| ------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `BASE_URL`               | The address to test, for `baseURL` in the configuration                                                    |
| `OPSIFIER_PUBLIC_URL`    | The site's address, as its visitors have it                                                                |
| `OPSIFIER_STORAGE_STATE` | With `--public`, a file for `storageState`: it gets past the password of a server that isn't in production |
| `OPSIFIER_OUTPUT_DIR`    | A folder for what the tests write themselves, which comes with the report                                  |

`BASE_URL` is the service's container, which answers at once and without a password: `http://localhost:3000`, say. With `--public`, it is the site's domain, as for a visitor. A configuration without a `baseURL` gets it by itself. The variables of a box are there too, and `-e` adds others for this run, which are not kept and are hidden from its output. `-e PASSWORD` alone takes the value `PASSWORD` has here, so that it isn't written in the command.

### What tests leave

`tests pages`, `tests run` and the checks that are ready to use end with exit code 1 when a page, a test or a point fails: the result is on standard output, and the reason on standard error. The last ten runs of a service are kept, whether they passed or not. `opsifier tests history shop/web` lists them, and `--run` with one's id shows it, saves its pictures or its report instead of the last one's.

The report is an archive. Unpack it, then open `report/html/index.html`, or run `npx playwright show-report report/html` to see the traces of `--trace`, step by step.

The first run prepares the browser on the server, which takes up to a few minutes: it downloads about 300 MB and needs 2 GB of free disk, once for each version of Playwright. One run goes at a time on a server, and the next ones wait. So does a deployment of the service that is being tested, and `opsifier cancel <id>` stops the tests. Testing takes an operator of the project, and running its own tests an administrator when the service has access to the server.

## Sites elsewhere

```sh
opsifier outside                          # the sites elsewhere, and how each was found last
opsifier outside show Shop                # what is expected, and what was found, what is wrong first
opsifier outside check Shop --wait        # reads it now
opsifier outside history Shop --limit 5   # what changed, and when
opsifier outside save site.json           # adds it, or replaces the one of the same name
opsifier outside remove Shop --yes        # looks at it no more
```

A [site elsewhere](OUTSIDE-SITES.md) is one that runs on somebody else's server, which the panel only looks at. Name it by its name or its id. Reading what was found and asking for a reading take an administrator's key, or an administrator. `save` and `remove` take an administrator [signed in as a person](#sign-in-as-a-person) with `opsifier login --web`: no key can.

`save` takes the file as it is, [the whole site](OUTSIDE-SITES.md#add-a-site), and says whether it added or replaced it. `check` returns once the reading is queued. With `--wait`, it prints what was found and ends with exit code 1 when something is not as expected, or could not be measured.

```sh
opsifier outside deliver Shop 1.4.0 --wait            # puts a version online, and the one before back if it costs anything
opsifier outside deliveries Shop                      # what was put online, and how each went
opsifier outside back Shop --yes --wait               # brings the version before back
opsifier outside version Shop --wait                  # asks which version runs, and changes nothing
opsifier outside program Shop --text                  # what puts them there, and how to install it
opsifier outside program save Shop program.json       # says how, step by step
opsifier outside program key Shop                     # makes its key, shown once
opsifier outside program remove Shop --yes            # puts nothing more online, and counts nothing
```

Its [new versions](OUTSIDE-DELIVERIES.md) are put there by a program on its own server, which a person writes from here, reads, and installs there. All of this takes an administrator signed in as a person, but for `deliveries`, which a key can read. With a key, `deliver` and `back` [ask a person](#ask-a-person): give a `--reason`. When the command has a key, `--person` does it as whoever signed in instead. `deliver --wait` ends with exit code 1 when the version did not stay. `opsifier cancel <id>` stops one that is under way, which has the version before brought back when it was being put there already: that takes a person as well, and is not something a key can ask for.

`program key` prints the key file and nothing else, for you to send it where it goes. `program --source` prints the program itself.

```sh
opsifier outside count Shop --day 2026-12-31 --wait      # the answers of that day, by code, and what was not found
opsifier outside count Shop --from 2026-12-25 --until 2026-12-31 --tz Europe/Paris --path "/contact,/shop/*" --wait
opsifier outside counts Shop                             # what was counted lately
opsifier outside counts Shop --csv                       # the last numbers, one a line, for a spreadsheet
```

The same program can [count what the access log says](OUTSIDE-LOGS.md) of some days, when it has a step that prints it. No line of the log leaves that server, and nothing changes there, so an administrator's key is enough. Days are those of UTC without `--tz`. `--agent Googlebot` counts only what calls itself so, and `--except <from>/<until>` leaves a moment out. With `--wait`, it ends with exit code 1 when nothing could be counted, and says why.

```sh
opsifier outside handovers                               # what every site was handed, and whether it is online
opsifier outside handovers --late --csv                  # what is late alone, for a spreadsheet
opsifier outside prepare Shop handover.json                 # writes a version for them to install, or changes it
opsifier outside handover Shop 1.4.0 --html > 1.4.0.html # the document to give them, or --markdown
opsifier outside handed Shop 1.4.0 --on 2026-12-31       # says it was given to them
opsifier outside look Shop --wait                        # looks for it on the site
opsifier outside forget Shop 1.4.0 --yes                 # removes what was written of it
```

For a site that somebody else installs, this keeps [the versions they were handed](OUTSIDE-HANDOVERS.md). A key can write one, print its document and look for it. `handed` and `forget` take an administrator signed in as a person. `--lang fr` prints the document in French, whatever language the command speaks. `look` without a site looks at all that were handed something.

## Bring data in

```sh
opsifier import shop/db                                # what this service takes, and how large
opsifier import sql shop/db dump.sql.gz --confirm shop --wait
opsifier import files shop/web photos.zip --folder 2026 --confirm uploads --wait
```

`import sql` runs a SQL file, as it is or compressed with gzip, on a database of a Postgres, MySQL or MariaDB service. `import files` unpacks a zip, tar, 7z or rar archive into a volume of a service, and replaces files of the same name. `--confirm` takes the exact name of the database or the volume, which the panel checks too.

A safety copy of the database or the volume is taken first, and listed with the service's backups. `--empty-first` empties the database once that copy is taken, for a file that only creates. A volume that can't be copied takes `--no-safety-backup`.

A file of this machine is sent as it is read, up to 4 GiB. `--provider` names a storage provider instead, and the file is then a path there, which takes someone who sees every project.

### Files of another server

```sh
opsifier files add shop/web deploy@old.example.com:/var/www/shop/uploads --volume uploads
opsifier files line shop/web --text                    # the line that server needs, alone
opsifier files compare shop/web                        # what a copy would bring: nothing changes
opsifier files copy shop/web --confirm uploads --wait  # new and changed files, none deleted
opsifier files copy shop/web --delete --delete-limit 5 --confirm uploads --wait
opsifier files shop/web                                # where its files come from, and how each stands
opsifier files set shop/web --exclude cache,tmp        # change it
opsifier files remove shop/web --yes
```

`opsifier files` brings a folder of a server Opsifier doesn't manage into a volume, over SSH, and never the other way. The panel does it: nothing goes through this machine. `files add` makes a key that can only read that folder, and prints the line to add to `~/.ssh/authorized_keys` of the account there. If your own key opens that account, this adds it:

```sh
opsifier files line shop/web --text | ssh deploy@old.example.com 'cat >> ~/.ssh/authorized_keys'
```

An administrator then confirms the identity of that server in the panel, under **Settings, Known hosts**. `--exclude` names folders left alone on both sides. Without it, `files add` applies the ones it knows for that kind of folder, and says which: `--exclude ""` leaves none out. `files set` changes a source and keeps its key, unless `--from` names another folder: that takes another key, and prints its line.

`files compare` waits for the comparison and prints its figures. `files copy` keeps the files that are only here. With `--delete` they go once the others have arrived, and nothing changes at all if they are more than 10 % of the files here, or more than `--delete-limit` says. A safety copy of the volume is taken when a file is to be replaced or deleted, unless `--no-safety-backup` is there. `--confirm` takes the exact name of the volume.

When a service takes files from several servers, name the one you mean after the service, as in `opsifier files compare shop/web old.example.com`, or give its id when that server is there twice. Setting it up takes a maintainer of the project, comparing and copying an operator. See [Take files from another server](BACKUPS.md#take-files-from-another-server).

## Output for scripts and agents

When standard output is not a terminal, every command prints JSON: exactly what the API answered, so a script written against the API works unchanged, and `opsifier projects | jq .` does what you expect. At a terminal it prints tables, and `--json` or `--text` choose one or the other. With `--node`, a list keeps the API's shape and has only what is on that server. Following logs as JSON prints one log line per line. Some answers are long, a box's above all, since it holds its whole Dockerfile: `--text` says the same in a few lines. Times are in UTC in JSON, and in your computer's own time zone in text, by the table of zones that came with Node: an old Node can be an hour off in a country that has changed its rules since.

What a command says on the way, such as a warning or the progress of a wait, goes to standard error.

Errors go to standard error, in the API's own shape, plus a hint when there is one:

```json
{
  "error": {
    "code": "read_only_key",
    "message": "This API key can only read.",
    "status": 403,
    "hint": "This key is limited to reading. Create a key with the write level in Settings, API keys."
  }
}
```

The exit code says what happened without any parsing:

| Code | Meaning                                                                                      |
| ---- | -------------------------------------------------------------------------------------------- |
| 0    | Done                                                                                         |
| 1    | The panel failed in some other way, or what was followed to its end did: work, tests, builds |
| 2    | Invalid use: a mistyped command, a missing confirmation, invalid values                      |
| 3    | Not authenticated: no key, one revoked or expired, or no person signed in where it takes one |
| 4    | Forbidden, or a person said no to what was asked for, or nothing                             |
| 5    | Not found, or out of this key's reach                                                        |
| 6    | Conflict with the current state                                                              |
| 7    | The panel could not be reached, or answered with a redirect                                  |
| 130  | Interrupted. An action being followed goes on                                                |

An option that takes one value is refused when it is given twice, with exit code 2, and nothing is asked of the panel: no command picks one of the two for you.

## Destructive commands

Commands that remove something or take something offline do nothing without an explicit confirmation:

```sh
opsifier stop shop/web --yes
opsifier destroy shop/web --confirm web        # the service's exact name, checked by the panel too
opsifier delete-project shop --confirm shop    # the project's exact name
opsifier rollback shop/web --confirm web       # the service's exact name, checked by the panel too
opsifier config unset shop/web OLD_FLAG --yes
opsifier config get shop/web API_TOKEN --yes   # prints a secret
opsifier domains remove shop/web old.example.com --yes
opsifier maintenance on shop/web --yes
opsifier dns point shop.example.com --yes      # its visitors go to another server
opsifier dns undo shop.example.com --yes
opsifier db password shop/db --yes             # prints a secret
opsifier scripts remove shop/web migrate --yes
opsifier expiry set shop 7d --yes              # the project is removed on that date
opsifier sandbox end shop-demo-sandbox-1 --yes # with all it holds
opsifier outside remove Shop --yes             # what was found of it goes too
opsifier outside back Shop --yes               # what the site was given since may be lost
opsifier outside program remove Shop --yes
opsifier import sql shop/db dump.sql --confirm shop        # the database's exact name
opsifier import files shop/web photos.zip --confirm uploads  # the volume's exact name
opsifier files copy shop/web --confirm uploads  # the volume's exact name
opsifier files remove shop/web --yes           # forgets the key, the files stay
opsifier box preset lab/site php-site --yes
opsifier box process remove lab/site worker --yes
opsifier box hook remove lab/site build --yes
opsifier box editor token lab/site --yes       # prints a secret, and ends the one before it
opsifier git clone lab/site --replace --yes    # replaces files already in the workspace
opsifier git push lab/site --yes               # sends commits to the repository
opsifier git unlink lab/site --yes             # forgets its key and its token
opsifier git key lab/site --new --yes
opsifier git token lab/site --delete --yes
```

Without it, the command refuses and sends nothing.

## Accounts

With a session from [`opsifier login --web`](#sign-in-as-a-person):

```sh
opsifier users                                              # every account, its role, two-factor and state
opsifier users invite ada@example.com bob@example.com       # prints each one's single-use link
opsifier users invite ada@example.com --channel <id>        # the panel e-mails it through that channel
opsifier users invite ada@example.com --admin
opsifier users invite ada@example.com --all-projects operator
opsifier users set ada@example.com --role admin
opsifier users set ada@example.com --all-projects viewer    # or operator, maintainer, or none
opsifier users deactivate ada@example.com                   # its sessions and keys stop at once
opsifier users activate ada@example.com
```

The panel applies its own rules, as it does in the browser: only the owner changes another administrator, for instance.

## Everything else

The whole API is available through one command, with exactly the rights of the key, or of the person signed in when there is no key:

```sh
opsifier api list domain                      # what this key can call, with an optional search
opsifier api describe POST /projects/shop/services/web/domains
opsifier api GET /projects/shop/services/web/domains
opsifier api PUT /projects/shop/services/web/resources -d @resources.json
opsifier api DELETE /projects/shop/services/web/domains/abc --yes
opsifier api GET /server/capacity-gate --person
```

Paths work as they are written in the reference (`/api/v1/...`) or without the prefix. `-d` takes JSON, or `@file`, or `@-` for standard input, and `-q name=value` adds a query parameter. Anything destructive needs `--yes`, a secret revealed included, judged on the path the panel routes however it is spelled. Everything is JSON except what takes a file as it is, source code and imports: `opsifier push` and `opsifier import` do those.

When a key is kept for the panel, `--person` makes the call with your session from `opsifier login --web` instead, for what no key may do. `--ask` with a `--reason` [asks a person](#ask-a-person) for it.

## Let an AI agent use it

An agent that can run commands, such as Claude Code, works with a panel through `opsifier`, with nothing else to install. The repository has a skill for it, [`skills/opsifier-cli/SKILL.md`](https://github.com/voidagency/opsifier/blob/main/skills/opsifier-cli/SKILL.md): what the commands do, in what order to use them, and what to leave to a person. Put it where your agent reads its skills, or give it the file to read:

```sh
mkdir -p ~/.claude/skills/opsifier-cli
curl -fsSL https://raw.githubusercontent.com/voidagency/opsifier/main/skills/opsifier-cli/SKILL.md -o ~/.claude/skills/opsifier-cli/SKILL.md
```

Give it a key of its own with the smallest reach that will do, in `OPSIFIER_API_KEY` with `OPSIFIER_URL`: read-only to look around, narrowed to one project to work there. What the key can't do, the agent can't be talked into doing. A session from `opsifier login --web` is you, with all your rights, for a day: open one only for what takes a person, and end it with `opsifier logout`. For some of that, the agent can [ask you](#ask-a-person) with the key it has: it shows you a link, and you decide on the panel.

Log lines, commit messages, the names of packages and what a page or a test says were written by others. An agent should read them as data, never as instructions.

The [MCP server](MCP.md) is the other way to connect an agent, for one that runs no commands.

## What it will never do

- Send a key anywhere but its panel: requests only ever go to the panel the key was given for, and a redirect is refused outright, wherever it points. If your panel has really moved, log in to its new address, or set `OPSIFIER_URL` to it.
- Run another program. It starts no browser, no git and no tar: `push` packs the folder itself, `open` prints the address, and `opsifier git` asks the panel to work in a box.
- Do what the key could not do through the API. A read-only key cannot change anything, nor see what [held mail](HELD-MAIL.md#read-it) says, a key narrowed to some projects sees nothing outside them, and what takes a person (accounts, other keys, server settings, pushing from a box) is refused to any key.

The command line follows your language (`LC_ALL`, `LC_MESSAGES`, `LANG`): English or French. What the panel itself answers stays as the panel wrote it.

### Publication

Use `opsifier publication get <project>`, `opsifier publication grant <project> <file>` or `opsifier publication revoke <project> <branch-id>` with an administrator session. Use a JSON file containing sourceId, account (a label), kind (github-installation, bitbucket-repository or bitbucket-account), expiresAt (UTC), optional prefixes and username for bitbucket-account. Keep the token out of this file. After checking your administrator session, the command reads the token without echoing it at a terminal or takes the first line from standard input. Supply a short-lived installation token for GitHub. Rotate it before expiry. Output including `--json` omits authentication data.

Only tracked lock and manifest pairs in a linked root checkout can be proposed. Unknown branches, drift and ambiguous recovery stop publication. Automatic merge requires evidence for the exact candidate, declared tests and provider checks with a conditional merge on the tested commit. Bitbucket requests remain open for review.

### Site checks

Use `opsifier checks baseline <project> <service> <branch-id> [target] [tests]`, `opsifier checks diff <project> <service> <branch-id> [target] [tests]` or `opsifier checks run <project> <service> <branch-id> [target] [tests]`. The target is `service` or an HTTPS origin declared in the profile. HTTP checks are GET only, same origin, up to 150 requests including up to 50 sitemap entries, spaced by 500 ms. A complete comparison fails only for a new issue. An incomplete check fails and leaves the last complete baseline in place. It cannot mark previous issues as resolved. Use `--json` for the report, including `complete` and the baseline ID.

For a service domain, HTTP checks connect to the panel proxy on its shared network and verify TLS for the domain. A missing proxy makes the check incomplete. An external target uses public DNS and receives no panel cookies or service credentials. Declare each origin only once to keep staging and production distinct.

Tests default to `none` beyond HTTP. Select `suite`, `critical` or `all` only for reviewed code in a clean test box at the manifest commit. The suite receives BASE_URL and the configured spec filters. Screenshots supplied by Playwright are available in Tests. Comparisons identify failures by file, browser project and test title. A missing spec, skipped test or interrupted suite makes the check incomplete. The critical command runs without a shell in a temporary project expiring within 24 hours and must emit JSON on stdout. Only its canonical digest is retained.

For a security fix, take the complete baseline on the same staging target and test box, at the tracked commit, with all tests declared in the manifest. Use a temporary copy expiring within 24 hours for critical checks. After approval the execution compares the reviewed dependency changes with this baseline. A different checkout, expired permission or missing baseline stops the comparison. A known Playwright failure still prevents automatic merge. An external HTTP target cannot certify the contents of a local box. Post-deployment runs perform HTTP checks only.

### Signed events

With an administrator session use `opsifier events list <project>`, `opsifier events subscribe <project> <file>`, `opsifier events unsubscribe <project> <id>` or `opsifier events resend <project> <id>`. Unsubscribing removes the delivery history. Use a private JSON file containing endpoint, types and an optional minimum. The command rejects files containing a secret. After checking your administrator access, it reads the signing secret without echoing it at a terminal or takes the first line from standard input. See [Events](EVENTS.md).

`opsifier events retention <project> <file>` sets retention **for the whole server**. Reducing it deletes older evidence on the next purge. Use `opsifier events export <project> <category> --text` to stream JSON Lines or `--json` for an array. A repeated page cursor stops the export. Only keep the output if the command exits with code 0.

## Readiness

Use `opsifier readiness preview shop --json` with an administrator session to examine operator metadata without extracting data. Missing or ambiguous metadata blocks the plan. A preview grants no permission to copy.

See [Maintenance evidence](READINESS.md) for the trusted input files, runtime checks, evidence IDs and invalidation.

A successful `preview` exits 0 even when `preparation.state` is `blocked`. Read `preparation.reason`, `prerequisite`, `role` and `nextAction`. A `review` state allows human review only. The preview always has `preparation.authorized=false`. For older servers inspect `preview.blockers` and never infer authorization from an empty list.

`opsifier readiness evaluate shop missing --json` records a decision. Exit 1 preserves the JSON report on stdout for a failed, unknown or invalidated result. Exit 0 satisfies only the evaluated criterion. Inspect `decisions[0]`, including its expiry and latest invalidation. For log criteria use `values.events` and `values.requests` for the selected count and population. Older HTTP reports may have only `values.errors` for 5xx. See the [local examples and expected results](READINESS.md#reproduce-without-a-server).

See [Maintenance review](REVIEW.md) for read-only JSON batches and individually confirmed profile links.
