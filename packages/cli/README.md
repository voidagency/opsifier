# opsifier

The command line for an [Opsifier](https://opsifier.com) panel: an open-source control panel that deploys apps and databases on your own server.

It talks to the panel's API only, with the rights of your API key or of your own session, and nothing more.

```sh
npm install -g opsifier          # or: brew install --cask voidagency/tap/opsifier

opsifier login https://panel.example.com        # with an API key
opsifier login --web https://panel.example.com  # as yourself, approved in a browser

cd my-app
opsifier create shop/web --link
opsifier push --wait
opsifier logs -f
```

It also copies a whole project for a few days, works in boxes (PHP, Node.js, Python, Ruby), updates their packages and pushes their commits, scans images for known vulnerabilities, opens a site's pages in a real browser, runs a project's Playwright tests, and loads SQL files and archives. `opsifier help` lists the commands.

An AI agent that runs commands can use it too: there is a [skill](https://github.com/voidagency/opsifier/blob/main/skills/opsifier-cli/SKILL.md) for that.

Node 22.13 or later. The full guide: [docs/CLI.md](https://github.com/voidagency/opsifier/blob/main/docs/CLI.md).

Opsifier is before 1.0 and usable in production: [what to set up first, and what it doesn't do](https://github.com/voidagency/opsifier/blob/main/docs/PRODUCTION.md). Apache-2.0.
