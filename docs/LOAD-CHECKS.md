# Measure an app under load

One copy of an app, or two? The panel runs one number of copies after another, has the same visitors open the pages each time, and puts the figures side by side. Then it ends a copy at once, as a crash would, and says what visitors saw of it. There is nothing to install, in the app or on your machine.

**It is for a copy of a project, never for a site people depend on**: the app works as hard as it can, its server with it, and with one copy alone the site goes away for a few seconds. The panel refuses a service that was declared in production, and any service of a server in production, unless its project has a date to go:

```sh
opsifier duplicate shop shop-try --expires 1d
opsifier tests load shop-try/web --path /,/contact --confirm web
```

In the panel, it is in the **Tests** tab of an app, under **Under load**. It takes an operator of the project.

## What it asks

| Option       | What it sets                                                                                      | Without it                                                   |
| ------------ | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `--path`     | The pages, up to ten. They have to open for everyone, with no sign-in                             | The first ten that [the checks](CLI.md#tests-of-a-site) open |
| `--visitors` | How many ask at once, up to 200. Each asks for a page as soon as it has the one before            | 10                                                           |
| `--seconds`  | For how long, with each number of copies, from 5 to 120                                           | 20                                                           |
| `--copies`   | How many copies run, one measure after the other: up to four numbers, from 1 to 5                 | 1,2                                                          |
| `--uncached` | Gives each request an address of its own, with `?opsifier-load=`, so that no cache has its answer | Caches answer, as they do for visitors                       |
| `--no-stop`  | Leaves every copy running                                                                         | One ends at once, for each number of copies                  |

Visitors who never stop to read weigh more than people do: ten of them can ask for as many pages as some hundreds of readers.

## How to read it

```text
COPIES  PAGES/S  HALF IN  95 % IN  99 % IN  FAILED  MEMORY    CORES
1       21.4     430 ms   910 ms   1.6 s    0       310.0 MB  0.98
2       39.8     240 ms   460 ms   820 ms   0       640.0 MB  1.91

When a copy ends at once, as four visitors see it:
COPIES  FAILED  NO PAGE FOR  BACK IN
1       96      9.4 s        6.1 s
2       2       310 ms       5.8 s
```

- **Pages a second** are those that came as they should. An error, a redirect to another place and a page that takes more than 30 seconds are failures.
- **Half in, 95 % in, 99 % in**: how long that share of the pages took at most. Look at 95 % first: an average hides the visitors who wait.
- **Memory** is the most that all copies held together, and **cores** what they used on average. Once a copy ended by itself, its memory isn't known and none is given, but for one copy alone that used all it may: then it is the service's limit.
- **A copy that ends by itself** is counted, with the reason. What its visitors ask for meanwhile fails, and they go on with the copy that Docker starts in its place as soon as it is there. When none comes, they get nothing until the end: the others don't take them in.
- **No page for** is the longest that nobody got anything, from the moment the copy ended, or `never` when everyone got a page. **Back in** is until as many copies ran again. A site can be away for longer than that: a program that runs isn't always ready to answer.

Two copies that give twice the pages say that one copy was the limit. Two copies that give no more say that something else is: the database, a service that the app calls, or the server's processor. The panel says so when it was the processor.

**Each copy has the limits of the service for itself.** With a limit of 512 MB, two copies may take 1 GB.

One measure proves little when the two are close. `--copies 1,2,2,1` goes back and forth: if the two measures of one number differ as much as the two numbers do, the difference is chance.

## Before you keep two copies

- **Sessions.** An app that keeps them in its own memory, or in a folder that no volume holds, signs its visitors out each time the other copy answers. These visitors don't sign in, so this measure doesn't see it: set two copies, then run [the sign-in check](SITE-CHECKS.md#sign-in-with-a-code).
- **Files.** Copies share the volumes of the service, and nothing else. What is written anywhere else is in one copy only.
- **Scheduled work.** What an app starts by itself, each copy starts.
- **A port of the server** can be held by one copy alone. A service that has one is only measured with one.

## What it changes, and for how long

Docker alone is told how many copies to run. What is saved of the service stays as it is, and as many copies run as before once the measure is over, whether it went to its end, failed or was cancelled. If the panel itself stops in the middle, it puts them back when it starts again.

Before it adds copies, the panel looks at the memory of the server: each is counted as one and a half times what a copy holds now, and a tenth of the memory has to stay free. Otherwise nothing is changed, and the action says how much was missing.

Deployments of the service wait until the measure is over, and no alert is sent about it meanwhile.

## Good to know

- To compare copies, the visitors run on the same server as the app and ask each copy in turn, as the proxy would. So the figures leave out the proxy, the encryption and the way to your visitors. They compare one setting with another on one server, and don't tell how fast the site is from elsewhere.
- To see a copy end, four visitors do go through the proxy, by the site's domain and past the passwords the panel asks for. A password of the site's own that the panel doesn't know keeps them out: that part is then left out, and said.
- These visitors take up to two processor cores of the server. Should they be slower than the app, the panel says so, and the app can do better than what was measured.
- On a server that has to imitate the processor an image was made for, times are far longer than on one that has it. The panel says that too.
- Pages are only asked for. No form is sent, no script runs and no picture is loaded: [Check the pages](CLI.md#tests-of-a-site) does that.
- The last ten measures of a service are kept: `opsifier tests loads shop-try/web` lists them, and `--run` with one's id shows it.
- `opsifier tests load` ends with exit code 0 once it has figures, whatever they are: it is for you to say what is fast enough. With `--json`, a script can decide.
