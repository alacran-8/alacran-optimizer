//! System access abstraction. The engine talks only to `SystemBackend`;
//! the real Win32 implementation is `windows::WinBackend`, tests use `FakeBackend`,
//! and `--dry-run` wraps any backend in `DryRunBackend`.

use crate::catalog::{CleanupTarget, DeviceClass, Hive, RegData, UninstallApp};

pub use anyhow::Result;

pub mod dryrun;
pub mod fake;
#[cfg(windows)]
pub mod windows;

pub use dryrun::DryRunBackend;
pub use fake::FakeBackend;
#[cfg(windows)]
pub use self::windows::WinBackend;

/// A registry key location. `Hive::Hkcu` is resolved by the backend to `HKU\<sid>`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RegKeyRef {
    pub root: Hive,
    pub path: String,
}

pub trait SystemBackend: Send {
    fn interactive_sid(&self) -> String;

    fn reg_get(&self, h: Hive, path: &str, name: &str) -> Result<Option<RegData>>;
    fn reg_key_exists(&self, h: Hive, path: &str) -> Result<bool>;
    /// Names of the direct subkeys; empty when the key does not exist.
    fn reg_subkeys(&self, h: Hive, path: &str) -> Result<Vec<String>>;
    fn reg_set(&mut self, h: Hive, path: &str, name: &str, data: &RegData) -> Result<()>;
    fn reg_delete_value(&mut self, h: Hive, path: &str, name: &str) -> Result<()>;
    fn reg_delete_key_if_empty(&mut self, h: Hive, path: &str) -> Result<()>;

    fn service_start_get(&self, name: &str) -> Result<Option<u32>>;
    fn service_start_set(&mut self, name: &str, start: u32) -> Result<()>;

    fn task_enabled_get(&self, path: &str) -> Result<Option<bool>>;
    fn task_enabled_set(&mut self, path: &str, enabled: bool) -> Result<()>;

    /// Returns (ac, dc) of `scheme`.
    fn power_get(&self, scheme: &str, subgroup: &str, setting: &str) -> Result<(u32, u32)>;
    /// Writes `scheme`'s values; re-applies it only if it is the active scheme.
    fn power_set(
        &mut self,
        scheme: &str,
        subgroup: &str,
        setting: &str,
        ac: Option<u32>,
        dc: Option<u32>,
    ) -> Result<()>;
    fn active_scheme(&self) -> Result<String>;
    fn set_active_scheme(&mut self, guid: &str) -> Result<()>;
    fn duplicate_scheme(&mut self, source: &str) -> Result<String>;
    /// Display name of a power plan; None when there is no such plan.
    fn scheme_name(&self, guid: &str) -> Result<Option<String>>;
    fn delete_scheme(&mut self, guid: &str) -> Result<()>;

    fn bcd_get(&self, name: &str) -> Result<Option<String>>;
    fn bcd_set(&mut self, name: &str, value: &str) -> Result<()>;
    fn bcd_delete(&mut self, name: &str) -> Result<()>;

    /// Family names of the Store apps installed for the interactive user.
    fn appx_installed(&self) -> Result<Vec<String>>;
    /// Returns the number of packages removed.
    fn appx_remove(&mut self, pattern: &str) -> Result<u32>;
    fn app_installed(&self, app: UninstallApp) -> Result<bool>;
    /// Fails when the program is still there afterwards.
    fn app_uninstall(&mut self, app: UninstallApp) -> Result<()>;

    /// None when this Windows does not have the feature.
    fn feature_get(&self, name: &str) -> Result<Option<bool>>;
    fn feature_set(&mut self, name: &str, enabled: bool) -> Result<()>;

    /// Returns bytes freed.
    fn cleanup(&mut self, t: CleanupTarget) -> Result<u64>;

    /// Device instance ids of the given class.
    fn devices(&self, class: DeviceClass) -> Result<Vec<String>>;
    /// HKLM paths of the network adapter class subkeys.
    fn nic_class_keys(&self) -> Result<Vec<String>>;
}
