<div align="center">

  <img src="./src-tauri/icons/128x128.png" width="64" alt="">
  <h1>Mi Home Toolkit</h1>

</div>

<a name="download"></a><a name="features"></a>

[Download the desktop app](https://github.com/ApplY3D/mi-home-toolkit/releases)
for Windows, macOS or Linux.

- Control compatible Mi Home devices over LAN or Xiaomi Cloud.
- Turn Yeelight LAN control on or off for supported lights.
- Check sensor readings and pin shortcuts to device cards.
- Find IP addresses and device tokens, or send raw commands.

<p align="center">
  <img src=".github/images/devices-screen.png" width="800" alt="Six device cards with the desk lamp’s Yeelight LAN control switch off">
</p>

<a name="usage"></a><a name="1-login"></a><a name="1-sign-in"></a>

## Sign in

Choose your Mi Home server. Sign in with your password or a [QR code](docs/usage.md#sign-in).
To scan it, tap **+ → Scan** in Xiaomi Home and confirm on your phone.

[**Remember me**](docs/usage.md#saved-accounts) lets anyone using your OS
account reopen the session. To remove it, **Sign out**, then **Forget**.

<p align="center">
  <img src=".github/images/login-screen.png" width="800" alt="One saved account above the empty sign-in form">
</p>

<a name="2-use-the-app"></a>

## Devices

Open a device and choose **Edit card** for shortcuts or **Device info**
for connection details.

<p align="center">
  <img src=".github/images/device-info.png" width="800" alt="Desk lamp details with Yeelight LAN control on, a local miIO reading and a masked token">
</p>

Under [**Settings → Device control**](docs/usage.md#local-control),
**Auto** tries local control first, then Xiaomi Cloud. **LAN only** keeps
commands local. Sign-in and the device list still use Xiaomi Cloud.

The toolkit uses Xiaomi miIO for local commands.
[Yeelight LAN control](docs/usage.md#yeelight-lan-control) enables a separate
protocol that lets other apps on your network control the bulb without a password.

<a name="3-raw-commands"></a>

## Raw commands

Check the route and parameters under **Device info → Send raw command**.
Commands can disable devices. **Stop waiting** cannot recall them.

<p align="center">
  <img src=".github/images/execute-command.png" width="800" alt="Xiaomi Cloud returns OK for a set_ps command"><br>
  <em>Turning off Yeelight LAN control via Xiaomi Cloud (simulation).</em>
</p>

<a name="3-troubleshooting"></a>

[Usage guide](docs/usage.md) · [Troubleshooting](docs/usage.md#troubleshooting) · [Device limits](docs/limits.md)

<a name="desktop"></a><a name="install-dependencies"></a><a name="run-on-dev-mode"></a><a name="build"></a>

## Development

[Desktop prerequisites](docs/development.md#desktop)

```sh
pnpm install
pnpm tauri dev
```

Build with `pnpm tauri build`.

<a name="browser"></a><a name="why-desktop-app"></a>

The [browser build](docs/development.md#browser) uses Xiaomi Cloud only
and requires a trusted local proxy that handles sign-in data.

<a name="tests"></a><a name="generate-icons"></a><a name="generate-icons-scripts"></a>
<a name="refresh-public-miot-specifications"></a><a name="similar-projects"></a>

[Tests](docs/development.md#tests) · [Releases](docs/development.md#releases) · [Icons](docs/development.md#generate-icons) ·
[MIoT catalog](specs/miot/README.md) ([refresh](specs/miot/README.md#refresh-public-miot-specifications)) ·
[Similar projects](docs/development.md#similar-projects)
