# Contributing

## Setup

Use the Node version in [`.node-version`](./.node-version) and install dependencies:

```bash
pnpm install --frozen-lockfile
```

## Local Testing

```bash
pnpm run build
```

The build needs the `zip` binary on `PATH`.

- Chrome: `chrome://extensions` → enable Developer mode → Load unpacked →
  select `dist/chrome/`
- Firefox: `about:debugging#/runtime/this-firefox` → Load Temporary Add-on →
  select `dist/firefox/manifest.json`

## Validation

```bash
pnpm run verify
```

To include the offline worker restart test, put [putemu](https://github.com/putdotio/putio-emulator)
on `PATH` and run `PUTEMU=putemu pnpm run verify`; [the test](./tests/background.test.mjs)
checks the minimum in [.putemu-version](./.putemu-version).

Repo invariants live in the [Agent guide](./AGENTS.md#rules).

## Pull Requests

- When behavior changes, exercise the right-click flow in the affected
  browser and name it in the PR.
- Tests mock OAuth. When sign-in or recovery changes, also run the real flow
  in an isolated test profile; [the tests](./tests/background.test.mjs) state
  the expected behavior.
