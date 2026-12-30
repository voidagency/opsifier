# Domains and HTTPS

Every app on Opsifier gets an HTTPS address as soon as it is created. This guide covers that default address, your own domains, where their DNS leads and their certificates, paths, wildcards, and domains that lead to servers outside the panel.

## The address every service gets

A new service is published as `<project>-<service>` under the server's service domain, with HTTPS, sending visitors to port 80 inside its container. The service domain is, by default:

- a name under `sslip.io` built from the server's IP address, which works with no DNS of your own;
- or a free `<id>.opsifier.dev` address, asked for under **Settings, Address**. A person approves each request. The server then gets its own name and one wildcard certificate, so its hostnames are not written one by one to public certificate logs;
- or a domain of your own, under **Settings, General, Service domain**. It needs a wildcard DNS record, such as `*.apps.example.com`, pointing at the server.

## Use your own domain

1. **Point it at the server.** Add a DNS `A` record for the hostname with the server's IP address, which the **Domains** page shows. Ports 80 and 443 must be open. When your DNS is at AWS Route 53, [the panel can do it for you](#point-a-name-here-from-the-panel).
2. **Add it to the service.** On the service's **Domains** tab, under **Access**, choose **Add domain** and fill in:
   - **Hostname**: the full name, such as `shop.example.com`. A name typed with accents or in another script is turned into the form DNS uses.
   - **Port**, under **Destination inside the service**: the port the app listens on inside its container. **Choose** lists the ports its image declares.
   - **HTTPS**: on, the proxy sends plain HTTP to HTTPS and asks for a certificate.
3. **Wait for the certificate.** The domain answers as soon as it is saved, with no deployment. On the **Domains** page it reads **Waiting for a certificate**, then **Certificate issued** once Let's Encrypt has checked the name over HTTP, which usually takes seconds.

The proxy renews certificates by itself, starting a month ahead. Let's Encrypt no longer writes before one expires: [a notification channel](PRODUCTION.md#be-told-when-something-goes-wrong) tells you when a renewal is late.

A service can have several domains. **Make primary** chooses the one **Open this site** opens.

## Point a name here from the panel

With an access key to the account that holds your domains at AWS Route 53, the panel says where each name leads and sends it here, one name at a time. Each change can be put back.

### Connect the account

1. **Create a user in AWS IAM** for this panel alone, without access to the AWS console.
2. **Give it the policy the panel shows.** Under **Settings, DNS**, choose **Connect an account** and type the ID of each hosted zone the panel may change: the policy is written for those. It lets the key read these zones and change their `A`, `AAAA` and `CNAME` records, and nothing else, neither the mail of a domain nor the rest of your AWS account.
3. **Create an access key** for that user and paste it in the same form. The panel reads the zones with it before it keeps it, encrypted, and never shows its secret again.

Connecting, changing or removing an account takes an administrator signed in, not an API key. Once an account is removed, names go on leading where they do.

A zone can hold every record of a domain and still have no effect, when the domain's registrar names other servers. So the panel asks the domain which servers it uses, says so when they are others, and changes nothing in a zone nobody reads.

A domain you have just moved to Route 53 counts for the panel as soon as its registrar names the new servers. Some visitors go on asking the former ones, for up to two days: keep the old zone until then, and make the same changes in both.

### Send a name here

**Settings, DNS** lists the names this panel answers on in these domains, with those that don't lead here first. The **Domains** page and a service's **Domains** tab say it next to each domain that leads elsewhere.

1. **Add the name to its service**, as [above](#use-your-own-domain). The form can point it here at the same time.
2. **Choose Point here.** The panel says where the name leads and where it will, how long those who came recently can go on being sent where it led, and which other names go with it. It goes to the panel's own server, which passes visitors on to its [nodes](NODES.md#its-address), unless you choose another one.
3. **Point it.** The panel writes one record, waits for every server of the zone to answer with it, then for the certificate. If the certificate doesn't come, the log says so and the name stays where you sent it, until you put it back.

**Put back**, in the list of changes, gives a name the very records it had before its last change.

- A name without a record of its own follows a wildcard, such as `*.example.com`. Pointed here, it gets its own record, and the wildcard stays as it is for all the others.
- Other records under the same name, such as those for mail, stay as they are.
- A name whose record Route 53 chooses among several, by weight or by place for instance, has to be changed there.
- The panel's own address only ever leads to its own server.

An API key of an administrator, and so [the command line](CLI.md#where-names-lead) or a script, can do this too, within limits: one name at a time, only to a server of this panel, and only when something there answers on it.

### Bring sites over from another server

Go name by name, and leave the old server running:

1. Copy a site here and open it at [its default address](#the-address-every-service-gets).
2. Add its name to its service. Visitors still go to the old server. When the site goes on under a new name, have the old one [send them on](#keep-an-old-name-working) to it.
3. Point the name here, and open the site at its own name.
4. Leave the old site running for as long as the panel said its visitors could still be sent there, then go on with the next name.

Let's Encrypt gives [50 new certificates a week](https://letsencrypt.org/docs/rate-limits/) for all the names of one registered domain, such as `example.com` with everything under it. Once they are used up, a new name shows a warning in browsers until the next one can be had. For more names than that, [import a certificate](#use-your-own-certificate) for `*.example.com` first.

## Route a path

A domain can route a path only, such as `/api`, so that several services of one project share a hostname. Only that path and what is below it reach the service: `/api` never answers for `/apix`, and `/api` and `/api/` mean the same.

- **Remove the path**: the service receives `/users` rather than `/api/users`.
- **Destination path**: added in front of the path the app receives, when it is not `/`.

Two routes that could answer the same request are refused unless they belong to one project. Another project cannot add a longer path under your hostname, nor a wildcard over it.

## Keep an old name working

A site that changed its name still has links to the old one, in mails, documents and bookmarks. Add the old name to the same service, turn on **Send visitors on to another address** and give the new one, as a hostname alone. Every link to the old name then opens the same page at the new one, with its path and its parameters.

- **They are sent on before any password**, the service's own and [the server's](#protected-servers) alike, so that nobody types it twice: the new address asks for it, once.
- The old name needs its DNS and its certificate like any other domain. [Point it here](#send-a-name-here) in the same form.
- The site never sees the old name. An application that only accepts the hostnames it knows needs no change.
- Links go to `https`, unless the new address is a domain of the same service with HTTPS off.
- The answer is a temporary redirect, which browsers don't keep: change your mind whenever you like. A form sent to the old name arrives whole at the new one.
- The service's main domain can't send its visitors on, since it is the one that opens it. A domain others send their visitors to can't be deleted before they are changed, and when it takes another name, they follow.

It also serves for `www`: with `example.com` as the main domain, add `www.example.com` and send it on to `example.com`. For anything finer, such as one page to another, use the service's [redirects](#redirects-passwords-and-maintenance), which come after its passwords.

## Reach a container over HTTPS

When an app only speaks HTTPS inside its container, set the **Protocol** under **Destination inside the service** to **https**. The proxy then checks the container's certificate against the public hostname and the public authorities. Through the API, a domain can also give the name the container's certificate carries and your own authority's certificates, for a self-signed one: `upstreamServerName` and `upstreamCa`. A failed check answers `500`, and the reason is in the proxy's log, under **Settings, General**, menu **Traefik**, **Logs**.

## Wildcard domains

**Wildcard domain**, on the domain's **SSL** tab, makes it answer on every direct subdomain of its hostname as well; the bare hostname needs its own entry. HTTPS on a wildcard needs a certificate resolver that answers Let's Encrypt over DNS, which the default one cannot do. Add one with the proxy's own variables, under **Settings, General**, menu **Traefik**, **Environment**. With Cloudflare, for example:

```text
TRAEFIK_CERTIFICATESRESOLVERS_CLOUDFLARE_ACME_DNSCHALLENGE_PROVIDER=cloudflare
TRAEFIK_CERTIFICATESRESOLVERS_CLOUDFLARE_ACME_EMAIL=you@example.com
TRAEFIK_CERTIFICATESRESOLVERS_CLOUDFLARE_ACME_STORAGE=/var/lib/opsifier/traefik/acme.json
CF_DNS_API_TOKEN=<a token allowed to edit the zone's DNS>
```

Restart the proxy from the same menu, then give the resolver's name, here `cloudflare`, as the domain's **Certificate resolver**, on its **SSL** tab. Each DNS provider has its own variables: see [Traefik's list of providers](https://doc.traefik.io/traefik/https/acme/#providers). Keeping the same storage file as the default resolver lets **Settings, Certificates** list what it holds. Variables that would change how the panel runs the proxy, its providers, entry points and API, are refused.

A wildcard with HTTPS reads **Wildcard HTTPS not verified** until the proxy really holds its certificate.

With a wildcard certificate [of your own](#use-your-own-certificate), no such resolver is needed: import it, and give `letsencrypt` as the **Certificate resolver**.

## Middlewares

A domain's **Middlewares** tab applies Traefik middlewares by name, with an optional `@provider`, such as rate limits or headers defined under **Settings, General**, menu **Traefik**, **Custom configuration**. Names starting with `opsifier-` belong to the panel.

## Redirects, passwords and maintenance

Each service has tabs of its own for what happens in front of it:

- **Redirects**: send some addresses to others by rules, such as `/old-page` to `/new-page`. For a whole hostname, let [its domain](#keep-an-old-name-working) do it.
- **Security**: ask for a user name and password before the site opens.
- **Maintenance**: show a maintenance page while you work.

## Let some requests skip a service's password

A service with users under **Security** asks for a password with every request, and some requests can't give one: a form that a front end sends from the visitor's browser, the check a browser makes before sending a request to another site (a CORS preflight), or a webhook. **Security, Exceptions** lets them through without it:

- **Method on a path**: the requests sent with that method to one path, such as `POST` on `/webform_rest/*` for forms and `OPTIONS` there for the browser's check. A method always comes with its path: most sites answer a `POST` or an `OPTIONS` to any page with that page, and frameworks such as Symfony (Drupal included), Laravel and Rails read a header or a form field as the real method, so a method on its own would open every page. The proxy also takes those headers off the requests it lets through this way.
- **Path**: exactly that path, such as `/webform`, or everything under it, written `/webform/*`, whatever the method. An address under it still asks for the password when it holds a semicolon, a backslash, an encoded slash, a name that starts with two dots, or one of these encoded twice: the site could read it as a page outside that folder. A percent sign in a file's name is fine. Avoid the script that answers for a site, such as `/index.php/*`: many sites answer with any of their pages behind it, so it can open them all.
- **IP range**: one address, or a range such as `203.0.113.0/24`, no wider than `/8`, or `/28` with IPv6. An IPv4 address is written that way, not as IPv6. Avoid an internal one, such as `172.18.0.1`: when another proxy, a tunnel or a virtual machine takes the visitors in first, they can all seem to come from it. For a service on another server, it only counts for visitors who go [straight to that server](NODES.md#its-address).
- **Domain**: every request to one of the service's domains. Its other domains still ask, and the **Domains** tab marks the ones that don't. The exception goes when the domain is deleted, or when it takes another name.

One exception is enough: a request any of them matches goes through. An exception only takes the password away, so the service answers on the same domains and paths as before, with the same redirects and middlewares. With no users, everything goes through anyway: exceptions are kept, and apply again once a user is added.

On a server that is not in production, a request an exception lets through still asks for the server's password, unless an exemption under **Settings, Purpose, Exemptions** lets it through too: see [Protected servers](#protected-servers).

## Reach a service from another one

On the **Domains** tab, each domain shows after → the address the proxy sends it to, such as `http://shop_api:8080/`. The project's other services reach the service there, straight over the project's own network: the proxy is not in the way, so there is no password from **Security**, no redirect and no certificate. A call from one app's server to another, such as a front end that renders its pages from an API, can use it; a request from the visitor's browser can't, and goes to the public domain.

An app called this way sees the internal name as its address. One that builds absolute links from it, for canonical links, alternate languages or a sitemap, needs its public address from its own settings, or from `X-Forwarded-Host` and `X-Forwarded-Proto` headers sent with the call, if it trusts them from the project's network.

## Domains that lead outside the panel

The **Domains** page lists every hostname the server answers for, with the state of its certificate. Its **Add domain** can also lead to something the panel does not run: choose **Custom** as the destination, and give one or more server addresses, each with a weight to share the traffic. The same HTTPS, path, wildcard and middleware settings apply.

## Certificates

**Settings, Certificates** lists what the proxy holds: each certificate's domain and other names, its resolver, its issuer and the time left. **Remove** makes the proxy forget one and restart; a new one is asked for the next time it is needed. One you imported is marked **Imported**, and goes without a restart.

Certificates from a public authority are written to public Certificate Transparency logs, so a hostname on the server can be found even before anyone links to it.

## Use your own certificate

An administrator can import a certificate from elsewhere, for a site or for the panel itself: one your company's authority issued, or one you bought. A server that Let's Encrypt can't reach, as on a private network, needs one to serve its sites over HTTPS without a warning.

1. **Take the right files**, as PEM text:
   - the site's certificate, with the intermediate ones that lead to its authority. Authorities call the whole a full chain, or give the intermediate ones apart, as a chain or a bundle. The order doesn't matter, and the root isn't needed;
   - the private key the certificate was requested with, without a password: RSA from 2048 bits, or EC on the P-256 or P-384 curve.
2. **Check them.** Under **Settings, Certificates**, choose **Import a certificate**, paste both texts or choose their files, then **Check**. It shows the names, the issuer and the dates that were read, what browsers may object to, and what importing the certificate changes. Nothing has changed yet.
3. **Import it.** The proxy serves it for every name it has, as soon as it has read it. Your domains stay as they are, and nothing is deployed again. The proxy asks Let's Encrypt for nothing for these names.

Only the alternative names (SAN) count, as in browsers: a certificate that has a common name and nothing else is refused. `*.shop.example` is good for `www.shop.example`, but not for `shop.example`, nor for `a.www.shop.example`.

When the proxy already has a certificate of its own for one of these names, it has to forget it, which takes a restart: every site of the server is unreachable for a few seconds, or half a minute with many projects running. The check says so beforehand.

The key is kept encrypted, and in one file that only the server's `root` can read, which is where the proxy takes it. The panel never shows it again: keep your own copy.

### Convert the files

| What you have                                 | What to run                                                                                               |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| A `.pfx` or `.p12` file, for its certificates | `openssl pkcs12 -in site.pfx -nokeys -out certificate.pem`                                                |
| The same file, for its key                    | `openssl pkcs12 -in site.pfx -nocerts -nodes -out key.pem`                                                |
| A `.p7b` file                                 | `openssl pkcs7 -print_certs -in site.p7b -out certificate.pem`, with `-inform der` if the file isn't text |
| A `.cer` or `.der` file that isn't text       | `openssl x509 -inform der -in site.cer -out certificate.pem`                                              |
| A key with a password                         | `openssl pkey -in key.pem -out key-plain.pem`                                                             |

A recent OpenSSL refuses some older `.pfx` files, with `unsupported` in its message: add `-legacy` after `pkcs12`.

### Renew it

Nothing renews a certificate you imported. It reads **Expiring soon** from 30 days before its end. Import the next one in the same way: it replaces the earlier one when it has all of its names.

Once it has ended, the proxy goes on serving it and browsers refuse the site, until you import the next one or remove it. **Remove** hands its names back to Let's Encrypt.

### On a private network

A certificate from your company's own authority is only trusted on the devices where that authority is installed. On the others, browsers warn about the site. The panel's own [site checks](CLI.md#site-checks) trust public authorities only, so they fail on such a site.

### With several servers

Each server's proxy has its own certificates. Import one on the server its names lead to, chosen in the page's **Server** list. When the name of a [node's](NODES.md) site leads to the panel's server, that server's proxy answers visitors: import the certificate there.

When the panel [sends a site straight to its node](NODES.md#send-visitors-straight-to-a-node), it takes the certificate along, imported or not. It is marked **From another server** there until the node has one of its own, about a month before it ends. In any other case, moving a project doesn't move its certificates: import yours on the other server before its names lead there.

## Protected servers

Until the server's purpose is production, every site on it asks for the server's password and tells search engines to stay away. The panel's own domains never ask for it, so deployment triggers and Git webhooks keep working. **Settings, Purpose, Exemptions** lets some requests to one service through without it, written as a service's [exceptions](#let-some-requests-skip-a-services-password) are: by path, by IP range, or by method on a path, such as `POST` and `OPTIONS` on the path that takes forms sent from another site. From a terminal, `opsifier exemptions add` does it for a person signed in, and [asks one](CLI.md#ask-a-person) for a program that has a key. Move the server to production under **Settings, Purpose** when its sites should be public.

A browser that gave the right password is remembered on that site for a week. The proxy asks the panel about a request that carries no cookie of the server's gate: with the right password, the panel gives the browser that cookie, and every request carrying it goes through without the password. A browser sends a password typed once with what a page asks, but not with what the page's service worker asks; without the cookie, a site with a service worker, such as a progressive web app, asked for the password again and again.

- The cookie is good on its own site only, and for two weeks at most: its value changes every week, and as soon as the server's users change. Whoever was taken off the list is asked again, and so is everyone else, once.
- A site sees the cookie, as it sees all of its own cookies, but can't use it on another site of the server.
- The proxy takes the server's password off a request before it reaches a site. A request with the cookie reaches the site as it was sent otherwise, with a token of the site's own if it carries one.
- A request let through by an exemption, under **Settings, Purpose, Exemptions**, reaches the site exactly as it was sent, password included if the browser sends it: webhooks often sign their requests in that same header.
- A site that answers on every subdomain of a domain, and a route of your own whose rule names more than one host or can't be read for sure, keep the proxy's own check: the password is asked again with every request that comes without it.
- An address that tries 30 wrong passwords in five minutes waits; with IPv6, a whole /64 counts as one address.
- A browser not yet remembered goes through the panel. While the panel restarts, its request gets an error rather than the password prompt, and so does a script that sends the password with every request. Browsers already remembered, and scripts that keep the cookie between requests, don't depend on the panel.
- A service with users of its own, under **Security**, still asks for its own password with every request its exceptions don't let through. A request they let through still asks for a password, unless an exemption lets it through too.

Opened from the panel, a site lets you in without the password. **Open**, a domain's link and the sample app's link go through the panel, which hands your browser a pass good once, for a minute, on that one site. A page of the panel sends it at once, in a form, to the site's own address for passes, `/__opsifier/gate-pass`, which the proxy brings back to the panel: the pass becomes the same cookie the password gives, and you land on the page you opened. The pass is never in an address, so neither the site's pages nor your history nor a log ever holds it.

- Administrators get a pass for every site of the server, other accounts for the sites of the projects they can see, whatever their role. Anyone else is asked for the password, as before.
- The cookie names no one, as the password names no one: a browser let in keeps going in for up to two weeks, even if its account then loses the project or is deactivated. To shut someone out at once, change the server's password under **Settings, Purpose**: every cookie changes with it.
- A plain click uses the pass. A click with a key held, or the browser's own **Open link in new tab**, opens the site's address as it is: a browser that got in that week goes in again, any other is asked for the password.
- The link keeps the site's own address, to copy and send. Whoever opens that address is asked for the password unless their browser already got in that week, signed in to the panel or not: only the panel's own link skips it.
- A site's service worker that answers a form sent to the site by itself, rather than letting it through, keeps the pass from arriving: the page it shows instead is the site's own, and the password is asked as before. Service workers made with the usual tools, which answer pages from their cache, let a form through.
- A service with users of its own still asks for its own password: a pass only stands in for the server's.

## The panel's own address

**Settings, General, Panel domain** gives the panel a domain of its own, which must point at the server. Turn **Serve on IP** off and only its domains answer.
