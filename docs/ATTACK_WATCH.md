# See who attacks your sites

Any server on the internet is tried by strangers all day long: they look for a forgotten `.env`, an administration page, a known hole. **Settings, Attacks** shows them, with [CrowdSec](https://www.crowdsec.net), a free and open-source program that recognises attacks by how visitors behave.

**It only looks. Nobody is blocked**, and no visit goes through it: turned on, off or broken, your sites answer the same. What it shows is what CrowdSec would have blocked, so that you can see whether it would have been right.

## Turn it on

An administrator turns it on under **Settings, Attacks**, for one server at a time. It is off until then. The first start fetches CrowdSec and its rules, which takes about a minute on a good connection.

It takes about 700 MB of disk, up to 150 MB more for what it reads and keeps, and usually less than 100 MB of memory. It can't take more than 512 MB of memory and one processor.

**Stop watching** takes CrowdSec off the server, with its image, its rules and everything it saw.

## Read the page

- **Each address** comes with its country and network, what it tried, which sites, and when it was last seen. Open it for the pages it asked for and the exact rules it set off.
- **Known addresses come first.** They are the ones that would have been blocked by mistake:

| Marked                     | What it means                                                                                                                                      |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Signed in to the panel** | An account of the panel is signed in from there                                                                                                    |
| **Exempt**                 | An administrator lets this address through without the server's password                                                                           |
| **Private address**        | It isn't an address of the internet. Another proxy probably stands in front of this one: add it to the trusted proxies under **Settings, General** |

Attacks are kept for 30 days. A new one shows within about a minute.

**"An address in this list may be somebody else's"** shows on a server whose proxy still writes its log as text, as it did before 0.45.2. A visitor can then have another person's address noted down for what they do themselves, or keep their own visit from being read. Restart the proxy under **Settings, General**: every site of the server is unreachable meanwhile, a few seconds, or half a minute with many projects running. It then writes JSON, where nobody can do either. What was seen before stays in the list for its 30 days, and is worth no more than it was.

## What leaves the server

There is no CrowdSec account, and CrowdSec is told nothing of what it sees here. The server reaches:

- Docker Hub, for the program,
- `version.crowdsec.net` and `cdn-hub.crowdsec.net`, for its rules and their data, when it starts and once a day,
- its own DNS, which it asks for the name of an attacker's address. That is how it knows a real search engine from a false one.

When the rules can't be fetched, it goes on with the ones it has.

CrowdSec reads what strangers write, so it runs shut in: no privileges, a file system it can't change, no way to your projects' networks, and nothing listening outside of its container. It is given the address, the time, the page and the answer of each visit, never the name somebody signed in with.

## What it doesn't do

- **Block anybody.** To keep visitors out today, use the server's password or a firewall.
- **Stop a flood.** Many machines asking at once is for your host or a service in front of your server to stop.
- **Know visitors by their browser.** The proxy doesn't write it down, so the rules about it never match.
- **See everything.** Passwords tried on a form are only seen when the site answers with an error code, and what happens inside an app isn't seen at all. Visits made during its daily restart, which takes less than a minute, aren't looked at, nor those of a stop of the panel but for the last two minutes. A proxy that writes its visits to a file of yours, with `TRAEFIK_ACCESSLOG_FILEPATH`, shows none here.
- **Look at an [image registry](REGISTRY.md).** Docker asks one for each layer before it sends it. Those of a new image aren't there yet, which looks like somebody trying one page after the other. So nothing that is asked of a registry is looked at, and passwords tried on one aren't reported. Anything else that is asked for at its address still is.
- **Keep every attack of a storm.** Beyond 500 in a minute, some may be missing from the count.

With [several servers](NODES.md), each one watches its own visitors. A site whose visitors go through the panel's server is seen from both. A node doesn't know who is signed in to the panel, so it can't mark those addresses.

If the proxy is set to trust every proxy, a visitor can claim any address. The page then shows the nearest one, which nobody can make up.
