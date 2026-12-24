//! Power profiles: four processor settings of the active Windows power plan.
//! Each setting is its own hidden tweak, so one a PC does not have cannot fail the others.

use serde::{Deserialize, Serialize};

use crate::backend::SystemBackend;
use crate::catalog::{Op, Tweak};
use crate::commands::simple_tweak;
use crate::engine;

/// Backup category of every write made here; switching away reverts this category.
pub const CATEGORY: &str = "profile";

const PROCESSOR: &str = "54533251-82be-4824-96c1-47b60b740d00";
const EPP: &str = "36687f9e-e3a5-4dbf-b1dc-15eb381c6863";
const BOOST: &str = "be337238-0d82-4146-a960-4f3749d470c7";
const MAX: &str = "bc5038f7-23e0-4960-96da-33abaf5935ec";
const COOLING: &str = "94d3a615-a899-4ac5-ae2b-e4d8f634367f";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Profile {
    Game,
    Battery,
    Quiet,
}

pub const ALL: [Profile; 3] = [Profile::Game, Profile::Battery, Profile::Quiet];

impl Profile {
    /// `(setting, value)`. EPP: 0 fastest, 100 most saving. Boost: 0 off, 2 aggressive.
    /// Max: percent of the base clock. Cooling: 1 fan first, 0 slow down first.
    fn values(self) -> [(&'static str, u32); 4] {
        match self {
            Profile::Game => [(EPP, 0), (BOOST, 2), (MAX, 100), (COOLING, 1)],
            Profile::Battery => [(EPP, 85), (BOOST, 0), (MAX, 80), (COOLING, 0)],
            Profile::Quiet => [(EPP, 60), (BOOST, 0), (MAX, 100), (COOLING, 0)],
        }
    }

    pub fn tweaks(self) -> Vec<Tweak> {
        self.values()
            .iter()
            .map(|(setting, value)| {
                let op = Op::PowerValue {
                    subgroup: PROCESSOR.into(),
                    setting: (*setting).into(),
                    ac: Some(*value),
                    dc: Some(*value),
                };
                Tweak {
                    category: CATEGORY.into(),
                    ..simple_tweak(&format!("profile_{setting}"), vec![op])
                }
            })
            .collect()
    }

    /// One entry per setting this PC has: whether it is at this profile's value.
    fn matches(self, be: &dyn SystemBackend) -> Vec<bool> {
        self.tweaks()
            .iter()
            .flat_map(|t| &t.ops)
            .filter_map(|op| engine::op_matches(be, op).ok().flatten())
            .collect()
    }

    pub fn is_supported(self, be: &dyn SystemBackend) -> bool {
        !self.matches(be).is_empty()
    }
}

/// The profile whose readable values are all in effect right now.
pub fn active(be: &dyn SystemBackend) -> Option<Profile> {
    ALL.into_iter().find(|p| {
        let m = p.matches(be);
        !m.is_empty() && m.iter().all(|on| *on)
    })
}
