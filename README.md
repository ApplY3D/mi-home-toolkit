<div align="center">

  <img src="./src-tauri/icons/128x128.png">
  <h1> Mi Home Toolkit</h1>

</div>

A versatile tool for managing Mi Home smart devices.

## Features

- View device information, such as `token`, `ip`, `did`
- Read, enable and disable LAN Control on supported Yeelight devices
- Execute device commands
- Handle login for 2FA-enabled Xiaomi accounts
- Solve captcha during login

## Usage

### 1. Login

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

On supported Wi-Fi Yeelight cards, choose **Read LAN Control**. Firmware
support varies. Enable or Disable appears only after Xiaomi Cloud reports
the current setting. Enabling it allows control from the local network.

Open **Readings & actions** to see supported lighting controls. Adjust a value
and choose **Apply**. The toolkit sends one change and checks the reported
value once if the cloud acknowledges it. Cloud data may be cached. Check the
light itself if the result is uncertain. On devices with both MIoT and
Yeelight controls, choose **Refresh readings** after a MIoT change to
update the Yeelight controls.

![Devices screen](.github/images/devices-screen.png)
![Execute command](.github/images/execute-command.png)

## Download

[Releases](../../releases)

## Install dependencies

```sh
pnpm i
```

MiHomeToolkit Windows / MacOS app.

## Run on dev mode

```sh
pnpm tauri dev
```

## Build

```sh
pnpm tauri build
```

### Generate icons scripts

```sh
sh generate-icns.sh <path-to-icon 1024x1024px>
sh generate-ico.sh <path-to-icon 1024x1024px>
```

## Why desktop app?

It's not feasible for browser use due to the inability to read response headers within the browser environment

## Similar projects

- [[Python] python-miio](https://github.com/rytilahti/python-miio) - [pypi](https://pypi.org/project/python-miio/)
- [[Node.js] Homey app for Xiaomi Mi Home devices](https://github.com/jghaanstra/com.xiaomi-miio/)
- [[Rust] miio-proto](https://github.com/johnlepikhin/miio-proto) - [crate](https://crates.io/crates/miio-proto) - control Xiaomi devices over WiFi/UDP
- [[Node.js] homebridge-miot](https://github.com/merdok/homebridge-miot) - [npm](https://www.npmjs.com/package/homebridge-miot) - supports multiple protocols such as MiCloud and Miio
- [[Node.js] node-mihome](https://github.com/maxinminax/node-mihome) - [npm](https://www.npmjs.com/package/node-mihome) - supports multiple protocols such as MiCloud, Miio, and Aqara (ZigBee)
- [[Python] Xiaomi-cloud-tokens-extractor](https://github.com/PiotrMachowski/Xiaomi-cloud-tokens-extractor)
