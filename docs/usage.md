# Using Mi Home Toolkit

## Sign in

- **Password** — Use your email, phone number or Xiaomi account ID.
  Complete the CAPTCHA or two-factor verification by SMS or email if prompted.
- **QR code** — Choose **Sign in with QR code**. On desktop, choose
  **Show QR code**. The browser requests it immediately. Scan with
  **+ → Scan** in Xiaomi Home and confirm on your phone. Keep the code
  private. If it expires, choose **Get a new code**.

## Saved accounts

**Remember me** saves a session in your system credential store.
Leave it unchecked on shared computers. Anyone using the same OS account can
reopen it after **Sign out**. Choose **Forget** to remove it.

**Switch account** opens the account picker. Without a saved account,
card shortcuts last until sign-out.

## Device controls

Search by name, model, IP address or device ID. Open a device for its
controls and readings. These vary by model and firmware.

To pin an outlet switch, open the plug and choose **Edit card → Choose
shortcuts**. Select the switch (the indicator light is separate) and press
**Done**.

Release a slider to send a change. For typed values, choose **Set** or
press **Enter** or **Done**. Leaving the editor cancels the edit. Use a
decimal point if the app cannot distinguish a comma from a thousands separator.

For **Vendor** settings, check the unit and property number when names
repeat. A single value can change several options. Pin only settings
you understand. A tap on a pinned switch can change the device immediately.

## Device info

Compare **Device list** (Xiaomi’s online status) with **Status read**
(the app’s last check). **Reported values** lists actual readings.
**Capabilities** can include features your firmware lacks. For a bug report,
open **Diagnostic summary**, review the text, then choose **Copy**.

Use **Reveal** to see a token when available. Keep it private.
Local control works without revealing it.

## Local control

**Settings → Device control** applies to all desktop accounts.

- **Auto** uses local miIO where supported and Xiaomi Cloud if a local
  check fails or would omit controls.
- **LAN only** needs a compatible device you own on the same network.
  Sign-in and the device list still use Xiaomi Cloud. Missing specifications
  may download on demand. See [LAN limits](limits.md#lan-reads).

### Why miIO?

Xiaomi miIO uses tokens from the device list fetched after sign-in.
It works across compatible device types, so the toolkit doesn’t need
a separate protocol for lights.

Yeelight can push changes over TCP. The toolkit [polls eligible devices](limits.md#freshness-and-gestures)
about every 30 seconds while their cards are visible. Changes made
elsewhere can take time to appear, especially after a failed check.
To check now, refresh **Device info → Reported values**.

When you use a local switch or slider here, the toolkit checks the
result as soon as the device acknowledges the change.

### Yeelight LAN control

Support varies by model and firmware. Only enable the Yeelight protocol
if another app needs password-free access to the light on your network.

The toolkit checks individual Wi-Fi Yeelight lights through Xiaomi Cloud.
A switch appears only when the light reports On or Off. If a check fails,
refresh the card, open **Device info** or run setup to check again.
**LAN only** skips these checks.

**Settings → Show Yeelight LAN control on cards** applies to all cards.

- **Always** shows the switch in either state.
- **When disabled** (default) shows it only while Yeelight LAN control is off,
  regardless of bulb power.
- **Never** hides it and skips card checks for this setting. **Device info**
  and setup still check it when opened.

For several lights, choose **Set up Yeelight LAN control** in Settings
or at sign-in. Select the lights and confirm.

## Troubleshooting

- **App already running** — Only one copy can use the same app data folder.
  Return to the first window. If the app cannot open that folder, check its
  permissions and restart.
- **macOS blocks launch** — Desktop builds use ad hoc signing and are not
  notarized. Verify the download source and review the warning in **System
  Settings → Privacy & Security**. After an upgrade, macOS may ask again
  for Keychain or Local Network access.
- **Outdated device definitions** — **Settings → Clear cache** removes
  downloaded specifications. The bundled catalog remains available.

- **Sign-in failed** — Try your password instead of QR. For lockouts, see [Xiaomi account help](https://account.xiaomi.com/helpcenter/faq/en_US/01.guide/02.login/faq-3).
- **Missing device** — Check the server, clear the search with **Escape**
  and refresh the list. Refresh again after changing networks.
- **Stale reading** — Refresh **Device info → Reported values**.
- **Missing control** — Try **Device info → Capabilities → Refresh specification**.
  A pinned shortcut hides while its control is unavailable.
- **No command reply** — Check the device before sending again.
  If a LAN check fails before delivery, **Auto** may show Xiaomi Cloud
  for the next **Send**. The app never retries a raw command automatically.
  Closing the dialog while waiting does not recall the command.

## Updates

On desktop, the device list checks GitHub for a newer stable release at
most once every 24 hours, including in **LAN only** mode.
A download arrow on **Settings** means an update
is available. Open **Settings → View on GitHub** to download it.
The app never downloads or installs updates automatically.

Use **Settings → Check for updates** at any time. The browser build only
checks on request. Neither check sends your Xiaomi account or device data.
