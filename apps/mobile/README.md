# The Opsifier app

The Opsifier app for iPhone and Android follows and runs the services of Opsifier panels, and changes a
project by talking to the Studio's agent. It is built with Expo (SDK 58, React Native 0.88) and Expo
Router, and shares the API client and contract with the rest of the repository (`packages/client`,
`packages/contract`).

## What it does

- **Overview**: what needs attention, CPU, memory and disk of each server, storage, known
  vulnerabilities, the watch for attacks, the server's own backup.
- **Projects**: create, duplicate, move to another server, give an end date, share the variables and the
  access. A service comes from an image, a GitHub repository, a database engine or a template.
- **A service**: deploy, restart, stop, live and searched logs, figures over time, and a page for each
  of its deployments and versions, backups, scripts, vulnerabilities, checks of its pages, source,
  variables, domains, access, redirects, maintenance page, resources and storage.
- **Studio**: conversations with the agent, with pictures and files, and another model for one under way;
  the live preview, where an element is pointed at or a text changed; the clients' remarks and links;
  versions.
- **Requests for approval**: what a program with an API key asked a person for, read and answered in the
  same words as on the web. The home tab lists those that wait, and its badge counts them.
- **Settings**: the panel's domains, certificates, notifications, accounts, version and update, and the
  devices signed in.

Some work stays in the web app, which has the room for it: a Compose file, a new template, the file
editor and the terminal, a box's packages and repository, adding a server, inviting an account, a
domain's DNS records, restarting the proxy, and going back to an earlier version of the panel.

## How it signs in

The app never sees a password. It signs in the way `opsifier login --web` does:

1. It asks the panel with `POST /api/v1/auth/cli/start` and `kind: "mobile"`.
2. The panel's approval page opens in the phone's browser. The person signs in there as usual, with
   their two-factor code, checks that the code matches, and approves.
3. The app collects the session with `POST /api/v1/auth/cli/token`. It keeps the session in the
   Keychain or the Keystore, readable only while the phone is unlocked and never backed up, and sends
   it as `Authorization: Session <token>`, and as the `opsifier-session.<token>` subprotocol on the
   panel's WebSocket.

The session lasts 30 days and starts over each day the app is used. A panel older than 0.24 refuses the
`kind` field: the app asks again without it, and the session lasts a day. The approval page sends the
browser back to `opsifier://auth/done`, which carries no secret.

The app offers only what the panel says the person may do (`GET /api/v1/auth/identity`), connects only
over HTTPS (plain HTTP only in a development build), and can lock itself behind Face ID, Touch ID or
the phone's biometrics. With the lock on, the phone's app switcher shows nothing of what the app shows.

## The Studio's preview

The preview is a web view that keeps nothing between two openings. It never gets the session: the app
asks the panel for an address good once (`POST .../studio/preview/open`), for the account signed in,
and opens that. It stays on the preview's own host; another site's link opens in the phone's browser. A
panel older than the app has no such address, and the preview then opens in the browser too.

A page shown there can reach for the photos, the camera or the microphone: a file field, a picture
pressed for long. iOS closes an app that has no text to show at that moment, so `app.json` and
`locales/` hold one for each, and a test keeps them there. Android's app asks for no microphone.

## What a message carries

A picture leaves the phone as a smaller JPEG, without the place where it was taken; a file, as it is. The
phone's pickers put a copy of each in the app's cache: `src/state/copies.ts` removes it once it is read,
sent or left out, and what is left when the app starts. When the model runs at an outside provider, the
app names it and asks before the first message (`src/features/studio/provider.ts`), as the App Store
requires. The privacy page of the site says all this: change both together.

## Where things are

- `app/`: one file per route (Expo Router): the tabs, the sign-in, and one line for each screen that a
  feature holds.
- `src/features/`: one folder per feature (`studio`, `service`, `project`, `server`, `create`, `move`…):
  its screens, its texts and its tests.
- `src/lib/`: what the screens rely on, with no React Native in it, and so tested with the rest of the
  repository: reading an address, the sign-in, the WebSocket client, permissions, formatting.
- `src/state/`: storage, the query client and each server's shared state.
- `src/i18n/`: the English and French texts. A test checks that both have every key and the same
  placeholders. What the panel refuses, and what a program asks a person to approve, are told in the web
  app's words, read from its own dictionary.
- `src/ui/`: the panel's colours and the components the screens are made of.
- `modules/`: the little native code the app has of its own, which Expo links by itself.

## Working on it

From the repository's root, `bun install` once, then:

```sh
cd apps/mobile
bun run ios        # Expo Go in the iOS simulator
bun run android    # Expo Go on an Android emulator or device
bun run typecheck
```

The logic tests run with the rest: `bun run test` at the root, or `vitest run apps/mobile`.

Face ID needs a development build rather than Expo Go.

## Building and publishing

Builds run on Expo's servers (EAS), never on a developer's machine:

- `eas build --profile simulator` builds an iOS simulator app and an Android APK, with no store account.
- `eas build --profile preview` builds for testers' devices.
- A tag `mobile-v1.2.3` makes the `Mobile` workflow build both production apps and send them to
  TestFlight and to Google Play's internal track. The tag has to match `version` in `app.json`.
  Releasing to the public is done from App Store Connect and the Play Console.

Before the first build, someone with the Expo organization runs `eas init` here, which writes the
project's id into `app.json`, and `eas credentials` to let EAS hold the signing keys. The workflow needs
an `EXPO_TOKEN` in the repository's `mobile` environment. No key or certificate belongs in the
repository.

The identifiers `com.opsifier.app` and the `opsifier` scheme are final once the app is published.
