# Read the mail of a project instead of sending it

A copy of a site writes to real people: the form you try on it sends its message to the same inbox as the original, and an import can write to every customer. With a **mailbox** in the project, what its services send stays there. You read it in the panel, follow its links, and nobody else hears of it.

In the panel, tick **Hold the mail of this copy** when you duplicate a project. With the [command line](CLI.md#hold-the-mail-of-a-project):

```sh
opsifier duplicate shop shop-try --hold-mail --expires 3d --delete-volumes --wait
opsifier mail shop-try --text
```

The mailbox is made and running before anything else of the copy starts, so the copy sends nothing out from its first second. Nothing changes in the services, their variables or the project you copied. In a project that runs already, [some services are to be restarted](#in-a-project-that-runs-already) first.

## How mail gets there

A mailbox answers, **on the network of its project alone**, to the names of the mail servers that the project uses. A service that is told `SMTP_HOST=smtp.example.com` asks for that name, and is given the mailbox. Other projects, and the original, go on reaching the real one.

The names are those that the variables of the project's services hold when the mailbox is made, and the page of the mailbox says which variable of which service names each. It also says which ones it doesn't answer for: **what is sent there leaves for real**. Add one in the **Mail servers** tab, which starts the mailbox again with it, or:

```sh
opsifier mail hold shop-try --wait
opsifier mail hold shop-try --host smtp.example.com --wait
```

The first adds what the variables name by now. The second adds one that is written somewhere else, such as in the database of a CMS or in a file of the image, where the panel doesn't look.

A project that runs without a mail server can be given one the same way. Tell its services to send their mail to `mail`, port 587, with no encryption. A user name and a password are taken, whatever they are, and kept nowhere.

It listens on ports 25, 587, 2525 and 1025, and **takes 50 connections at once on each**. One more is closed before a word is said, and the service that opened it gets an error, such as "Unexpected socket close", for a message that is neither sent nor held. That only concerns an import or a newsletter that opens a connection for every message, all together: have it send fewer at a time, or keep a few connections open and send its messages through them, which most mail libraries call a pool. The number of messages is not limited that way. The limit keeps the mailbox small, since each connection can hold a message of 25 MB in memory.

## In a project that runs already

**A service that runs since before the mailbox answered may go on sending for real.** It can have a connection to the real server open, or have kept its address: many programs ask for a name once, when they start. Only a restart makes it ask again. So Opsifier compares when each service really started with when the mailbox began to answer for each name, and says that mail is held only when the service started after. When it can't tell, it says that it is not.

The page of the mailbox names those services, and so does `opsifier mail`. Nothing restarts them by itself. One button does it for all of them, **Restart them**, and so does:

```sh
opsifier mail hold shop --restart --wait
```

That makes the mailbox if there is none, adds the names it lacks, waits until it answers, then restarts what ran before. Each service runs the version it ran: nothing is built nor fetched.

The same goes for a name added later, for the services that send there. When you give one by hand, nobody can say who uses it, so every app, box and stack of the project that runs since before is named. Deploying the mailbox again changes nothing for the names it has. After it was stopped, they are all to be restarted: its names led to the real servers meanwhile.

## What still leaves

- **Mail sent over the web**, through the API of a provider, with an address that begins with `https://`. Nothing can answer in its place. Take the key out of the copy's variables, or give the copy [a closed network](SANDBOXES.md#what-a-closed-network-lets-through), which lets nothing out at all.
- **Mail for a server that no variable names**, until you add its name.
- **Mail for a server given by its address in numbers**, such as `SMTP_HOST=203.0.113.7` or `smtp://[2001:db8::25]`. A mailbox takes the place of a name, and nothing asks for one here. The page of the mailbox, `opsifier mail` and the log of the copy say which variable of which service does so: write `mail` in its place, port 587, in the copy.
- **What a service sends that runs since before the mailbox answered**, until [that service is restarted](#in-a-project-that-runs-already).
- **What is sent while the mailbox doesn't run.** Its names then lead to the real servers again: when somebody stops it, and for a moment while the server itself starts. A new version of it takes mail before the one it replaces goes, so deploying it again lets nothing through. Once it runs again after a stop, the services are to be restarted.
- **Mail that another service of the project sends on.** When a service hands its mail to a relay of its own project, the copy has that relay as well. The log of the copy says so. The mailbox holds what the relay sends to a server it answers for.
- **Mail given to a program of the image.** PHP's `mail()` calls `sendmail`, which sends it as that image is set to. In an image made from Alpine, this setting of PHP gives it to the mailbox: `sendmail_path = "/usr/sbin/sendmail -t -i -S mail:25"`.

A service that insists on encryption gets an error instead: on port 465, or when it is told to refuse a server without TLS. Its mail doesn't leave, and doesn't come to the mailbox either. Have it use port 587 without encryption in the copy.

For a copy that must write to nobody whatever happens, ask for a closed network as well (`--closed-network`): the mailbox works there the same, and what it would miss has nowhere to go.

## Read it

The **Mail** tab lists what came, the latest first, and finds a message by who it is for, who it comes from or its subject. One message shows its text or its page, who else it was for, blind copies included, where its links lead and what is attached to it. Its page is shown with no script, and the pictures it takes from other sites are not fetched: many of them tell the sender that it was opened.

Reading the mail takes an operator of the project, since a message can hold a link that opens an account. Somebody who may only look at the project doesn't see it.

An [API key that only reads](CLI.md#connect-it-to-a-panel) doesn't either, whoever it belongs to: such keys are handed to programs that watch. It is refused the list, a message, its source and what is attached to it, and a search too, since what it finds would tell. It is told how many messages there are, when each came and how large it is: `opsifier mail shop-try --text`, or `GET /api/v1/projects/{project}/services/{service}/mailbox/arrivals`. To read them, give the program a key of the write level, narrowed to the project of the copy.

From a script, `mail wait` ends with the first message that matches, and with exit code 1 when none comes:

```sh
opsifier mail wait shop-try --to tester@example.com --subject "Confirm" --timeout 60
opsifier mail show shop-try --text
opsifier mail show shop-try --output message.eml
```

It looks a minute back as well, so it can be started after what sends the message.

## What it keeps

The latest 500 messages, and 200 MB of them at most: the oldest leave first. One message can be 25 MB, and a larger one is refused as a mail server would. They are on a volume of the mailbox, which goes with it or stays as for [any other service](README.md), and **Empty** deletes them all. Backups leave them out.

When a project that has a mailbox is copied, the copy has one too, without the messages.

## On several servers

A name is only answered to on the network of its own server. When a copy is spread over several, it gets one mailbox on each, such as `mail` and `mail-2`, and each holds what the services beside it send. For a project that is there already, a mailbox goes by itself on the server that runs it. When its services are on several, make one on each with `--node`:

```sh
opsifier mail hold shop/mail-2 --node edge --wait
```

`opsifier mail` and `opsifier mail hold` name the services that run on a server without one, since what they send leaves for real. A project on several servers, none of them the panel's own, gets no mailbox until you say where the first one goes.
