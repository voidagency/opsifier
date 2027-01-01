# Put new versions online on somebody else's server

A site that runs elsewhere can get its new versions from this panel, which never goes in there. A small program on that server asks the panel once a minute whether there is something to do. The program holds the commands. The panel only answers with the name of a step, and a version.

Before and after, the panel looks at the site as a visitor does. A version that costs the site anything does not stay: the one before comes back by itself.

Set this up only where the owner of the server lets you run a program that changes the site.

## What it takes

- **The site is one of the [sites elsewhere](OUTSIDE-SITES.md)**, with at least one `page` that is as expected. What you expect of the site is what decides whether a version stays, so expect what matters: the pages people use, the addresses that must stay closed.
- **On its server**: `sh`, `curl`, `flock`, `sha256sum` and the `timeout` of GNU coreutils, which any usual Linux has, a cron, and an account that may do what a delivery takes, and no more than that.
- **That server reaches the panel** over its usual address. Nothing has to reach that server, and no port is opened there.

## The four steps

| Step      | What it does                                                                                 | Required |
| --------- | -------------------------------------------------------------------------------------------- | -------- |
| `current` | Says which version runs. The last line it writes is that version, and nothing else           | Yes      |
| `prepare` | What comes before, such as a copy of the database. When it fails, no version is put there    | No       |
| `deliver` | Puts `$VERSION` there. **It ends only once that version is really in place**                 | Yes      |
| `back`    | Puts the version before there again. Without it, `deliver` does it, given the version before | No       |

The commands run with `sh`, in the folder of the program, and stop at the first that fails. They find:

- `$VERSION`, the version to put there;
- `$PREVIOUS`, the one that ran before;
- `$SAVED`, once `prepare` is over, the last line that it wrote, such as the path of the copy it made: letters, digits and `. _ / @ : + -`, 300 of them at most. When `deliver` or `back` uses it, `prepare` is required, and has to end with something of the kind: otherwise no version is put there.

`current` finds none of them, since it has to say what runs, whatever was asked for. A variable that was not given, or doesn't exist, ends the step. A command that fails on the left of a `|` does not: write to a file first, then work on the file.

A step that isn't over in time is told to end, with all that it had started, and what is left of it is killed 15 seconds later: nothing of it is still at work when the version before is put back. Two things escape this, so look for them in your commands:

- **What runs with `sudo`**, which an ordinary account can't end. Give it a limit of its own, shorter than that of the step: `sudo timeout 600 …`.
- **What a step leaves running behind it**, such as a server that it starts by itself. That is not waited for either, and what it writes is not read.

Have `current` ask what really runs, and not read again what `deliver` wrote: that would prove nothing.

A version is anything these steps can put there and name: a tag, a commit, a date, or the state of a setting, such as `on` and `off` for a module that a site can do without.

There is one more step, `logs`, which has no part in this: it prints the access log of the site, for the panel to [say what is in it](OUTSIDE-LOGS.md), in numbers. A program can have it next to the others, or have nothing else.

A file holds the whole of it, exactly as the [API](API.md) takes it. This one is for a site made of containers, whose image has its tag in `.env`:

```json
{
  "steps": {
    "current": "docker inspect --format '{{.Config.Image}}' shop-web-1 | sed 's/.*://'",
    "prepare": "umask 077\nmkdir -p ~/copies\ncopy=\"$HOME/copies/$(date +%Y%m%d-%H%M%S).sql\"\ndocker exec shop-db-1 pg_dump -U shop shop >\"$copy\"\necho \"$copy\"",
    "deliver": "cd /srv/shop\nsed -i \"s/^TAG=.*/TAG=$VERSION/\" .env\ndocker compose pull --quiet\ndocker compose up --detach --wait",
    "back": null
  },
  "versions": "1.*",
  "stepMinutes": 15,
  "settleMinutes": 5
}
```

- `versions` says which ones may be put there, with `*` for anything. The program checks it too, whatever the panel asks.
- `stepMinutes`, from 1 to 60, is how long `prepare`, `deliver` and `back` may take, each. `current` gets one minute.
- `settleMinutes`, from 0 to 30, is how long the site gets to be as it was, once a version is there.

Think of the data. In this example, going back leaves the database as the new version made it. When a version changes the database in a way the one before can't read, write a `back` that restores the copy, and know what it costs: what the site was given since is lost.

## Put the program there

In the panel, the page of the site has a **Versions** section: **Set up its program** leads to the page where the steps are written, the key is made, and what to type on the server of the site is given, one command after the other.

With the [command line](CLI.md#sites-elsewhere), signed in with `opsifier login --web`:

```sh
opsifier outside program save Shop program.json   # writes the program
opsifier outside program key Shop                  # makes its key, shown once
opsifier outside program Shop --text               # its steps, and what to type on the server of the site
opsifier outside version Shop --wait               # asks which version runs, and changes nothing
```

On the server of the site, with the account that is to run the steps, `opsifier outside program` gives what to type. For a site at `www.shop.example`:

1. Make its folder, `~/.opsifier/www.shop.example`, which only that account can open.
2. Put the key file in it, under the name `key`.
3. Fetch the program from the panel, with that key, as `program.new`.
4. **Read it.** All that can ever be done from here is in that file. Then give it its name: `mv program.new program`.
5. Add its line to the cron of that account, with `crontab -e`.

A minute later, the program is `ready`, and `opsifier outside version` says which version runs. That is how it is tried: it changes nothing.

**One program for each server.** A site that runs on two servers needs two entries, each with its own program and key. When two servers ask with the same key, the panel says `two_servers` and puts nothing online: only one of them would have been given the version. A server that was started again, or that the site moved to, is not a second one.

When a step changes, the program is written again and has to be replaced there, the same way: fetched as `program.new`, read, then put in place of the old one in one go. Until then, the panel asks nothing of the old one, and says `other_program`. Changing only the minutes, or the name of the site, replaces nothing. When the panel gets another address, save the program again and replace it too: the old one still asks the old address.

## What happens

1. The panel reads the site. What is as expected now has to be so afterwards. What already isn't is written down, and no version is blamed for it. It stops there when no page is as expected, or when something that a version can change can't be read three times in a row: nothing would tell whether the site got worse.
2. `current` says which version runs.
3. `prepare` runs. When it goes wrong, no version is put there, and the site is read again before the panel says that nothing was changed: a copy that failed halfway may have left it closed.
4. `deliver` puts the version there, and `current` has to say so.
5. The panel reads the site until it is as it was, twice in a row, 20 seconds apart. At first, the version before may still be the one that answers. Then `current` is asked once more: something else that looks after the site may have put back the version it knows.
6. When a step fails, when another version runs than the one asked for, or when the site is not as it was once `settleMinutes` are over, the version before is brought back, and the site read again.

While this goes on, the site can't be read, changed or given another version.

| It ends     | Which means                                                                                             |
| ----------- | ------------------------------------------------------------------------------------------------------- |
| `delivered` | The version is there, and the site is as it was                                                         |
| `undone`    | It did not stay, and the one before is back. What it had cost is listed                                 |
| `stopped`   | No version was put there, the site is as it was, and why                                                |
| `stuck`     | Neither one nor the other. **Go and look at the site**: this one is always told, whatever `notify` says |

A certificate, or a record of the DNS, never decides: a version has no hand in them.

**Changing your mind.** Cancel the Action. That takes somebody signed in, and no key can: it has other commands run. Before `deliver`, no version is put there: a `prepare` that was begun goes to its end, and the site is read again. After it, cancelling brings the version before back. Going back can't be stopped halfway.

**Going back later.** The last version that was put online can still be undone, with what the site was before it to go by: at least one page that was as expected then, and still is expected. When going back uses `$SAVED`, something has to have been saved then too. Otherwise, put the version before online as you would any other. This is also how a way back that failed is tried again, once somebody has put right what was in its way.

**When that server is lost in the middle.** The program writes down what it does before it does it, so nothing is done twice. How a step ended is told as soon as the panel can be reached again. When somebody ends the program but not the step it had begun, nothing else begins there before that step is over. When its server stops in the middle of a step, the program says so as soon as it runs again, and the version before comes back. On a disk that is full, it begins nothing that it can't write down first, and still tells how a step ended and what it said, with the reason in front of it. Without news for two minutes more than the step may take, the panel says `stuck`. The program never decides anything alone, not even to go back.

## Good to know

- **A site that is down can't be given a version this way**: there would be nothing to compare with.
- **When something else runs the site there**, such as another panel or a deployment tool, have the steps go through it. A version put in place behind its back goes away the next time it deploys, since it still knows the one before.
- **A page kept by a cache proves nothing.** When a cache stands in front of the site, have `deliver` clear it, or expect something of an address it doesn't keep.
- **The program comes by once a minute**, so an answer can take that long to begin.
- **What the steps write is kept in the log of the Action**, the last 60,000 bytes of each, or 600,000 in a program that [counts](OUTSIDE-LOGS.md) as well. Have them write no password.
- The 50 last deliveries of a site are kept.

## What each side can do

The panel holds no password of that server, and no way in. Whoever took the panel over could have a version put there that `versions` allows, or one that ran there before, and nothing else: no command ever comes from the panel. A program changed in the panel does nothing until a person has gone and put it there.

The program doesn't take the panel's word for the rest either. It writes down, in the folder `state` next to it, which versions it saw run there and what its `prepare` saved. A version before that it never saw run, or a `$SAVED` that it never wrote, is refused, and nothing is done.

The key only says which program is asking. It opens nothing else in the panel, and making another ends it. In the folder of the program, `key` can be read by its account alone. The steps run in that folder, and what they make there gets the usual rights: write copies elsewhere, or with `umask 077` first, as above.

| To                                                          | Who                                                                                                     |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| See the versions, and how each went                         | An administrator, or an administrator's key                                                             |
| Put a version online, stop it, or bring the one before back | An administrator signed in. A key can [ask a person](CLI.md#ask-a-person) to begin one, with `--reason` |
| Write, read or remove the program, and make its key         | An administrator signed in. No key can, nor ask for it                                                  |

## Put a version online

```sh
opsifier outside deliver Shop 1.4.0 --note "#4021" --wait   # exit code 1 when it doesn't stay
opsifier outside deliveries Shop                             # what was put online, and how each went
opsifier outside back Shop --yes --wait                      # brings the version before back
```

`opsifier outside program remove Shop --yes` removes the program: no more versions are put online from here, and nothing of the log is counted. Take the program and its cron line away from its server as well: from then on, it asks for nothing but a refusal.
