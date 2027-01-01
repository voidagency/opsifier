# Build images for other servers

Opsifier can build container images from your Git repositories and send them to the registries that your other servers download them from. It ends there: nothing is deployed, and those servers need nothing from the panel.

> **An app that this panel runs doesn't need any of it.** Give it [its repository](FIRST-APP.md), and the panel builds it each time it is deployed.

## Before the first image

Two things are needed, both in **Settings, Image building**, by an administrator signed in at a browser.

**Let a server build.** Choose the panel's server or one of [its nodes](NODES.md), with room to spare, and say what it gives: cores, memory, how many builds at once, and disk for what is kept from one build to the next. Builds run in a builder of their own, [BuildKit](https://github.com/moby/buildkit), in a container apart from the server's Docker. Its share of the processor is low, so that the sites of that server go first. The server keeps at least a tenth of its memory, and never less than 1 GB, and all builds together run at most 8,192 processes. The builder in turn keeps a tenth of what it is given, and never less than 256 MB, from the steps of the builds: one that asks for more than the rest fails by itself. Builds that ran out of memory together are each done again, alone.

- With several servers, one is the usual one. An image can name another.
- A node has to run the panel's version of Opsifier.
- The panel fetches the code itself and sends the server the files. Neither the GitHub account nor a deploy key goes there.
- Whoever administers that server can read what a build is given: the code, the arguments, the secrets and the accounts of the registries.

**Add a registry.** It can be Docker Hub, [a registry of this panel](REGISTRY.md), with an access that can download and send, or any other that speaks the standard protocol over HTTPS. The panel signs in before it keeps the account, and never shows the password again. A token limited to the images it sends is safer than a password. The same address can be there more than once, with different accounts.

Both the panel and the server that builds have to reach the registry: one sends the image, the other gives it its names.

## The disk builds write to

A build writes on the server's disk, beside its sites, and nothing in Docker can say how much one may take. So the server watches the room that is left:

- **A build begins with 10 GB free.** With less, what the builder keeps between builds is thrown away first. If that isn't enough, builds wait until there is room.
- **Under 5 GB, builds are stopped.** The server looks at its disk every two seconds while it builds. What the build took is given back, and it fails and says why. Builds that filled the disk together are each done again, alone.

The limit you give the cache is about what stays between builds, not what one writes while it runs. **Settings, General**, **Clean builder** shows what is kept there, and empties it. The daily cleanup leaves it alone.

The panel needs room too, since it fetches the code of every image: 6 GB free on its own disk. So does the disk of a node that builds, where that code is sent. When one of them is short, what the builder of that server keeps goes first there too. The panel's copy is removed as soon as the node has its own. When there may not be room for two repositories at once, the second is fetched after the first. A repository too large for what is free only fails its own build, which says so: 5 GB are always left to the server.

**How fast a build writes isn't limited either.** One that writes a lot slows down whatever shares its disk, the databases of that server before anything else. A disk of its own is the answer to both.

### On a disk of its own

A server that builds a lot is better off with a disk for its builds, so that they can't fill the one its sites use. Mount it first. In `/etc/fstab`, with the disk's own identifier, from `sudo blkid`:

```text
UUID=0a1b2c3d-…  /mnt/builds  ext4  defaults,nofail,x-systemd.before=docker.service,x-systemd.device-timeout=10s  0  2
```

```sh
sudo mkdir -p /mnt/builds
sudo mount /mnt/builds
findmnt /mnt/builds
```

**Go on only if the last line shows your disk.** On a server that already builds, take its builder away while nothing is being built, with [the command below](#if-you-go-back-to-an-earlier-version). Then tell Docker where the builder's data goes, under the name the builder looks for:

```sh
sudo mkdir /mnt/builds/buildkit
sudo docker volume create --driver local --opt type=none --opt o=bind --opt device=/mnt/builds/buildkit buildx_buildkit_opsifier-images0_state
```

Let the server build in the panel. If it already did, the next build makes the builder again. The 10 and the 5 GB are then asked of that disk alone. The server's own only needs the 6 GB the code takes.

- **If the disk is missing** when the server starts, `/mnt/builds/buildkit` isn't there either: the builder doesn't start, and nothing goes on the server's own disk. The panel says why, builds wait, and they start by themselves once the disk is back.
- **When you stop a server from building**, Docker forgets the volume and leaves the files. Empty the folder and create the volume again before you let the server build another time.

## Create an image

On the **Images** page, choose **New image**. This takes an administrator.

- **Project and name.** The members of the project see the image, and its operators build it.
- **Code.** A repository on GitHub, or on another Git host by its address. For GitHub, the panel's account only needs to read, and you are told two weeks before its token ends. For a private repository elsewhere, the image's **Settings** make a deploy key once it exists.
- **Recipe.** The Dockerfile, the folder it copies from and the stage to stop at. Its steps get the repository's files, without Git's own folder.
- **Made for.** The processor of the servers that will run the image: Intel or AMD unless you say otherwise, whatever the server that builds it.
- **Arguments** are for the `ARG` lines of the Dockerfile. Anyone who has the image can read them, so a password goes in a **secret**, added in the image's settings and read with `RUN --mount=type=secret`. [Whoever pushes a branch can read it](#who-pushes-decides-what-a-build-does).
- **Registries.** Up to four. Each build goes to all of them, under the same names. Their accounts also read private base images, and you can add other registries for reading only.
- **Image.** Its place in each registry, which it has to itself: two images in one place would take each other's names, so the second is refused.

On Docker Hub, the first image sent to a repository that doesn't exist creates it, public or private as [your default privacy](https://docs.docker.com/docker-hub/settings/) says. For a private image, look at that setting or create the repository first.

## Say what to build

Each rule takes some Git tags or branches, and says what the image is then called:

| Takes                             | Called                | For example                                                          |
| --------------------------------- | --------------------- | -------------------------------------------------------------------- |
| Git tags `v{version}`             | `{version}`, `latest` | `v1.4.0` becomes `1.4.0`, for good, and `latest`, until the next one |
| The branch `main`                 | `main`                | Each push moves `main` to the new image                              |
| Branches `updates/{short}-{rest}` | `updates-{short}`     | `updates/1234-new-header` becomes `updates-1234`                     |

- `{version}` stands for numbers with dots between them, so `v{version}` takes `v1.4.0` and leaves `v1.4.0-rc1`. `{major}`, `{minor}` and `{patch}` are one number each. Any other word in braces is any text, as short as possible.
- A name can use the words of its pattern, `{ref}` for the whole tag or branch, and `{commit}` for the first 12 characters of the commit. What a name can't hold, such as a `/`, becomes a dash.
- The first rule that takes a tag or a branch is the one used.
- **Use another recipe** gives a rule its own Dockerfile, folder, stage or arguments, for a repository that makes several images or whose recipe changed along the way.

**Read the repository** shows what each rule would build, with your own tags and branches, before anything is saved.

## What is built by itself

The panel reads each repository every five minutes, and builds what the rules take of what is new there. **Look now** does it at once.

- What was there when the image was created isn't built, nor what a rule added later would have taken. The **Build** button builds any branch, Git tag or [commit](#a-commit-by-itself).
- A branch pushed several times before its turn is built once, at its last commit.
- More than 30 new branches and tags at once, as after an import, are not built. The panel says so.

A **signal**, in the image's settings, makes a push start the build at once. It is optional: when the panel's GitHub account may not add it, the page gives an address and a secret to put there by hand, and builds go on without it.

## Versions, and names that move

**A version is given once.** A name made of a whole Git tag, such as `1.4.0`, never leads to another image, even when the tag is moved in Git or when something else sent that name to the registry. Push a new tag instead. The other names, such as `main` or `latest`, move to each new build, and a build that ends late never takes them back. Building an older tag by hand moves `latest` to it, when its rule gives that name: the page shows the names before it starts.

**The same image, from trial to production.** **Give a name** gives an image already built one more name, such as `prod`, in every registry and without building it again. What runs in production is then the very image that was tried.

**A version is built apart.** What a branch left in the folders of `RUN --mount=type=cache`, or did in a step, is never taken for the build of a Git tag. So a tag is built even when its commit already was, from a branch. A second tag on the same commit gets the image of the first, when nothing else has changed. To have the very image that was tried under the name of a version, use **Give a name** in place of a tag.

### A commit by itself

A commit built with the **Build** button, or by a program, is called after itself and the number of its build when nobody chooses a name for it, such as `commit-1a2b3c4d5e6f-12`. That name never leads to another image.

It has to be where a branch or a Git tag that a rule takes is, or was when the panel looked, and it is built as that rule says. Any other commit is refused: nobody has decided yet that it should be built, as for one that somebody proposes. Whoever maintains the project can build it all the same, by giving it a name.

Each of these builds adds a name to the registry. When a program asks for many of them, a rule for `commit-*` in the [clean-up of the registry](REGISTRY.md#clean-up-the-old-versions) keeps only the last ones.

## Who pushes decides what a build does

A build runs the Dockerfile of the branch or the tag it is for. So whoever can push a branch that a rule takes can write one that reads the image's secrets, and what every build is given: the accounts of its registries. Its steps also reach what the server that builds reaches: the Internet, that server's own ports and your local network.

- Only let a server build if you would let the same people run an app there.
- Tick **Git tags only** for a secret that only versions need. The builds of branches and commits then go without it, and say so in their log.
- On your Git host, protect the branches your rules take, and the tags: whoever can push a tag gets the secrets kept for tags.
- Give each registry an access that opens the images it is for, and nothing else.

## Follow the builds

The **Images** page lists what is being built and what waits for its turn, then each image with its last build. Each build has a page of its own: its log as it is written, its commit, how long it took, its size, its digest and what each registry answered. It can be cancelled, or started again. A build whose names somebody chose takes a maintainer of the project to start again, as it took one to choose them. An image keeps its last 500 builds.

What stops several images at once is said once, at the top: GitHub refusing the panel's account, a registry that doesn't answer, a server that is away or whose disk is full. Their builds wait, and start by themselves when it is over. A build that began before the cause was known goes back in line behind the others.

A registry can also answer that it takes no more requests for now, as Docker Hub does past so many downloads. That is about one registry and one server: it only holds the images built there that start from something in that registry, or are sent to it. They are tried again every half-hour, and the others go on.

**Updating the panel** doesn't wait for the builds. What is being built goes back to its place, and starts again by itself once the panel is back. A node that is updated or restarted while it builds costs its builds the same: some time, and nothing else.

**A server that was cut off** is given builds again once it has stayed for 30 seconds: a machine that wakes up often goes away once more as it starts what ran there. What it was building is built again, once: cut off a second time in the middle of it, the build fails and says so. A build is never started over for ever: past twelve times in line, whatever sent it back, it fails, and you are told.

**A step that the network fails**, in the middle of `npm ci` or `composer install` for one, is tried again, once. The build goes on from there, with the steps that went well, unless it was asked to keep nothing, and its log says so. One that took more than half of the time it is allowed is not tried again: it would have no time to end.

**When you remove a server that builds** from the panel, the window says what becomes of its images. Those that name no server go to the usual one that takes its place. Those that name this one wait, and their page asks for another: nothing is built on a server that nobody chose.

From a terminal, `opsifier builds shop/site` lists them, and `opsifier builds start` [starts one and follows it](CLI.md#build-an-image-and-put-it-in-place).

In **Settings, Notifications**, **Images whose automatic build failed** tells you too. You get one message for a cause that several images share, and one when it is over.

## Get the images of Docker Hub from elsewhere first

A server that builds can ask a registry of yours before Docker Hub, for the base images your Dockerfiles name. Choose it in what that server gives to builds: no Dockerfile changes. When it doesn't have an image, or doesn't answer, Docker Hub is asked.

What that registry answers for a name is what is used. Only put there what you trust, and keep it up to date.

**Every build on that server is given the account of that registry**, and any step of a Dockerfile can read it, with all it opens. So add the registry with an access that can only download, and only the copies of Docker Hub's images. With [a registry of this panel](REGISTRY.md), make an access for this alone: `library/*`, to download, is where Docker Hub's official images are.

## Who can do what

| Who                                  | Can                                                                         |
| ------------------------------------ | --------------------------------------------------------------------------- |
| Viewer of the project                | See its images, their names and builds, and why one failed                  |
| Operator                             | Read the logs and the settings, build, cancel, and have the repository read |
| Maintainer                           | Choose the names of a build, and give one more to an image already built    |
| Administrator                        | Create images and change their settings, at a browser or with an API key    |
| Administrator signed in at a browser | Let servers build, and add registries                                       |

## Create many of them

With an administrator's [API key](API.md#images), a script can create images one after the other. `GET /api/v1/image-destinations` gives the `id` of each registry:

```sh
curl -X POST https://your-panel/api/v1/projects/shop/images \
  -H "Authorization: Bearer $OPSIFIER_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "web",
    "source": { "type": "github", "repository": "team/shop" },
    "dockerfile": "docker/Dockerfile",
    "targets": [{ "destination": "<id>", "repository": "team/shop-web" }],
    "rules": [{ "on": "tag", "pattern": "v{version}", "tags": ["{version}"] }]
  }'
```

A key limited to some projects can't create any.

## If you go back to an earlier version

A version from before Opsifier built images knows nothing of the builder, and leaves it on each server that had one, with its cache. Take it away there:

```sh
sudo docker rm --force buildx_buildkit_opsifier-images0
sudo docker volume rm buildx_buildkit_opsifier-images0_state
```

## What it doesn't do

- **Deploy.** The servers that run an image download it when they are told to.
- **Clean up a registry.** What was sent there stays, even after you delete the image in the panel.
- **Make one image for several processors.** Each is made for one.
- **Fetch submodules, or files kept in Git LFS.** A build gets the files of the repository itself.
- **Go on without one of its registries.** An image sent to two of them waits until both answer.
- **Sign in to the same registry with two accounts in one build.** An image sent to a registry reads its private base images there with the same account.
