# Let a program try things in a copy of a project

A sandbox is a copy of a project, data included, made for a program to try something in: an agent that changes the code of a site and looks at what became of it, or a script that tests an update. It has a closed network, a time to go, and nothing is left of it after that. The project it is a copy of is never touched.

The program holds a key of its own, which has the projects it names copied, and works in the copies it asked for. It reaches nothing else of the panel. **Everything starts turned off**, and nothing can be copied that way until an administrator says so.

## What has to be allowed first

By an administrator signed in at a browser. No key can change any of it, an administrator's included, and neither can the command line.

1. **What can be copied.** In **Settings, Sandboxes**, **Add a project**. Choose [one made for this](#a-project-to-copy). Each service of a copy runs in one container, held to a memory and a number of cores: 2048 MB and 2 cores unless you say otherwise. One that has a lower limit in the project keeps it.
2. **The switch**, on the same page, with how many there are at once for everybody together (3, up to 20), how long one lasts when whoever asks doesn't say (4 hours), and the longest that can be asked for (24 hours, up to 72).
3. **The key.** In **Settings, API keys**, **New key**, with the level **Sandboxes**. It names the projects it may have copied, among those of the first step. It lasts 90 days unless you choose another date, a year at most, and it can be deleted at any moment. It works for as long as whoever made it is an administrator.

### A project to copy

**Whatever is in the project is in each of its copies, where the program can read it**: its data, its files, its passwords and its keys. So can the code it puts there. Choose a project made for this, with no data of a client or of a visitor in it, and passwords that open nothing anywhere else.

- **It is all on one server**, the panel's own or [a node](NODES.md), and its copies are made there. The surest is a node that runs nothing else: a sandbox is held to its limits, and still shares the server with the rest.
- **What the program changes is in a volume**, such as the code of the site. An image can't be changed from a sandbox.
- **What it needs is there already**, such as the packages of the site, or comes in what the program sends. A sandbox downloads nothing.
- **The commands it runs are saved in the project**, in the **Scripts** tab of a service: the tests, the updates of a database, what clears a cache. A program runs the ones that are there, and saves none. A schedule is not copied.
- **It runs for real.** A database that is stopped can't be copied, and a service that never ran isn't started in the copies either.

A project can't be chosen when one of its services is a Compose stack or an image registry, has access to the server, is in production, or works in a database or a folder that isn't in the project. The page says which it is. A sandbox can't be copied into another.

## What a program can ask

| To                                                                               | Call, under `/api/v1`                                                                       |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| See what it reaches                                                              | `GET auth/identity`                                                                         |
| See the rules, what it can copy, its sandboxes                                   | `GET sandboxes`                                                                             |
| Have one made                                                                    | `POST sandboxes` with `model`, and `hours` and `requestKey` if it likes                     |
| See how one stands                                                               | `GET sandboxes/{sandbox}`                                                                   |
| See its services and their addresses                                             | `GET projects/{project}`, `GET projects/{project}/services/{service}`                       |
| Send it files                                                                    | `GET …/import`, `POST …/import/files/upload`                                                |
| Run a saved script and read what it printed                                      | `GET …/scripts`, `POST …/script-runs`, `GET …/script-runs/{id}`, `POST …/{id}/cancel`       |
| Restart a service                                                                | `POST …/restart`                                                                            |
| Read the logs of a service                                                       | `GET …/logs/search`                                                                         |
| Open pages in a real browser, with pictures                                      | `GET …/tests`, `POST …/tests/runs`, `GET …/tests/runs/{run}`, and its pictures in `…/files` |
| Read the mail it would have sent, when the project has a [mailbox](HELD-MAIL.md) | `GET …/mailbox/messages`, `GET …/messages/{message}`, `DELETE …/messages`                   |
| Follow what goes on                                                              | `GET actions/{id}`                                                                          |
| Remove one before its time                                                       | `DELETE sandboxes/{sandbox}`                                                                |

Any other call answers `403 sandbox_key`: it deploys nothing, changes no setting, gives no domain and no port, moves no date, and reads no secret. The model, every other project, and the sandboxes of another key are `404`, as if there were none.

## From the copy to its end

1. **Ask for one**: `{ "model": "shop-demo", "hours": 4, "requestKey": "ticket-12" }`. The answer comes as soon as nothing stands in the way, with its `id` and its `project`, such as `shop-demo-sandbox-1`: that is the name every other call takes. Sent again with the same `requestKey`, it makes nothing more, and says what became of the first.
2. **Wait for its `state`** to be `ready`: its data is in, and its services run. They are made one after the other, so one may wait for its turn. `failed` comes with its `error`, and what was made of it is removed at once.
3. **Send the change**: an archive, zip, tar, 7z or rar, unpacked into a volume, in a `folder` of it if you name one. It adds files and writes over those that have the same name. The rest stays.
4. **Run the scripts, read the logs, open the pages.** A run says how it ended (`status`, `exitCode`) and the last 64 KB it printed. The address of a site is `primaryUrl` of its service: a page check opens it by itself, and gets past the password. As many times as it takes.
5. **Remove it** as soon as it is of no more use, so that the next one can be made. Left alone, it goes at its time.

What comes out of it is what the program read there: no call gives a file back. Keep the change where it was made, and send it on from there.

### From a terminal

The same steps with [the command line](CLI.md#work-in-a-copy-made-for-a-program), given the key in `OPSIFIER_API_KEY`:

```sh
opsifier sandbox start shop-demo --hours 4 --request-key ticket-12 --wait
opsifier import files shop-demo-sandbox-1/web change.tar.gz --volume code --confirm code --wait
opsifier restart shop-demo-sandbox-1/web --wait
opsifier run shop-demo-sandbox-1/web unit-tests
opsifier tests pages shop-demo-sandbox-1/web --path /,/contact
opsifier logs shop-demo-sandbox-1/web -n 100
opsifier sandbox end shop-demo-sandbox-1 --yes --wait
```

Each one prints JSON for a program, and ends with exit code 0 when it is good.

## What a closed network lets through

What runs in a sandbox reaches the other services of the same sandbox, by the same names as in the project, and nothing else. It has no way to the Internet, so it sends no mail and calls no outside service, nor to the server it is on, nor to the network that server is in. No port of it is open. Nor can anything there make network packets of its own, so `ping` may say that it isn't permitted. Its sites still answer visitors, through the proxy, on an address of their own.

A project of yours can have a closed network too, with **Closed network** when you create or copy one. It takes no port, no private network and no move of one service alone to another server: `409 network_closed`. It can't be opened afterwards, but a copy of it can be made without. The copy of a project with a closed network has one, unless you say otherwise.

## When one goes

- **At its time**, or as soon as somebody or its program removes it. From then on the program no longer reaches it, and what it was running there is stopped.
- **When it could not be made.** What was there already is removed.
- **When the disk of its server is about to be full**, at 95%. What a program tries is the first thing to go.

All of it goes: its services, its volumes, its networks, its files, what its services printed, and the results of its page checks. Its record stays in the list for a day, with what became of it, and what was done to it stays in the **Activity**. The panel takes no backup of what an archive writes over there, which would be left behind. One that a person makes of it is kept.

What a program runs is stopped as well when the panel of that server is updated: it reads `failed`, and can be run again.

Once the switch is off, no other is made, and those there are stay until their time. So it is when a project may no longer be copied, and when a key is deleted. An administrator removes any of them on the same page.

**To keep one**, clear its date in the settings of the project. It is then a project like any other, with its network still closed, and the program that asked for it no longer reaches it.

## When the answer is no

| Code                                          | Status | Why                                                                                                                                 |
| --------------------------------------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| `sandboxes_off`                               | 409    | Nobody turned them on, or somebody turned them off                                                                                  |
| `sandbox_limit`                               | 409    | There are as many as the panel holds at once. `params.wait` says when the next one goes at the latest, and `Retry-After` in seconds |
| `sandbox_model_unknown`                       | 404    | The project is not one that may be copied, or not by this key                                                                       |
| `sandbox_model_unfit`                         | 409    | The project can't be copied as it is now. `params.problem` says why, and `params.service` which service                             |
| `database_not_running`                        | 409    | A database of the project should run and does not                                                                                   |
| `capacity_exceeded`, `node_capacity_exceeded` | 409    | The server is past its [limits](PRODUCTION.md): ask again later. They hold for sandboxes on a node that was never told to           |
| `key_reused`                                  | 409    | The `requestKey` was for a sandbox of another project                                                                               |
| `sandbox_not_found`                           | 404    | There is no such sandbox any more, or it is not this key's                                                                          |
| `sandbox_key`                                 | 403    | A call that such a key can't make                                                                                                   |
| `node_unreachable`                            | 503    | The server of the project can't be reached now                                                                                      |

## What this doesn't hold back

- **What is copied can be read.** The code in a sandbox has the passwords and the data of the project in hand, as the site itself has. It can't send them out, and the program that put it there can read what it prints.
- **The sites of a sandbox ask visitors for a password**: [the server's](DOMAINS.md#protected-servers), or one of their own where the server has none. What is asked of the panel, such as opening pages, gets past both.
- **The sites of that server can be asked for**, through the proxy, as any visitor would. What asks for a password there asks for it from a sandbox too.
- **A sandbox shares the server's kernel**, as every container does. For code you wouldn't run beside your sites, keep a node for sandboxes.
- **Nothing limits the disk that one of them fills**, but its end when that disk is about to be full.
- **A service that the panel builds from its source is built again for each copy**, on the server, where a build can download. It is the model's own source, which a program can't change. Give the project a finished image and copies are ready sooner.
- **Pages show without what they fetch elsewhere**, such as fonts or scripts of another site: the browser that opens them is on the closed network too.
- **Members of the project see its copies**, and can do there what they can in it.
