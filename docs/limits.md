# Device limits and sources

The toolkit sets the budgets below to balance coverage, latency and memory.
Batch sizes and deadlines are local choices. The linked clients illustrate
other tradeoffs. Firmware and individual devices can impose tighter limits.

## LAN reads

[Fields::select and Plan::batches](../src-tauri/miio/src/miot/readings/local.rs)
limit each desktop MIoT status check to three batches of up to six
properties. The last batch can be shorter.

| Budget | What it bounds | Cost of raising it |
| --- | --- | --- |
| 6 properties per `get_properties` request | One reply, including per-property metadata | Larger packets may exceed the receiver or the device’s capacity. |
| 3 sequential requests per check | Up to 18 non-text properties on one device | Extra round trips delay the first report and lengthen write verification. |

[Catalog::check_local_plan](../src-tauri/miio/src/miot/readings/local.rs)
keeps **Auto** on cloud for omitted readings, specialized actions or
supplemental light controls. **LAN only** can select a subset. It tries
to fit settings together with their prerequisites, preserving typed
readings ahead of raw diagnostics. A unitless numeric range alone does
not give a reading priority over a complete setting.

In **LAN only**, expanding **Device info → Reported values** on a
device with a verified local report requests the remaining readable non-text
properties in sequence, up to six per request. These extra readings are
read-only. The app skips a failed batch and stops after two consecutive
failures or when you close the list. A regular status check
retains the time and extra readings for the same device and property plan.
Refresh with the list open to load them again. Automatic checks and write verification keep the same budget.

[Plan::issue and Fields::complete](../src-tauri/miio/src/miot/readings/local.rs)
can keep independent controls in **LAN only** when fields without a display hint
explicitly return Unsupported. All other requested
keys must return valid values. A missing row prevents grants. The failed
field and controls that depend on it stay disabled. Only those same keys
may still be unsupported at preflight. [Hub::write_property](../src-tauri/src/lan/miot.rs)
reads the selected fields again before sending and checks them afterward.
The [three-batch test](../src-tauri/src/state/tests/local/properties.rs)
counts three initial reads, three preflight reads, one setter and three
readback requests, excluding handshakes.

**Packet size.** The [miIO frame in Codec::encode](../src-tauri/src/lan/packet.rs) starts with
32 bytes including the checksum. Compare [python-miio’s Message](https://github.com/rytilahti/python-miio/blob/9a00e0888ef85f8d8d84888cabd9e46d1b0a18df/miio/protocol.py#L217-L242).
[Socket::receive](../src-tauri/src/lan/net.rs) accepts up to 2,048 bytes and
reserves one extra byte to detect overflow. For example, a simulated verbose
reply with 6, 10 or 18 results takes 784, 1,248 or 2,208 bytes respectively.
That example uses compact JSON, a ten-digit numeric `id` and a `result`
array. Each row has a ten-digit string `did`, `siid` 2, `piid` starting at 1,
`code` 0, `value` 23.45678901234567, `message` "success" and `updateTime`
1700000000. Sizes include frame and
block padding and exclude IP and UDP headers. [python-miio reads up to
4,096 bytes](https://github.com/rytilahti/python-miio/blob/9a00e0888ef85f8d8d84888cabd9e46d1b0a18df/miio/miioprotocol.py#L231-L242) on its command path.

**Time.** [Peer::open, Peer::call and Hub::begin_read](../src-tauri/src/lan/mod.rs)
allow 850 ms per receive, limit peer age to 5 seconds after hello and
normally suppress new reads for 10 seconds after a failed connection.
An explicit refresh can bypass the cooldown. At a hypothetical 400 ms per
round trip, six batches each way plus one setter take 5.2 seconds after
hello, even with zero processing time. Readback can therefore fail after
delivery. The app never retries a possibly delivered change.

**Other clients.** [Xiaomi Home for Home Assistant](https://github.com/XiaoMi/ha_xiaomi_home/blob/75b3acb6325a3a8d295688b13904737d6738a6a5/custom_components/xiaomi_home/miot/miot_client.py#L1750-L1769)
schedules one property per device per LAN refresh cycle.
[al-one’s local poll](https://github.com/al-one/hass-xiaomi-miot/blob/b7cdd6944781aac7173831cc718eb06035e0e12f/custom_components/xiaomi_miot/core/device.py#L1076-L1099) allows a configured chunk
or [chooses by mapping size](https://github.com/al-one/hass-xiaomi-miot/blob/b7cdd6944781aac7173831cc718eb06035e0e12f/custom_components/xiaomi_miot/core/device.py#L1984-L1999), e.g. 6 for 11
properties and 10 for 20. [python-miio’s mapping helper](https://github.com/rytilahti/python-miio/blob/9a00e0888ef85f8d8d84888cabd9e46d1b0a18df/miio/miot_device.py#L81-L94)
defaults to 15 per request.

## Cloud reads and concurrency

- [read_properties and property_rows](../src-tauri/miio/src/miot/readings.rs)
  select up to 70 eligible fields and request them in specification order,
  in up to five sequential batches of 14 per device. On larger individual
  devices the plan prioritizes controls together with their prerequisites.
  `readable` and `withheld` match released property names to leave out
  recognized secrets and identifiers for locations, accounts and networks.
  A raw command can still request them.
  An explicit property error can leave independent settings available.
  Missing rows and malformed replies cannot grant generic controls.
  The 256 KiB response cap and 56-row
  decoder guard bound untrusted input. They do not increase the request
  budget. A failed later batch leaves earlier values read-only.
- [Homebridge MIoT](https://github.com/merdok/homebridge-miot/blob/e2be59240bb510b2a5341190a31f6781c2744a5e/lib/protocol/MiotDevice.js#L10-L11) also defaults to 14 and
  [awaits each chunk](https://github.com/merdok/homebridge-miot/blob/e2be59240bb510b2a5341190a31f6781c2744a5e/lib/protocol/MiotDevice.js#L574-L588) to avoid busy errors.
  Xiaomi Home takes [up to 150 queued properties](https://github.com/XiaoMi/ha_xiaomi_home/blob/75b3acb6325a3a8d295688b13904737d6738a6a5/custom_components/xiaomi_home/miot/miot_client.py#L1656-L1671)
  per cloud pass and [reschedules remaining work](https://github.com/XiaoMi/ha_xiaomi_home/blob/75b3acb6325a3a8d295688b13904737d6738a6a5/custom_components/xiaomi_home/miot/miot_client.py#L1793-L1809).
  That queue can span devices.
- [ReadQueue.drain](../src/app/card/read-queue.ts) shares two slots across
  reads and allows a third for interactive work. After four priority
  overtakes, the next shared slot goes to the oldest ready task. The
  [inventory semaphore](../src-tauri/miio/src/miot/readings.rs) separately
  admits four concurrent cloud property reads per inventory. Extra calls
  return Busy. [Operation::begin](../src-tauri/miio/src/miot/readings/controls.rs)
  also serializes operations for the same device.
- [ReqwestTransport::new](../src-tauri/miio/src/reqwest_transport.rs) and
  [BrowserTransport::execute](../wasm-adapter/src/transport.rs) bound each
  HTTP exchange to 30 seconds. [Renewal::register](../src-tauri/miio/src/renewal.rs)
  shares an in-flight renewal and backs off for 30 seconds after a transient
  failure to avoid a burst of sign-in attempts.

## Catalog

- [AuthService](../src/app/auth.service.ts) schedules hourly checks while
  signed in and visible outside LAN only. [Catalog::prepare and select](../src-tauri/miio/src/miot.rs)
  allow seven days for a downloaded index and 30 days for a specification.
  Reusing a definition saves downloads, but controls still require current
  verification. [Entry::get_with](../src-tauri/miio/src/miot/cache.rs)
  coalesces requests and normally backs off 60 seconds after failure.
  [Xiaomi Home](https://github.com/XiaoMi/ha_xiaomi_home/blob/75b3acb6325a3a8d295688b13904737d6738a6a5/custom_components/xiaomi_home/miot/miot_spec.py#L1338-L1352) checks its URN cache and
  allows three parse attempts on a miss.
- [INDEX_LIMIT and SPEC_LIMIT](../src-tauri/miio/src/miot.rs) bound the
  index to 4 MiB and one definition to 512 KiB. [Index::validate](../src-tauri/miio/src/miot/index.rs)
  caps the index at 50,000 rows. [Specs::entry](../src-tauri/miio/src/miot/cache.rs)
  allows 32 ordinary entries including loads in progress. Up to 32 extra
  entries tied to snapshots share a single 512 KiB source-size allowance
  to avoid evicting small active definitions. Parsed objects take additional
  memory. [Slot::spec](../src-tauri/miio/src/miot/store.rs) maps downloads
  to 64 persistent slots. Collisions cost a cache hit.
- The [snapshot manifest](../specs/miot/manifest.json) records 15,312 bodies
  across 30 shards, with a largest decoded shard of 9,525,786 bytes.
  [Model routes](../specs/miot/README.md) use one-based line numbers.
  [Cargo](../src-tauri/miio/build.rs) converts the 1,083,440-byte JSON file
  into two bytes per registry row (33,320 bytes total) for desktop and WASM.
  The [builder](../scripts/miot-specs.mjs) and [Route::load](../src-tauri/miio/src/miot/bundle.rs)
  agree on 512 bodies per full shard and a 10 MiB decoded ceiling. Smaller
  shards reduce per-lookup work but add files. Only exact inventory pins
  qualify. A registry conflict can veto a packaged match. An unchanged
  registry entry can hide a body edit until explicit specification refresh.

## Property controls

[Specification::validate and Property::validate](../src-tauri/miio/src/miot/spec.rs)
bound parser work to 256 services, 2,048 properties and actions combined,
256 references per action input or output list and 512 choices per property.
A valid definition alone grants no control. [domain, setting and choices](../src-tauri/miio/src/miot/readings/policy.rs)
require an exact pin, read and write access and a usable domain for generic
settings. A failed specialized check cannot fall back to a generic editor.
Ordinary selectors offer 2–64 choices. Fan and purifier modes keep
published codes and labels. A single mode can supply evidence for another
setting. Repeated generic captions are distinguished by service and
property IDs. Options need distinct codes. Writable lists with blank
or repeated labels show each option’s code. A generic RGB picker requires
a published uint32 RGB range from zero or one to 16,777,215 in steps of one.
Only a zero minimum permits black. [Snapshot::properties and set_property](../src-tauri/miio/src/miot/readings/controls.rs)
check the current value and required peers. A [saved shortcut](../src/app/card/device-view.ts)
selects a live field by address and grants no permissions.

[signature and invoke_action](../src-tauri/miio/src/miot/readings/actions.rs)
keep commands separate from settings. Generic actions require an exact pin
and a recognized identify, playback or light signature. They appear only
on cloud reports and require [panel confirmation](../src/app/card/device-actions.component.ts).
They do not change Auto routing. An empty input list alone cannot establish
what a command does.

[Raw commands](../src-tauri/src/state/local.rs) require the exact online
inventory row. On desktop the app chooses the route from the last status
check. An active local report selects LAN for an eligible device. Otherwise
Auto uses Xiaomi Cloud and LAN only requires another local check. Check
the route in the dialog before each send. A raw method can bypass the limits of
the ordinary setting controls. A command invalidates their grants.
On desktop a local command needs an owned, eligible device with a verified
local report less than five minutes old. The [LAN exchange](../src-tauri/src/lan/miot.rs)
checks the same interface and authenticates the peer again on a fresh
socket, using classic status or one batch of up to six published properties.
The complete local packet must fit in 2,048 bytes. The app never retries or
changes transport on its own. The browser supports cloud commands only.

Cloud errors show Xiaomi’s numeric code when available. Only explicit
syntax, method or parameter refusals establish that the command did not run.
For other errors, check the device before retrying.

A raw command takes precedence over an ordinary status read. Status checks
resume after the dialog closes. **Stop waiting** or the 35-second dialog
timeout releases the current wait and leaves delivery unconfirmed.
The device may still act on a packet already sent. Check status manually
or send another command explicitly. Closing the dialog alone does not
stop a pending command.

[Xiaomi Home’s fallback](https://github.com/XiaoMi/ha_xiaomi_home/blob/75b3acb6325a3a8d295688b13904737d6738a6a5/custom_components/xiaomi_home/miot/miot_device.py#L686-L709) also maps unclaimed
properties by type, including writable strings. The toolkit uses switches,
lists and ranges. Like [Home Assistant Core](https://github.com/home-assistant/core/blob/9626cde196b681b4ec4a402eb81037d09a9c675d/homeassistant/components/select/entity.py#L86-L106),
it checks membership before sending a selection. [numberMode](../src/app/card/device-view.ts)
uses [Home Assistant’s auto-mode cutoff](https://github.com/home-assistant/frontend/blob/5226d145023210d2ddc772f568b1e5b971123a32/src/data/number.ts#L8-L19)
of 256 step intervals for nonnegative integer sliders. Denser grids,
negative ranges and fractional steps use direct entry.

[decimal_range and thousandths](../src-tauri/miio/src/miot/readings/policy.rs)
require known units for floating-point ranges. Unitless signed integer
ranges must fit between −65,535 and 65,535. An exact binary32 value widened
by a device can confirm a decimal setting only if it identifies one grid point.
[rangeValue](../src/app/card/device-controls.ts) checks steps from the
published minimum. Both sides use integer thousandths to handle increments
such as 0.012 without rounding a draft onto the grid. A magnitude limit
of 999,999,999,999,999 thousandths keeps subtraction exact in JavaScript.
The checks apply to parsed numbers. Finer telemetry can remain read-only.

**Model exception.** The [classic bulb WARMTH range](../src-tauri/src/lan/policy.rs)
matches [python-miio’s 1,700–6,500 K for color3–5](https://github.com/rytilahti/python-miio/blob/9a00e0888ef85f8d8d84888cabd9e46d1b0a18df/miio/integrations/yeelight/light/specs.yaml#L97-L108).
For Lamp15 the [cloud LightField::domain](../src-tauri/miio/src/miot/readings/yeelight.rs)
keeps both channels within 2,700–6,500 K, the overlap between
[python-miio’s channel ranges](https://github.com/rytilahti/python-miio/blob/9a00e0888ef85f8d8d84888cabd9e46d1b0a18df/miio/integrations/yeelight/light/specs.yaml#L149-L155) and
[the Lamp15 client’s setters](https://github.com/ZXS20240220/mi-home-toolkit/blob/9587d25e43fa0f8b2ffa52abb0125fbf554f021c/src/app/lamp15.service.ts#L243-L261).

## Freshness and gestures

- The [Yeelight protocol, §4.3](https://www.yeelight.com/download/Yeelight_Inter-Operation_Spec.pdf)
  describes change notifications over TCP. The toolkit polls over miIO.
  [MiService.watch](../src/app/mi.service.ts) ticks every 30 seconds for
  local candidates. [DeviceControls.bulbChanged and schedule](../src/app/card/device-controls.ts)
  gate actual work on visibility, edits and prior replies. After proven
  local support, a 90-second delay slows retries following a failure.
  In LAN only, an online listing can also recover from a missed first
  probe without a cloud request. A read-only card marks its values stale
  at expiry without starting a new cloud poll.
- [Snapshot::fresh and Operation::claim](../src-tauri/miio/src/miot/readings/controls.rs)
  enforce single-use tickets and a five-minute deadline on both wall and
  monotonic clocks. [GrantStamp](../src/app/card/grant.ts) budgets from
  dispatch. Visible controls normally renew 30 seconds early. Editing
  defers renewal without extending permission.
- [PropertyControlComponent.wheel](../src/app/card/property-control.component.ts)
  waits for 250 ms of quiet to combine wheel events into one edit.
  Compare [Home Assistant’s preview and pan-end commit](https://github.com/home-assistant/frontend/blob/5226d145023210d2ddc772f568b1e5b971123a32/src/components/ha-control-slider.ts#L217-L239).
  [DeviceControls.advance and settle](../src/app/card/device-controls.ts)
  drop unsent choices older than 15 seconds. When confirmation is needed,
  the usual delays are 1.5 seconds then 3 seconds, with an immediate first
  read after a match. A 12-second deadline bounds the pending display.
  These are status checks. They never resend the command.
