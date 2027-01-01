# Count what the access log of a site elsewhere says

How many errors there were on a given day, which pages were not found, what a robot was answered: the access log of a site says it, and for a site that runs elsewhere, that log is on somebody else's server. A small program there reads it when you ask, and sends back numbers. Nobody signs in to that server for it, and no line of the log leaves it.

It is the program that can also [put new versions online](OUTSIDE-DELIVERIES.md) there, with a step of its own. One that only counts has nothing else in it, and can change nothing over there.

## What it takes

- **The site is one of the [sites elsewhere](OUTSIDE-SITES.md)**, and its owner lets you read its log.
- **On its server**: what [any such program needs](OUTSIDE-DELIVERIES.md#what-it-takes), and `awk`, which any usual Linux has. The account it runs with has to be able to read the log, and needs no other right.
- **A log as Apache and Nginx write it** unless told otherwise, in their `common` or `combined` format: a time between brackets, the request between quotes, then the code of the answer. What comes before or after is left alone. A log written in JSON can't be read.

## The step that prints the log

The program has one step for this, `logs`: its commands print the log, and the program counts what they print.

| The site runs     | `logs`                                                    |
| ----------------- | --------------------------------------------------------- |
| With Nginx        | `zcat -f /var/log/nginx/shop.access.log*`                 |
| On shared hosting | `zcat -f ~/logs/www.shop.example*`                        |
| In a container    | `docker logs --since "$FROM" --until "$UNTIL" shop-web-1` |

`zcat -f` reads the files of the days before, which are usually compressed, as well as the one of today. On Alpine Linux, install the `gzip` package first: the `zcat` it comes with refuses a file that isn't compressed. `$FROM` and `$UNTIL` are the time that is asked about, such as `2026-12-31T00:00:00Z`. The commands may print more than that: what is outside of it isn't counted. Use them where it saves reading a month for one day.

They run with `sh`, in the folder of the program, and stop at the first that fails. They have as long as the `stepMinutes` of the program, 15 minutes unless you choose another.

When several sites write in the same log, print the lines of this one only. A command that fails on the left of a `|` ends nothing by itself, and would leave you with numbers that are too small: have it end the step.

```sh
{ zcat -f /var/log/apache2/other_vhosts_access.log* || kill $$; } | grep '^www\.shop\.example:'
```

**What they say of their errors goes nowhere**, since it can name a visitor: you only get their exit code. So run them by hand first, on that server, with the account that is to do it.

A program that only counts is short, in a file as the [API](API.md) takes it:

```json
{
  "steps": {
    "logs": "zcat -f /var/log/nginx/shop.access.log*"
  }
}
```

One that puts versions online has `logs` next to its other steps. Either way, a person [puts the program there](OUTSIDE-DELIVERIES.md#put-the-program-there), or replaces the one that is there, as when any of its steps changes.

## Count some days

In the panel, the page of the site has an **Access log** section, with **Count some days**. With the [command line](CLI.md#sites-elsewhere), and an administrator's key or session:

```sh
opsifier outside count Shop --day 2026-12-31 --wait                       # that day, in UTC
opsifier outside count Shop --from 2026-12-25 --until 2026-12-31 --tz Europe/Paris --wait
opsifier outside count Shop --day 2026-12-31 --path "/contact,/shop/*" --wait  # these addresses as well, one by one
opsifier outside count Shop --day 2026-12-31 --agent Googlebot --wait     # only what calls itself so
opsifier outside counts Shop                                              # what was counted lately
opsifier outside counts Shop --csv                                        # the last numbers, for a spreadsheet
```

```text
Shop, 31 December 2026 (UTC)
18,402 answers: 200 (17,911), 301 (204), 404 (275), 503 (12).

ADDRESS   200    404
/contact  311    0
/shop/*   9,820  41

NOT FOUND         TIMES
/old-catalogue    139
/images/logo.gif  52
(others)          84
```

What comes back is:

- **the answers of the whole site**, by code, for each day;
- **those of each address you named**, 50 at most. One that ends with `/*` stands for all that is under it;
- **the addresses that were not found**, the 30 most asked for, and how many times all the others weren't. When there are more than 20,000, as after a robot that tries all it can, those asked for only once are no longer told apart.

A day begins at midnight in the time zone you give, whatever the one of that server: the log says its own on each line. `--from` and `--until` also take a moment, such as `2026-12-31T08:00:00Z`. `--except 2026-12-31T08:00:00Z/2026-12-31T08:10:00Z` leaves a moment out, such as the minutes that a new version took to be there.

A count goes over 31 days at most. The last 20 of a site are kept.

## When a number is less than it looks

A small number is easily taken for good news. Next to the numbers, the panel says:

- that the log only begins after the time you asked about, or ends before it does: servers often keep no more than a few weeks;
- that a day in the middle has no line at all;
- that most of the lines are not those of an access log it can read.

With `--csv`, the command says it on its error output, since the table holds nothing but numbers.

It gives no number at all, and says why, when the commands fail or are not over in time, when they print nothing or no line of an access log, and when what came back is not whole.

Two things it can't know. What a cache or a CDN in front of the site answered by itself is not in that log. And a program gives the name it likes: anybody can call themself `Googlebot`.

## What leaves that server

Numbers, and the addresses that were not found, for somebody to put them right. Before one leaves:

- what follows its `?` is taken off, even when that `?` was sent as `%3F`;
- a `*` stands in for the value that follows a `=`, for a part with an `@`, and for anything but plain characters;
- a `*` stands in for what looks like a key, such as the one in a link that opens an account: a UUID, 24 letters and digits or more in a row, or 20 characters or more in which small letters, capitals and digits follow each other in no order.

A shorter code can't be told from a word, and a page is named as it is called: `/team/jane-doe` stays as it is.

No address of a visitor, no name of a program and no line of the log is sent, nor written down over there. All of this is in the program, for you to read before you put it there.

## Good to know

- The program comes by once a minute, so a count can take that long to begin.
- While it counts, no version of the site can be put online, and nobody can change the site or the program. The site goes on being read from outside.
- There is no schedule for this. A program with an administrator's key can ask each morning for the day before.
- `opsifier cancel <id>` gives a count up. The command that reads the log is then left to end over there, and whatever is asked of the program next waits for that.

## Who can do what

| To                                       | Who                                                    |
| ---------------------------------------- | ------------------------------------------------------ |
| Count, and read what was counted         | An administrator, or an administrator's key            |
| Write, read or remove the program itself | An administrator signed in. No key can, nor ask for it |
