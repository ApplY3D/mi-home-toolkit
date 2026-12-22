//! Specialized roles and generic panel settings. Compare the published
//! mappings preserved in these device definitions (including private siblings):
//! https://github.com/merdok/homebridge-miot/blob/db5161206ed2e537369e8a75c68b5b765248ba66/lib/modules/light/devices/yeelink.light.color2.js#L20-L44
//! https://github.com/merdok/homebridge-miot/blob/db5161206ed2e537369e8a75c68b5b765248ba66/lib/modules/fan/devices/zhimi.fan.za5.js#L20-L57
//! https://github.com/merdok/homebridge-miot/blob/db5161206ed2e537369e8a75c68b5b765248ba66/lib/modules/fan/devices/dmaker.fan.p5.js
use crate::miot::{Choice, Property, Service, Specification};
use regex::Regex;
use serde::Serialize;
use serde_json::{Number, Value};
use std::{collections::HashSet, sync::LazyLock};

#[derive(Serialize)]
#[serde(tag = "kind")]
pub enum Domain {
    Toggle,
    Rgb {
        #[serde(skip_serializing_if = "std::ops::Not::not", rename = "allowBlack")]
        allow_black: bool,
    },
    Range {
        min: u32,
        max: u32,
        step: u32,
    },
    #[serde(rename = "Range")]
    Decimal {
        min: Number,
        max: Number,
        step: Number,
        #[serde(skip)]
        ticks: [i64; 3],
    },
    Choice {
        options: Vec<Choice>,
    },
}

impl Domain {
    pub fn contains(&self, value: &Value) -> bool {
        match self {
            Self::Toggle => value.is_boolean(),
            Self::Rgb { allow_black } => value
                .as_u64()
                .is_some_and(|n| n <= 0xffffff && (n != 0 || *allow_black)),
            Self::Range { min, max, step } => value
                .as_u64()
                .and_then(|v| u32::try_from(v).ok())
                .is_some_and(|v| (*min..=*max).contains(&v) && (v - min) % step == 0),
            Self::Decimal {
                ticks: [min, max, step],
                ..
            } => {
                value.as_number().and_then(thousandths).is_some_and(|n| {
                    // Whole readings are canonicalized by decode. Require the
                    // same integer representation from either command bridge.
                    (n % 1000 != 0 || value.is_i64())
                        && (*min..=*max).contains(&n)
                        && (n - min) % step == 0
                })
            }
            Self::Choice { options } => options.iter().any(|c| c.value == *value),
        }
    }
}

// The catalog parser has validated syntax, positive versions and unique
// instance IDs. Role and peer identification still require standard URNs.
const STANDARD: &str = "miot-spec-v2";

fn standard<'a>(urn: &'a str, spec: &Specification) -> Option<(&'a str, &'a str)> {
    component(urn, spec, STANDARD)
}

fn component<'a>(
    urn: &'a str,
    spec: &Specification,
    namespace: &str,
) -> Option<(&'a str, &'a str)> {
    let mut parts = urn.strip_prefix("urn:")?.split(':');
    if parts.next()? != namespace {
        return None;
    }
    parts.next()?;
    let key = (parts.next()?, parts.next()?);
    if let Some(owner) = parts.next() {
        let mut device = spec.urn.split(':').skip(5);
        if Some(owner) != device.next() || parts.next().is_none() {
            return None;
        }
        // Component versions are independent of the device version. When
        // the component carries an extension it must match the device's.
        if parts
            .next()
            .is_some_and(|suffix| Some(suffix) != device.nth(1))
        {
            return None;
        }
    } else if namespace != STANDARD {
        return None;
    }
    Some(key)
}

// Private codes have their own numbering, but a reused standard name
// (even private), or a reused code in the standard namespace, is ambiguous.
pub(super) fn collides(urn: &str, key: (&str, &str)) -> bool {
    collides_in(urn, STANDARD, key)
}

// A vendor service may reuse device-information's 00007801. Compare
// numeric codes within their namespace, and names across namespaces.
// https://github.com/merdok/homebridge-miot/blob/e2be59240bb510b2a5341190a31f6781c2744a5e/lib/modules/heater/devices/isleep.blanket.hs2201.js#L33-L55
fn collides_in(urn: &str, namespace: &str, (name, code): (&str, &str)) -> bool {
    let mut parts = urn.split(':');
    let same_namespace = parts
        .nth(1)
        .is_some_and(|ns| ns.eq_ignore_ascii_case(namespace));
    parts.nth(1).is_some_and(|n| n.eq_ignore_ascii_case(name))
        || (same_namespace && parts.next().is_some_and(|c| c.eq_ignore_ascii_case(code)))
}

// The generic editor always shows the exact #SIID.PIID alongside both
// captions. Specialized controls, peers and actions also need distinct text.
fn property_identity(service: &Service, p: &Property, key: (&str, &str)) -> Option<()> {
    let namespace = p.urn.split(':').nth(1)?;
    (!service
        .properties
        .iter()
        .any(|other| other.iid != p.iid && collides_in(&other.urn, namespace, key)))
    .then_some(())
}

pub(super) fn distinct_property(
    service: &Service,
    p: &Property,
    key: (&str, &str),
) -> Option<String> {
    property_identity(service, p, key)?;
    let name = label(&p.label)?;
    (!service
        .properties
        .iter()
        .any(|other| other.iid != p.iid && label(&other.label).as_ref() == Some(&name)))
    .then_some(name)
}

fn service_identity(spec: &Specification, service: &Service, key: (&str, &str)) -> Option<()> {
    let namespace = service.urn.split(':').nth(1)?;
    (!spec.services.iter().any(|s| {
        // Multiple standard instances (e.g. left/right lights) are
        // legitimate. A different namespace or conflicting pair isn't.
        let same = namespace == STANDARD && standard(&s.urn, spec) == Some(key);
        s.iid != service.iid && !same && collides_in(&s.urn, namespace, key)
    }))
    .then_some(())
}

pub(super) fn distinct_service(
    spec: &Specification,
    service: &Service,
    key: (&str, &str),
) -> Option<String> {
    service_identity(spec, service, key)?;
    let name = label(&service.label)?;
    (!spec
        .services
        .iter()
        .any(|s| s.iid != service.iid && label(&s.label).as_ref() == Some(&name)))
    .then_some(name)
}

// Avoid blank, visually duplicated or invisible labels. Unrecognized
// descriptions are still available in the read-only snapshot.
pub(super) fn label(text: &str) -> Option<String> {
    // Bound the displayed length in characters, independent of UTF-8 width.
    // Exclude marks, controls, nonstandard spaces and invisible letters/symbols
    // (including Hangul fillers and the blank Braille pattern).
    static VISIBLE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\A[[\pL\pN\pP\pS ]--[\p{Default_Ignorable_Code_Point}\u2800]]+\z").unwrap()
    });
    if text.chars().nth(80).is_some() || !VISIBLE.is_match(text) {
        return None;
    }
    let key = text
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase();
    (!key.is_empty()).then_some(key)
}

// A device class constrains what a standard service can mean. In
// particular, turning on a screen never means turning on the appliance.
#[derive(Clone, Copy, PartialEq)]
pub(super) enum Role {
    Light,
    Fan,
    Relay,
    Purifier,
    Humidifier,
    Screen,
    Indicator,
    DisplayUnit,
    Setting,
}

impl Role {
    fn resolve(spec: &Specification, service: (&str, &str)) -> Option<Self> {
        use Role::*;
        let mut device = spec.urn.split(':').skip(3);
        let primary = match (device.next()?, device.next()?) {
            ("light", "0000A001") => Some((("light", "00007802"), Light)),
            ("fan", "0000A005") => Some((("fan", "00007808"), Fan)),
            ("outlet", "0000A002") | ("switch", "0000A003") => {
                Some((("switch", "0000780C"), Relay))
            }
            ("air-purifier", "0000A007") => Some((("air-purifier", "00007811"), Purifier)),
            ("humidifier", "0000A00E") => Some((("humidifier", "00007818"), Humidifier)),
            ("temperature-humidity-sensor", "0000A00A")
            | ("speaker", "0000A015")
            | ("television", "0000A010")
            | ("air-monitor", "0000A008") => None,
            _ => return None,
        };
        match service {
            ("screen", "00007806") => Some(Screen),
            ("indicator-light", "00007803") => Some(Indicator),
            ("device-display-unit", "000078AC") => Some(DisplayUnit),
            _ => primary.and_then(|(key, role)| (key == service).then_some(role)),
        }
    }

    pub(super) fn specialized(self) -> bool {
        matches!(self, Self::Light | Self::Fan)
    }
}

pub(super) struct Capability<'a> {
    pub property: &'a Property,
    pub role: Role,
    pub hint: &'static str,
    pub domain: Domain,
}

impl Capability<'_> {
    // Both planning and issuance use the complete service, including
    // malformed or unreadable siblings that cannot prove a safe state.
    pub(super) fn prerequisites<'a>(
        &self,
        spec: &Specification,
        service: &'a Service,
        local: bool,
    ) -> Option<Vec<Capability<'a>>> {
        let mut peers = vec![];
        if self.role == Role::Setting {
            // Never infer power or unmute the service. Even an invalid or
            // unreadable declaration blocks the dependent adjustment.
            let on = ("on", "00000006");
            let mode = ("mode", "00000008");
            // A power switch is itself a prerequisite, never an adjustment.
            // Its own value is always part of the write preflight.
            if standard(&self.property.urn, spec) == Some(on) {
                return Some(peers);
            }
            for key in [on, ("mute", "00000040"), mode] {
                if collides(&self.property.urn, key) {
                    continue;
                }
                if let Some(p) = service.properties.iter().find(|p| collides(&p.urn, key)) {
                    let namespace = service.urn.split(':').nth(1)?;
                    let identity = component(&p.urn, spec, namespace)?;
                    if identity.0 != key.0 || (namespace == STANDARD && identity != key) {
                        return None;
                    }
                    let domain = if namespace == STANDARD && owns(spec, service, p) {
                        // Specialized capabilities already require a unique, readable property.
                        peer_capability(spec, service, p)?.domain
                    } else {
                        if !p.access.iter().any(|a| a == "read") {
                            return None;
                        }
                        distinct_property(service, p, identity)?;
                        let (name, _) = component(&service.urn, spec, namespace)?;
                        typed_domain(service, p, name, key, Panel::Peer)?
                    };
                    if !matches!(
                        (key == mode, &domain),
                        (false, Domain::Toggle) | (true, Domain::Choice { .. })
                    ) {
                        return None;
                    }
                    peers.push(Capability {
                        property: p,
                        role: Role::Setting,
                        hint: "Setting",
                        domain,
                    });
                } else if key == on && collides(&self.property.urn, ("brightness", "0000000D")) {
                    return None;
                }
            }
            return Some(peers);
        }
        if !self.needs_power(service, local) {
            return Some(peers);
        }
        let find = |key| service.properties.iter().find(|p| collides(&p.urn, key));
        let power = find(("on", "00000006"))?;
        peers.push(capability(spec, service, power)?);
        let mode = ("mode", "00000008");
        if matches!(self.role, Role::Purifier | Role::Humidifier)
            && !collides(&self.property.urn, mode)
        {
            if let Some(p) = find(mode) {
                peers.push(peer_capability(spec, service, p)?);
            }
        }
        Some(peers)
    }

    pub(super) fn dependencies(
        &self,
        spec: &Specification,
        service: &Service,
        rows: &super::ReadingService,
        local: bool,
    ) -> Option<Vec<(u32, Value)>> {
        self.prerequisites(spec, service, local)?
            .into_iter()
            .map(|peer| {
                let p = peer.property;
                let row = rows.properties.iter().find(|row| row.piid == p.iid)?;
                let super::ReadingState::Value { value, .. } = &row.state else {
                    return None;
                };
                if !peer.domain.contains(value)
                    || (collides(&p.urn, ("on", "00000006")) && value != true)
                    || (collides(&p.urn, ("mute", "00000040")) && value != false)
                {
                    return None;
                }
                Some((p.iid, value.clone()))
            })
            .collect()
    }

    fn needs_power(&self, service: &Service, local: bool) -> bool {
        if matches!(self.domain, Domain::Toggle) {
            return false;
        }
        match self.role {
            Role::Light | Role::Fan => local,
            Role::DisplayUnit => false,
            // Some displays have only a level selector (including "dark").
            // An explicit switch, even a malformed one, requires proof of on.
            Role::Screen | Role::Indicator => service
                .properties
                .iter()
                .any(|p| collides(&p.urn, ("on", "00000006"))),
            _ => true,
        }
    }
}

// A service IID distinguishes reported switch states even when service
// labels do not identify loads. This never supplies a domain or a ticket.
pub(super) fn relay_reading(
    spec: &Specification,
    s: &Service,
    p: &Property,
) -> Option<&'static str> {
    let on = ("on", "00000006");
    (standard(&s.urn, spec)? == ("switch", "0000780C")
        && standard(&p.urn, spec)? == on
        && s.urn.split(':').nth(7) == p.urn.split(':').nth(7)
        && p.format == "bool"
        && p.unit.as_deref().unwrap_or("none") == "none"
        && p.range.is_none()
        && p.values.is_empty()
        && distinct_property(s, p, on).is_some())
    .then_some("Relay")
}

// A single published mode can prove a prerequisite without becoming a selector.
fn peer_capability<'a>(
    spec: &Specification,
    service: &Service,
    p: &'a Property,
) -> Option<Capability<'a>> {
    if p.values.len() != 1 || standard(&p.urn, spec)? != ("mode", "00000008") {
        return capability(spec, service, p);
    }
    let key = standard(&service.urn, spec)?;
    let role = Role::resolve(spec, key)?;
    if !matches!(role, Role::Humidifier | Role::Purifier | Role::Fan)
        || !p.access.iter().any(|a| a == "read")
        || p.format != "uint8"
        || service.urn.split(':').nth(7) != p.urn.split(':').nth(7)
    {
        return None;
    }
    distinct_service(spec, service, key)?;
    distinct_property(service, p, ("mode", "00000008"))?;
    let domain = typed_domain(service, p, key.0, ("mode", "00000008"), Panel::Peer)?;
    Some(Capability {
        property: p,
        role,
        hint: "Mode",
        domain,
    })
}

// Safe measurements can appear on an unfamiliar device. Never promote a
// field just because it is numeric (an RFID tag can also be an integer).
pub(super) fn measurement(spec: &Specification, s: &Service, p: &Property) -> Option<&'static str> {
    let service = standard(&s.urn, spec)?;
    let property = standard(&p.urn, spec)?;
    if !matches!(p.format.as_str(), "uint8" | "uint16" | "uint32" | "float") || !p.values.is_empty()
    {
        return None;
    }
    match (service, property, p.unit.as_deref()?) {
        (
            ("environment", "0000780A") | ("temperature-humidity-sensor", "00007814"),
            ("atmospheric-pressure", "00000036"),
            "pascal",
        )
        | (
            ("environment", "0000780A"),
            ("pm2.5-density", "00000034") | ("pm10-density", "00000035"),
            "μg/m3",
        )
        | (("environment", "0000780A"), ("co2-density", "0000004B"), "ppm")
        | (("power-consumption", "0000780E"), ("electric-power", "00000066"), "watt")
        | (("power-consumption", "0000780E"), ("power-consumption", "0000002F"), "kWh")
        | (("filter", "0000780B"), ("filter-life-level", "0000001E"), "percentage")
        | (("filter", "0000780B"), ("filter-used-time", "00000048"), "hours")
        | (("filter", "0000780B"), ("filter-left-time", "0000001F"), "days") => {
            distinct_service(spec, s, service)?;
            distinct_property(s, p, property)?;
            Some("Measurement")
        }
        _ => None,
    }
}

// A pin fixes the layout but cannot identify which load a user sees.
// The parser replaces a missing description with "switch". Neither that
// fallback nor generic service wording distinguishes channels in a bank.
fn distinct_channels(spec: &Specification) -> bool {
    let switches = spec
        .services
        .iter()
        .filter(|s| standard(&s.urn, spec) == Some(("switch", "0000780C")));
    if switches.clone().count() < 2 {
        return true;
    }
    let mut names = HashSet::new();
    for service in switches {
        // Load identity needs more than printable text. Keep the established
        // channel alphabet so lookalikes cannot distinguish relay targets.
        if !service.label.chars().all(|c| {
            c == ' '
                || c.is_ascii_graphic()
                || matches!(c, '一'..='鿿' | 'ぁ'..='ゖ' | 'ァ'..='ヺ' | '가'..='힣')
                || (matches!(c, 'À'..='ʯ' | 'Α'..='ӿ') && c.is_alphabetic())
        }) {
            return false;
        }
        let Some(name) = label(&service.label) else {
            return false;
        };
        let channel: String = name
            .split(|c: char| !c.is_alphanumeric())
            .filter(|word| {
                !matches!(
                    *word,
                    "switch"
                        | "service"
                        | "relay"
                        | "channel"
                        | "outlet"
                        | "socket"
                        | "status"
                        | "开关"
                )
            })
            .collect();
        if channel.is_empty() || !names.insert(channel) {
            return false;
        }
    }
    true
}

pub(super) fn domain<'a>(
    spec: &'a Specification,
    target: &super::ReadTarget,
    siid: u32,
    piid: u32,
) -> Option<Capability<'a>> {
    let service = spec.services.iter().find(|s| s.iid == siid)?;
    let p = service.properties.iter().find(|p| p.iid == piid)?;
    if !p.access.iter().any(|a| a == "write") {
        return None;
    }
    // A specialization owns its fields even when validation fails.
    // Never retry a denied channel, invalid mode or missing dependency.
    if !owns(spec, service, p) {
        if target.spec_type.as_ref() != Some(&spec.urn)
            || super::yeelight::color_bulb(&target.model)
        {
            return None;
        }
        return setting(spec, service, p);
    }
    // A newer release for the model may assign different loads to channels.
    // Only an inventory pin identifies the relay layout for this device.
    capability(spec, service, p).filter(|c| {
        !(c.role == Role::Humidifier && collides(&p.urn, ("mode", "00000008")))
            && (c.role != Role::Relay
                || (target.spec_type.as_ref() == Some(&spec.urn) && distinct_channels(spec)))
    })
}

// Match the fields the specialized rules actually handle, including
// malformed lookalikes. Other properties in these services are independent.
fn owns(spec: &Specification, s: &Service, p: &Property) -> bool {
    use Role::*;
    // The established load and light power checks also reject a conflicting
    // service identity or an unrecognized channel owner.
    if collides(&p.urn, ("on", "00000006"))
        && ((collides(&s.urn, ("switch", "0000780C"))
            && matches!(spec.urn.split(':').nth(3), Some("outlet" | "switch")))
            || (collides(&s.urn, ("light", "00007802"))
                && spec.urn.split(':').nth(3) == Some("light")))
    {
        return true;
    }
    let Some(role) = standard(&s.urn, spec).and_then(|k| Role::resolve(spec, k)) else {
        return false;
    };
    let field = |name, code| collides(&p.urn, (name, code));
    if role != DisplayUnit && field("on", "00000006") {
        return true;
    }
    match role {
        Light => field("brightness", "0000000D") || field("color-temperature", "0000000F"),
        Screen | Indicator => {
            field("brightness", "0000000D")
                && (role == Indicator || p.unit.as_deref().unwrap_or("none") != "none")
        }
        DisplayUnit => field("temperature-display-unit", "00000116"),
        Fan | Purifier | Humidifier => {
            field("fan-level", "00000016")
                || field("mode", "00000008")
                || (role == Humidifier && field("target-humidity", "00000022"))
        }
        _ => false,
    }
}

// Like Xiaomi Home, classify unclaimed vendor settings by their typed domain.
// https://github.com/XiaoMi/ha_xiaomi_home/blob/75b3acb6325a3a8d295688b13904737d6738a6a5/custom_components/xiaomi_home/miot/miot_device.py#L686-L709
fn setting<'a>(spec: &Specification, service: &Service, p: &'a Property) -> Option<Capability<'a>> {
    let namespace = service.urn.split(':').nth(1)?;
    let vendor = namespace != STANDARD;
    if vendor && namespace.eq_ignore_ascii_case(STANDARD) {
        return None;
    }
    let key = component(&service.urn, spec, namespace)?;
    let prop = component(&p.urn, spec, namespace)?;
    if !p.access.iter().any(|a| a == "read") {
        return None;
    }
    // A malformed declaration of a known peer cannot be reused as a
    // different field (including as the target of its own preflight).
    for peer in [
        ("on", "00000006"),
        ("mode", "00000008"),
        ("mute", "00000040"),
    ] {
        if collides(&p.urn, peer) && (vendor || prop != peer) {
            return None;
        }
    }
    service_identity(spec, service, key)?;
    property_identity(service, p, prop)?;
    let domain = typed_domain(service, p, key.0, prop, Panel::Setting)?;
    // Unitless uint32 words can include zero (722231.switch.sw3b01 11.3)
    // or reserve it (giot.switch.v64ksm 19.1).
    // Neither whole-word domain supplies a scale for the number editor.
    if p.unit.as_deref().unwrap_or("none") == "none"
        && matches!(
            domain,
            Domain::Range {
                min: 0 | 1,
                max: u32::MAX,
                step: 1
            }
        )
    {
        return None;
    }
    if matches!(prop, ("on", "00000006") | ("mute", "00000040"))
        && !matches!(domain, Domain::Toggle)
    {
        return None;
    }
    Some(Capability {
        property: p,
        role: Role::Setting,
        hint: "Setting",
        domain,
    })
}

// The same validated metadata defines the display role, the setting's
// domain, and read-only power evidence. Only domain() checks write access.
pub(super) fn capability<'a>(
    spec: &Specification,
    service: &Service,
    p: &'a Property,
) -> Option<Capability<'a>> {
    use Role::*;
    let key = standard(&service.urn, spec)?;
    let role = Role::resolve(spec, key)?;
    let property = standard(&p.urn, spec)?;
    let extension = service.urn.split(':').nth(7);
    if extension != p.urn.split(':').nth(7) {
        return None;
    }
    distinct_service(spec, service, key)?;
    let description = distinct_property(service, p, property)?;
    if !p.access.iter().any(|a| a == "read") {
        return None;
    }
    // Extended light services can aggregate channels (e.g. main and
    // background); only the ordinary light extension has known semantics.
    if role == Light && extension.is_some_and(|s| s != "0000C802") {
        return None;
    }
    let unit = p.unit.as_deref().unwrap_or("none");
    let (hint, domain) = match (role, property, p.format.as_str(), unit) {
        (DisplayUnit, ("temperature-display-unit", "00000116"), "uint8", "none")
            if p.range.is_none() =>
        {
            ("TemperatureUnit", scalar(p, 0, 255, |_| true)?)
        }
        (_, ("on", "00000006"), "bool", "none")
            if role != DisplayUnit && p.range.is_none() && p.values.is_empty() =>
        {
            // An unrecognized primary switch description may conflict with
            // the claimed power role (e.g. "Unlock"). Labels never grant it.
            if !matches!(role, Indicator | Screen)
                && !matches!(
                    description.as_str(),
                    "on" | "power"
                        | "switch"
                        | "power switch"
                        | "power switch status"
                        | "switch on/off"
                        | "on/off status"
                        | "switch status"
                        | "on/off"
                        | "开关"
                        | "开关状态"
                        | "电源"
                        | "电源开关"
                )
            {
                return None;
            }
            let hint = match role {
                Screen => "Display",
                Indicator => "Indicator",
                Relay => "Relay",
                _ => "Power",
            };
            (hint, Domain::Toggle)
        }
        (Light, ("brightness", "0000000D"), "uint8", "percentage" | "%") => {
            ("Brightness", range(p, 0, 100)?)
        }
        (Light, ("color-temperature", "0000000F"), "uint16" | "uint32", "kelvin") => {
            ("Temperature", range(p, 1, 25000)?)
        }
        (Screen | Indicator, ("brightness", "0000000D"), "uint8", "percentage" | "%") => {
            let hint = if role == Screen {
                "DisplayBrightness"
            } else {
                "IndicatorBrightness"
            };
            (hint, scalar(p, 0, 100, |_| true)?)
        }
        (Humidifier, ("target-humidity", "00000022"), "uint8", "percentage" | "%") => {
            ("TargetHumidity", scalar(p, 0, 100, |_| true)?)
        }
        (Fan | Purifier | Humidifier, ("fan-level", "00000016"), "uint8", "none") => {
            // The standard fan-level property identifies speed. The option
            // text is for display only, and its code need not be an ordinal.
            ("Speed", scalar(p, 0, 255, option_label)?)
        }
        // A humidifier preset can affect the target. Observe it but do not
        // infer permission to switch modes.
        (Humidifier, ("mode", "00000008"), "uint8", "none") if p.range.is_none() => {
            ("Mode", scalar(p, 0, 255, |_| true)?)
        }
        (Fan | Purifier, ("mode", "00000008"), "uint8", "none") if p.range.is_none() => {
            // As for speed, the standard role identifies the selector.
            // Preserve the published labels, order and codes in any language.
            ("Mode", choices(p, 0, 255, 2, option_label)?)
        }
        _ => return None,
    };
    Some(Capability {
        property: p,
        role,
        hint,
        domain,
    })
}

// Presentation only. Never use this as a display hint: hints also affect
// local planning, preflight, groups and the primary state of the card.
pub(super) fn detail(
    spec: &Specification,
    s: &Service,
    p: &Property,
    state: &super::ReadingState,
    pinned: bool,
) -> Option<&'static str> {
    let super::ReadingState::Value { value, .. } = state else {
        return None;
    };
    if pinned
        && p.values.is_empty()
        && matches!(
            p.format.as_str(),
            "int8" | "int16" | "int32" | "int64" | "float"
        )
    {
        return number_detail(spec, s, p, value);
    }
    let (service, _) = standard(&s.urn, spec)?;
    let property = standard(&p.urn, spec)?;
    let domain = typed_domain(s, p, service, property, Panel::Detail { pinned })?;
    if !domain.contains(value) {
        return None;
    }
    Some(if !p.access.iter().any(|a| a == "write") {
        "ReadOnly"
    } else {
        match domain {
            Domain::Toggle => "Toggle",
            Domain::Choice { .. } => "Choice",
            Domain::Range { .. } | Domain::Decimal { .. } => "Range",
            Domain::Rgb { .. } => return None,
        }
    })
}

enum Panel {
    Detail { pinned: bool },
    Peer,
    Setting,
}

fn panel_identity(
    s: &Service,
    p: &Property,
    service: &str,
    property_key: (&str, &str),
    purpose: &Panel,
) -> Option<()> {
    let on = ("on", "00000006");
    // Do not reintroduce a conflicting power identity via the fallback.
    if collides(&p.urn, on) && property_key != on {
        return None;
    }
    // Xiaomi parses components by name and ID:
    // https://github.com/XiaoMi/ha_xiaomi_home/blob/75b3acb6325a3a8d295688b13904737d6738a6a5/custom_components/xiaomi_home/miot/miot_spec.py#L1441-L1480
    // In 090615.switch.aikw1 2.3 only the property omits the extension.
    // component() checked both owners and any explicit extension above.
    let extension = p.urn.split(':').nth(7);
    let omitted = s.urn.split(':').nth(7) != extension;
    if omitted
        && (extension.is_some()
            || p.urn.split(':').nth(5).is_none()
            || matches!(purpose, Panel::Detail { pinned: false }))
    {
        return None;
    }
    // Key mode and key tone describe button behavior, not key material.
    let button_mode = property_key.0 == "key-mode"
        && p.unit.as_deref().unwrap_or("none") == "none"
        && p.values.len() >= 2
        && p.range.is_none()
        && matches!(p.format.as_str(), "uint8" | "uint16" | "uint32");
    let key_tone = property_key.0 == "key-tone"
        && p.format == "bool"
        && label(&p.label).is_some_and(|s| matches!(s.as_str(), "key tone" | "key-tone"));
    if !caption(service)
        || !caption(&s.label)
        || !(button_mode || key_tone || caption(property_key.0))
        || !(key_tone
            || caption(&p.label)
            || button_mode
                && label(&p.label)
                    .is_some_and(|name| matches!(name.as_str(), "key mode" | "key-mode")))
    {
        return None;
    }

    Some(())
}

fn typed_domain(
    s: &Service,
    p: &Property,
    service: &str,
    property_key: (&str, &str),
    purpose: Panel,
) -> Option<Domain> {
    panel_identity(s, p, service, property_key, &purpose)?;
    // Require a known scale for continuous values. An opaque number can
    // be a tag, address or packed text. Lists describe codes, even in %.
    let unit = p.unit.as_deref().unwrap_or("none");
    let domain = match p.format.as_str() {
        "bool" if unit == "none" && p.range.is_none() && p.values.is_empty() => Domain::Toggle,
        "uint32" if unit == "rgb" && p.values.is_empty() && matches!(purpose, Panel::Setting) => {
            let [min, max, step] = p.range.as_ref()?;
            if !matches!(min.as_u64(), Some(0 | 1))
                || max.as_u64() != Some(0xffffff)
                || step.as_u64() != Some(1)
            {
                return None;
            }
            Domain::Rgb {
                allow_black: min.as_u64() == Some(0),
            }
        }
        "int8" | "int16" | "int32" | "int64"
            if !p.values.is_empty() && (unit == "none" || known_unit(unit)) =>
        {
            let min = if matches!(purpose, Panel::Peer)
                && property_key == ("mode", "00000008")
                && unit == "none"
            {
                1
            } else {
                2
            };
            choices(p, 0, u32::MAX, min, option_label)?
        }
        "int8" | "int16" | "int32" | "int64" | "float" if matches!(purpose, Panel::Setting) => {
            decimal_range(p)?
        }
        "uint8" | "uint16" | "uint32" => {
            let max = match unit {
                "none" if !p.values.is_empty() => u32::MAX,
                "none" if matches!(purpose, Panel::Setting) => u32::MAX,
                "percentage" | "%" if p.values.is_empty() => 100,
                unit if known_unit(unit) => u32::MAX,
                _ => return None,
            };
            let limit = match p.format.as_str() {
                "uint8" => 255,
                "uint16" => 65535,
                _ => u32::MAX,
            };
            // Compare HA's membership check:
            // https://github.com/home-assistant/core/blob/9626cde196b681b4ec4a402eb81037d09a9c675d/homeassistant/components/select/entity.py#L86-L106
            // 123888.aircondition.z 7.5 declares only Auto. Locally, one
            // value can prove the observed mode but offers no edit.
            if matches!(purpose, Panel::Peer)
                && property_key == ("mode", "00000008")
                && unit == "none"
                && p.values.len() == 1
            {
                choices(p, 0, limit, 1, option_label)?
            } else {
                scalar(p, 0, max.min(limit), option_label)?
            }
        }
        _ => return None,
    };
    Some(domain)
}

// Use the decimal spelling shared with the JS editor. Three places cover
// the published 0.012 kWh offsets. Limiting coefficients to 15 digits
// leaves room for exact subtraction and a round trip through a JS number.
fn thousandths(n: &Number) -> Option<i64> {
    let text = n.to_string();
    let (whole, fraction) = text.split_once('.').unwrap_or((&text, ""));
    if fraction.len() > 3 {
        return None;
    }
    let scaled = format!("{whole}{fraction:0<3}").parse::<i64>().ok()?;
    (scaled.unsigned_abs() <= 999_999_999_999_999).then_some(scaled)
}

pub(super) fn decimal_range(p: &Property) -> Option<Domain> {
    let unit = p.unit.as_deref().unwrap_or("none");
    let unitless =
        unit == "none" && matches!(p.format.as_str(), "int8" | "int16" | "int32" | "int64");
    if !(known_unit(unit) || unitless) || !p.values.is_empty() {
        return None;
    }
    // Action inputs need not have independent property write access.
    let range = p.range.as_ref()?;
    if !range.iter().all(|n| super::spec::number_fits(&p.format, n)) {
        return None;
    }
    let [min, max, step] = range;
    let (lo, hi, stride) = (thousandths(min)?, thousandths(max)?, thousandths(step)?);
    if lo >= hi
        || (unitless && (lo < -65_535_000 || hi > 65_535_000))
        || stride <= 0
        || (hi - lo) % stride != 0
        || (matches!(unit, "percentage" | "%") && (lo < 0 || hi > 100_000))
    {
        return None;
    }
    Some(Domain::Decimal {
        min: min.clone(),
        max: max.clone(),
        step: step.clone(),
        ticks: [lo, hi, stride],
    })
}

// Preserve finer telemetry and uneditable grids. Only whole values on
// writable decimal grids need a canonical representation for comparisons.
pub(super) fn normalize_decimal(p: &Property, value: Value) -> Value {
    if value.is_f64() && p.access.iter().any(|a| a == "write") {
        // Recover only an exact widening of one unique binary32 grid value.
        // An arbitrary near miss or finer telemetry is not a command value.
        if p.format == "float" {
            let x = value.as_f64().unwrap();
            if x == f64::from(x as f32) {
                if let Some(Domain::Decimal {
                    ticks: [lo, hi, step],
                    ..
                }) = decimal_range(p)
                {
                    let index = ((x * 1000. - lo as f64) / step as f64).round();
                    if index >= 0. && index <= ((hi - lo) / step) as f64 {
                        let tick = lo + index as i64 * step;
                        let same = |t: i64| {
                            (lo..=hi).contains(&t) && f64::from((t as f64 / 1000.) as f32) == x
                        };
                        if same(tick) && !same(tick - step) && !same(tick + step) {
                            return if tick % 1000 == 0 {
                                Value::from(tick / 1000)
                            } else {
                                Value::from(tick as f64 / 1000.)
                            };
                        }
                    }
                }
            }
        }
        if let Some(n) = value
            .as_number()
            .and_then(thousandths)
            .filter(|n| n % 1000 == 0)
        {
            let whole = Value::from(n / 1000);
            if decimal_range(p).is_some_and(|domain| domain.contains(&whole)) {
                return whole;
            }
        }
    }
    value
}

// Display only. A finer sensor reading can still be shown without a ticket.
fn number_detail(
    spec: &Specification,
    s: &Service,
    p: &Property,
    value: &Value,
) -> Option<&'static str> {
    let unit = p.unit.as_deref()?;
    if !known_unit(unit) || !p.values.is_empty() || !p.access.iter().any(|a| a == "read") {
        return None;
    }
    let service = standard(&s.urn, spec)?;
    let property = standard(&p.urn, spec)?;
    distinct_service(spec, s, service)?;
    distinct_property(s, p, property)?;
    panel_identity(s, p, service.0, property, &Panel::Detail { pinned: true })?;
    if property == ("on", "00000006") {
        return None;
    }

    let [min, max, step] = p.range.as_ref()?;
    let numbers = [min, max, step, value.as_number()?];
    if !numbers.iter().all(|n| {
        super::spec::number_fits(&p.format, n)
            && n.as_f64()
                .is_some_and(|v| v.abs() <= super::spec::MAX_SAFE_INTEGER as f64)
    }) || (matches!(unit, "percentage" | "%") && (min.as_f64()? < 0. || max.as_f64()? > 100.))
    {
        return None;
    }
    // The published step must span the range, but a sensor may report
    // finer values. Display the observation unchanged and never round it.
    let within = (min.as_f64()?..=max.as_f64()?).contains(&value.as_f64()?);
    (within && valid_grid([min, max, step])?).then_some("ReadOnly")
}

// Compare the endpoints in the decimal units serialized over IPC.
// The minimum itself can lie between step multiples.
fn valid_grid([lo, hi, step]: [&serde_json::Number; 3]) -> Option<bool> {
    fn decimal(n: &serde_json::Number) -> Option<(i128, i32)> {
        let text = n.to_string();
        let (digits, power) = match text.split_once('e') {
            Some((m, e)) => (m, e.parse::<i32>().ok()?),
            None => (text.as_str(), 0),
        };
        let places = digits.split_once('.').map_or(0, |(_, f)| f.len());
        Some((digits.replace('.', "").parse().ok()?, power - places as i32))
    }

    let (unit, power) = decimal(step)?;
    if unit <= 0 || lo.as_f64()? >= hi.as_f64()? {
        return None;
    }
    let remainder = |n| {
        let (mut m, mut e) = decimal(n)?;
        // Reduce before shifting so even very small steps are representable.
        while e > power {
            m = (m % unit) * 10;
            e -= 1;
        }
        // Keep any finer digits of the offset. Equal remainders must
        // have the same exponent after trailing zeros are removed.
        while e < power && m % 10 == 0 {
            m /= 10;
            e += 1;
        }
        // A finer offset must fit alongside the step. Fail closed on overflow.
        let divisor = unit.checked_mul(10_i128.checked_pow((power - e) as u32)?)?;
        Some((m.rem_euclid(divisor), e))
    };
    Some(remainder(hi)? == remainder(lo)?)
}

fn known_unit(unit: &str) -> bool {
    [
        "percentage",
        "%",
        "ms",
        "minutes",
        "minute",
        "seconds",
        "second",
        "hours",
        "hour",
        "days",
        "weeks",
        "celsius",
        "fahrenheit",
        "kelvin",
        "watt",
        "volt",
        "ampere",
        "lux",
        "pascal",
        "ppm",
        "mg/m3",
        "μg/m3",
        "Wh",
        "kWh",
        "m",
        "cm",
        "arcdegrees",
        "arcdegress",
        "mm",
        "gram",
        "mL",
        "times",
        "mA",
        "V",
        "L",
        "dB",
    ]
    .contains(&unit)
}

// Apply to machine names as well as visible captions. Other numeric
// fields with identifier-like names stay in the existing diagnostic view.
fn caption(text: &str) -> bool {
    const PRIVATE: &[&str] = &[
        "id",
        "did",
        "uid",
        "uuid",
        "mac",
        "ip",
        "ssid",
        "bssid",
        "serial",
        "sn",
        "key",
        "pin",
        "password",
        "passwd",
        "userid",
        "deviceid",
        "passcode",
        "pincode",
        "token",
        "secret",
        "rfid",
        "tag",
        "user",
        "account",
        "address",
        "addr",
        "phone",
        "email",
        "latitude",
        "longitude",
        "location",
        "customized",
    ];
    label(text).is_some_and(|name| {
        !name.contains(['<', '>'])
            && ![
                "用户",
                "密码",
                "地址",
                "设备id",
                "ssid名称",
                "序列号",
                "手机号",
                "账号",
            ]
            .iter()
            .any(|term| name.contains(term))
            && !name
                .split(|c: char| !c.is_alphanumeric())
                .any(|word| PRIVATE.contains(&word))
    })
}

// Option text labels a finite published code, not a device-supplied identifier.
fn option_label(name: &str) -> bool {
    !name.contains(['<', '>'])
}

// A value list remains discrete even with a percentage unit. Preserve its
// exact values, order and descriptions, never infer intermediate options.
fn scalar(p: &Property, lower: u32, upper: u32, allowed: impl Fn(&str) -> bool) -> Option<Domain> {
    if p.values.is_empty() {
        return range(p, lower, upper);
    }
    choices(p, lower, upper, 2, allowed)
}

fn choices(
    p: &Property,
    lower: u32,
    upper: u32,
    minimum: usize,
    allowed: impl Fn(&str) -> bool,
) -> Option<Domain> {
    if !(minimum..=64).contains(&p.values.len()) || p.range.is_some() {
        return None;
    }
    let mut labels = HashSet::new();
    let mut values = HashSet::new();
    let mut options = p.values.clone();
    let mut qualify = false;
    for choice in &mut options {
        let number = choice.value.as_number()?;
        if p.format == "float" || !super::spec::number_fits(&p.format, number) {
            return None;
        }
        let value = number
            .as_i64()
            .or_else(|| number.as_f64().map(|v| v as i64))?;
        if value.unsigned_abs() > super::spec::MAX_SAFE_INTEGER
            || (!p.format.starts_with("int") && !((lower as i64)..=(upper as i64)).contains(&value))
            || !values.insert(value)
        {
            return None;
        }
        choice.value = Value::from(value);
        if choice.label.trim_matches(' ').is_empty() {
            qualify = true;
        } else {
            let name = label(&choice.label)?;
            if !allowed(&name) {
                return None;
            }
            qualify |= !labels.insert(name);
        }
    }
    if qualify {
        if !p.access.iter().any(|a| a == "write") || options.len() == 1 {
            return None;
        }
        for option in &mut options {
            let description = option.label.trim();
            option.label = if description.is_empty() {
                format!("Code {}", option.value)
            } else {
                format!("{} ({})", description, option.value)
            };
            label(&option.label)?;
        }
    }
    Some(Domain::Choice { options })
}

pub(super) fn range(p: &Property, lower: u32, upper: u32) -> Option<Domain> {
    // Only unsigned integer formats reach here. Reject lossy conversions,
    // fractional steps and endpoints a native range input can't reach.
    let [a, b, c] = p.range.as_ref()?;
    let min = u32::try_from(a.as_u64()?).ok()?;
    let max = u32::try_from(b.as_u64()?).ok()?;
    let step = u32::try_from(c.as_u64()?).ok()?;
    (p.values.is_empty()
        && min >= lower
        && min < max
        && max <= upper
        && step > 0
        && (max - min) % step == 0)
        .then_some(Domain::Range { min, max, step })
}
