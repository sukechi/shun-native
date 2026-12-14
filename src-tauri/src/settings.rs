use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Pairing {
    pub peer_id: String,
    pub peer_name: String,
    pub secret: String,
    pub pair_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    #[serde(default)]
    pub device_id: String,
    #[serde(default)]
    pub device_name: String,
    #[serde(default)]
    pub save_folder: String,
    #[serde(default = "default_receive_mode")]
    pub receive_mode: String,
    #[serde(default = "default_true")]
    pub autostart: bool,
    #[serde(default)]
    pub paused: bool,
    #[serde(default)]
    pub pairing: Option<Pairing>,
    /// Remembered iPhones (QR-less reconnect). Separate from the single
    /// PC<->PC `pairing` above so existing pairings are never disturbed.
    #[serde(default)]
    pub iphone_pairings: Vec<Pairing>,
}

fn default_receive_mode() -> String {
    "paired-auto".to_string()
}
fn default_true() -> bool {
    true
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            device_id: String::new(),
            device_name: String::new(),
            save_folder: String::new(),
            receive_mode: default_receive_mode(),
            autostart: true,
            paused: false,
            pairing: None,
            iphone_pairings: Vec::new(),
        }
    }
}

pub fn settings_path(config_dir: &PathBuf) -> PathBuf {
    config_dir.join("settings.json")
}

pub fn load_settings(config_dir: &PathBuf) -> Settings {
    let path = settings_path(config_dir);
    match std::fs::read_to_string(&path) {
        Ok(text) => serde_json::from_str(&text).unwrap_or_default(),
        Err(_) => Settings::default(),
    }
}

pub fn save_settings(config_dir: &PathBuf, settings: &Settings) -> Result<(), String> {
    std::fs::create_dir_all(config_dir).map_err(|e| e.to_string())?;
    let path = settings_path(config_dir);
    let text = serde_json::to_string_pretty(settings).map_err(|e| e.to_string())?;
    // Write-then-rename so a crash mid-write cannot corrupt settings.
    let tmp = config_dir.join("settings.json.tmp");
    std::fs::write(&tmp, text).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &path).map_err(|e| e.to_string())?;
    Ok(())
}

fn remove_file_if_exists(path: &PathBuf) -> Result<(), String> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

/// Settings returned after an explicit data reset. Autostart starts off in
/// the reset state; the first-run setup turns it back on when the user saves.
pub fn reset_settings() -> Settings {
    Settings {
        autostart: false,
        ..Settings::default()
    }
}

/// Delete only this app's settings files (settings + pairing live in
/// settings.json). Received files in the user-chosen save folder are never
/// touched here.
pub fn clear_settings(config_dir: &PathBuf) -> Result<Settings, String> {
    remove_file_if_exists(&settings_path(config_dir))?;
    remove_file_if_exists(&config_dir.join("settings.json.tmp"))?;
    Ok(reset_settings())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_roundtrip() {
        let s = Settings {
            device_id: "abc".into(),
            device_name: "編集PC".into(),
            save_folder: "C:\\Users\\x\\シュン転送".into(),
            receive_mode: "paired-auto".into(),
            autostart: true,
            paused: false,
            pairing: Some(Pairing {
                peer_id: "def".into(),
                peer_name: "作業PC".into(),
                secret: "00".into(),
                pair_id: "11".into(),
            }),
            iphone_pairings: vec![Pairing {
                peer_id: "iphone-1".into(),
                peer_name: "iPhone".into(),
                secret: "22".into(),
                pair_id: "33".into(),
            }],
        };
        let text = serde_json::to_string(&s).unwrap();
        assert!(text.contains("\"deviceId\""));
        assert!(text.contains("\"saveFolder\""));
        let back: Settings = serde_json::from_str(&text).unwrap();
        assert_eq!(back.device_name, "編集PC");
        assert_eq!(back.pairing.unwrap().peer_name, "作業PC");
        assert!(text.contains("\"iphonePairings\""));
        assert_eq!(back.iphone_pairings.len(), 1);
        assert_eq!(back.iphone_pairings[0].peer_id, "iphone-1");
    }

    #[test]
    fn settings_defaults_from_empty_json() {
        let s: Settings = serde_json::from_str("{}").unwrap();
        assert_eq!(s.receive_mode, "paired-auto");
        assert!(s.autostart);
        assert!(s.pairing.is_none());
        assert!(s.iphone_pairings.is_empty());
    }

    #[test]
    fn old_settings_without_iphone_pairings_still_load() {
        // Settings written by v0.1.0 have no iphonePairings field; the
        // existing PC pairing must survive the upgrade untouched.
        let old = r#"{"deviceId":"abc","deviceName":"編集PC","saveFolder":"C:\\x","receiveMode":"paired-auto","autostart":true,"paused":false,"pairing":{"peerId":"def","peerName":"作業PC","secret":"00","pairId":"11"}}"#;
        let s: Settings = serde_json::from_str(old).unwrap();
        assert_eq!(s.pairing.unwrap().peer_name, "作業PC");
        assert!(s.iphone_pairings.is_empty());
    }

    #[test]
    fn clear_settings_removes_settings_but_keeps_received_files() {
        let root = std::env::temp_dir().join(format!(
            "shun-native-settings-clear-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let config_dir = root.join("config");
        let save_dir = root.join("received");
        std::fs::create_dir_all(&save_dir).unwrap();
        let received = save_dir.join("素材.mov");
        std::fs::write(&received, b"keep me").unwrap();

        let settings = Settings {
            device_id: "device-1".into(),
            device_name: "編集PC".into(),
            save_folder: save_dir.to_string_lossy().to_string(),
            pairing: Some(Pairing {
                peer_id: "peer-1".into(),
                peer_name: "作業PC".into(),
                secret: "secret".into(),
                pair_id: "pair-1".into(),
            }),
            iphone_pairings: vec![Pairing {
                peer_id: "iphone-1".into(),
                peer_name: "iPhone".into(),
                secret: "secret2".into(),
                pair_id: "pair-2".into(),
            }],
            ..Settings::default()
        };
        save_settings(&config_dir, &settings).unwrap();
        std::fs::write(config_dir.join("settings.json.tmp"), "partial").unwrap();
        assert!(settings_path(&config_dir).exists());

        let reset = clear_settings(&config_dir).unwrap();
        assert!(!settings_path(&config_dir).exists());
        assert!(!config_dir.join("settings.json.tmp").exists());
        assert!(received.exists(), "received files must survive a settings reset");
        assert_eq!(std::fs::read(&received).unwrap(), b"keep me");
        assert!(reset.device_id.is_empty());
        assert!(reset.device_name.is_empty());
        assert!(reset.save_folder.is_empty());
        assert!(reset.pairing.is_none());
        assert!(reset.iphone_pairings.is_empty());
        assert!(!reset.autostart);

        // Clearing again (nothing left) is not an error.
        clear_settings(&config_dir).unwrap();
        let _ = std::fs::remove_dir_all(&root);
    }
}
