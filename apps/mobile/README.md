# The Opsifier app

The Opsifier app for iPhone and Android follows and runs the services of Opsifier panels: their state,
what needs attention, CPU, memory and disk, live and searched logs, deployments, restarts, and the
panel's activity as it happens. It is built with Expo (SDK 58, React Native 0.88) and Expo Router, and
shares the API client and contract with the rest of the repository (`packages/client`,
`packages/contract`).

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
the phone's biometrics.

## Where things are

- `app/`: the screens, one file per route (Expo Router).
- `src/lib/`: what the screens rely on, with no React Native in it, and so tested with the rest of the
  repository: reading an address, the sign-in, the WebSocket client, permissions, formatting.
- `src/state/`: storage, the query client and each server's shared state.
- `src/i18n/`: the English and French texts. A test checks that both have every key and the same
  placeholders.
- `src/ui/`: the panel's colours and the components the screens are made of.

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
