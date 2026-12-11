use sha2::{Digest, Sha256};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

pub const MAX_EXPAND_FILES: usize = 10000;
const IO_BUFFER: usize = 256 * 1024;

pub fn sha256_of_file(path: &Path) -> Result<String, String> {
    let mut file = File::open(path).map_err(|e| e.to_string())?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; IO_BUFFER];
    loop {
        let n = file.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex(&hasher.finalize()))
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{:02x}", b)).collect()
}

pub fn read_chunk(path: &Path, offset: u64, length: usize) -> Result<Vec<u8>, String> {
    let mut file = File::open(path).map_err(|e| e.to_string())?;
    file.seek(SeekFrom::Start(offset)).map_err(|e| e.to_string())?;
    let mut buf = vec![0u8; length];
    let mut read_total = 0usize;
    while read_total < length {
        let n = file
            .read(&mut buf[read_total..])
            .map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        read_total += n;
    }
    buf.truncate(read_total);
    Ok(buf)
}

/// Expand dropped paths (files and folders) into a flat file list.
/// Folders are walked recursively; the result is capped so a mistaken
/// drop of a huge tree cannot flood the send queue.
pub fn expand_paths(paths: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for p in paths {
        let path = PathBuf::from(p);
        if path.is_file() {
            out.push(p.clone());
        } else if path.is_dir() {
            collect_dir(&path, &mut out);
        }
        if out.len() >= MAX_EXPAND_FILES {
            break;
        }
    }
    out.truncate(MAX_EXPAND_FILES);
    out.sort();
    out.dedup();
    out
}

fn collect_dir(dir: &Path, out: &mut Vec<String>) {
    if out.len() >= MAX_EXPAND_FILES {
        return;
    }
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return,
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_dir(&path, out);
        } else if path.is_file() {
            out.push(path.to_string_lossy().to_string());
        }
        if out.len() >= MAX_EXPAND_FILES {
            return;
        }
    }
}

/// Defensive re-sanitization on the Rust side (the JS side already
/// sanitizes; never trust a peer-supplied name at the filesystem layer).
pub fn sanitize_file_name(name: &str) -> String {
    let mut n: String = name
        .chars()
        .map(|c| {
            if "/\\:*?\"<>|".contains(c) || (c as u32) < 0x20 {
                '_'
            } else {
                c
            }
        })
        .collect();
    n = n.trim().trim_end_matches(['.', ' ']).to_string();
    if n.is_empty() || n == "." || n == ".." {
        n = "file".to_string();
    }
    let stem = n.split('.').next().unwrap_or("").to_uppercase();
    if matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL"
    ) || (stem.len() == 4
        && (stem.starts_with("COM") || stem.starts_with("LPT"))
        && stem.chars().nth(3).map(|c| ('1'..='9').contains(&c)).unwrap_or(false))
    {
        n = format!("_{}", n);
    }
    if n.chars().count() > 200 {
        let ext_start = n.rfind('.');
        match ext_start {
            Some(dot) if dot > 0 && n.len() - dot <= 20 => {
                let ext = n[dot..].to_string();
                let keep = 200usize.saturating_sub(ext.chars().count());
                n = n.chars().take(keep).collect::<String>() + &ext;
            }
            _ => {
                n = n.chars().take(200).collect();
            }
        }
    }
    n
}

pub fn split_name_ext(name: &str) -> (String, String) {
    match name.rfind('.') {
        Some(dot) if dot > 0 => (name[..dot].to_string(), name[dot..].to_string()),
        _ => (name.to_string(), String::new()),
    }
}

pub fn candidate_name(name: &str, i: usize) -> String {
    if i == 0 {
        return name.to_string();
    }
    let (base, ext) = split_name_ext(name);
    format!("{} ({}){}", base, i, ext)
}

pub fn unique_path(dir: &Path, name: &str) -> Result<PathBuf, String> {
    for i in 0..1000 {
        let cand = dir.join(candidate_name(name, i));
        if !cand.exists() {
            return Ok(cand);
        }
    }
    Err("同名ファイルが多すぎて保存名を決められませんでした".to_string())
}

pub struct RecvState {
    pub file: File,
    pub hasher: Sha256,
    pub received: u64,
    pub temp_path: PathBuf,
    pub save_name: String,
}

impl RecvState {
    pub fn write(&mut self, bytes: &[u8]) -> Result<(), String> {
        self.file.write_all(bytes).map_err(|e| e.to_string())?;
        self.hasher.update(bytes);
        self.received += bytes.len() as u64;
        Ok(())
    }
}

pub fn guess_mime(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase()
        .as_str()
    {
        "mp4" => "video/mp4",
        "mov" => "video/quicktime",
        "mxf" => "application/mxf",
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "wav" => "audio/wav",
        "mp3" => "audio/mpeg",
        "pdf" => "application/pdf",
        "zip" => "application/zip",
        _ => "",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_blocks_paths_and_reserved_names() {
        assert_eq!(sanitize_file_name("../evil.mov"), ".._evil.mov");
        assert_eq!(sanitize_file_name("a/b\\c:d.mov"), "a_b_c_d.mov");
        assert_eq!(sanitize_file_name("CON.mov"), "_CON.mov");
        assert_eq!(sanitize_file_name("com1"), "_com1");
        assert_eq!(sanitize_file_name("..."), "file");
        assert_eq!(sanitize_file_name("素材 01.mov"), "素材 01.mov");
    }

    #[test]
    fn candidate_names_number_duplicates() {
        assert_eq!(candidate_name("a.mov", 0), "a.mov");
        assert_eq!(candidate_name("a.mov", 2), "a (2).mov");
        assert_eq!(candidate_name("noext", 1), "noext (1)");
    }

    #[test]
    fn sha256_matches_known_vector() {
        let dir = std::env::temp_dir().join("shun-native-test-hash");
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("abc.bin");
        std::fs::write(&p, b"abc").unwrap();
        assert_eq!(
            sha256_of_file(&p).unwrap(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
