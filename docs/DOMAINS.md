# Domains and HTTPS

Every app on Opsifier gets an HTTPS address as soon as it is created. This guide covers that default address, your own domains and their certificates, paths, wildcards, and domains that lead to servers outside the panel.

> **Early development.** Opsifier is not ready for production yet. Try it on a server whose data you can afford to lose.

## The address every service gets

A new service is published as `<project>-<service>` under the server's service domain, with HTTPS, sending visitors to port 80 inside its container. The service domain is, by default:

- a name under `sslip.io` built from the server's IP address, which works with no DNS of your own;
- or a free `<id>.opsifier.dev` address, asked for under **Settings, Address**. A person approves each request. The server then gets its own name and one wildcard certificate, so its hostnames are not written one by one to public certificate logs;
- or a domain of your own, under **Settings, General, Service domain**. It needs a wildcard DNS record, such as `*.apps.example.com`, pointing at the server.

## Use your own domain

1. **Point it at the server.** Add a DNS `A` record for the hostname with the server's IP address, which the **Domains** page shows. Ports 80 and 443 must be open.
2. **Add it to the service.** On the service's **Domains** tab, choose **Add domain** and fill in:
   - **Hostname**: the full name, such as `shop.example.com`. A name typed with accents or in another script is turned into the form DNS uses.
   - **Port**, under **Destination inside the service**: the port the app listens on inside its container. **Choose** lists the ports its image declares.
   - **HTTPS**: on, the proxy sends plain HTTP to HTTPS and asks for a certificate.
3. **Wait for the certificate.** The domain answers as soon as it is saved, with no deployment. On the **Domains** page it reads **Waiting for a certificate**, then **Certificate issued** once Let's Encrypt has checked the name over HTTP, which usually takes seconds.

Let's Encrypt writes to the address under **Settings, General, Let's Encrypt** before a certificate expires. The proxy renews certificates by itself.

A service can have several domains. **Make primary** chooses the one **Open this site** opens.

## Route a path

A domain can route a path only, such as `/api`, so that several services of one project share a hostname. Only that path and what is below it reach the service: `/api` never answers for `/apix`, and `/api` and `/api/` mean the same.

- **Remove the path**: the service receives `/users` rather than `/api/users`.
- **Destination path**: added in front of the path the app receives, when it is not `/`.

Two routes that could answer the same request are refused unless they belong to one project. Another project cannot add a longer path under your hostname, nor a wildcard over it.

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

## Middlewares

A domain's **Middlewares** tab applies Traefik middlewares by name, with an optional `@provider`, such as rate limits or headers defined under **Settings, General**, menu **Traefik**, **Custom configuration**. Names starting with `opsifier-` belong to the panel.

## Redirects, passwords and maintenance

Each service has tabs of its own for what happens in front of it:

- **Redirects**: send one address to another, for example `www.example.com` to `example.com`.
- **Security**: ask for a user name and password before the site opens.
- **Maintenance**: show a maintenance page while you work.

## Let some requests skip a service's password

A service with users under **Security** asks for a password with every request, and some requests can't give one: a form that a front end sends from the visitor's browser, the check a browser makes before sending a request to another site (a CORS preflight), or a webhook. **Security, Exceptions** lets them through without it:

- **Method on a path**: the requests sent with that method to one path, such as `POST` on `/webform_rest/*` for forms and `OPTIONS` there for the browser's check. A method always comes with its path: most sites answer a `POST` or an `OPTIONS` to any page with that page, and frameworks such as Symfony (Drupal included), Laravel and Rails read a header or a form field as the real method, so a method on its own would open every page. The proxy also takes those headers off the requests it lets through this way.
- **Path**: exactly that path, such as `/webform`, or everything under it, written `/webform/*`, whatever the method.
- **IP range**: one address, or a range such as `203.0.113.0/24`, no wider than `/8`, or `/28` with IPv6.
- **Domain**: every request to one of the service's domains. Its other domains still ask, and the **Domains** tab marks the ones that don't. The exception goes when the domain is deleted, or when it takes another name.

One exception is enough: a request any of them matches goes through. An exception only takes the password away, so the service answers on the same domains and paths as before, with the same redirects and middlewares. With no users, everything goes through anyway: exceptions are kept, and apply again once a user is added.

On a server that is not in production, a request an exception lets through still asks for the server's password, unless an exemption under **Settings, Purpose, Exemptions** lets it through too: see [Protected servers](#protected-servers).

## Reach a service from another one

On the **Domains** tab, each domain shows after → the address the proxy sends it to, such as `http://shop_api:8080/`. The project's other services reach the service there, straight over the project's own network: the proxy is not in the way, so there is no password from **Security**, no redirect and no certificate. A call from one app's server to another, such as a front end that renders its pages from an API, can use it; a request from the visitor's browser can't, and goes to the public domain.

An app called this way sees the internal name as its address. One that builds absolute links from it, for canonical links, alternate languages or a sitemap, needs its public address from its own settings, or from `X-Forwarded-Host` and `X-Forwarded-Proto` headers sent with the call, if it trusts them from the project's network.

## Domains that lead outside the panel

The **Domains** page lists every hostname the server answers for, with the state of its certificate. Its **Add domain** can also lead to something the panel does not run: choose **Custom** as the destination, and give one or more server addresses, each with a weight to share the traffic. The same HTTPS, path, wildcard and middleware settings apply.

## Certificates

**Settings, Certificates** lists what the proxy holds: each certificate's domain and other names, its resolver, its issuer and the time left. **Remove** makes the proxy forget one and restart; a new one is asked for the next time it is needed.

Certificates from a public authority are written to public Certificate Transparency logs, so a hostname on the server can be found even before anyone links to it.

## Protected servers

Until the server's purpose is production, every site on it asks for the server's password and tells search engines to stay away. The panel's own domains never ask for it, so deployment triggers and Git webhooks keep working. **Settings, Purpose, Exemptions** lets some requests to one service through without it, written as a service's [exceptions](#let-some-requests-skip-a-services-password) are: by path, by IP range, or by method on a path, such as `POST` and `OPTIONS` on the path that takes forms sent from another site. Move the server to production under **Settings, Purpose** when its sites should be public.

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
