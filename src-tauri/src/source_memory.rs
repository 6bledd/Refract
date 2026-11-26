use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io::{self, Read};
use std::path::Path;
use std::sync::Mutex;

const MAX_BYTES: u64 = 256 * 1024;
const MAX_ENTRIES: usize = 256;
static STORE_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub(super) struct SavedSource {
    pub provider: String,
    pub id: String,
    pub url: String,
}

pub(super) fn spotify_track_id(value: &str) -> Option<String> {
    let url = tauri::Url::parse(value).ok()?;
    if url.scheme() != "https"
        || url.host_str()? != "open.spotify.com"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
    {
        return None;
    }
    let id = url.path().strip_prefix("/track/")?;
    (id.len() == 22 && id.bytes().all(|byte| byte.is_ascii_alphanumeric())).then(|| id.to_owned())
}

fn read(path: &Path) -> BTreeMap<String, SavedSource> {
    if !std::fs::symlink_metadata(path).is_ok_and(|metadata| metadata.file_type().is_file()) {
        return BTreeMap::new();
    }
    let mut bytes = Vec::new();
    if let Ok(file) = std::fs::File::open(path) {
        let _ = file.take(MAX_BYTES + 1).read_to_end(&mut bytes);
    }
    if bytes.len() as u64 > MAX_BYTES {
        return BTreeMap::new();
    }
    serde_json::from_slice(&bytes).unwrap_or_default()
}

pub(super) fn get(path: &Path, key: &str) -> Option<SavedSource> {
    let _guard = STORE_LOCK.lock().ok()?;
    read(path).remove(key)
}

fn update(
    path: &Path,
    change: impl FnOnce(&mut BTreeMap<String, SavedSource>) -> bool,
) -> io::Result<()> {
    let _guard = STORE_LOCK
        .lock()
        .map_err(|_| io::Error::other("Source memory lock poisoned"))?;
    let mut sources = read(path);
    if !change(&mut sources) {
        return Ok(());
    }
    let directory = path
        .parent()
        .ok_or_else(|| io::Error::other("Missing source memory directory"))?;
    std::fs::create_dir_all(directory)?;
    let mut file = tempfile::NamedTempFile::new_in(directory)?;
    serde_json::to_writer(file.as_file_mut(), &sources)?;
    file.as_file().sync_all()?;
    file.persist(path)?;
    Ok(())
}

pub(super) fn remember(path: &Path, key: &str, source: SavedSource) -> io::Result<()> {
    if source.url.len() > 512 || source.id.len() > 100 {
        return Ok(());
    }
    update(path, |sources| {
        if !sources.contains_key(key) && sources.len() >= MAX_ENTRIES {
            sources.pop_first();
        }
        sources.insert(key.to_owned(), source);
        true
    })
}

pub(super) fn forget(path: &Path, key: &str, rejected: &SavedSource) -> io::Result<()> {
    update(path, |sources| {
        if sources.get(key) == Some(rejected) {
            sources.remove(key);
            true
        } else {
            false
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_use_the_spotify_recording_id_and_ignore_sharing_parameters() {
        let id = "1zzbCMYlZZ8CcPFFUV9Kbm";
        assert_eq!(
            spotify_track_id(&format!("https://open.spotify.com/track/{id}?si=share")).as_deref(),
            Some(id)
        );
        for url in [
            "https://open.spotify.com.evil.example/track/1zzbCMYlZZ8CcPFFUV9Kbm",
            "https://user@open.spotify.com/track/1zzbCMYlZZ8CcPFFUV9Kbm",
            "https://open.spotify.com/playlist/1zzbCMYlZZ8CcPFFUV9Kbm",
        ] {
            assert_eq!(spotify_track_id(url), None);
        }
    }

    #[test]
    fn stores_replaces_and_conditionally_discards_saved_sources() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sources.json");
        let original = SavedSource {
            provider: "youtube".into(),
            id: "Ds7dm99OuLw".into(),
            url: "https://www.youtube.com/watch?v=Ds7dm99OuLw".into(),
        };
        let mut replacement = original.clone();
        replacement.url = "https://music.youtube.com/watch?v=Ds7dm99OuLw".into();
        assert!(get(&path, "track").is_none());
        remember(&path, "track", original.clone()).unwrap();
        assert_eq!(get(&path, "track"), Some(original.clone()));
        remember(&path, "track", replacement.clone()).unwrap();
        forget(&path, "track", &original).unwrap();
        assert_eq!(get(&path, "track"), Some(replacement.clone()));
        forget(&path, "track", &replacement).unwrap();
        assert!(get(&path, "track").is_none());
        std::fs::write(&path, "corrupt").unwrap();
        assert!(get(&path, "track").is_none());
    }
}
