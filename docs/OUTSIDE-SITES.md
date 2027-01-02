# Keep an eye on a site that runs elsewhere

A site that runs on somebody else's server can still be looked at, as any visitor could. You say what to expect of it: pages that answer, addresses that don't, redirects, headers, https, a certificate, DNS records. The panel reads it when you ask or on a schedule, says of each thing whether it holds, and tells you when that changes. Nothing is ever changed over there.

It is for what you answer for without running it: a site you handed over, one a provider hosts, or a fix you asked somebody to make and want to see hold. Add a site only if its owner lets you.

Its [new versions can be put online from here](OUTSIDE-DELIVERIES.md) as well, and [what its access log says](OUTSIDE-LOGS.md) counted, by a program that a person puts on its server. That is a choice of its own: a site that is only looked at stays so.

When somebody else installs them, the panel keeps [the versions you handed over](OUTSIDE-HANDOVERS.md), writes the document to give them, and says whether each one is online.

## What can be expected

Each expectation has an answer of its own:

- `held`: it is as expected.
- `broken`: it isn't.
- `unmeasured`: nobody can tell, because the site is down, turns the panel away or shows a certificate browsers refuse. A site that doesn't answer never counts as put right.

A site as a whole is `broken` when one thing is, `unmeasured` when none is broken and one could not be measured, and `held` when all hold.

| `kind`        | What holds                                                                                                | Fields                                      |
| ------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| `page`        | The address answers with this status, says every text of `contains` and none of `lacks`                   | `path`, `status` (200), `contains`, `lacks` |
| `closed`      | The address gives a visitor nothing: it is refused, asks to sign in or isn't found                        | `path`                                      |
| `redirect`    | The address sends visitors to `to`, a path of the site or a whole `https` address                         | `path`, `to`                                |
| `header`      | A header of the answer, whatever its status, follows a rule                                               | `path`, `name`, `rule`, `value`, `plain`    |
| `https_only`  | Whoever comes over plain http is sent to https, is refused, or finds nothing there                        | none                                        |
| `certificate` | Browsers accept the certificate, and it has this many days left at least                                  | `days` (14, from 1 to 90)                   |
| `dns`         | A record of a name, which need not be the site's, follows a rule. Types: A, AAAA, CNAME, MX, NS, TXT, CAA | `type`, `name`, `rule`, `value`             |

**Paths** are written as a browser asks for them, starting with `/`, with what follows `?` when it matters.

**Page.** A redirect is not followed: the address itself has to answer with the status. A text is looked for in the source of the page and in what a visitor reads of it, whatever its capitals and spaces. Only the first 2 MB of a page are read. A text that isn't in the beginning of a longer one makes it `unmeasured`.

**Closed.** Redirects within the site are followed. A final answer from 200 to 299 is `broken`. So is 405: the address turns a visit down, but it is still there for whoever sends it something, such as a form. An error of the site (500 and above, 408, 425) is `unmeasured`, since it says nothing of what would be there. A redirect that leaves the site is `unmeasured` too, because what is elsewhere is not looked at. The page some firewalls show in place of a refused request counts as closed.

**Redirect.** Up to five steps within the site are followed to find `to`. When `to` has no `?`, what follows it in the answer doesn't matter.

**Header.** The rules are `present`, `absent`, `contains`, `lacks` and `no_version`. Only `contains` and `lacks` take a `value`, compared whatever its capitals. `no_version` accepts a header that is missing, or that gives no version number away. `"plain": true` asks over plain http. The values of cookies are never kept: only their names.

**Certificate.** A certificate that is expired, not yet valid, made for another name or from an authority browsers don't know is `broken`, and every page of the site is then `unmeasured`. One that only comes without the certificate that links it to its authority is `broken` too, but the pages are still read: many browsers find the missing piece by themselves, so most visitors see the site.

**DNS.** The rules are `present`, `absent`, `contains` and `lacks`. A resolver that doesn't answer makes it `unmeasured`, which is not the same as no record. An MX record reads as its priority then its server, such as `10 mail.shop.example`.

## The witness page

Each site has a witness, `/` unless you choose another: an address that should open. It is asked first. When it doesn't answer, answers 400 or above, or shows a page that keeps robots out, everything about the site's pages is `unmeasured`. An address that is refused along with everything else is not closed, it is only out of reach. What the DNS says, and the certificate when one was shown, are still measured.

Choose a witness that stays up as long as the site does.

## The second look

What is not `held` is looked at again 20 seconds later, before it is said. For most things the second look decides, unless it could not see. A `closed` address that opened once stays `broken`, whichever of the site's servers answers next.

## Good manners

It is somebody else's server, so the panel asks little:

- One question at a time for a reading, half a second apart, and each address once, whatever number of expectations it serves. A second look asks again only for what did not hold.
- At most one reading a minute when somebody asks, and never more often than every 15 minutes on a schedule.
- Only `GET`, to the usual ports, 80 and 443. It gives its name as `Opsifier-Site-Checks/1.0`. **If a firewall stands in front of the site, let that name through**, or the pages will be `unmeasured`.
- A site that answers 429, or stops answering three addresses in a row, is asked nothing more in that look.
- A page that keeps robots out is not worked around.
- An address gets 15 seconds, and a whole reading five minutes. What there was no time for is `unmeasured`.

The panel only connects to public addresses, those the name led to when the reading began.

**What it never does**: sign in, send a form, send a cookie, try a key or a password, or change anything.

## Schedules

A `schedule` is five cron fields, in the time of the server, such as `"0 3 * * *"`. Without one, or with `null`, a site is only read when somebody asks. A panel that was stopped reads a late site once, not once for every turn it missed. Nothing is read while the server is brought back from a backup.

## Who can do what

| To                               | Who                                                        |
| -------------------------------- | ---------------------------------------------------------- |
| See the sites and what was found | An administrator, or an administrator's key                |
| Ask for a reading                | An administrator, or an administrator's key that can write |
| Add, change or remove a site     | An administrator signed in. No key can                     |

Which servers of somebody else's the panel knocks on is said by a person. Adding, changing and removing are written to the activity log.

## Alerts

With `notify`, which is on unless you turn it off, what changes goes to the notification channels that ask for it, in the event for sites elsewhere:

- what is no longer as expected, said once;
- what is as expected again, after you were told it wasn't;
- a site that could not be read twice in a row, and then that it can be read again.

What can't be measured is neither broken nor put right: it stays as it was last told. What somebody sees for the first time on a reading they asked for is not sent. A certificate that ends goes to the certificate event instead, again when three days are left, and once it has ended.

## History

Readings one after the other that found the same are one entry, from its `at` to its `until`, with how many `times`. So the history is what changed, and when. The details kept are those of the last of them.

A site keeps its last 400 entries, and the oldest go first. Changing what is expected keeps the history; changing `host` starts it again, since another address proves nothing of this one. Removing a site removes what was found of it. A panel looks at 200 sites at most, with 60 expectations each.

## Add a site

Under **Settings, Sites elsewhere**, choose **Add a site**, say what you expect of it, and read it once. Its page then shows each thing with what was found, what is wrong first, and what changed over time.

A file can hold the whole site too, exactly as the [API](API.md) takes it:

```json
{
  "host": "www.shop.example",
  "name": "Shop",
  "project": null,
  "reference": "Ticket 128",
  "witness": "/",
  "schedule": "0 */6 * * *",
  "notify": true,
  "expectations": [
    { "kind": "page", "path": "/", "contains": ["Shop"], "lacks": ["Fatal error"] },
    { "kind": "closed", "path": "/admin" },
    { "kind": "redirect", "path": "/old-catalogue", "to": "/catalogue" },
    { "kind": "header", "path": "/", "name": "strict-transport-security", "rule": "present" },
    { "kind": "header", "path": "/", "name": "server", "rule": "no_version" },
    { "kind": "https_only" },
    { "kind": "certificate", "days": 21 },
    { "kind": "dns", "type": "TXT", "name": "_dmarc.shop.example", "rule": "contains", "value": "p=reject" }
  ]
}
```

`host` and `name` and one expectation are required. `project` is a project of this panel that the site goes with, and `reference` anything that says why it is looked at.

With the [command line](CLI.md#sites-elsewhere), signed in with `opsifier login --web`:

```sh
opsifier outside save site.json          # adds it, or replaces the one of the same name
opsifier outside check Shop --wait       # reads it now
opsifier outside show Shop               # what is expected, and what was found, what is wrong first
opsifier outside history Shop            # what changed, and when
opsifier outside remove Shop --yes       # looks at it no more
```

`check --wait` ends with exit code 1 when something is `broken`, and also when something is `unmeasured`: silence is never a success.
