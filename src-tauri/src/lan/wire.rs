//! Named light properties returned by Xiaomi get_prop.
pub const PROPS: [&str; 5] = ["power", "bright", "ct", "rgb", "color_mode"];
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Rgb,
    White,
    Other,
}

/// Validated state. `None` is unavailable, never false or zero.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct State {
    pub power: Option<bool>,
    pub bright: Option<u32>,
    pub ct: Option<u32>,
    pub rgb: Option<u32>,
    pub mode: Option<Mode>,
}

fn number(text: &str, low: u32, high: u32) -> Option<u32> {
    let n: u32 = text.parse().ok()?;
    // Reject signs and leading zeros.
    ((low..=high).contains(&n) && n.to_string() == text).then_some(n)
}

impl State {
    fn set(&mut self, slot: usize, text: &str) {
        match slot {
            0 => {
                self.power = match text {
                    "on" => Some(true),
                    "off" => Some(false),
                    _ => None,
                }
            }
            1 => self.bright = number(text, 1, 100),
            2 => self.ct = number(text, super::policy::WARMTH.0, super::policy::WARMTH.1),
            3 => self.rgb = number(text, 1, 0xff_ffff),
            _ => {
                self.mode = match text {
                    "1" => Some(Mode::Rgb),
                    "2" => Some(Mode::White),
                    "3" => Some(Mode::Other),
                    _ => None,
                }
            }
        }
    }

    /// A full reply has exactly one string per requested property.
    pub fn full(result: &[String]) -> Option<Self> {
        let mut state = Self::default();
        for (slot, text) in result.iter().enumerate() {
            state.set(slot, text);
        }
        (result.len() == PROPS.len() && state.power.is_some()).then_some(state)
    }
}
