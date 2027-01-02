# Hand a version over to whoever installs it

Some sites are installed by somebody else: a client's own team, or their host. You give them a version and a document, and then you wait. A few months later, nobody knows which ones were ever put online.

Opsifier keeps, for each [site elsewhere](OUTSIDE-SITES.md), the versions you handed over. It writes the document to give them, then looks at the site from outside, as a visitor does, and says whether that version is there.

It sends nothing to them, and never goes in to their server. For a server whose owner lets a small program do it, a version can also be [put online from here](OUTSIDE-DELIVERIES.md).

## What a document has

| Part           | What it says                                                                                    |
| -------------- | ----------------------------------------------------------------------------------------------- |
| What it brings | What changes for whoever uses the site                                                          |
| The steps      | What to do, in order, with the commands to type when there are any                              |
| The checks     | What to do afterwards, and what should be seen                                                  |
| Going back     | What to do if it goes wrong. It is required: nobody should install a version without a way back |
| What was tried | Where this version was tried before, with links. Optional                                       |

It can be downloaded as a page, which opens in any browser and prints well, or as text, in English and in French. Nothing in it names your panel.

**No password goes in it.** A document that holds what looks like a password, a key or a token is refused, since it leaves your house. Say where to find it instead: `mysqldump -p`, which asks for it, or `-p"$DB_PASSWORD"`, and never `-p` with the password against it. This catches the usual forms and not every one: read the document before you give it.

## What tells a version from the one before

To say whether a version is online, the panel needs something that is only true of the site once it is there. You say what, when you write the document:

- a **text on a page** that was not there before, or one that should be gone;
- an address that is now **closed**;
- a **redirect**, or a **header**.

These signs stay in the panel, and are not in the document. When a version changes nothing that a visitor could see, give it something: a version number in a small file, such as `/version.txt`, is enough.

A site whose [own program](OUTSIDE-DELIVERIES.md) says which version runs needs no sign: the panel asks it first.

## Hand one over

In the panel, open the site, choose **Prepare a version**, and write it. The next one starts from the steps, the checks and the way back of the last, since most are installed alike. Download the document, give it to them your own way, then choose **It was handed over**, with the day.

From then on the document stays as it was given. Only the signs can still change.

With the [command line](CLI.md#sites-elsewhere):

```sh
opsifier outside prepare Shop handover.json              # writes it, or changes it while it was not given
opsifier outside handover Shop 1.4.0 --html > 1.4.0.html   # the document to give them
opsifier outside handed Shop 1.4.0 --on 2026-12-31    # says it was given to them
opsifier outside look Shop --wait                     # is it online?
opsifier outside handovers --late                     # every site, what is late alone
```

```json
{
  "version": "1.4.0",
  "reference": "Ticket 12",
  "brings": "Visitors are asked before any cookie is set.",
  "steps": [
    { "text": "Save the database.", "commands": "mysqldump shop > before-1.4.0.sql" },
    { "text": "Start the new image.", "commands": "docker compose pull && docker compose up -d" }
  ],
  "checks": [{ "gesture": "Open the site in a private window", "expected": "A banner at the bottom" }],
  "back": "Put 1.3.9 back in the Compose file, and start it again. The database does not change.",
  "proofs": [{ "text": "Tried on a copy of the site", "url": "https://reports.example.com/12" }],
  "signs": [{ "kind": "page", "path": "/", "contains": ["Manage cookies"] }]
}
```

`signs` are written as what is [expected of a site](OUTSIDE-SITES.md#add-a-site). An administrator's key can write a version and look for it. That it was given to them, and removing one, take an administrator signed in as a person: nothing in the panel can tell on its own.

## How a version stands

| It says                              | When                                                                                                |
| ------------------------------------ | --------------------------------------------------------------------------------------------------- |
| It is online                         | Every sign is there, or the program of the site says so                                             |
| It is not online                     | One sign at least is not there                                                                      |
| Nobody can tell                      | The site is down, or turns the panel away. That is no answer, and the panel doesn't take it for one |
| A later one took its place           | A version handed over after it is online                                                            |
| Nothing tells it from the one before | It has no sign, and the site has no program                                                         |

**It is late** after 30 days without being known to be online. That number is yours to change.

Every site at once is under **Settings, Sites elsewhere, Versions handed over**, with a table to download.

## Once a month

Under the same page, say a day of the month. In the morning of that day, by the server's clock, the panel looks at every site that was handed something, and sends one message for all of them to the [notification channels](EVENTS.md) that ask for sites elsewhere, when something is late. It sends none when nothing is. Nothing is looked at by itself until you choose a day.

## What it does not do

- **It says what a visitor sees, no more.** A sign that was badly chosen gives a wrong answer: one that was true before the version says it is online at once. Look at the site before you hand the version over, with **Look now** or your browser.
- **It looks for the last ten versions of a site.** Those before are counted as replaced once a later one is there.
- **It keeps fifty versions for each site.**
