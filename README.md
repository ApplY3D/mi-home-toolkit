<div align="center">

  <img src="./src-tauri/icons/128x128.png">
  <h1> Mi Home Toolkit</h1>

</div>

Control compatible Mi Home devices from your computer. The desktop app
can reach devices directly on your home network or use Xiaomi Cloud.

## Features

- Sign in with a password or QR code and complete Xiaomi verification.
- Search devices, check readings and choose shortcuts for each card.
- Adjust supported lights, fans, air purifiers and humidifiers.
- Control individual outlets and wall switches on supported devices.
- Inspect device details, reveal a token or send a raw command.
- Manage the separate Yeelight LAN control setting on supported lights.

## Usage

### 1. Sign in

Only one desktop instance can use the same app data directory at a time.
If you launch it again, the second copy exits. Use the window already open.

Sign in with your Xiaomi account and choose the server location for your devices.
Leave **Remember me** unchecked to use the session only until the app closes.
On a trusted computer, check it to keep the session in macOS Keychain, Windows
Credential Manager, or a persistent Linux Secret Service. This protected session
may include an account renewal token. The app keeps a local list of masked
account IDs and regions, plus the card shortcuts you choose for each saved
account. It never saves your password. Without a saved account, and in the
browser build, card shortcuts last only until you sign out.

At startup, the app checks the last selected saved session by requesting its
device list. If Xiaomi reports an expired session, the app tries to renew it
when Xiaomi has supplied a renewal token. It verifies the new session with a
device list request and never repeats a device command. If verification fails,
retry from the account picker or sign in again.

- **Switch account** lets you choose a saved session or sign in with a password.
- **Sign out** stops automatic sign-in. Anyone using this OS account can still
  select a saved session.
- **Forget** removes that saved session from this computer. Sign out first to
  forget the current account.

![Login Screen](.github/images/login-screen.png)

### 2. Use the app

Search **Devices** by name, model, IP address or device ID. Press Escape in
the search field to show all devices again. Search filters the current list
on this computer.

Open a device to see its readings and controls. For example, a humidifier
can show both the measured humidity and an adjustable target. A plug's
indicator light is separate from the outlet. Open the panel to switch an
outlet or an individual wall switch.

Use **Edit card → Choose shortcuts** to pin a setting. Check the service,
property and address (for example, **#71.4**) when names repeat. Generic
settings appear on the card only if you add them. If a control becomes
unavailable, its shortcut stays hidden until the control returns.

If a setting can't be verified, it stays read-only or appears only under
**Device info → Reported values**.

**Vendor** marks a setting from the device maker’s specification. The panel
shows the service, property and address. If the maker leaves a description
blank, the app shows the name from the specification’s identifier. A control
needs an exact model release and a readable, writable switch, list or numeric
range with a valid current value. The app checks the value again before
sending. List options keep the maker’s labels and codes. Enter delays in the
unit shown, such as milliseconds (ms) or weeks. Only change values you
recognize. A number without a unit can represent several options at once.

Switches, selections and sliders send when you finish the gesture. For
an exact number, press **Enter** or **Done** to send. Leaving the field or
pressing **Escape** cancels the edit.

Open a light to pick a color temperature under **Warmth**. The presets match
the range and step each light supports. **Device info** separates the device list’s
online status from the latest status check. A local candidate still needs
to answer. Refresh the list to update firmware and Wi-Fi signal.

On desktop, choose **Settings → Device control**. The choice applies to every
account and survives restarts.

- **Auto** tries Xiaomi miIO on the local network first. If a local read fails,
  it uses Xiaomi Cloud. A change can switch routes only if the app knows the
  command was never sent. A missing acknowledgement never triggers a replay.
- **LAN only** uses local miIO or shows the device as unavailable. Sign-in and
  the device list still use Xiaomi Cloud. The app skips scheduled catalog
  checks. It can request public specifications on demand for missing models.
  Classic bulb control works without a catalog.
  Use **Refresh** to update the device list after a network change.

Open **Device info → Reveal** to see a device token when Xiaomi supplies
one for an individual device. **Hide** or close the panel to mask it again.
Desktop list and refresh responses omit the token value. Only Reveal asks
the native inventory for that one token, without a network request. The
browser build still receives tokens in its device list.

Compatible individually owned Wi-Fi devices use the existing Xiaomi
device token automatically in native memory. Revealing it is optional.
macOS may ask for local network access.
The app uses the private address from the device list, checks that it is on
a directly connected subnet and verifies the device's reply before each change.
There is no network scan or router identification. Refresh the device list
if the device has moved to a new address.

For other Wi-Fi devices with a published MIoT model identifier, the desktop
app uses a verified specification to read up to 18 numeric or boolean
properties locally, in batches of six. **Auto** stays on Xiaomi Cloud if a
local read would leave out fields, supported actions or Yeelight controls.
**LAN only** prioritizes settings and their required readings, then measurements.
**Device info** shows how many text fields and additional readings were omitted.
If the device answers only part of a local request, the values are read-only.
Local changes require a complete check of the same fields before sending.
Outlet and wall switch controls require an exact specification match from
the device list. Actions still require the cloud. Local MIoT
control has been tested with simulated devices. Firmware support varies,
even when the same properties work in Xiaomi Cloud.

When the signed device list gives an exact model and full MIoT type, including
version, the app can use the matching built-in specification immediately.
Controls still require a current device reading. A public registry outage alone
doesn't disable a matching built-in specification, even after a restart.
Older, missing, unpinned or conflicting definitions use the online lookup.
Downloaded definitions need verification in the current session of the app
before they can authorize changes. Local control can keep using those verified
definitions during a registry outage until their original deadlines.

The classic color bulb mapping covers `yeelink.light.color3`, `color4` and
`color5`. Firmware must answer the local status request. Only supported
values receive controls. The card checks again after a change and refreshes
about every 30 seconds while visible. Changes from another app can take
until the next refresh to appear because miIO does not provide the previous
push notifications.

In **Auto**, the app checks the separate Yeelight **LAN control** setting
through Xiaomi Cloud, even when miIO controls the bulb locally. The card
shows the switch only when the setting is off. Use **Device info** to turn
it off again or **Set up LAN control** to enable it for several lights.
Leave it off unless another app needs it. Local miIO works independently.

Open a device to see its controls. When a local bulb reports a previous color
or white temperature, choose **Use previous color** or **Use white** to
restore it. The bulb remembers the value. This shortcut requires a local
connection and won't send a cloud command if the bulb disconnects.

Open **Readings** or **More readings** to see additional values grouped by
service. The two numbers beside a value identify its service and property.
**No control** means the device lists a setting that the app can show but
cannot change. Expanding the list uses the last report.

Adjust a slider and release it to send the change. The card keeps your
choice visible while it checks the device. Cloud reports can lag behind.
If the result is uncertain, check the device or refresh its status.

![Device cards with light controls, a fan, a plug and sensor readings](.github/images/devices-screen.png)

### 3. Troubleshooting

- **Device info → Reported values** shows the last device report. Use the
  refresh button there to check whether a change took effect. The last
  read time records when this card received values. If a cloud batch fails
  or a field reports offline, completed values stay read-only. **Retry status**
  checks again. Fields beyond the first 70 are counted separately.
- **Device info → Refresh specification** checks the registry and the selected
  definition online. A changed or withdrawn release invalidates old controls.
- **Settings → Clear cache** removes downloaded specifications, the registry
  and recorded conflicts. It forces online lookup until the app restarts.
  Built-in files, saved accounts, layouts and control preferences stay in place.
- **Device info → Send raw command** uses Xiaomi Cloud, even when the last
  read was local. Selecting an example fills in the method and parameters.
  Only **Send** runs the command. Check both fields first, as some commands
  can change device settings.

![A read command example for a plug, ready to inspect before sending](.github/images/execute-command.png)

## Download

[Releases](../../releases)

Choose **Settings → Check for updates** to compare the installed version
with the latest published stable release. This sends a single request
directly to GitHub without cookies, account or device data. Reopen Settings
to check again. If an update is available, **View on GitHub** opens the
release in your browser and stays available while the device list is open.
The app never checks at startup or installs updates.

## Development

Install the project dependencies with `pnpm install --frozen-lockfile`.

### Desktop

```sh
pnpm tauri dev
pnpm tauri build
```

### Browser

The browser build uses Xiaomi Cloud through a trusted local proxy at
`http://localhost:1304`. The proxy must support the request and response
headers used by the [browser transport](wasm-adapter/src/transport.rs).
The app keeps sessions in memory. Saved accounts and direct local control
are desktop features.

With `wasm-pack` and the `wasm32-unknown-unknown` Rust target installed,
use the browser scripts to start development or build the web app.

```sh
pnpm start:browser
pnpm build:browser
```

### Tests

```sh
pnpm test --watch=false
pnpm test:browser
cargo test --locked --workspace --manifest-path src-tauri/Cargo.toml
```

### Refresh public MIoT specifications

Search [routes.json](specs/miot/routes.json) by model to find the bundled
version, file and line. [Read the definition and compare it with the public
original](specs/miot/README.md) using Node.js built-ins without running project code.

Desktop builds embed the [compressed catalog](specs/miot). Browser builds
embed the manifest, index and compiled lookup in WASM and fetch individual shards
from the app origin as needed. Serve `assets/miot/*.br` as opaque binary
files without `Content-Encoding: br`. Deploy matching assets and WASM
together. Both builds verify lengths and SHA-256 before decoding a shard
and run the same Rust parser and release checks.

The app checks the public registry in the background at sign-in and hourly
while signed in and visible outside **LAN only**. A recent registry skips
that request for seven days. Requests share work and back off on failure.
Even an expired record can rule out a built-in match. The app remembers
conflicting or invalid definitions separately from the rotating download
cache when storage is available. A registry check cannot detect a changed
body under unchanged release metadata. Use **Refresh specification** to
check that document. Online checks never replace the built-in files.

To regenerate those files, run these commands from the repository root with
the project's Node version. Only the last command contacts miot-spec.org.

```sh
node --test scripts/miot-specs.test.mjs
node scripts/miot-specs.mjs verify --skip chuangmi.gateway.ipc011
node scripts/miot-specs.mjs update --skip chuangmi.gateway.ipc011
```

The December 20, 2026 snapshot comes from the public MIoT v2
[`instances?status=released`](https://miot-spec.org/miot-spec-v2/instances?status=released)
and `instance?type=<exact URN>` endpoints. Of 16,660 releases, 15,312
latest documents are stored. Older versions have no body. The remaining
latest response for `chuangmi.gateway.ipc011` v1 was malformed. Omit
`--skip` to retry it on update or require complete coverage on verification.
The script refuses to skip a previously available or changed release.

An update fetches the index once and reuses validated shard entries or
plain JSON with SHA-256 sidecars in `../mi-home-spec-cache` (override with
`--cache DIR`). Identity includes model, numeric version, full type and
timestamp. The registry provides no body checksum. Add `--refresh MODEL`
to refetch an unchanged release. Use `--index FILE` with a saved plain
registry for an offline update that fails on cache misses.

Requests run serially at least three seconds apart, with a 30-second
timeout and up to two retries on transient errors. Long Retry-After
delays stop the run. HTTP supports identity, gzip, zlib deflate and
Brotli. Local shards always use Brotli. The script checks sizes, hashes,
single-line UTF-8 JSON, device identity and service structure. The Rust
parser still decides which definitions the app accepts.

Keep one updater running at a time. It checks the entire staged catalog
before replacing the previous directory. If interrupted between renames,
the next update restores `specs/miot.previous`. Restore damaged manifest,
index or routing files from Git before retrying. Review the catalog diff
and commit only the compressed files and metadata under `specs/miot`.
The updater preserves the adjacent README. It can also import the previous
binary lookup from a format 1 catalog and reuse its checked bodies offline.

### Generate icons

```sh
bash generate_icns.sh icon-1024.png
bash generate_ico.sh icon-1024.png
```

## Similar projects

- [[Python] python-miio](https://github.com/rytilahti/python-miio) - [pypi](https://pypi.org/project/python-miio/)
- [[Node.js] Homey app for Xiaomi Mi Home devices](https://github.com/jghaanstra/com.xiaomi-miio/)
- [[Rust] miio-proto](https://github.com/johnlepikhin/miio-proto) - [crate](https://crates.io/crates/miio-proto) - control Xiaomi devices over WiFi/UDP
- [[Node.js] homebridge-miot](https://github.com/merdok/homebridge-miot) - [npm](https://www.npmjs.com/package/homebridge-miot) - supports multiple protocols such as MiCloud and Miio
- [[Node.js] node-mihome](https://github.com/maxinminax/node-mihome) - [npm](https://www.npmjs.com/package/node-mihome) - supports multiple protocols such as MiCloud, Miio, and Aqara (ZigBee)
- [[Python] Xiaomi-cloud-tokens-extractor](https://github.com/PiotrMachowski/Xiaomi-cloud-tokens-extractor)
