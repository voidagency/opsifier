# Keep your own container images

A registry keeps container images and gives them to the servers that run them. Opsifier runs one as a service of a project: your images stay on your own server, at an address of yours, and each server or build that uses them has an access of its own.

It takes what Docker, Podman, BuildKit and other standard tools send, and an image keeps the digest it was sent with. Behind it is [Zot](https://zotregistry.dev), an open-source registry whose own pages stay off: everything is on the registry's page in the panel.

> **Its images are not in the server's backup**, for the room they take. Keep what makes them, a repository and its Dockerfile, or a copy of them somewhere else.

## Add a registry

In a project, choose **Add service**, then **Image registry**, and give it a name, such as `images`. From the command line, that is `opsifier create tools/images --registry`.

It starts at once, and is closed to everyone: nobody can download or send anything until you give an access.

Its **Domains** tab gives it an address of its own, such as `registry.example.com`. That address goes in front of the name of every image, so choose it before other servers use it. Docker refuses to sign in to a registry without HTTPS: wait for the certificate.

## Give an access

On the **Accesses** tab, **New access** asks for:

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

For a service of Opsifier, enter the image's whole name as its **Image**, with the access's name and password in the two fields under it.

A layer of an image is sent in one piece, and has an hour to arrive. To be downloaded, it has half a day. A CDN or another proxy in front of the registry has to let requests that large and that long through.

## See what is there, and delete it

The **Images** tab lists the images, with their size, their last push and how many times they were downloaded. An image's page has its tags: the digest, the processors it is made for, the size, the date, and the services of this panel that use it. A service that asks for a tag that is no longer there is marked: it goes on running the image it has, and can't download it again.

**Delete** removes a tag, once you type it again. The panel knows which of its own services use it. It can't know about the other servers: one that has the image goes on running it, and can no longer download it.

- What a deleted tag took on the disk is freed later, by a pass that runs every hour and leaves alone what was sent in the last day.
- Sending a tag again replaces it, and **keeps what it named before**, which a server may still ask for by its digest. That room is not freed yet: give each version a tag of its own when you can, so that you can delete the old ones.

## Who can do what

A viewer of the project sees the images, an operator deletes tags, and a maintainer gives, changes and takes back accesses, signed in to the panel: no API key can.

On a [protected server](DOMAINS.md#protected-servers), whose sites ask for a password, a registry is not behind that one. Docker sends one identity, and the registry always asks for its own.

When the registry moves to another project, its accesses keep working, since servers rely on them, and the people of that project see and manage them from then on.

## Keep the images on a disk of their own

Images grow with every version. A registry takes a disk of its own, mounted on the folder of its volume. Its **Overview** then shows the room left on that disk.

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

- It keeps every version: nothing deletes the old ones for you.
- It has no second copy elsewhere, and [moving it to another server](NODES.md#7-move-to-another-server) stops it while its images are copied.
- A wrong password costs a second. Nothing blocks an address that tries many, nor [reports it](ATTACK_WATCH.md#what-it-doesnt-do). Passwords made by the panel are too long to be guessed.
- A copy of a project gets a registry that is empty and closed. The copy's services go on using the images of the first one.
