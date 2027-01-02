# Run the same checks on several projects

A series takes one recipe through a list of projects, one after the other, and answers with one table: a row for each project, a column for each check. It is for what has to be looked at in ten sites as in one, such as a form whose fields have no label, a module to update, or a page that is slow.

By default, each project is **copied first**, data included, and all of it happens in the copy. The copy has [a network that leads nowhere](SANDBOXES.md#what-a-closed-network-lets-through), so nothing there sends mail or calls an outside service, and nothing is left of it once its turn is over. The project itself is never touched. When the recipe has a change to make, the checks run twice, before it and after it, and the table says what the change mends and what it breaks.

Series are for administrators, from **Settings, Series of checks**, from [the command line](CLI.md#run-the-same-checks-on-several-projects) or with [an API key](API.md) that isn't narrowed to some projects. Nothing runs until somebody asks for it.

## A first one

A recipe is a text, in YAML or JSON. This one is in a file named `recipe.yml`:

```yaml
name: Labels of the contact form
ticket: "71234"
projects:
  - shop
  - blog
  - project: garden
    values: { site: front }
values:
  site: web
  version: 2.4.1
checks:
  - name: Form
    in: "{{site}}"
    script: |
      page=$(curl -fsS http://localhost/contact) || { echo "not ok - the page answers"; exit 0; }
      echo "ok - the page answers"
      for field in name email; do
        case $page in
          *"for=\"$field\""*) echo "ok - $field has a label" ;;
          *) echo "not ok - $field has a label" ;;
        esac
      done
  - name: Pages
    in: "{{site}}"
    pages: [/, /contact]
change:
  - in: "{{site}}"
    image: registry.example.com/{{project}}:{{version}}
```

```sh
opsifier series run recipe.yml --wait --text
```

```
PROJECT  RESULT  Form       Pages
shop     passes  1/3 → 3/3  2/2 → 2/2
blog     passes  3/3 → 3/3  2/2 → 2/2
garden   fails   1/3 → 2/3  2/2 → 2/2

3 projects: 1 fails, 2 pass.

What does not hold:
  garden · Form · email has a label · still fails
```

`1/3 → 3/3` is how many of its points held before the change, and after it. A result is that of the last round.

On the page, **New series** begins with a recipe to write over. Either way, what can't be followed is said before anything begins, with its line.

## What a recipe holds

| Field        | What it is                                                                                            |
| ------------ | ----------------------------------------------------------------------------------------------------- |
| `name`       | What the series is called                                                                             |
| `ticket`     | What it is about, such as the number of a ticket or its address. Optional                             |
| `projects`   | The projects, 50 at most: a name, or a `project` with `values` of its own                             |
| `values`     | What holds for every project, unless it gives its own                                                 |
| `prepare`    | What gets a copy ready, step by step. Without any, what runs in the project is started in the copy    |
| `checks`     | What is looked at, 20 checks at most, each with a `name` and the service it is about, `in`            |
| `change`     | What is done between the two rounds of checks. Without any, there is one round                        |
| `keepFailed` | `true` keeps the copy of a project that didn't pass for a day, to look at it. It still goes by itself |
| `on`         | `services` checks [the services as they are](#on-the-services-themselves), with no copy               |

**A step**, in `prepare` and in `change`, does one thing:

- `start: [db, web]` starts services, one after the other. Once a recipe has a `prepare`, nothing starts in the copy but what it says: that is how to put a file in place before a site begins, or to leave out a service that [can't be tried on a copy](#what-cant-be-tried-on-a-copy).
- `script`, with `in`, runs a script in a service. It has 10 minutes, or as many `minutes` as you say, up to 120. One that ends with an error leaves nothing to check, and the project is told as such.
- `image`, with `in`, gives the service another image. One that runs is deployed with it. An image is downloaded by the server, so the closed network doesn't stand in the way.
- `file`, with `in` and `content`, puts a file in the service at that path. One that runs is deployed with it.

**A check** looks at one service, in one of these ways:

- `script` runs a script written in the recipe.
- `run` runs one that is saved in the service, in its **Scripts** tab, by its name.
- `pages` opens pages in a real browser, as a computer and a phone show them, and says what is wrong with each, as [the Tests tab](CLI.md#tests-of-a-site) does.
- `firstVisit`, `signIn` and `contentPolicy` are [the checks that are ready to use](SITE-CHECKS.md). `firstVisit` and `contentPolicy` take `pages`, and `signIn` a `path` to sign in at and a `page` that only opens then, with the `user` and the `password` of an account that the recipe makes in the copy. Each has the options of its command besides, such as `allow` or `policy`.

**A value** is written `{{site}}` in the name of a service, an image, a path, a page, or the content of a file. A script finds it as a variable instead, `"$site"`: whatever it holds, none of it is run. The panel gives two by itself, `project`, and `copy`, the name of the project the checks run in. A value that some project lacks, and a service that it doesn't have, are said before anything is copied, all at once and with the line of the file.

## What a script says

A script says what it found, a line for each point, in the [Test Anything Protocol](https://testanything.org/):

```
ok - the page answers
not ok - email has a label
ok - the cart is empty # SKIP this site sells nothing
```

Anything else it prints is left aside, and is in the log of the run. A script that says no such line is a point by itself: it holds when the script ends without an error. `1..5` announces five points, and the ones that never come count as not checked. So does whatever a script that ran out of time didn't get to. `1..0 # SKIP this site sells nothing` says at once that none of it applies.

The line of a point can be further in than the others, as in a group of tests. In `# SKIP`, a space stands on each side of the sign: in `#skip-content`, it is only a part of a page.

**Give a point the same name each time**, with no figure in it that changes, such as a duration. That is how the table tells what a change did to it, and one that was said before the change and isn't after it counts as not checked. A check describes 100 points at most, those that don't hold first, and counts the others.

| Outcome           | What it means                                                                               |
| ----------------- | ------------------------------------------------------------------------------------------- |
| **Passes**        | All that applies holds                                                                      |
| **Fails**         | Something doesn't                                                                           |
| **Not concerned** | Nothing of it applies to this project                                                       |
| **Not checked**   | Something kept it from being looked at, and the reason is there: it is never taken for good |

A series passes when at least one project does, no project fails and none could not be checked. When nothing of it applies to any of them, it says so, and doesn't pass.

## What can't be tried on a copy

What is tried on a copy has to stay in it, and what the copy answers has to be true of the project. So before a project is copied, the panel looks at the services that would be started there. It leaves the project aside, says why, and goes on with the next one when one of these services:

- works in a folder of the server, which its copy would share, or has access to the server itself;
- is given the address of a database that is not in the project, by one of its variables, its files or its scheduled scripts;
- would start empty in the copy: the volumes of a Compose stack are not copied, nor are the images of a registry;
- is on another server than the rest, which it reaches over [the project's private network](NODES.md#6-let-services-reach-each-other-across-servers): a closed copy has none.

A service that doesn't run is in nobody's way. For one that does, name what to start under `prepare`, and leave it out: it stays stopped in the copy. A Compose stack that is named there starts, and the next step can fill it. What can only be looked at with all that it works with is for [a series on the services themselves](#on-the-services-themselves).

## What becomes of the copies

They are made one after the other, on the server that each service of the project runs on, and each is gone before the next one is made. So a series takes the room of one copy: the size of the largest project. What a copy has is what [`opsifier duplicate`](CLI.md#projects-that-dont-stay) says.

A service that was just started, or that a change has just deployed, has 45 seconds at most to answer on the port of its domain before anything is looked at. Then its pages have as long to show. A script that needs more than that, such as one that waits for a cache, waits for it itself.

A server that is past [its limits](CLI.md#projects-that-dont-stay) of memory or processor, 80% unless changed, takes no copy: the series waits for it, up to half an hour. A disk past its limit doesn't empty by itself, so the project is left for later at once. Both hold where the limits are turned off for other projects too.

Nobody hears of what happens in a copy: it sends no alert and no notification. Its removal does, if something keeps it from going.

A copy is yours as soon as you give it another date to go, or none: the series leaves it there, and says its name.

## Stopping one, and going on

Stopping a series keeps what it found, and the copy it was at goes within the minute. **Resume** then takes the projects that were not reached and those that could not be checked, and leaves the others as they are. One that is gone by then, or that lacks something the recipe names, says so, and the others get their turn. To look at all of them again, run the recipe once more: **Run it again** brings it back, to be changed or not.

The panel can't be updated while a series runs: stop it, update, and resume it. One that a restart of the panel cut short is resumed the same way.

One series runs at a time, and the next ones wait for it. The panel keeps the last 50. A series goes on after whoever asked for it has signed out, with their rights and no others: it stops when their account or their key is gone, or when they are no administrator any more.

## On the services themselves

`on: services` looks at the projects as they are, with no copy, for what only reads: whether a site answers, or what its pages say. Nothing can be changed that way, so a recipe has no `prepare`, no `change` and no script of its own. It opens `pages`, makes a `firstVisit`, looks at a `contentPolicy`, and runs scripts that somebody had saved in the services beforehand:

```yaml
name: After the weekend
on: services
projects: [shop, blog, garden]
checks:
  - name: Pages
    in: web
    pages: [/, /contact]
  - name: Health
    in: web
    run: health
```

What a saved script does there, it does for real.

## Keeping the answer

`opsifier series "After the weekend" --markdown` prints the table and what doesn't hold, ready for a ticket or a message, and `--csv` a line for each point, for a spreadsheet. The page has a button for each. The panel writes to nobody.

**Write no password in a recipe.** It is kept with what was found, for every administrator to read. A script reads those of its service in its variables, as the service does. Should it print one, the answer has `[redacted]` in its place, as the log of the run has.
