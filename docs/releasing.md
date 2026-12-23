# Releasing

- Nothing in CI publishes. Store releases are manual: bump `version` in
  [package.json](../package.json), run `pnpm run build`, and upload the
  `dist/*.zip` files to the Chrome Web Store and Firefox Add-ons.
- Each store upload burns its version; never reuse one.
