# Run a server in production

What to set up before a server carries sites that matter, what Opsifier does by itself when something breaks, and what it doesn't do.

## Before the first site

1. **Say the server is in production**, under **Settings, Purpose**. Until then every site asks for the server's password and stays out of search engines.
2. **Close what nobody needs.** Visitors come in on ports 80 and 443, and you on the SSH port. Give the panel a domain of its own under **Settings, General, Panel domain**, check that it opens there, then turn **Serve on IP** off. Ports 3000, 2377, 7946 and 4789 can then stay closed. Do it in your host's own firewall, outside the server: ports that Docker publishes go past `ufw` and `firewalld`.
3. **Protect the accounts.** Turn on two-factor sign-in under **Settings, Authentication**, give each person an account, and only the projects they work on.
4. **Back up the whole server somewhere else**, under **Settings, Server, Server backup**, to an S3-compatible destination. Keep the recovery key outside the server. Then [restore it once](BACKUPS.md#restore-a-whole-server) on a spare server: a backup nobody has restored is only a hope.
5. **Back up each database more often** if a day of work is too much to lose, from its **Backups** tab.
6. **Set up a notification channel** and send a test: see below.
7. **Watch your sites from outside** with an uptime service. Opsifier tells you that a container stopped, not that a site answers well, and a server that is down tells nobody.
8. **Give your services a memory limit**, under **Configuration, Resources**. Without one, a single app can take all the memory and bring others down with it.
9. **Turn on the daily Docker cleanup**, under **Settings, General**. Each deployment and each update of the panel leaves an image behind, which can fill a disk within weeks on a server that deploys often. The cleanup keeps the image of every service, the versions kept for going back, and the panel's own earlier version. It removes the other images of the same repositories, those you pulled by hand included. Each server has its own: while it is off on one, the message that a disk fills up says about how much it would give back there, from 1 GB on.
10. **Have Docker's `live-restore` option left off** by whoever looks after the system. Security checklists often ask for it, but with Swarm Docker then doesn't start any more, and every site is down until the option is off again.
11. **Let more programs watch files at once** on a server that runs dozens of containers. Many systems stop at 128 for each user (`sysctl fs.inotify.max_user_instances`), and every container that runs as root counts for the same one, the proxy included. Past that, a program that starts fails with `too many open files`, though the disk and the memory are fine. To raise it for good:

    ```bash
    echo 'fs.inotify.max_user_instances = 1024' | sudo tee /etc/sysctl.d/60-inotify.conf && sudo sysctl -p /etc/sysctl.d/60-inotify.conf
    ```

## Be told when something goes wrong

Under **Settings, Notifications**, a channel sends to e-mail, Slack, Discord, Telegram or a webhook. All of these are on unless you turn them off:

| What                              | When                                                                                                                             |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| A service is down                 | After three minutes, then once more when it runs again                                                                           |
| A service keeps restarting        | When it has stopped three times within fifteen minutes, and still does                                                           |
| The proxy or Docker doesn't work  | After two and three minutes                                                                                                      |
| A server can't be reached         | After five minutes, for [the other servers](NODES.md) of the panel, then once more when it is back                               |
| A model of the Studio is silent   | About ten minutes after it stopped a conversation, when it has answered nobody since, then once more when it answers again       |
| A certificate is close to its end | Two weeks before, when it should have renewed itself, then three days before. A month then a week before, for one you imported   |
| A Git token nears its end         | Two weeks before, three days before, once it has ended, or the day after GitHub revoked it: the panel's, and the Studio's keys   |
| A disk fills up                   | At 90 % and at 95 %, at once. Past 80 %, or the level you choose, at the next daily look, then for 3 points more or after a week |
| A backup failed, or didn't run    | At once, or six hours after its time                                                                                             |
| A backup went well                | With the next message, or within the hour                                                                                        |
| A registry isn't cleaned up       | After three nights when a server didn't answer, or at once when [far more would leave than usual](REGISTRY.md#what-stops-it)     |
| A copy of a registry is late      | After a day, or at once when its disk is almost full or [far more left than usual](REGISTRY.md#what-leaves-the-original)         |
| A deployment ended                | At once                                                                                                                          |
| A new vulnerability was found     | One message for the whole night, with every service that has it                                                                  |
| Delivery pipelines are stopped    | At once, when the panel [stopped them in a project](PIPELINES.md#what-stops-it-by-itself), which waits for somebody to look      |

What happens at the same time makes one message, sent within half a minute, except to a webhook, which gets one request for each event. A service you stopped yourself, or one being deployed, is not told. One that comes and goes is told less and less: the message says when the next one comes. A channel that can't be reached is tried again for a day, then gets what it missed in one message.

## What happens when something breaks

| What happens                      | What Opsifier does                                                                                                                                                                           |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An app crashes                    | Docker starts it again within seconds, as often as it takes                                                                                                                                  |
| An app stops by itself            | The same, without an error too, or when its health check fails. One last deployed before 0.40.0 is started again by the panel, within a few minutes, if it had been running for a day        |
| An app runs out of memory         | The same. Its page says so for a day, with the memory it may use, and so does the log of a deployment it makes fail                                                                          |
| A deployment fails                | The version that ran is put back                                                                                                                                                             |
| A registry can't be reached       | What runs goes on. A deployment asks for its image twice more within half a minute, then fails with nothing replaced                                                                         |
| The server restarts               | The panel, the proxy, apps and databases start again by themselves. The containers of a Compose stack do when its file says `restart: unless-stopped`: the panel points out those that don't |
| The panel stops, or is updated    | Sites go on without it. On a server that isn't in production, a visitor who hasn't given the password yet gets an error meanwhile                                                            |
| An update of the panel goes wrong | The earlier version comes back with its data. You can also go back yourself                                                                                                                  |
| GitHub ends the panel's token     | Private repositories can't be read, so nothing is built or deployed from them until somebody saves another under **Settings, GitHub**. What runs goes on                                     |
| A certificate can't be renewed    | The proxy goes on with the one it has and tries again. It starts a month ahead                                                                                                               |
| The disk is full                  | The panel blocks changes and says so. It keeps some room for itself, so that you can still sign in and free some space                                                                       |
| The server is lost                | [Restore the server backup](BACKUPS.md#restore-a-whole-server) on a new one. What changed since the last backup is lost                                                                      |
| An image registry is lost         | [A copy](REGISTRY.md#when-the-original-is-lost) of it on another server takes its place in a minute or two, once you say so. Its images are in no backup                                     |

## Deploy, and go back if the site got worse

A deployment that starts well can still break a page. **Deploy and check**, in the **More actions** menu of an app and on its **Deployments** tab, proves the new version before leaving it in place:

1. The site's pages are opened in a real browser, on a computer's screen and on a phone's.
2. The databases the app uses are copied, the new version takes over, and the scripts that follow its deployments run.
3. The same pages are opened again. When one of them got worse, the app stops, its databases are made exactly what they were, and the version from before starts again.

A page got worse when it has an error it did not have, when its address now leads somewhere else, such as a sign-in page, when more than half of its text is gone, or when something it asks your site for, such as the prices it fills in, now fails. The rest is shown to you, picture beside picture, and decides nothing.

Before you count on it:

- **Choose the pages**, on the **Tests** tab. Only the home page is looked at until you do, and it says little about a shop or a member's area.
- **A cache can hide what broke.** Pages that a site keeps for a while, in Redis for example, can still look right a minute after its data went wrong. Add an address that comes straight from the app you deploy, such as one of its API, or a script that empties the cache after each deployment. When a version goes back, what a cache holds doesn't go back with the databases, and visitors can go on seeing the version that left. The same script runs again then, and the panel names the pages that still show that version.
- **Some things never go back**: files in volumes, messages already sent, and what people wrote in the databases while it went on. That last part stays in a safety backup until the next checked deployment. For a busy site, pick a quiet moment.
- **What works with the same databases stops while they go back**, then starts again: a worker, for example, or another site of the project. The panel names them before you start, and nothing else can be done with them until it ends. What you deploy on these databases meanwhile waits for that end too. A box, or a service on another server, isn't stopped.
- **On a database server that several apps share**, only the databases this app names in its variables, its command or its files are copied and put back. When it names none, all of them are.
- **Another tag of the same image** can be tried without changing the app's settings: it is saved only when the deployment is kept. When the image comes from a registry of this panel, its versions are listed for you to choose.
- **An app without a domain is judged by the project's other sites**: a front behind an nginx, for example, by the pages that nginx serves. Those that run on the same server are proposed, up to five, and you can choose among them. A box is never proposed, since it shows work in progress. Their pages are chosen on their own **Tests** tab. When it answers nowhere, as a worker does, it is also watched for half a minute, and goes back if it stops.
- **It can take a few minutes**: a version gets up to three to start before it is judged. Visitors are on it meanwhile, and one that never starts goes back only then.
- **Leave the settings of these sites alone until it ends.** An address, a redirect, a password or a maintenance page takes effect as soon as you save it. The panel can't compare their pages any more then: it says so, and leaves the version in place for you to look at. When it looks at other sites of the project, what you deploy there meanwhile waits for its end.
- **It takes one site in the project, on the same server, and a version to go back to**: deploy the app once in the ordinary way first. Databases inside a Compose stack, and Redis, are left as they are.

The before and after pictures of the last five stay under **Deployments**. To find out why a version went back, open the log of its deployment: it keeps the last lines that version printed, which are gone from the app's own logs. The newest can still be undone there, databases included, until something else is deployed, on this app or on the same databases. If the way back can't get to its end, the panel says why, and neither starts nor deploys anything on databases that aren't all back: press **Undo** again to finish. From a terminal, it is [`opsifier deploy --check`](CLI.md#deploy-with-a-check).

## What it doesn't do

- **Block attackers.** It can [show who attacks your sites](ATTACK_WATCH.md), and that is all: a flood of visits is for your host, or a service in front of your server, to stop.
- **Keep a site up when its server is down.** Each service runs on one server. A second one that takes over, or a service spread over several, is still to come.
- **Back up Redis**, or a database that runs inside a Compose stack in a way that is sure to come back. Use a managed Postgres, MySQL, MariaDB or MongoDB for what must not be lost.
- **Promise that nothing changes.** Before 1.0, a version can still change how something works. Its release notes say what, and what to do.

## Updates

Read the release notes, run a server backup, then update from the top bar at a quiet moment. The panel is away for less than a minute, and sites keep running. Each other server of the panel follows by itself, whenever nothing is running on it.

A new version that doesn't stay up for its first thirty seconds is replaced by the one before, with its data. After that, the panel's own **Go back** does the same. If the panel no longer opens at all, go back from the server itself:

```bash
sudo docker run --rm --security-opt label=disable -v /var/run/docker.sock:/var/run/docker.sock -v /var/lib/opsifier:/var/lib/opsifier "$(sudo docker service inspect opsifier --format '{{.Spec.TaskTemplate.ContainerSpec.Image}}')" rollback
```

That command puts the panel's data back to what it was when the update began, so what you changed in the panel since then is lost. **Go back** does so only when the new version changed the panel's database, and says it first. Your sites and their data are not touched either way.
