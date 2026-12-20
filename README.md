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
outlet or an individual wall switch. Use **Edit card** to add a shortcut.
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
  the device list still use Xiaomi Cloud. MIoT property reads also need the
  public model catalog. Classic bulb control works without that catalog.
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

If the public registry goes offline, local MIoT control can continue with
a registry and specification verified since the app started. Their original
expiry dates still apply. After a restart, a cache clear or a failed check
of the specification itself, the app needs to verify the mapping again.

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
- **Settings → Clear cache** removes downloaded device specifications and the
  model catalog. The app fetches them again as needed. Saved accounts, card
  layouts and the device control preference stay in place.
- **Device info → Send raw command** uses Xiaomi Cloud, even when the last
  read was local. Selecting an example fills in the method and parameters.
  Only **Send** runs the command. Check both fields first, as some commands
  can change device settings.

![A read command example for a plug, ready to inspect before sending](.github/images/execute-command.png)

## Download

[Releases](../../releases)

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
