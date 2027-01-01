# Let a program deliver to staging

A delivery pipeline is a program of yours that takes a change from its commit to a staging site. It asks for an image, has it put in place, reads what became of the site's pages, and takes the version back when they are worse. It ends there: what goes to production is for people to decide, on the panel's pages. To try a change before it has a commit, a program can have [a copy of the project](SANDBOXES.md) made, with another key.

It holds a key of its own, which makes the few calls below and no other, and only where an administrator said so. **Everything starts closed**: a panel where nobody has set any of this lets no pipeline do anything, and works as it did.

## What has to be allowed first

All of these at once, by an administrator signed in at a browser. No key can change any of them, an administrator's included, and neither can the command line.

1. **What each service is for.** In the project's settings, **Delivery pipeline** lists its services. Declare in **staging** the ones a pipeline may deploy, and in **production** the ones no program may touch. Pipelines leave any other alone.
2. **The project.** The switch just above, on the same page.
3. **The panel.** The switch in **Settings, Delivery pipelines**. It is also how to stop every pipeline at once.
4. **The hours.** On the same page, those at which nothing is put in place and nothing is taken back, because people are at work on these sites: going back loses what they typed since. The page offers Monday to Friday, from 08:00 to 19:00, on the clocks of your browser. A pipeline can still read then, and ask for images.
5. **The key.** In **Settings, API keys**, **New key**, with the level **Delivery pipeline**. It names its projects, it lasts 90 days unless you choose another date, a year at most, and it can be deleted at any moment.

The server also has a say. When its own purpose is production, or a service answers at an address that the project's profile gives as production, no pipeline touches that service, whatever was declared.

**Declare a service in staging only when its data is its own.** Going back puts the databases of the project back as they were. The panel knows the databases of the project and what works in them. It can't see one outside of it, nor that the live site reads the same one: a service in that case is in production.

**The surest is a project of its own for what is in production.** The services of one project share a network and can use each other's variables. A key that names another project doesn't even see it.

Then set how its deployments are checked: which pages, under **Tests**; which databases and which other sites judge it, in the dialog of **Deploy and check** on its **Deployments** page, which keeps these choices; and which scripts run afterwards, under **Scripts**. A pipeline takes these as they are. Check one deployment yourself before a program does.

If your app keeps pages or data outside its databases, such as in Redis or Memcached, one of these scripts has to clear them. Neither is copied nor put back, so without it visitors can still be shown pages of a version that left. The scripts run after each deployment, and again when a version is taken back. One that asks another app of the project to do it calls that app at its address inside the project, such as `http://shop_web:80/`, which its Domains tab shows after →. Its public address may ask for the server's password, and the script would be refused.

## What a pipeline can ask

| To                                           | Call, under `/api/v1`                                                                                                |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| See what it reaches                          | `GET auth/identity`                                                                                                  |
| Find the project of a repository or a ticket | `GET pipeline/projects` with `repository` or `tracker`                                                               |
| See what it may do in a project, and why not | `GET projects/{project}/pipeline`                                                                                    |
| See the images and their builds              | `GET images`, `GET projects/{project}/images/{image}`, `…/refs`, `…/builds`, `…/builds/{number}`                     |
| Have the image of a commit built             | `POST projects/{project}/images/{image}/builds` with `ref`                                                           |
| Deploy a service and check its pages         | `POST projects/{project}/services/{service}/checked-deploys` with `image` and `build`                                |
| Follow it, and read what came of it          | `GET actions/{id}`, `GET …/checked-deploys`, `GET …/checked-deploys/{id}`, and its pictures at `…/{id}/files/{file}` |
| Take back a version it put in place          | `POST …/checked-deploys/{id}/revert` with `confirm`                                                                  |
| Read known vulnerabilities                   | `GET projects/{project}/vulnerabilities`                                                                             |

Any other call answers `403 pipeline_key`. So does a field of these calls that is for people to choose: a version by its name (`tag`), a build of the service's code that skips what was kept (`force`), the names an image takes (`names`), or taking over one that a registry gives already (`replace`). So does asking for the image of a branch or of a Git tag, which takes over names, such as `latest`, that something in place may be set to. That of a commit has a name of its own.

**Start with where to act.** `GET pipeline/projects?repository=acme/shop` answers with the projects in reach that have an image built from that repository, and with the names of those images. `acme/shop` is one on GitHub. Any other goes by its address, over HTTPS or SSH, with the host its image was given, and the port when that has one. `tracker=` finds the project that an issue tracker calls by that name, among the `trackerProjects` of its profile. Whoever may act in a project is told these names, and so is its pipeline, since a ticket often leads to it by nothing else. The rest of a profile stays with administrators. `on`, `stop`, `staging` and `production` say where each project stands.

**Then with what is allowed.** In `GET projects/{project}/pipeline`, each service has the `image` of the project that it is set to, whichever version of it runs: null when the project builds none for it, and for as long as its server doesn't answer. `refusals` has all that was declared, or is going on, that would keep the pipeline from deploying it now. It says nothing of the service itself, which may be a database, or an app that was never deployed: [trying the deployment](#from-a-commit-to-the-site) does.

**An image is deployed in its own project.** A pipeline names an image of the project it works on, and never one of another. When several projects run the same image, it goes to those that build it. To have one built elsewhere, an administrator deletes it from its first project and creates it in the other, with the same repository, the same registry and the same rules: what the registry holds stays, and the numbers of its builds start again at 1. What the first project built can't be deployed by its number any more, and a version that the registry already has isn't built again (`409 version_exists`): have a commit built.

**Read the end of a log only**: `GET actions/{id}?lines=50`.

**It can read the log of whatever is done in its projects**, by people too. When a version is taken back, that log keeps the last lines the app printed, in production as well. The service's secrets are removed from them, and the rest is as the app wrote it.

## From a commit to the site

1. **Ask for the image of the commit**, by its 40 characters: `{ "ref": { "kind": "commit", "name": "…" }, "requestKey": "ticket-12/build" }`. It is [built and named by itself](IMAGES.md#a-commit-by-itself), and only when a branch or a Git tag that the image's rules take leads to it: `409 commit_not_followed` otherwise. When the panel reads a copy of your repository, a commit that was just merged may not be there yet: ask again a few minutes later. Of two merges close together, it may only ever see the last one, whose image holds both.
2. **Wait for its `status`** to be `succeeded`, in `GET …/builds/{number}`. `failed` comes with its `problem`.
3. **Try the deployment** first: the same call as the next one, with `"dryRun": true` as well. Nothing is done. The answer has the `steps` it would take and, in `reasons`, all that is in its way now. When its server is away, or its project is on its way to another one, nobody can look any further, and there are no `steps`.
4. **Deploy what that build made**: `{ "image": "site", "build": 12, "requestKey": "ticket-12/deploy" }`. The service has to run that image already, whichever its version. It gets that very image and no other: `409 image_changed` if its name was given to another one since. Without `image` and `build`, it gets what it is set to.
5. **Read what came of it** once its Action has ended: `status` and the pages, before and after, in `GET …/checked-deploys/{id}`. `made` says again which image, which build and which commit it was, and `originDetail` which key asked for it. `kept` is the good one. Anything the panel took back is told there, and [stops the pipeline](#what-stops-it-by-itself).
6. **Take it back** when something else than its pages is wrong. A pipeline takes back what it put in place itself, and nothing that somebody else did: `403 not_its_own`.

A service that a deployment gave `commit-…` keeps that name. It no longer follows one that moves, such as `main`, until somebody chooses that again in its **Source** tab. One whose image was held to its digest, as `site:main@sha256:…`, is held to that of the new one.

**Send a request again when its answer never came**, with the same `requestKey`. It starts nothing twice, and says what the first one became, with `repeated`. While nobody knows yet how it ended, the answer can also be `deployment_under_way`, which names it, or `automation_off` for a way back, since asking for one has [stopped the pipelines](#what-stops-it-by-itself). Choose one key for each thing to do, such as the ticket and the step: another request with a key that was used is `409 key_reused`. A request that was refused leaves its key free. [More about both](API.md#sending-a-request-again-and-trying-one-out).

### From a terminal

The same steps with [the command line](CLI.md#build-an-image-and-put-it-in-place), given the key of the pipeline in `OPSIFIER_API_KEY`:

```sh
opsifier pipeline --repository acme/shop
opsifier builds start shop/site --commit 0123456789abcdef0123456789abcdef01234567 --request-key ticket-12/build
opsifier deploy shop/web --check --image site --build 12 --dry-run
opsifier deploy shop/web --check --image site --build 12 --request-key ticket-12/deploy
opsifier rollback shop/web --with-databases --confirm web --request-key ticket-12/back --wait
```

Each one waits for the end, prints what came of it as JSON, and ends with exit code 0 when it is good. The third one only tries, and ends with 0 whatever it finds: read `wouldRun`. When the answer of one never came, run it again as it is: its key finds what the first one started.

## When the answer is no

| Code                   | Status | Why                                                                                                                                                        |
| ---------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `production`           | 403    | The service is in production, or something of its project is and the call is about the project as a whole, such as one of its images                       |
| `environment_not_set`  | 403    | Nobody has said what it is for                                                                                                                             |
| `server_in_production` | 403    | The server it runs on is in production                                                                                                                     |
| `production_address`   | 403    | It answers where the project does in production, or a service deployed with it does                                                                        |
| `tied_to_production`   | 403    | It is deployed together with a service in production, such as its database, or with one that nobody declared in a project that has something in production |
| `not_its_own`          | 403    | It goes to take back a version that it didn't put in place itself                                                                                          |
| `automation_off`       | 409    | The panel or the project doesn't let pipelines act, or the panel stopped them there                                                                        |
| `quiet_hours`          | 409    | It is one of the hours at which nothing is put in place                                                                                                    |
| `deployment_under_way` | 409    | Another version is being put in place in the project                                                                                                       |
| `project_moving`       | 409    | The project is on its way to another server                                                                                                                |
| `node_outdated`        | 409    | That server runs another version of Opsifier than the panel                                                                                                |
| `node_unreachable`     | 503    | That server can't be reached now. `refusals` says `server_unreachable` for both                                                                            |

A deployment is looked at twice: when it is asked for, and when its turn comes. A service declared in production in between, or a switch turned off, stops it before anything changes. An image that only a pipeline waits for is no longer built once it is turned off.

**One version at a time in a project.** What a site shows while another one changes says nothing of either. So a pipeline waits for the deployment that is under way to end, its own as well as somebody else's, on whichever server. The answer names it in `params`: `service`, and `action` once it has one. A service in production doesn't count, and people wait for nobody.

What these rules refuse is in the **Activity**, with the name of the key. The same refusal within the hour is written once. Neither what was only tried nor a call that such a key can't make at all, `403 pipeline_key`, leaves anything there.

## What stops it by itself

The panel stops the pipelines of a project when:

- a version one of them put in place did not hold, and was taken back;
- going back did not go to the end;
- the deployment was cut short, or its server left the panel, so that nobody knows what it is worth;
- somebody, or a pipeline, went to take back a version of a service in staging, whether it could be or not.

A deployment that failed before it changed anything doesn't count. From then on, every pipeline is refused in that project, for all its services. A [notification](PRODUCTION.md#be-told-when-something-goes-wrong) goes out, and the project's settings say what happened and lead to its log. An administrator who has looked turns them on again there.

What a pipeline had begun is followed to its end, though its project or the whole panel is turned off meanwhile. The reason is then there for whoever comes to turn them on again.

## What is in production

Declaring a service in production holds for every program, whether you use a pipeline or not. A program is whatever holds an API key, the address that deploys a service, a push to a repository, or an editor connected to a box. So is the command line: the person it is signed in as may be the one who types, and it may as well be a program on their computer.

- **It changes nothing of that service**: its settings, its version, whether it runs, what its visitors reach without a password. It opens no console there. It can still read it, scan its image, or start a backup.
- **In the same project, it changes what is declared in staging, and nothing else.** A service that nobody declared there may well be the database of the one in production. Nor does it change the project as a whole: add a service to it or bring one in from another project, move it, destroy it, edit its shared variables, take it out of the nightly watch, change its images or what leads to them, or delete a volume it kept. It can still copy it, as long as no registry in production has to be opened to the copy for that, and have [a commit built by itself](IMAGES.md#a-commit-by-itself), under a name that nothing in place is set to.
- **It gives no part of its address**, such as `/login`, to another service, and sends none of its names to another server.
- **It leaves alone what a service in production left behind** when somebody deleted it: it deletes none of the volumes that were kept, and gives no other service that name, which would take them up.
- **What it had asked for before** is refused when its turn comes. A date at which the project goes away removes nothing when something there is in production by then, whoever set it: the project stays, without a date any more, and a notification says so. Nor does it delete a volume left behind by something that was.

A key is answered `production`, or `environment_not_set` for what nobody declared, and the command line `browser_required`. **A person** signed in to the panel's pages or its phone app does as before.

A service that goes to another project keeps being in production there. Declared in staging, it has nothing said of it any more: somebody has to say it again beside its new neighbours.

For as long as something is in production on the panel, or pipelines may act on it, four things more take a person, in every project:

- **Giving a service access to the server**: one of its folders, its Docker, or a capability. From inside such a service, all that runs on the server can be changed. A key is answered `person_required`.
- **What is watched for vulnerabilities**, on the whole panel or on a server. A key is answered the same.
- **What would go round all this**: making accounts, inviting people, changing rights and passwords, saying what a server is for, editing a project's profile, changing the configuration of the proxy, going back to an earlier version of the panel, or opening the server's own console.
- **What stops or leads elsewhere all that a server runs**: its domains and certificates, the passwords it asks every visitor for, its watch on attacks, the load past which its surveys wait and it takes no more projects with a date to go, restarting it or its proxy, its public address and the panel's own, which way the visitors of a node take, the private network, where the panel finds a node, or taking one off the panel.

The command line is answered `browser_required` for them, and a key could never do the last two. For an exemption from a server's password, the restart of a proxy and the way visitors take, it can [ask a person](CLI.md#ask-a-person). Taking an account or a key away is always possible.

### What this doesn't hold back

- **A service that already has access to the server** gives it to whoever changes what runs there. Declare it in production too, whichever project it is in, and programs leave it alone.
- **What production relies on in another project**: the registry it pulls from, or an image made there under the name production is set to. Declare that registry in production, and keep an image in the project that runs it.
- **The upkeep of the panel and its servers** stays open to an administrator's command line: updating or restarting the panel, cleaning up Docker, adding a server, and what every project shares, such as where backups are sent, who is notified, and the accounts for DNS and Git hosts. No key can do any of it.
- **What can be read stays readable**: the logs, and through a copy of the project or a backup, its data.
- **A copy of the project holds its passwords and keys**, and nothing is in production in that copy. An administrator's key that isn't narrowed to some projects can make one and read them there. It can also start a service that the copy left stopped because its database is outside the project, and that service then works in production's data. Give no such key to a program you wouldn't trust with production.
- **A key goes by the names of its projects**: it reads another one made later under the same name. Nothing is allowed there until an administrator says so.
- **Going back to a backup of the server** brings back the switches, the declarations and the stops of that day. Look at them again after that.
- **A panel that becomes a node of another one** goes by what the new panel says: declare its services there. A node that leaves its panel keeps what was said of them.
