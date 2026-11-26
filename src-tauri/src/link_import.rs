use super::{ImportTrack, LinkImport, media_source_provider, parse_provider_tracks, valid_youtube_id, value_string};
use serde_json::Value;
use tauri::Url;

pub(super) struct LinkedImport {
    pub provider: &'static str,
    pub url: Url,
    pub collection: bool,
}

fn safe_url(value: &str) -> Option<Url> {
    let url = Url::parse(value).ok()?;
    (url.scheme() == "https" && url.username().is_empty() && url.password().is_none()
        && url.port().is_none()).then_some(url)
}

pub(super) fn linked_import(value: &str) -> Option<LinkedImport> {
    let mut url = safe_url(value)?;
    let provider = match url.host_str()? {
        "music.youtube.com" => "youtube",
        "soundcloud.com" | "www.soundcloud.com" | "m.soundcloud.com" => "soundcloud",
        _ => return None,
    };
    let collection = if provider == "youtube" {
        match url.path() {
            "/watch" => {
                let id = url.query_pairs().find_map(|(key, id)| (key == "v").then_some(id.into_owned()))?;
                if !valid_youtube_id(&id) { return None; }
                url.set_query(None);
                url.query_pairs_mut().append_pair("v", &id);
                false
            }
            "/playlist" if url.query_pairs().any(|(key, id)| key == "list" && valid_collection_id(&id)) => true,
            path if path.strip_prefix("/browse/").is_some_and(|id|
                (id.starts_with("MPRE") || id.starts_with("VL")) && valid_collection_id(id)) => true,
            _ => return None,
        }
    } else {
        let parts: Vec<_> = url.path().trim_matches('/').split('/').collect();
        match parts.as_slice() {
            [artist, "sets", set] if !artist.is_empty() && !set.is_empty() => true,
            [artist, track] if !artist.is_empty() && !track.is_empty() &&
                !matches!(*track, "tracks" | "sets" | "albums" | "reposts" | "likes" | "popular-tracks") => false,
            _ => return None,
        }
    };
    url.set_fragment(None);
    Some(LinkedImport { provider, url, collection })
}

fn valid_collection_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 128 && id.bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

pub(super) fn recording_id(provider: &str, id: &str) -> Option<String> {
    match provider {
        "youtube" if valid_youtube_id(id) => Some(id.to_owned()),
        "soundcloud" => {
            let id = id.strip_prefix("soundcloud:tracks:").unwrap_or(id);
            (!id.is_empty() && id.len() <= 24 && id.bytes().all(|byte| byte.is_ascii_digit())).then(|| id.to_owned())
        }
        _ => None,
    }
}

pub(super) fn linked_download<'a>(key: &'a str, source_url: &str) -> Option<(&'static str, &'a str)> {
    let (provider, id) = key.split_once(':')?;
    let provider = media_source_provider(source_url).filter(|source| *source == provider)?;
    let url = safe_url(source_url)?;
    if recording_id(provider, id).as_deref() != Some(id) { return None; }
    let canonical = match provider {
        "youtube" => url.path() == "/watch" && url.query_pairs()
            .filter(|(key, _)| key == "v").map(|(_, value)| value).eq([id]),
        "soundcloud" => url.host_str() == Some("api.soundcloud.com")
            && url.path().strip_prefix("/tracks/") == Some(id),
        _ => false,
    };
    canonical.then_some((provider, id))
}

pub(super) fn parse_linked_import(input: &LinkedImport, data: &Value) -> Result<LinkImport, String> {
    let provider = input.provider;
    let entries = if input.collection {
        data.get("entries").and_then(Value::as_array).ok_or("This collection has no accessible tracks.")?.as_slice()
    } else {
        std::slice::from_ref(data)
    };
    let tracks = entries.iter().filter_map(|entry| {
        if matches!(entry.get("ie_key").and_then(Value::as_str), Some("YoutubeTab" | "YoutubePlaylist" | "SoundcloudSet"))
            || entry.get("live_status").and_then(Value::as_str) == Some("is_live") {
            return None;
        }
        let id = recording_id(provider, &value_string(entry, &["id"])?)?;
        if !input.collection && provider == "youtube"
            && !input.url.query_pairs().any(|(key, value)| key == "v" && value == id) {
            return None;
        }
        let source_url = if provider == "youtube" {
            format!("https://music.youtube.com/watch?v={id}")
        } else {
            format!("https://api.soundcloud.com/tracks/{id}")
        };
        let mut metadata = entry.clone();
        metadata["webpage_url"] = Value::String(source_url.clone());
        let parsed = parse_provider_tracks(&metadata, provider).into_iter().next();
        let artwork = parsed.as_ref().and_then(|track| track.artwork_url.clone());
        let title = parsed.as_ref().map(|track| track.title.clone()).filter(|title| !title.is_empty())
            .or_else(|| value_string(entry, &["track", "title"])).unwrap_or_else(|| "Unavailable track".into());
        Some(ImportTrack {
            title,
            artists: parsed.as_ref().map(|track| track.artists.clone()).unwrap_or_default(),
            spotify_url: String::new(),
            artwork_url: artwork,
            duration: entry.get("duration").and_then(Value::as_f64),
            linked_recording_id: Some(format!("{provider}:{id}")),
            source_url: Some(source_url),
        })
    }).collect::<Vec<_>>();
    if tracks.is_empty() { return Err("No supported tracks were found in this link.".into()); }
    let collection_id = if input.collection {
        let id = value_string(data, &["id"]).ok_or("This collection has no recording identifier.")?;
        let id = id.strip_prefix("soundcloud:playlists:").unwrap_or(&id);
        if !valid_collection_id(id) { return Err("This collection has an unsupported identifier.".into()); }
        Some(format!("{provider}:{id}"))
    } else { None };
    Ok(LinkImport {
        tracks,
        collection_id,
        collection_name: input.collection.then(|| value_string(data, &["title", "playlist_title"])).flatten(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn distinguishes_tracks_playlists_albums_and_unsupported_links() {
        let video = linked_import("https://music.youtube.com/watch?v=RPnbkp39XqU&list=PLxyz").unwrap();
        assert!(!video.collection);
        assert_eq!(video.url.query(), Some("v=RPnbkp39XqU"));
        for url in [
            "https://music.youtube.com/playlist?list=PLxyz",
            "https://music.youtube.com/browse/MPREb_gTAcphH99wE",
            "https://soundcloud.com/the-concept-band/sets/the-royal-concept-ep",
        ] {
            assert!(linked_import(url).unwrap().collection);
        }
        assert!(!linked_import("https://soundcloud.com/the-concept-band/gimme-twice").unwrap().collection);
        for url in [
            "https://music.youtube.com/browse/UCchannel",
            "https://soundcloud.com/the-concept-band",
            "https://soundcloud.com/the-concept-band/tracks",
            "https://music.youtube.com.evil.example/watch?v=RPnbkp39XqU",
            "https://user@soundcloud.com/artist/song",
        ] {
            assert!(linked_import(url).is_none());
        }
    }

    #[test]
    fn linked_collections_keep_provider_order_and_stable_recording_ids() {
        let youtube = linked_import("https://music.youtube.com/playlist?list=PLfixture").unwrap();
        let youtube_data = json!({"id":"PLfixture","title":"Music Playlist","entries":[
            {"id":"RPnbkp39XqU","title":"First Song","track":"First Song","artist":"First Artist","duration":112},
            {"id":"XNEnEBrHws8","title":"Second Song","artist":"Second Artist","duration":103}
        ]});
        let result = parse_linked_import(&youtube, &youtube_data).unwrap();
        assert_eq!(result.collection_id.as_deref(), Some("youtube:PLfixture"));
        assert_eq!(result.collection_name.as_deref(), Some("Music Playlist"));
        assert_eq!(result.tracks[0].artists, "First Artist");
        assert_eq!(result.tracks[1].linked_recording_id.as_deref(), Some("youtube:XNEnEBrHws8"));

        let soundcloud = linked_import("https://soundcloud.com/artist/sets/album").unwrap();
        let data = json!({"id":"soundcloud:playlists:1234","title":"Album","entries":[
            {"id":"9876","title":"First Song","artist":"SoundCloud Artist"},
            {"id":"1234","title":"Temporarily Unavailable"}
        ]});
        let result = parse_linked_import(&soundcloud, &data).unwrap();
        assert_eq!(result.collection_id.as_deref(), Some("soundcloud:1234"));
        assert_eq!(result.tracks[0].artists, "SoundCloud Artist");
        assert_eq!(result.tracks[1].source_url.as_deref(), Some("https://api.soundcloud.com/tracks/1234"));
    }

    #[test]
    fn verifies_the_exact_linked_recording_and_rejects_substitutions() {
        let url = "https://music.youtube.com/watch?v=RPnbkp39XqU";
        let input = linked_import(url).unwrap();
        let wrong = json!({"id":"XNEnEBrHws8","title":"Wrong video"});
        assert!(parse_linked_import(&input, &wrong).is_err());
        assert!(linked_download("youtube:XNEnEBrHws8", url).is_none());
        assert_eq!(linked_download("youtube:RPnbkp39XqU", url), Some(("youtube", "RPnbkp39XqU")));
        assert!(linked_download("soundcloud:9876", "https://api.soundcloud.com/tracks/9877").is_none());
        let soundcloud = json!({"id":"soundcloud:tracks:9876","duration":120});
        assert!(crate::linked_recording_matches(&soundcloud, "soundcloud", "9876", Some(120.0)));
        assert!(!crate::linked_recording_matches(&soundcloud, "soundcloud", "9876", Some(90.0)));
        assert!(!crate::linked_recording_matches(&soundcloud, "soundcloud", "9877", Some(120.0)));
    }
}
