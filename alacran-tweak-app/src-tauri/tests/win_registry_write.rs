//! Apply and undo through the real Windows registry, below a scratch key of the
//! current user that this test creates and removes. Nothing else is written.
//! Run manually: `cargo test --test win_registry_write -- --ignored`
#![cfg(windows)]

use alacran_tweak_lib::backend::{SystemBackend, WinBackend};
use alacran_tweak_lib::catalog::{Catalog, Hive, RegData};
use alacran_tweak_lib::engine::{apply, revert, revert_all, state, Selection, TweakState};
use alacran_tweak_lib::store::BackupStore;
use alacran_tweak_lib::sysinfo::SystemInfo;
use serde_json::json;

#[test]
#[ignore]
fn apply_and_undo_restore_the_real_registry() {
    let root = format!("Software\\AlacranTweakTest-{}", std::process::id());
    let dir = std::env::temp_dir().join(format!("alacran-real-{}", std::process::id()));
    let mut be = WinBackend::new();
    assert!(!be.reg_key_exists(Hive::Hkcu, &root).unwrap());

    let values = [
        ("dword", json!({ "type": "dword", "value": 7 }), RegData::Dword(1)),
        ("text", json!({ "type": "sz", "value": "yeni ğüş" }), RegData::Sz("eski ığ".into())),
    ];
    let mut ops: Vec<_> = values
        .iter()
        .map(|(n, d, _)| json!({ "op": "reg_set", "hive": "hkcu", "path": root, "name": n, "data": d }))
        .collect();
    ops.push(json!({ "op": "reg_set", "hive": "hkcu", "path": format!("{root}\\New\\Deep"), "name": "v",
                     "data": { "type": "dword", "value": 1 } }));
    ops.push(json!({ "op": "reg_delete_value", "hive": "hkcu", "path": root, "name": "gone" }));
    // Empty default value: the classic context menu and the Safe Mode installer use it.
    ops.push(json!({ "op": "reg_set", "hive": "hkcu", "path": format!("{root}\\New\\Default"), "name": "",
                     "data": { "type": "sz", "value": "" } }));
    let c = Catalog {
        tweaks: vec![serde_json::from_value(json!({
            "id": "t", "category": "performance",
            "title": { "tr": "t", "en": "t" }, "description": { "tr": "d", "en": "d" },
            "risk": "safe", "in_one_click": true, "new": false, "reboot": "none",
            "one_way": false, "min_build": 19044, "ops": ops
        }))
        .unwrap()],
    };
    let sel = [Selection { tweak_id: "t".into(), option_id: None }];
    let info = SystemInfo { build: 26100, ..Default::default() };
    let store = BackupStore::new(&dir);

    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        for (n, _, old) in &values {
            be.reg_set(Hive::Hkcu, &root, n, old).unwrap();
        }
        be.reg_set(Hive::Hkcu, &root, "gone", &RegData::Dword(3)).unwrap();
        let original = |be: &WinBackend| {
            for (n, _, old) in &values {
                assert_eq!(be.reg_get(Hive::Hkcu, &root, n).unwrap().as_ref(), Some(old));
            }
            assert_eq!(be.reg_get(Hive::Hkcu, &root, "gone").unwrap(), Some(RegData::Dword(3)));
            assert!(!be.reg_key_exists(Hive::Hkcu, &format!("{root}\\New")).unwrap());
        };

        let first = apply(&c, &sel, &mut be, &store, &info).unwrap();
        assert!(first.failed.is_empty(), "{:?}", first.failed);
        assert_eq!(state(&c.tweaks[0], None, &be), TweakState::Applied);
        apply(&c, &sel, &mut be, &store, &info).unwrap();
        let undone = revert(&first.session_id, &mut be, &store).unwrap();
        assert!(undone.failed.is_empty() && undone.skipped_newer.is_empty(), "{undone:?}");
        original(&be);
        assert!(revert_all(&mut be, &store).unwrap().failed.is_empty());
        original(&be);
    }));

    for n in ["dword", "text", "gone"] {
        let _ = be.reg_delete_value(Hive::Hkcu, &root, n);
    }
    let _ = be.reg_delete_value(Hive::Hkcu, &format!("{root}\\New\\Deep"), "v");
    for k in [format!("{root}\\New\\Deep"), format!("{root}\\New"), root.clone()] {
        let _ = be.reg_delete_key_if_empty(Hive::Hkcu, &k);
    }
    let _ = std::fs::remove_dir_all(&dir);
    if let Err(e) = result {
        std::panic::resume_unwind(e);
    }
    assert!(!be.reg_key_exists(Hive::Hkcu, &root).unwrap(), "scratch key left behind");
}
