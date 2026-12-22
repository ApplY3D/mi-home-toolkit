# Development

## Desktop

Use [the project's Node.js and pnpm versions](../package.json), stable Rust
and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/)
for your platform. The [release workflow](../.github/workflows/release.yml)
lists the Ubuntu packages. Run the [desktop commands](../README.md#development)
from the repository root. CI and release builds use
`pnpm install --frozen-lockfile` so the install fails if the lockfile
needs updating.

## Browser

Install the same JavaScript dependencies, `wasm-pack` and the
`wasm32-unknown-unknown` Rust target.

```sh
pnpm start:browser
pnpm build:browser
```

The first command starts the web app. Neither command supplies the proxy.
This project has no verified proxy distribution to recommend. Check the
contract below with synthetic data before using a proxy you control.
Sign-in and cloud requests require a trusted proxy at `http://localhost:1304`.
It handles credentials, cookies and device data. Restrict access to the local
machine and trusted app origin. Sessions stay in memory. The browser receives
device tokens in the list and has no direct LAN control or saved accounts.

The [browser transport](../wasm-adapter/src/transport.rs) sends the upstream
path, query, method and body. The proxy must accept these request headers
and expose the response headers to the app across origins.

| Header | Value |
| --- | --- |
| `x-uproxy-target` | Upstream origin |
| `x-uproxy-headers` | JSON object of upstream request headers |
| `x-uproxy-headers-mode` | `exact` |
| `x-uproxy-redirects` | `manual` |
| `x-uproxy-expose-headers` | `extension-pragma` |

Return one exchange at a time with the upstream body and headers.
Use `x-uproxy-status` for the upstream status, `x-uproxy-redirect-location`
for a redirect and `x-uproxy-set-cookies` for a JSON array of individual
Set-Cookie values. The app follows redirects itself.

Serve `assets/miot/*.bin` as opaque bytes without `Content-Encoding: br`.
Deploy the matching WASM and [catalog](../specs/miot/README.md) together.

## Tests

```sh
pnpm typecheck
pnpm test --watch=false
pnpm test:browser
cargo test --locked --workspace --manifest-path src-tauri/Cargo.toml
node --test scripts/check-version.test.mjs scripts/miot-specs.test.mjs
```

Browser tests build the web app first and need the [browser prerequisites](#browser). See [CI](../.github/workflows/ci.yml)
for the full checks.

## Releases

Tauri reads the version from [package.json](../package.json). Keep the
[desktop crate](../src-tauri/Cargo.toml) and its [lockfile](../src-tauri/Cargo.lock)
in sync with a stable `X.Y.Z` version. Run `node scripts/check-version.mjs`.
The [release workflow](../.github/workflows/release.yml) runs CI before building
Windows, macOS and Linux bundles with locked dependencies.

Manual runs attach bundles to the workflow run, including when started from
a tag. Only pushing a new `v<version>` tag builds a release draft. Use a fresh
version with no existing draft or release. Check the source commit and all
four sets of assets before publishing. The workflow names release downloads
`MiHomeToolkit-<version>-<os>-<arch>` with their installer or archive
suffix. Expect two files per Mac architecture, two for Windows and four
for Linux, including `MiHomeToolkit-<version>-linux-x64.pkg.tar.zst` for Arch Linux.

## Generate icons

On macOS, use a 1024 × 1024 PNG. The ICO script also needs ImageMagick's
`convert`. Run in a scratch directory with copies of the scripts and image.

```sh
bash generate_icns.sh icon-1024.png
bash generate_ico.sh icon-1024.png
```

## Similar projects

[python-miio](https://github.com/rytilahti/python-miio) ·
[Homey](https://github.com/jghaanstra/com.xiaomi-miio/) ·
[miio-proto](https://github.com/johnlepikhin/miio-proto) ·
[homebridge-miot](https://github.com/merdok/homebridge-miot) ·
[node-mihome](https://github.com/maxinminax/node-mihome) ·
[Xiaomi Cloud Tokens Extractor](https://github.com/PiotrMachowski/Xiaomi-cloud-tokens-extractor)
