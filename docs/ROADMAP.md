# Roadmap

What is likely to come to Opsifier, in which order, and what was looked at and left out, with the reasons. Nothing here has a date, and any line can move or go. What exists is in the [guides](README.md) and in the [release notes](releases).

## Next

**The same care for every server.** A few functions only know the services on the panel's own server: see [what several servers don't do yet](NODES.md#what-it-doesnt-do-yet). First come copying a project spread over several servers, the nightly security watch, and the alerts about a script that missed its time or a vulnerability found on a node.

**A panel that somebody watches.** The panel says when another server stops answering, but nobody says it of the panel. Each node can: it notices that the panel has been silent for a few minutes, and sends the alert itself.

**Caches that take less.** A new Redis gets a memory limit and a rule for what it forgets first, and its page shows how often it is of use.

**Alerts on what is measured.** Memory or CPU above a level for some minutes, for a server or for one service.

## Later

**An answer to an alert.** An alert starts one of a few built-in actions, such as starting a service again, going back to the earlier version or cleaning up Docker, or one of the service's saved scripts. Automation hides causes and can run in circles, so its limits come with it: off until an administrator turns it on, a trial mode that only says what it would do, a number of runs an hour, a stop after two failures, and a record of the state before and after. No AI model decides anything.

**Files fetched from another server.** From a server Opsifier doesn't manage to a volume, over SSH, sending only what changed. One way only. It says what it would change before it does, deletes nothing unless asked, stops when it would delete too much, and leaves out the folders you name, such as private files.

**Shorter moves for large sites.** Files are copied while the site still runs, then once more for what changed since, so that it only stops for the second pass.

**More templates with an API.** S3-compatible storage, speech to text, text to speech, and reading scanned documents. One at a time, each tried for real first, and private to its project.

## Looked at, and left out

**One Redis or Memcached for several projects.** A cache helps because it is next to its app: on another site, each call takes milliseconds instead of a fraction of one, and a page makes dozens. A project that fills a shared cache pushes out what the others keep there. And a cache weighs little: about 20 MB for each of those we measured.

**One database server for several production projects.** It does save memory. But one runaway query, one failure or one upgrade then touches every project, and one wrong grant opens the data of another. Lighter settings for each server come first. To keep databases on a server of their own, [move them there](NODES.md#7-move-to-another-server) one by one: each app goes on calling its database by the same name, and the two servers should be on the same site.

**A platform for functions.** These run thousands of small tasks as requests come in. Looking after servers takes a few runs a day, which saved scripts already do: what they lack is to be started by an alert.

**A complete monitoring suite inside the panel.** Prometheus, Grafana and Uptime Kuma are in the templates for whoever needs them. The panel sticks to what tells you that something needs you.

**A gateway to AI models.** Keys, quotas and queues for models are a product of their own. A model runs as an app like any other, and the apps of its project call it.

**Files kept the same in two places, all the time.** A deletion on one side would be one on the other within seconds. That is not a backup, and it gets in the way of one.
