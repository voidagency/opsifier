# Keep your own container images

A registry keeps container images and gives them to the servers that run them. Opsifier runs one as a service of a project: your images stay on your own server, at an address of yours. The services of the panel take them with no password, and each other server or build that uses them has an access of its own.

It takes what Docker, Podman, BuildKit and other standard tools send, and an image keeps the digest it was sent with. Behind it is [Zot](https://zotregistry.dev), an open-source registry whose own pages stay off: everything is on the registry's page in the panel.

> **Its images are not in the server's backup**, for the room they take. [Keep a copy of them on another server](#keep-a-copy-on-another-server), or at least what makes them, a repository and its Dockerfile.

## Add a registry

In a project, choose **Add service**, then **Image registry**, and give it a name, such as `images`. From the command line, that is `opsifier create tools/images --registry`.

It starts at once, and is closed: nobody can download or send anything until you [open it to your projects](#open-it-to-your-projects) or [give an access](#give-an-access).

Its **Domains** tab gives it an address of its own, such as `registry.example.com`. That address goes in front of the name of every image, so choose it before other servers use it. Before you delete or change it later, the panel says how many of its services take their image there. Docker refuses to sign in to a registry without HTTPS: wait for the certificate.

## Open it to your projects

The services of this panel take their images with no password to type. On the **Accesses** tab, under **Projects of this panel**, **Open to a project** asks for:

- **Project**: one of them, or **Every project**, those made later included.
- **Images**: a whole name, such as `team/site`, or the start of one followed by `*`, such as `team/*`. `*` alone opens every image.

One line for every project is often all it takes. From then on, whoever deploys picks the image from a list on the service's **Source** tab, then its version, the last sent first. They see what is open to their project and nothing else. From the command line, `opsifier images shop` gives the same list. An address can still be typed, and a username and a password given with it always win.

It counts for services on every [server of the panel](NODES.md), and for the images that a Compose file names. When you copy a project, its copy is opened what was open to the project by its name, on a line of its own that you can take back. It doesn't count for a build: what a Dockerfile starts `FROM` is [taken with no password](BUILDERS.md), so it can't be an image of this registry.

The panel asks twice whether a project may take an image: when the source is saved, and when the service is deployed. So before you **take a registry back** from a project, it says how many services have no other way to their image. Those go on running, and can be stopped and started. Their next deployment is refused, and says why and where to open the registry again.

Behind this is one account of the registry, which can only download, and only the images that are open to some project. The panel makes its password, shows it to nobody, and tells it to the servers that need it. So **whoever controls one of those servers could read what is open to any project**: give a server you don't trust that far an access of its own instead. The password changes when you remove a server from the panel, and there is none while the registry is open to no project.

### When the registry is stopped or away

What runs goes on running, restarts, and can [go back](FIRST-APP.md#7-change-it-and-go-back) to a version it keeps. A deployment also does without the registry when the image is written with its digest, such as `registry.example.com/team/site@sha256:…`, the server already has it, and the project may take it. An image written with a tag needs the registry, which alone knows what that tag is today.

## Give an access

An access is for what is outside this panel: other servers, and what builds your images. On the **Accesses** tab, **New access** asks for:

- **Name**: what `docker login` is given as the user, such as `shop-server`. One access per server or per build is what lets you take one back without touching the others.
- **What it can do**: **Download**, for a server that runs images, or **Download and send**, for what builds them.
- **Images**: a whole name, such as `team/site`, or the start of one followed by `*`, such as `team/*`. It sees nothing else, not even the names. `*` alone opens every image.
- **Until**: a date it stops working at, or nothing.

The password is made by the panel and **shown once**. Lost, it can't be read again: **New password** makes another, and the old one stops working within seconds.

A change counts within seconds, without starting the registry again, and what is being downloaded meanwhile goes on.

## Send an image, and use it

On the machine that builds, with an access that can send:

```sh
docker login registry.example.com -u build
docker tag site:latest registry.example.com/team/site:1.2.0
docker push registry.example.com/team/site:1.2.0
```

On a server, with one that can only download:

```sh
docker login registry.example.com -u shop-server
docker pull registry.example.com/team/site:1.2.0
```

A service of this panel needs none of that once the registry is [open to its project](#open-it-to-your-projects). One of another panel takes the image's whole name as its **Image**, with the access's name and password in the two fields under it.

A layer of an image is sent in one piece, and has an hour to arrive. To be downloaded, it has half a day. A CDN or another proxy in front of the registry has to let requests that large and that long through.

## See what is there, and delete it

The **Images** tab lists the images, with their size, their last push and how many times they were downloaded. An image's page has its tags: the digest, the processors it is made for, the size, the date, and the services of this panel that use it or keep it to go back to. A service that asks for a tag that is no longer there is marked: it goes on running the image it has, and can't download it again.

**Delete** removes a tag, once you type it again. The panel knows which of its own services use it. It can't know about the other servers: one that has the image goes on running it, and can no longer download it.

- Deleting a tag deletes what it named, unless another tag names it too, or a service of this panel can still ask for it by its digest. The room on the disk comes back later, by a pass that runs every hour and leaves alone what was sent in the last day.
- Sending a tag again replaces it, and **keeps what it named before**, which a server may still ask for by its digest. That stays for good, unless you give [images without a tag](#images-without-a-tag) a number of days.

## Clean up the old versions

Every build adds a version, and none leaves until you write a rule for it. A maintainer of the project does that on the **Clean-up** tab, where a rule says three things:

- **Tags**: a whole tag, such as `latest`, or the start of one followed by `*`, such as `review-*`. The tab suggests the ways the tags of this registry start.
- **Images**: a whole name, or the start of one followed by `*`, as for an access.
- **Stays**: for a number of days after it was sent, as one of the last few of each image, or for good.

The first rule that covers a version decides, and a version that no rule covers stays. So put what must never leave first.

Whatever the rules say, these stay:

- **What the services of this panel use**, on any of its servers: the version a service is set to, the one it runs, those it keeps to [go back to](FIRST-APP.md#7-change-it-and-go-back), and those that the file of a Compose service names.
- **The last version of production** of each image. Under **Tags of production**, say how its tags look, such as `v*`. An older one stays as well if it was downloaded within 90 days, or as many as you set.

**See what would leave** makes the list: each version, its age, the rule that lets it go and the room this gives back, without the layers that other versions still need. Nothing is deleted yet, and looking doesn't count as a download. When the list is right, type the registry's name and choose **Delete these versions**. They go at once, and from then on the panel goes by the same rules every night, after 03:00 UTC. When nothing would leave yet, **Go by these rules every night** does only the second part, and **Save without deleting** keeps rules you haven't finished with.

A version is looked at again just before it is deleted. One that was sent again or put to use since you saw the list stays. The room comes back within about a day, as for a tag you delete yourself.

### Images without a tag

A tag that is sent again, such as `latest`, leaves behind the image it named before. No tag leads to it any more, so no rule covers it and no page lists it. Under **Images without a tag**, choose for how many days such images stay. Until you do, they stay for good.

The days count from when the panel first sees an image without its tag: when somebody looks at what would leave, and at night once the clean-up is on. The registry itself doesn't know since when, so the first time, all of them count as new.

Whatever number you choose, these stay:

- What was sent in the last day: an image is often sent just before the tag that is to name it.
- What a service of this panel runs, or keeps to go back to.
- The images that a list with a tag is made of, one for each processor.

The others are in the list you agree to, with the start of their digest, their size and since when. **A server outside this panel that asks for one by its digest**, as in `team/site@sha256:…`, can't download it any more once it has left, and the panel can't see that server.

### What stops it

- **You do**, with **Stop the clean-up**, or by changing a rule: nothing leaves again until somebody has agreed to a new list.
- **A server of the panel, or the registry itself, doesn't answer.** What a silent server uses can't be known, so that night is skipped, after three tries half an hour apart. A clean-up that is under way by then waits a minute, and leaves the rest as it is. After three nights in a row, the panel [tells you](PRODUCTION.md#be-told-when-something-goes-wrong).
- **Far more would leave than usual**: over 50 versions, and over three times what comes in on a day or left on the busiest of the last nights. Images without a tag are counted apart, and those there were when somebody agreed are expected to leave. Nothing is deleted, the panel tells you, and the clean-up waits for somebody to agree to its list.

### What it can't know

- **Servers outside this panel** that download from the registry. Name the tags they run under **Tags of production**, or give them a rule that keeps them for good. A server that already has a version doesn't download it again, so days without a download don't mean that nobody runs it.
- **Images that only others are built from**, those after `FROM` in a Dockerfile. Give them such a rule too.
- **What a server used once you have [removed it](NODES.md#remove-a-node) from the panel.** If it goes on using images of this registry, stop the clean-up first, and write a rule for them.

An age counts from the day the registry got a version under that tag. Sending the very same image again under the same tag doesn't make it younger. Images brought over from another registry count from the day they came, and the last few of those are the last to be sent and the last to be built, both.

## Keep a copy on another server

A registry that is lost takes its images with it, and no server can download them again. A copy on another [server of the panel](NODES.md) has everything the registry has, and can take its place **with the same address and the same passwords**: whatever downloads from it has nothing to change. That is also how a registry changes server without a cut.

### Make a copy

A copy on another server reads the registry on one of its addresses, so give that one an address in HTTPS, with a certificate that other servers trust, on its **Domains** tab first. The copy tries the main address, then the others, and stays on the one that works. On the same server it needs none, unless the name of the project or of the registry has a `_`. Then a maintainer of the project opens the **Copies** tab, chooses **Make a copy**, and picks a server with as much free room as the images take. For [a disk of its own](#keep-the-images-on-a-disk-of-their-own), mount that disk first, under the name you are about to give the copy.

A copy is a registry of the same project that answers nobody and has no address. Every five minutes it is compared with its original, and takes what it lacks, the latest first. The tab says how far each one is:

- **Up to date**: it has everything.
- **Copying**: the number of versions still to come, and their size. For the first time, count the size of the images over the speed between the two servers.
- **Late**: since when and why, such as an original that doesn't answer, or a disk that is almost full. After a day, or at once when its disk is almost full, the panel [tells you](PRODUCTION.md#be-told-when-something-goes-wrong).

An image is the same in both, down to its digest, and a version only counts as copied once all that it names is there: the image for each processor, and every layer. A version is only read again in the original when it was sent again there, so a copy adds one download to each version and no more.

A registry has three copies at most. One can be on the same server, where it only protects from a mistake, such as a registry deleted by accident: if that server is lost, both are.

### What leaves the original

What is deleted from the original, by you or by the clean-up, stays seven days in the copy, then leaves it. Nothing leaves it while its original doesn't answer, was deleted or has no image any more. When [far more versions than usual](#what-stops-it) have left at once, the copy keeps them all and the panel tells you: they go once somebody has chosen **Let them go**, however long that takes. Those that are in the original again by then stay. What a tag named in the copy before it was sent again leaves after seven days too, once the original no longer has it.

**A tag that is overwritten by mistake is overwritten in the copy too**, within five minutes. Give each version a tag of its own.

### Put a copy in the place of its original

On the **Copies** tab, choose **Put in the place of** the registry, and type the name of the copy. The operation's log says where it is at:

1. The copy takes what it still lacks, while everything goes on as before.
2. For a moment, a minute at most as a rule, nobody can send an image. What is refused then has to be sent again. **Downloads go on all along.**
3. The address leads to the copy, and the panel asks it there for an image, as a server would. If it doesn't get it, everything is put back as it was.
4. The copy has the place, with the accesses, their passwords, the projects it is open to and the clean-up rules. The former registry becomes its copy. The services of this panel have nothing to change either: their next deployment takes its image from the new one.

Neither registry can be deleted before this is over, nor the server that has one removed. If the panel stops in the middle, it finishes or puts everything back by itself once it is there again. Either way, one registry answers on the address, and images can be sent again.

**To change server**, make a copy where the registry should go, put it in its place, then delete the former one. You can also keep it as the copy.

### When the original is lost

Choose the same button on the **Copies** tab of the copy, then **Put it in its place all the same**. It takes the place with what it has. The panel says when it last had everything: what was sent since is not in it.

If the lost registry comes back, it becomes a copy. What it alone has is listed under **Only in this copy**, and nothing deletes that but you.

A tag such as `dev` may have been sent to it again just before it was lost, too late for the copy. It keeps that version, although its original now has another under the same tag. Send the image to the original again if it is of use, then delete the tag in the copy: the copy then takes what its original has. If you put this copy in the place instead, the panel first names the tags that change.

The panel does this, so it has to run. If its own server is the one that is lost, [restore it](BACKUPS.md#restore-a-whole-server) first.

### What to know about it

- **An address leads to the panel's server**, which passes on what is asked to the server that has the registry, so every image goes through both. [Send visitors straight to a node](NODES.md#send-visitors-straight-to-a-node) to avoid it. An address you pointed yourself at the server of the original has to be changed in your DNS first: the panel names it.
- The new original has the versions that left the former one in the last seven days, and counts its downloads from zero.
- A copy has every image, however many there are. With well over a hundred thousand versions, the original can't be compared any more: the copy says so, keeps all it has, and goes on once there are fewer.
- Only versions with a tag are copied. A server that asks for an image by its digest, once its tag names another, doesn't find it in a copy that never had it under that tag.
- A tag that is moved to an image the copy already has can take up to an hour to follow.
- Both servers need the same version of the panel. While one of them waits for its update, the copy waits too.

## Who can do what

A viewer of the project sees the images, the clean-up rules and how far the copies are. An operator deletes tags, and has a copy compared at once with **Compare now**. A maintainer gives, changes and takes back accesses, opens the registry to projects, adds, changes and removes its addresses, writes the rules and agrees to what they delete, makes copies and puts one in the place of the original, signed in to the panel: no API key can. They can open it to the projects where they are an operator or a maintainer, and **Every project** takes somebody who works on all of them.

The addresses are theirs because every password for the registry goes where they lead. The panel also refuses a name that another registry answers under, since the images of that one would be taken for yours.

On a [protected server](DOMAINS.md#protected-servers), whose sites ask for a password, a registry is not behind that one. Docker sends one identity, and the registry always asks for its own.

When the registry moves to another project, its accesses keep working and it stays open to the same projects, since servers rely on both. The people of that project see and manage them from then on.

A project that is deleted loses what was open to it. One made later under the same name doesn't get it back.

## Keep the images on a disk of their own

Images grow with every version. A registry takes a disk of its own, mounted on the folder of its volume. Its **Overview** then shows the room left on that disk, and the panel [tells you](PRODUCTION.md#be-told-when-something-goes-wrong) when it fills up, as it does for the server's own.

For a registry you are about to create, called `images` in the project `tools`, mount the disk first. In `/etc/fstab`, with the disk's own identifier, from `sudo blkid`:

```text
UUID=0a1b2c3d-…  /var/lib/opsifier/projects/tools/images/volumes  ext4  defaults,nofail,x-systemd.before=docker.service,x-systemd.device-timeout=10s  0  2
```

```sh
sudo mkdir -p /var/lib/opsifier/projects/tools/images/volumes
sudo mount /var/lib/opsifier/projects/tools/images/volumes
findmnt /var/lib/opsifier/projects/tools/images/volumes
```

**Go on only if the last line shows your disk.** When it shows nothing, the disk isn't mounted, and the images would go on the server's own disk. `mount` doesn't tell: with `nofail`, it says nothing of a wrong identifier.

```sh
sudo docker service update --force opsifier
```

That starts the panel again, which only sees the disks that were there when it started. Then create the registry, whose **Overview** says that its images are on a disk of their own. Where Docker [confines containers with SELinux](INSTALL.md#on-the-red-hat-family), label the disk before that, with `sudo chcon -R -t container_file_t` and its folder.

With `nofail`, the server starts even when the disk is missing. Docker, and every site with it, waits for the disk first, ten seconds here rather than the minute and a half it would take without `x-systemd.device-timeout`.

For a registry that already has images, stop it in the panel, then copy them to the disk, mounted somewhere else for a moment:

```sh
cd /var/lib/opsifier/projects/tools/images
sudo mount /dev/sdb1 /mnt
sudo cp -a volumes/data /mnt/
sudo mv volumes/data images-before
sudo umount /mnt
```

Add the line to `/etc/fstab`, mount the disk, look at what `findmnt` shows and start the panel again as above, then start the registry. Once its images are there, delete `images-before`. Don't leave them in `volumes`, under the disk: a server that starts without its disk would then run on the old ones.

- **If the disk is missing** when the server starts, the registry stays down and says so, rather than start empty on the server's own disk.
- **If you rename the registry or move it to another project**, its folder changes name. The disk follows at once, and the operation's log gives the line to change in `/etc/fstab`.

## What it doesn't do yet

- [Moving it to another server](NODES.md#7-move-to-another-server), as any service moves, stops it while its images are copied. [Putting a copy in its place](#put-a-copy-in-the-place-of-its-original) doesn't.
- A copy never takes the place of its original by itself: somebody has to decide it.
- A wrong password costs a second. Nothing blocks an address that tries many, nor [reports it](ATTACK_WATCH.md#what-it-doesnt-do). Passwords made by the panel are too long to be guessed.
- A copy of a project gets a registry that is empty and closed. The copy's services go on using the images of the first one, which is opened to the copy as it was to the project. That takes somebody signed in to the panel: with an API key, a project that counts on it isn't copied, and the answer says why.
