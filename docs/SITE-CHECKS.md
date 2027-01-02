# Look at cookies, sign-in and refused scripts

Three things that many sites have to get right, and that nobody can tell from the code alone: what a visitor's browser sends before they choose, whether a second step at sign-in really holds, and what a content policy refuses. The panel looks at each in a real browser, in a container that is gone afterwards. There is nothing to install in the site, and no test to write.

In the panel, they are in the **Tests** tab of a service, under **Run a ready-made check**. With the [command line](CLI.md#checks-that-are-ready-to-use), and for an operator of the project:

```sh
opsifier tests first-visit shop/web --path /,/contact
opsifier tests content-policy shop/web --path /,/contact
opsifier tests sign-in shop/web --path /login --page /account --user tester --password-from TESTER_PASSWORD --secret-from TESTER_KEY
```

Each says what holds and what doesn't, a point at a time:

| A point           | What it means                                                                                              |
| ----------------- | ---------------------------------------------------------------------------------------------------------- |
| Holds             | It was looked at, and it is so                                                                             |
| Worth a look      | It holds, with something that somebody should know of                                                      |
| Doesn't hold      | It was seen to be otherwise, and what was seen is under it                                                 |
| Could not be seen | Something kept it from being looked at, and the reason is there. It is never taken for good: the run fails |
| Doesn't apply     | This site has nothing of the kind                                                                          |

## First visit and cookies

A visitor who was never there opens the pages, on a computer and on a phone. The panel looks at what goes on before they choose, then refuses, then comes back as somebody else who accepts. It presses those two buttons and no other.

- **Before a choice**, no measurement tool may keep something in the browser, or be sent anything. A tool that is only loaded, and another site that is called, such as one that gives fonts, are worth a look: both learn the visitor's address.
- **The question is asked**, and refusing is offered next to accepting.
- **After a refusal**, nothing is kept or sent, and the next page doesn't ask again.
- **Once accepted**, the tools start. When none does, the site measures nobody. One that is asked for and never comes was not seen to start: that could not be seen, and the same goes for what it would keep or send.

Some twenty tools are known by the address they are called at and the cookies they leave, among them Google Analytics, Google Ads, Meta, LinkedIn, Matomo, Hotjar and Microsoft Clarity. One that isn't shows under **no other site is called**. **What they would send is counted, then stopped**, so the site's own figures don't move.

Google's tools can be set to send something even so, and to say in it that nobody agreed: no cookie goes with it, but it leaves. That is said as such, and fails until you allow it, since the choice is yours to make:

```sh
opsifier tests first-visit shop/web --allow "Google consent mode" --allow fonts.example.com
```

`--allow` takes the name of a tool, the address of a site or the name of a cookie. When the buttons aren't found, `--accept` and `--refuse` take the words on them, or how a style sheet names them, such as `#accept`.

This tells what the site does, not whether it is lawful: what has to wait for a choice depends on where your visitors are.

## Sign-in with a code

A site can ask for a code after the password, and leave a way in without it. So the check goes to a page that only somebody signed in can open, and looks at whether it opens:

1. to somebody who is not signed in;
2. with the right name and password, and no code;
3. with a wrong code;
4. with the right code.

Only the last one may open it. A visitor who is sent to the sign-in page is kept out, also by one that asks for the name first and the password on the next page. Without `--secret-from`, no code is typed, and the last two are left out. One wrong code is typed, once, and never a wrong password.

**Use an account made for this**, with no right over real data. Its password and the key of its authenticator are read from variables of your machine, never from the command, and are used for that one run. The panel keeps neither, and writes them in no log.

| Option      | When it helps                                                                                                                                                |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--shows`   | A closed page of this site answers as if it were open, or asks for a name at its own address: give words only shown to somebody signed in, such as `Log out` |
| `--refusal` | The site turns away an account that has no second step yet: give the words it says it with, and that is the right answer                                     |
| `--field`   | A field is not found: `--field code=#otp`, and the same for `user`, `password` and `submit`                                                                  |

It looks at one page, by that one way in. An API key, a link sent by mail or a sign-in through another site are ways of their own, and it says nothing of them.

## What a content policy refuses

A content policy, the `Content-Security-Policy` header, tells the browser which scripts, styles, pictures and sites a page may use. One that is too strict breaks the page without a word to anybody. One that is too loose stops nothing. The check opens the pages, says of each whether it has a policy, goes down to its bottom as a reader does, and lists what was refused. Then it slips a script into the page, as somebody who found a hole would, and sees whether the policy stops it.

The cookies are accepted first, so that all that the site uses is there. `--no-accept` leaves them.

**Try a policy before the site has it.** This browser is held to it, and nothing changes for visitors:

```sh
opsifier tests content-policy shop/web --enforce                     # the one that the site only reports on
opsifier tests content-policy shop/web --policy-file policy.txt      # another one, in place of the site's own
```

What loads only after a click, or for somebody signed in, isn't seen. Name the pages that use the most: those with a map, a video, a form or a payment.

## On several projects

A [series](SERIES.md) takes them as checks, on copies of the projects or on the services themselves:

```yaml
name: Cookies and content policy
on: services
projects: [shop, blog, garden]
checks:
  - name: First visit
    in: web
    firstVisit: { pages: [/, /contact] }
  - name: Content policy
    in: web
    contentPolicy: { pages: [/] }
```

On copies, the network is closed: a measurement tool can't load there, so what it would send could not be seen. Look at the first visit on the services themselves. Signing in is the other way round: it is only for copies, with an account that the recipe makes in them, because a recipe is kept and a password of the site has no place in it.

## Good to know

- The site is opened through its domain, past the passwords the panel asks visitors for. On a new server, say first what the server is for, in Settings, under Purpose.
- The last ten runs of a service are kept, with the pictures that were taken. `opsifier tests history shop/web` lists them.
- A command ends with exit code 1 when a point doesn't hold or could not be seen, so a script can stop on it.
- A run has a time, and each page takes a few visits. When it runs out, the pages that were not reached say so: name fewer.
