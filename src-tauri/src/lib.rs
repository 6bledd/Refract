use serde::Serialize;
use serde_json::Value;
use std::env;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Manager};
use tokio::process::Command;
mod music_search;
mod media_process;
mod source_memory;
mod download_state;
mod link_import;
use music_search::{Source as SearchSource, Track as StreamingSearchTrack};
use media_process::{run_download_tool, run_download_tool_with_progress};
use source_memory::SavedSource;
use download_state::{DownloadEvent, DownloadFailure, DownloadJob, DownloadProgress, WORKERS, retry_download, temporary_connection_failure};

#[cfg(not(windows))]
fn executable_path(path: &Path) -> Option<PathBuf> {
    if !path.is_absolute() {
        return None;
    }
    let resolved = path.canonicalize().ok()?;
    let metadata = resolved.metadata().ok()?;
    (metadata.is_file() && metadata.len() != 0).then_some(resolved)
}

#[cfg(not(windows))]
fn resolve_executable(name: &str, override_var: &str, preferred: Option<PathBuf>) -> Result<PathBuf, String> {
    let checked_path = |candidate: &Path| {
        let resolved = executable_path(candidate)?;
        // Python uses the launcher location to find pyvenv.cfg, even when it is a symlink.
        if name == "python" && candidate.parent().is_some_and(|directory| {
            directory.join("pyvenv.cfg").is_file()
                || directory.parent().is_some_and(|parent| parent.join("pyvenv.cfg").is_file())
        }) {
            return Some(candidate.to_path_buf());
        }
        Some(resolved)
    };

    if let Some(path) = env::var_os(override_var) {
        return checked_path(Path::new(&path))
            .ok_or_else(|| format!("{override_var} must point to an existing absolute {name} executable path."));
    }

    let filename = format!("{name}{}", env::consts::EXE_SUFFIX);
    preferred.into_iter()
        .chain(env::var_os("PATH").iter().flat_map(env::split_paths))
        .find_map(|dir| checked_path(&dir.join(&filename)))
        .ok_or_else(|| format!("Could not locate {filename}. Install {name} or set {override_var} to its absolute executable path."))
}

#[cfg(windows)]
fn media_runtime(app: &AppHandle) -> Result<PathBuf, String> {
    let runtime = app.path().resource_dir()
        .map_err(|error| format!("Could not locate the application resources: {error}"))?
        .join("media-runtime");
    #[cfg(debug_assertions)]
    if !runtime.join("python/python.exe").is_file() {
        return Ok(Path::new(env!("CARGO_MANIFEST_DIR")).join(".media-runtime-build"));
    }
    Ok(runtime)
}

#[cfg(windows)]
fn bundled_executable(runtime: &Path, relative: &str) -> Result<PathBuf, String> {
    let path = runtime.join(relative);
    if path.is_file() {
        return Ok(path);
    }
    Err(format!("RefractPlayer's bundled media runtime is incomplete (missing {relative}). Reinstall RefractPlayer."))
}

#[cfg(windows)]
fn ffmpeg_path(app: &AppHandle) -> Result<PathBuf, String> {
    let runtime = media_runtime(app)?;
    bundled_executable(&runtime, "bin/ffprobe.exe")?;
    bundled_executable(&runtime, "bin/ffmpeg.exe")
}

#[cfg(not(windows))]
fn ffmpeg_path(_app: &AppHandle) -> Result<PathBuf, String> {
    resolve_executable("ffmpeg", "REFRACT_FFMPEG", env::home_dir().map(|home| home.join(".spotdl")))
}

fn python_command(app: &AppHandle) -> Result<Command, String> {
    #[cfg(windows)]
    let runtime = media_runtime(app)?;
    #[cfg(windows)]
    let python = bundled_executable(&runtime, "python/python.exe")?;
    #[cfg(not(windows))]
    let python = resolve_executable("python", "REFRACT_PYTHON", None)?;
    #[cfg(not(windows))]
    let _ = app;
    let mut command = Command::new(&python);
    // Keep Python imports away from the application's inherited working directory.
    command.current_dir(python.parent().ok_or("Python executable has no parent directory.")?);
    #[cfg(not(windows))]
    command.args(["-E", "-X", "utf8"]);
    #[cfg(windows)]
    {
        bundled_executable(&runtime, "bin/deno.exe")?;
        let profile = app.path().app_local_data_dir()
            .map_err(|error| format!("Could not locate the media data directory: {error}"))?
            .join("media-profile");
        std::fs::create_dir_all(&profile)
            .map_err(|error| format!("Could not create the media data directory: {error}"))?;
        // spotDL's in-process yt-dlp discovers Deno through this process's PATH.
        // Give spotDL its own home so a preexisting .spotdl config or executable cannot override it.
        command.args(["-I", "-B", "-X", "utf8"])
            .env("PATH", runtime.join("bin"))
            .env("USERPROFILE", &profile)
            .env("DENO_DIR", profile.join("deno-cache"))
            .env("DENO_NO_UPDATE_CHECK", "1")
            .env("YTDLP_NO_PLUGINS", "1");
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    Ok(command)
}

#[derive(Clone, Serialize)]
struct ImportTrack {
    title: String,
    artists: String,
    spotify_url: String,
    artwork_url: Option<String>,
    duration: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    linked_recording_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    source_url: Option<String>,
}

#[derive(Clone, Serialize)]
struct LinkImport {
    tracks: Vec<ImportTrack>,
    collection_id: Option<String>,
    collection_name: Option<String>,
}

#[derive(Serialize)]
struct DownloadedTrack {
    path: String,
    title: String,
    artist: String,
    album: String,
    duration: Option<f64>,
    artwork_data_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    artwork_url: Option<String>,
}

#[derive(Serialize)]
struct BackgroundVideo {
    name: String,
    path: String,
}

fn safe_background_video_name(file_name: &str) -> Result<String, String> {
    if file_name.contains('/') || file_name.contains('\\') { return Err("Invalid video file name.".into()); }
    let path = Path::new(file_name);
    let extension = path.extension().and_then(|extension| extension.to_str())
        .map(str::to_ascii_lowercase)
        .filter(|extension| matches!(extension.as_str(), "mp4" | "webm" | "mov" | "m4v"))
        .ok_or_else(|| "Choose an MP4, WebM, MOV, or M4V video.".to_string())?;
    let stem = path.file_stem().and_then(|stem| stem.to_str()).unwrap_or("background")
        .chars().map(|character| if character.is_ascii_alphanumeric() || matches!(character, '-' | '_' | ' ') { character } else { '_' })
        .collect::<String>().trim().to_string();
    let stem = if stem.is_empty() { "background" } else { &stem };
    Ok(format!("{stem}.{extension}"))
}

fn background_video_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_data_dir()
        .map_err(|error| format!("Could not locate the app data folder: {error}"))?
        .join("background-videos"))
}

#[tauri::command]
async fn write_background_video_chunk(
    app: AppHandle,
    file_name: String,
    chunk_index: usize,
    is_last: bool,
    bytes: Vec<u8>,
) -> Result<String, String> {
    use tokio::io::AsyncWriteExt;
    let safe_name = safe_background_video_name(&file_name)?;
    let directory = background_video_dir(&app)?;
    tokio::fs::create_dir_all(&directory).await
        .map_err(|error| format!("Could not create the video storage folder: {error}"))?;
    let path = directory.join(format!("{safe_name}.uploading"));
    let mut options = tokio::fs::OpenOptions::new();
    options.create(true).write(true);
    if chunk_index == 0 {
        options.truncate(true);
    } else {
        options.append(true);
    }
    let mut file = options.open(&path).await
        .map_err(|error| format!("Could not save the video: {error}"))?;
    file.write_all(&bytes).await
        .map_err(|error| format!("Could not finish saving the video: {error}"))?;
    file.flush().await.map_err(|error| format!("Could not finish saving the video: {error}"))?;
    drop(file);
    if is_last {
        let final_path = directory.join(&safe_name);
        if tokio::fs::try_exists(&final_path).await.unwrap_or(false) {
            tokio::fs::remove_file(&final_path).await.map_err(|error| format!("Could not replace the saved video: {error}"))?;
        }
        tokio::fs::rename(&path, final_path).await.map_err(|error| format!("Could not finish saving the video: {error}"))?;
    }
    Ok(safe_name)
}

#[tauri::command]
fn list_background_videos(app: AppHandle) -> Result<Vec<BackgroundVideo>, String> {
    let directory = background_video_dir(&app)?;
    std::fs::create_dir_all(&directory)
        .map_err(|error| format!("Could not create the video storage folder: {error}"))?;
    let mut videos = std::fs::read_dir(&directory)
        .map_err(|error| format!("Could not read saved videos: {error}"))?
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| path.is_file() && matches!(path.extension().and_then(|value| value.to_str()).map(str::to_ascii_lowercase).as_deref(), Some("mp4" | "webm" | "mov" | "m4v")))
        .map(|path| BackgroundVideo {
            name: path.file_name().and_then(|name| name.to_str()).unwrap_or("Video").to_string(),
            path: path.to_string_lossy().into_owned(),
        })
        .collect::<Vec<_>>();
    videos.sort_by(|left, right| left.name.to_lowercase().cmp(&right.name.to_lowercase()));
    Ok(videos)
}

fn value_string(value: &Value, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|key| value.get(*key).and_then(Value::as_str).map(str::to_owned))
}

fn parse_track(value: &Value) -> Option<ImportTrack> {
    let title = value_string(value, &["name", "title"])?;
    let artists = value.get("artists").and_then(Value::as_array)
        .map(|items| items.iter().filter_map(|artist| {
            artist.as_str().map(str::to_owned)
                .or_else(|| artist.get("name").and_then(Value::as_str).map(str::to_owned))
        }).collect::<Vec<_>>().join(", "))
        .filter(|artists| !artists.is_empty())
        .or_else(|| value_string(value, &["artist", "artists_string"]))
        .unwrap_or_default();
    let id = value_string(value, &["song_id", "spotify_id", "id"]);
    let spotify_url = value_string(value, &["url", "spotify_url"])
        .or_else(|| id.map(|id| format!("https://open.spotify.com/track/{id}")))
        .unwrap_or_default();
    Some(ImportTrack {
        title,
        artists,
        spotify_url,
        artwork_url: value_string(value, &["cover_url", "artwork_url", "thumbnail_url"]),
        duration: value.get("duration").and_then(Value::as_f64)
            .or_else(|| value.get("duration_ms").and_then(Value::as_f64).map(|ms| ms / 1000.0)),
        linked_recording_id: None,
        source_url: None,
    })
}

async fn search_ytdlp_provider(app: &AppHandle, query: &str, provider: &str, seconds: u64) -> Result<Vec<StreamingSearchTrack>, String> {
    let prefix = if provider == "soundcloud" { "scsearch12:" } else { "ytsearch12:" };
    let search_term = format!("{prefix}{query}");
    let mut cmd = python_command(app)?;
    cmd.args(["-m", "yt_dlp", "--ignore-config", "--flat-playlist", "--dump-single-json",
        "--no-warnings", "--skip-download", "--socket-timeout", "8", "--extractor-retries", "0"])
        .arg(&search_term)
        .kill_on_drop(true);

    let output = match tokio::time::timeout(
        std::time::Duration::from_secs(seconds),
        cmd.output(),
    ).await {
        Ok(res) => res.map_err(|error| format!("Could not start Python for streaming search: {error}"))?,
        Err(_) => return Err(format!("{} search timed out.", if provider == "soundcloud" { "SoundCloud" } else { "YouTube" })),
    };
    if !output.status.success() {
        let error = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if error.is_empty() { format!("{} search failed.", provider) } else { error });
    }
    let data: Value = serde_json::from_slice(&output.stdout)
        .map_err(|_| format!("{} returned search results in an unexpected format.", provider))?;
    Ok(parse_provider_tracks(&data, provider))
}

fn parse_provider_tracks(data: &Value, provider: &str) -> Vec<StreamingSearchTrack> {
    let entries = data.get("entries").and_then(Value::as_array)
        .map(Vec::as_slice).unwrap_or_else(|| std::slice::from_ref(data));
    entries.iter().filter_map(|entry| {
        if matches!(entry.get("ie_key").and_then(Value::as_str), Some("YoutubeTab" | "YoutubePlaylist" | "SoundcloudSet"))
            || entry.get("live_status").and_then(Value::as_str) == Some("is_live") {
            return None;
        }
        let raw_title = value_string(entry, &["title"])?;
        let channel = value_string(entry, &["channel", "uploader", "creator", "uploader_id"]).unwrap_or_default();
        let artist = value_string(entry, &["artist", "creator"]).filter(|name| !name.trim().is_empty());
        let (mut title, artists) = if provider == "youtube" {
            music_search::youtube_metadata(&raw_title, &channel, artist.as_deref())
        } else {
            (raw_title.trim().to_owned(), artist.as_deref().unwrap_or(&channel).trim().to_owned())
        };
        let track_title = value_string(entry, &["track"]).filter(|title| !title.trim().is_empty());
        if let Some(track_title) = &track_title { title = track_title.trim().to_owned(); }
        let id = value_string(entry, &["id"]);
        if provider == "youtube" && !id.as_deref().is_some_and(valid_youtube_id) { return None; }
        let source_url = ["webpage_url", "original_url", "url"].into_iter()
            .find_map(|key| value_string(entry, &[key]).filter(|url| media_source_url(url)))
            .or_else(|| id.as_ref().filter(|_| provider == "youtube")
                .map(|id| format!("https://www.youtube.com/watch?v={id}")))?;
        let mut thumbnails: Vec<_> = entry.get("thumbnails").and_then(Value::as_array)
            .into_iter().flatten().filter_map(|item| {
                Some((item.get("width").and_then(Value::as_u64).unwrap_or(0), value_string(item, &["url"])?))
            }).collect();
        thumbnails.sort_by_key(|(width, _)| width.abs_diff(320));
        let youtube_fallback = id.as_deref().filter(|_| provider == "youtube")
            .map(|id| format!("https://i.ytimg.com/vi/{id}/mqdefault.jpg"));
        let artwork_url = music_search::artwork(value_string(entry, &["thumbnail", "thumbnail_url"])
            .into_iter().chain(thumbnails.into_iter().map(|(_, url)| url)).chain(youtube_fallback));
        Some(StreamingSearchTrack {
            title,
            artists,
            provider: provider.to_string(),
            source_url: source_url.clone(),
            spotify_url: None,
            artwork_url,
            duration: entry.get("duration").and_then(Value::as_f64),
            sources: vec![SearchSource { provider: provider.to_owned(), id, url: source_url, fallback_eligible: true }],
            music_metadata: track_title.is_some() || artist.is_some() || channel.ends_with(" - Topic")
                || entry.get("channel_is_verified").and_then(Value::as_bool) == Some(true),
        })
    }).collect()
}

async fn search_youtube_music(app: &AppHandle, query: &str) -> Result<Vec<StreamingSearchTrack>, String> {
    let script = r#"import json, sys
from functools import partial
import requests
from ytmusicapi import YTMusic
with requests.Session() as session:
    session.request = partial(session.request, timeout=4)
    rows = YTMusic(requests_session=session).search(sys.argv[1], filter="songs", limit=5)
items = []
for row in rows[:10]:
    video_id = row.get("videoId")
    if not video_id or not row.get("title") or row.get("isAvailable") is False:
        continue
    items.append({
        "id": video_id, "title": row["title"], "track": row["title"],
        "artist": ", ".join(item["name"] for item in row.get("artists", []) if item.get("name")),
        "duration": row.get("duration_seconds"),
        "url": "https://music.youtube.com/watch?v=" + video_id,
    })
print(json.dumps({"entries": items}))"#;
    let mut command = python_command(app)?;
    let output = run_download_tool(command.args(["-c", script, query]), "YouTube Music lookup", 10)
        .await.map_err(|error| error.replace("Download timed out", "Search timed out"))?;
    if !output.status.success() {
        return Err(download_tool_error("YouTube Music lookup", &output));
    }
    let data: Value = serde_json::from_slice(&output.stdout)
        .map_err(|error| format!("Invalid YouTube Music search response: {error}"))?;
    Ok(parse_provider_tracks(&data, "youtube"))
}

async fn search_spotify_catalog(app: &AppHandle, query: &str) -> Result<Vec<StreamingSearchTrack>, String> {
    let script = r#"import json, sys
from argparse import Namespace
from spotdl.utils.config import create_settings
from spotdl.utils.spotify import SpotifyClient
settings, _, _ = create_settings(Namespace(config=False))
SpotifyClient.init(**settings)
response = SpotifyClient().search(sys.argv[1])
print(json.dumps(response["tracks"]["items"][:12]))"#;
    let output = tokio::time::timeout(
        std::time::Duration::from_secs(35),
        python_command(app)?
            .args(["-c", script, query])
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| "Spotify search timed out.".to_string())?
    .map_err(|error| format!("Could not start Python for Spotify search: {error}"))?;
    if !output.status.success() {
        let error = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if error.is_empty() { "Spotify search failed.".into() } else { error });
    }
    let data: Value = serde_json::from_slice(&output.stdout)
        .map_err(|_| "Spotify returned search results in an unexpected format.".to_string())?;
    let entries = data.as_array().cloned().unwrap_or_else(|| {
        data.get("songs").and_then(Value::as_array).cloned().unwrap_or_else(|| vec![data])
    });
    Ok(entries.iter().filter_map(|entry| {
        let track = parse_track(entry)?;
        let id = value_string(entry, &["id"])?;
        let artwork = entry.pointer("/album/images").and_then(Value::as_array).into_iter()
            .flatten().filter_map(|image| value_string(image, &["url"]));
        Some(StreamingSearchTrack {
            title: track.title,
            artists: track.artists,
            provider: "spotify".to_string(),
            source_url: track.spotify_url.clone(),
            spotify_url: Some(track.spotify_url.clone()),
            artwork_url: music_search::artwork(artwork),
            duration: track.duration,
            sources: vec![SearchSource {
                provider: "spotify".into(), id: Some(id), url: track.spotify_url, fallback_eligible: false,
            }],
            music_metadata: true,
        })
    }).collect())
}

#[tauri::command]
async fn search_streaming_services(app: AppHandle, query: String) -> Result<Vec<StreamingSearchTrack>, String> {
    let query = query.trim();
    if query.chars().count() < 2 { return Ok(Vec::new()); }
    if query.chars().count() > 160 { return Err("Search terms must be 160 characters or fewer.".into()); }
    let (spotify, youtube, soundcloud) = tokio::join!(
        search_spotify_catalog(&app, query),
        search_ytdlp_provider(&app, query, "youtube", 35),
        search_ytdlp_provider(&app, query, "soundcloud", 35),
    );
    let mut results = Vec::new();
    let mut failures = Vec::new();
    match spotify { Ok(items) => results.extend(items), Err(error) => failures.push(error) }
    match youtube { Ok(items) => results.extend(items), Err(error) => failures.push(error) }
    match soundcloud { Ok(items) => results.extend(items), Err(error) => failures.push(error) }
    let results = music_search::rank(query, results);
    if results.is_empty() && failures.len() == 3 { return Err(failures.join("\n")); }
    Ok(results)
}

async fn inspect_spotify_link(app: AppHandle, url: String) -> Result<LinkImport, String> {
    if !(url.starts_with("https://open.spotify.com/") || url.starts_with("https://spotify.link/")) {
        return Err("Paste a Spotify track, album, or playlist link.".into());
    }

    let canonical_url = tauri::Url::parse(&url).ok().filter(|parsed| parsed.host_str() == Some("open.spotify.com"))
        .map(|mut parsed| {
            parsed.set_query(None);
            parsed.set_fragment(None);
            parsed.to_string()
        }).unwrap_or(url);
    type MetadataCache = std::collections::HashMap<String, (std::time::Instant, LinkImport)>;
    static CACHE: OnceLock<Mutex<MetadataCache>> = OnceLock::new();
    let cache = CACHE.get_or_init(Default::default);
    if let Ok(mut entries) = cache.lock() {
        entries.retain(|_, (time, _)| time.elapsed().as_secs() < 300);
        if let Some((_, result)) = entries.get(&canonical_url) {
            return Ok(result.clone());
        }
    }

    let metadata_script = r#"import json, re, sys
from argparse import Namespace
from urllib.parse import urlsplit
import requests
from spotdl.types.playlist import Playlist
from spotdl.utils.config import create_settings
from spotdl.utils.search import get_simple_songs
from spotdl.utils.spotify import SpotifyClient

url = sys.argv[1]
if urlsplit(url).hostname == "spotify.link":
    url = requests.head(url, allow_redirects=True, timeout=10).url
if urlsplit(url).hostname != "open.spotify.com":
    raise ValueError("The link did not resolve to Spotify.")
url = re.sub(r"/intl-\w+/", "/", url, count=1)

spotify_settings, _, _ = create_settings(Namespace(config=False))
SpotifyClient.init(**spotify_settings)
match = re.fullmatch(r"/(playlist|album)/([A-Za-z0-9]{22})/?", urlsplit(url).path)
collection_id = ":".join(match.groups()) if match else None
collection_name = None
if match and match[1] == "playlist":
    metadata, songs = Playlist.get_metadata(url)
    collection_name = metadata.get("name")
else:
    songs = get_simple_songs([url])
    if match and songs:
        collection_name = songs[0].album_name
print(json.dumps({"songs": [song.json for song in songs], "collection_id": collection_id,
                  "collection_name": collection_name}))"#;
    let output = tokio::time::timeout(
        std::time::Duration::from_secs(180),
        python_command(&app)?
            .args(["-c", metadata_script, &canonical_url])
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| "Fetching Spotify metadata timed out after 3 minutes.".to_string())?
    .map_err(|error| format!("Could not start Python to read the Spotify link: {error}"))?;
    if !output.status.success() {
        let details = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if details.is_empty() { "spotDL could not read that Spotify link.".into() } else { details });
    }

    let data: Value = serde_json::from_slice(&output.stdout)
        .map_err(|_| "spotDL returned metadata in an unexpected format.".to_string())?;
    let tracks = data.get("songs").and_then(Value::as_array)
        .ok_or("spotDL returned an invalid track list.")?
        .iter().filter_map(parse_track).collect::<Vec<_>>();
    if tracks.is_empty() { return Err("No tracks were found for that Spotify link.".into()); }
    let result = LinkImport {
        tracks,
        collection_id: value_string(&data, &["collection_id"]),
        collection_name: value_string(&data, &["collection_name"]),
    };
    if let Ok(mut entries) = cache.lock() {
        if entries.len() >= 32 {
            if let Some(oldest) = entries.iter().min_by_key(|(_, (time, _))| *time).map(|(key, _)| key.clone()) {
                entries.remove(&oldest);
            }
        }
        entries.insert(canonical_url, (std::time::Instant::now(), result.clone()));
    }
    Ok(result)
}

#[tauri::command]
async fn inspect_import_link(app: AppHandle, url: String) -> Result<LinkImport, String> {
    let url = url.trim();
    if tauri::Url::parse(url).is_ok_and(|parsed| parsed.scheme() == "https"
        && parsed.username().is_empty() && parsed.password().is_none() && parsed.port().is_none()
        && matches!(parsed.host_str(), Some("open.spotify.com" | "spotify.link"))) {
        return inspect_spotify_link(app, url.to_owned()).await.map_err(|error| {
            eprintln!("Spotify link inspection failed: {error}");
            "Spotify could not open this link. Check that the track or collection is available.".into()
        });
    }
    let input = link_import::linked_import(url)
        .ok_or("Paste a supported Spotify, YouTube Music, or SoundCloud track or collection link.")?;
    let mut command = python_command(&app)?;
    if input.collection && input.provider == "soundcloud" {
        command.args(["-c", include_str!("soundcloud_set_metadata.py")]);
    } else {
        command.args(["-m", "yt_dlp", "--ignore-config", "--skip-download", "--dump-single-json",
            "--socket-timeout", "10", "--extractor-retries", "0"]);
        if input.collection { command.args(["--flat-playlist", "--yes-playlist", "--ignore-errors"]); }
        else { command.arg("--no-playlist"); }
        command.arg("--");
    }
    let output = run_download_tool(command.arg(input.url.as_str()), "Link inspection", 35).await
        .map_err(|error| {
            eprintln!("{error}");
            "The provider could not be reached. Try checking the link again.".to_owned()
        })?;
    if let Ok(data) = serde_json::from_slice::<Value>(&output.stdout) {
        if !data.is_null() && restricted_availability(&data).is_none() {
            return link_import::parse_linked_import(&input, &data);
        }
    }
    eprintln!("{}", download_tool_error("Link inspection", &output));
    Err("This link could not be opened. It may be private, unavailable, or unsupported.".into())
}

fn find_downloaded_audio(directory: &Path, format: &str) -> Option<PathBuf> {
    std::fs::read_dir(directory).ok()?
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| {
            path.is_file() && path.extension().and_then(|ext| ext.to_str())
                .is_some_and(|ext| ext.eq_ignore_ascii_case(format))
        })
        .max_by_key(|path| std::fs::metadata(path).and_then(|meta| meta.modified()).ok())
}

fn valid_youtube_id(id: &str) -> bool {
    id.len() == 11 && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

fn media_source_url(value: &str) -> bool {
    media_source_provider(value).is_some()
}

fn media_source_provider(value: &str) -> Option<&'static str> {
    let url = tauri::Url::parse(value).ok()?;
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some()
        || url.port().is_some() { return None; }
    match url.host_str() {
        Some("www.youtube.com" | "youtube.com" | "music.youtube.com" | "youtu.be") => Some("youtube"),
        Some("soundcloud.com" | "www.soundcloud.com" | "on.soundcloud.com") => Some("soundcloud"),
        Some("api.soundcloud.com") if url.path().strip_prefix("/tracks/").is_some_and(|track| {
            let id = track.strip_prefix("soundcloud%3Atracks%3A").unwrap_or(track);
            !id.is_empty() && id.bytes().all(|digit| digit.is_ascii_digit())
        }) => Some("soundcloud"),
        _ => None,
    }
}

fn download_tool_error(tool: &str, output: &std::process::Output) -> String {
    let details = format!("{}\n{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
    let lower = details.to_lowercase();
    let has = |patterns: &[&str]| patterns.iter().any(|pattern| lower.contains(pattern));
    let summary = if has(&["no module named", "ffmpeg not found", "ffprobe not found", "ffmpeg is not installed",
        "no supported javascript runtime", "deno is not installed", "deno not found", "winerror 126"]) {
        "Media runtime dependency unavailable"
    } else if has(&["drm protected", "drm-protected", "this video is drm"]) {
        "Media is DRM protected"
    } else if has(&["sign in", "login required", "authentication required", "http error 401", "status code 401"]) {
        "Provider requires authentication"
    } else if has(&["http error 429", "status code 429", "too many requests", "rate limit"]) {
        "Provider rate limit reached"
    } else if has(&["age-restricted", "not available in your country",
        "geo-restricted", "members-only", "private video", "http error 451", "subscription required"]) {
        "Provider access restricted"
    } else if has(&["http error 403", "status code 403", "403 forbidden"]) {
        "Provider denied the request (HTTP 403)"
    } else if has(&["no results found", "no song was found", "could not find a match", "no matches found"]) {
        "No matching audio found on the selected provider"
    } else if has(&["challenge solving failed", "challenge solver failed", "error running deno", "deno exited"]) {
        "YouTube JavaScript challenge failed"
    } else if has(&["video unavailable", "video is unavailable", "has been removed",
        "requested format is not available", "http error 404", "status code 404", "no video formats", "no formats found"]) {
        "Media unavailable"
    } else if has(&["timed out", "timeout", "failed to resolve", "name resolution", "connection refused",
        "connection reset", "certificate verify", "http error 5", "unable to download webpage"]) {
        "Network or provider connection failed"
    } else if has(&["conversion failed", "failed to convert", "postprocessing:", "ffmpeg exited", "ffmpegerror", "error while converting",
        "invalid data found when processing input", "unable to convert"]) {
        "Audio conversion failed"
    } else if has(&["unable to extract", "precondition check failed", "unsupported url", "http error 400"]) {
        "Provider extraction failed"
    } else if has(&["not available"]) {
        "Media unavailable"
    } else if output.status.success() {
        "Download finished without a usable audio file"
    } else {
        "Download tool failed"
    };
    let mut lines: Vec<_> = details.split(['\r', '\n']).map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with("[download]") && !line.starts_with("[debug]"))
        .collect();
    // Prefer diagnostics while preserving lower-level output when no error line was printed.
    let diagnostic: Vec<_> = lines.iter().copied().filter(|line| {
        let lower = line.to_ascii_lowercase();
        ["error", "warning", "deno", "ffmpeg", "ffprobe", "not found", "failed", "unavailable"]
            .iter().any(|needle| lower.contains(needle))
    }).collect();
    if !diagnostic.is_empty() { lines = diagnostic; }
    let tail = lines[lines.len().saturating_sub(8)..].join("\n");
    let detail: String = tail.chars().filter(|c| *c == '\n' || !c.is_control()).take(1800).collect();
    if detail.is_empty() {
        format!("{summary} ({tool}, {}).", output.status)
    } else {
        format!("{summary} ({tool}).\n{detail}")
    }
}

async fn download_direct(
    mut command: Command,
    ffmpeg: &Path,
    directory: &Path,
    url: &str,
    format: &str,
    provider: &str,
    progress: &DownloadProgress,
) -> Result<(PathBuf, Option<Value>), String> {
    let tool = format!("{provider} via yt-dlp");
    progress.stage(&format!("Opening {provider} audio"));
    command.args(["-u", "-m", "yt_dlp", "--ignore-config", "--no-playlist", "--no-progress",
        "--socket-timeout", "12", "--retries", "1", "--extractor-retries", "0",
        "-f", "bestaudio/best", "--embed-metadata", "-x", "--audio-format", format,
        "--no-simulate", "--print", "before_dl:REFRACT_TRANSFER %(id)s",
        "--print", "post_process:REFRACT_PROCESSING %(id)s", "--print",
        "after_move:%(.{id,title,track,artist,creator,uploader,channel,channel_is_verified,duration,webpage_url,original_url,live_status,availability})j"]);
    command.arg("--ffmpeg-location").arg(ffmpeg.parent().ok_or("FFmpeg has no parent directory.")?);
    command.arg("-o").arg(directory.join("%(title)s.%(ext)s")).arg("--").arg(url);
    let output = run_download_tool_with_progress(&mut command, &tool, 60, |line| {
        if line.starts_with(b"REFRACT_TRANSFER ") {
            progress.stage(&format!("Downloading from {provider}"));
        } else if line.starts_with(b"REFRACT_PROCESSING ") {
            progress.stage("FFmpeg processing");
        }
    }).await?;
    if output.status.success() {
        if let Some(path) = find_downloaded_audio(directory, format) {
            let extracted = String::from_utf8_lossy(&output.stdout).lines().rev()
                .filter_map(|line| serde_json::from_str::<Value>(line).ok())
                .find(|value| value.get("id").and_then(Value::as_str).is_some());
            return Ok((path, extracted));
        }
    }
    Err(download_tool_error(&tool, &output))
}

fn record_playlist_match(app: &AppHandle, details: &str) {
    use std::io::Write;
    static LOG: Mutex<()> = Mutex::new(());
    let Ok(_lock) = LOG.lock() else { return };
    let Ok(directory) = app.path().app_local_data_dir() else { return };
    let directory = directory.join("media-profile");
    if std::fs::create_dir_all(&directory).is_err() { return; }
    let path = directory.join("playlist-matching.log");
    let rotate = match std::fs::symlink_metadata(&path) {
        Ok(metadata) if metadata.file_type().is_file() => metadata.len() >= 65_536,
        Ok(_) => return,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
        Err(_) => return,
    };
    let mut options = std::fs::OpenOptions::new();
    options.create(true).write(true).append(!rotate).truncate(rotate);
    if let Ok(mut file) = options.open(path) {
        let _ = writeln!(file, "\n{details}");
    }
}

async fn match_spotify_recording(
    app: &AppHandle,
    provider: &str,
    preference: &str,
    (title, artist, duration): (&str, &str, Option<f64>),
    rejected: Option<&SavedSource>,
    progress: &DownloadProgress,
) -> Result<(String, Option<SavedSource>), DownloadFailure> {
    use std::fmt::Write;
    let mut diagnostics = format!("Spotify playlist track: {title:?} / {artist:?} / {duration:?} seconds\n");
    let primary = format!("{artist} {title}");
    let alternate = music_search::fallback_query(title, artist);
    let quoted = music_search::quoted_title_query(title, artist);
    let mut errors = Vec::new();
    let mut retryable = false;
    let mut music_enabled = provider == "youtube" && preference != "youtube";
    let mut regular_enabled = true;
    let regular_label = if provider == "youtube" { "YouTube" } else { "SoundCloud" };
    let queries = [&primary, &alternate, &quoted];
    for (index, query) in queries.iter().copied().enumerate() {
        if queries[..index].contains(&query) { continue; }
        if !music_enabled && !regular_enabled { break; }
        progress.stage(&format!("Searching {regular_label}"));
        let (music, regular) = tokio::join!(
            async { if music_enabled { Some(search_youtube_music(app, query).await) } else { None } },
            async { if regular_enabled { Some(search_ytdlp_provider(app, query, provider, 10).await) } else { None } },
        );
        progress.stage("Verifying recording match");
        let mut eligible = Vec::new();
        for (service, result) in [("YouTube Music", music), (regular_label, regular)] {
            let Some(result) = result else { continue };
            let _ = writeln!(&mut diagnostics, "{service} query {query:?}");
            let candidates = match result {
                Ok(candidates) => { retryable = true; candidates }
                Err(error) => {
                    let lower = error.to_ascii_lowercase();
                    retryable |= temporary_connection_failure(&error)
                        || ["no results found", "no matches found", "no matching audio found"]
                            .iter().any(|text| lower.contains(text));
                    // The second query is for successful lookups with weak results.
                    // Do not retry a timed-out or denied provider with another query.
                    if service == "YouTube Music" { music_enabled = false; }
                    else { regular_enabled = false; }
                    let detail: String = error.chars().take(1600).collect();
                    let _ = writeln!(&mut diagnostics, "  provider error: {detail:?}");
                    errors.push(format!("{service}: {detail}"));
                    continue;
                }
            };
            if candidates.is_empty() { let _ = writeln!(&mut diagnostics, "  no track candidates"); }
            for candidate in candidates {
                let result = music_search::assess_download(&candidate, title, artist, duration);
                let id = candidate.sources.first().and_then(|source| source.id.as_deref());
                let _ = writeln!(&mut diagnostics, "  {id:?} {:?} / {:?} / {:?} seconds: {result:?}",
                    candidate.title, candidate.artists, candidate.duration);
                if let Ok(score) = result {
                    let source = candidate_source(&candidate);
                    if rejected.is_some_and(|rejected| {
                        source.as_ref().is_some_and(|source| same_source(source, rejected))
                            || candidate.source_url == rejected.url
                    }) {
                        let _ = writeln!(&mut diagnostics, "  skipped a rejected remembered source");
                        continue;
                    }
                    add_match(&mut eligible, score, candidate.source_url, source);
                }
            }
        }
        // On equal evidence, preserve the existing provider and result order.
        if let Some((score, url, source)) = eligible.into_iter().rev().max_by_key(|(score, _, _)| *score) {
            let _ = writeln!(&mut diagnostics, "Selected {url:?} (score {score})");
            record_playlist_match(app, &diagnostics);
            return Ok((url, source));
        }
    }
    let _ = writeln!(&mut diagnostics, "No reliable recording selected.");
    record_playlist_match(app, &diagnostics);
    let service = if provider == "soundcloud" { "SoundCloud" } else if preference == "youtube" {
        "YouTube"
    } else { "YouTube Music and YouTube" };
    let mut failure = format!("{service}: No reliable match for {title} by {artist}.\n+        The candidate must match the artist and recording version. See playlist-matching.log in the app's media-profile folder.");
    if !errors.is_empty() {
        failure.push_str("\n\n");
        failure.push_str(&errors.join("\n"));
    }
    Err(DownloadFailure { message: failure, retryable })
}

fn candidate_source(candidate: &StreamingSearchTrack) -> Option<SavedSource> {
    let source = candidate.sources.first()?;
    let family = media_source_provider(&candidate.source_url)?;
    if source.provider != family { return None; }
    let id = source.id.as_deref()?;
    let id = if family == "soundcloud" { id.strip_prefix("soundcloud:tracks:").unwrap_or(id) } else { id };
    if family == "youtube" && !valid_youtube_id(id) || family == "soundcloud" &&
        (id.is_empty() || !id.bytes().all(|byte| byte.is_ascii_digit())) {
        return None;
    }
    Some(SavedSource { provider: family.into(), id: id.into(), url: candidate.source_url.clone() })
}

fn same_source(left: &SavedSource, right: &SavedSource) -> bool {
    left.provider == right.provider && left.id == right.id
}

fn valid_saved_source(source: &SavedSource) -> bool {
    if media_source_provider(&source.url) != Some(source.provider.as_str()) { return false; }
    let Ok(url) = tauri::Url::parse(&source.url) else { return false };
    if source.provider == "youtube" {
        return valid_youtube_id(&source.id) && match url.host_str() {
            Some("youtu.be") => url.path().strip_prefix('/') == Some(source.id.as_str()),
            _ => {
                let mut ids = url.query_pairs().filter(|(name, _)| name == "v");
                url.path() == "/watch" &&
                    ids.next().is_some_and(|(_, value)| value == source.id) && ids.next().is_none()
            }
        };
    }
    if !source.id.bytes().all(|byte| byte.is_ascii_digit()) || source.id.is_empty() {
        return false;
    }
    match url.host_str() {
        Some("api.soundcloud.com") => url.path().strip_prefix("/tracks/")
            .map(|id| id.strip_prefix("soundcloud%3Atracks%3A").unwrap_or(id)) == Some(source.id.as_str()),
        Some("soundcloud.com" | "www.soundcloud.com") =>
            url.path().trim_matches('/').split('/').filter(|part| !part.is_empty()).count() == 2,
        _ => false,
    }
}

fn add_match(matches: &mut Vec<(i32, String, Option<SavedSource>)>, score: i32, url: String, source: Option<SavedSource>) {
    let duplicate = matches.iter().position(|(_, existing_url, existing_source)|
        *existing_url == url || source.as_ref().zip(existing_source.as_ref())
            .is_some_and(|(a, b)| same_source(a, b)));
    if let Some(index) = duplicate {
        if score <= matches[index].0 { return; }
        matches.remove(index);
    }
    matches.push((score, url, source));
}

fn restricted_availability(data: &Value) -> Option<&str> {
    data.get("availability").and_then(Value::as_str).filter(|value| {
        matches!(*value, "private" | "premium_only" | "subscriber_only" | "needs_auth")
    })
}

#[cfg(test)]
fn saved_metadata_matches(source: &SavedSource, data: &Value, (title, artist, duration): (&str, &str, Option<f64>)) -> bool {
    verified_metadata_source(data, &source.provider, (title, artist, duration), Some(source)).is_some()
}

fn verified_metadata_source(
    data: &Value,
    provider: &str,
    (title, artist, duration): (&str, &str, Option<f64>),
    expected: Option<&SavedSource>,
) -> Option<SavedSource> {
    if restricted_availability(data).is_some() { return None; }
    parse_provider_tracks(data, provider).iter().find_map(|candidate| {
        music_search::assess_download(candidate, title, artist, duration).ok()?;
        let source = candidate_source(candidate)?;
        if expected.is_some_and(|expected| !same_source(&source, expected)) { return None; }
        valid_saved_source(&source).then_some(source)
    })
}

async fn download_from_providers(
    app: &AppHandle,
    directory: &Path,
    ffmpeg: &Path,
    preference: &str,
    source_urls: Vec<String>,
    needs_match: bool,
    memory: Option<(&Path, &str)>,
    metadata: (&str, &str, Option<f64>),
    format: &str,
    progress: &DownloadProgress,
    permanent_failures: &Mutex<std::collections::HashSet<&'static str>>,
    linked: Option<(&str, &str)>,
) -> Result<(DownloadedTrack, PathBuf, Option<SavedSource>), DownloadFailure> {
    let mut providers = match preference {
        "auto" => vec!["youtube", "soundcloud"],
        "soundcloud" => vec!["soundcloud"],
        _ => vec!["youtube"],
    };
    if let Ok(failed) = permanent_failures.lock() {
        providers.retain(|provider| !failed.contains(provider));
    }
    let block_provider = |provider| {
        if let Ok(mut failed) = permanent_failures.lock() { failed.insert(provider); }
    };
    let known_source = |provider: &str| {
        source_urls.iter().find(|url| media_source_provider(url) == Some(provider))
    };
    let remembered = memory.and_then(|(path, key)| source_memory::get(path, key));
    let forget = |source: &SavedSource| {
        if let Some((path, key)) = memory {
            let _ = source_memory::forget(path, key, source);
        }
    };
    let remembered = remembered.filter(|source| {
        let valid = valid_saved_source(source);
        if !valid { forget(source); }
        valid
    });
    // Try the remembered URL first. Verify its identity from the same yt-dlp
    // extraction that downloads it, before the staged audio can enter the library.
    providers.sort_by_key(|provider| {
        if known_source(provider).is_some() { 0 }
        else if remembered.as_ref().is_some_and(|source| source.provider == *provider) { 1 }
        else { 2 }
    });
    let mut errors = Vec::new();
    let mut retryable = false;
    for provider in providers {
        let label = if provider == "youtube" { "YouTube" } else { "SoundCloud" };
        let direct = known_source(provider);
        let saved = remembered.as_ref().filter(|source| source.provider == provider && direct.is_none());
        for use_saved in [true, false] {
            let (url, expected) = if use_saved {
                let Some(saved) = saved else { continue; };
                progress.stage(&format!("Reusing saved {label} match"));
                (saved.url.clone(), Some(saved.clone()))
            } else if let Some(url) = direct {
                (url.clone(), None)
            } else if needs_match && !metadata.0.is_empty() && !metadata.1.is_empty() {
                match match_spotify_recording(app, provider, preference, metadata, saved, progress).await {
                    Ok(candidate) => candidate,
                    Err(error) => {
                        retryable |= error.retryable;
                        if !error.retryable { block_provider(provider); }
                        errors.push(error.message);
                        break;
                    }
                }
            } else {
                break;
            };
            let attempt = directory.join(if use_saved { format!("{provider}-saved") } else { provider.into() });
            std::fs::create_dir(&attempt)
                .map_err(|error| format!("Could not prepare the {label} download directory: {error}"))?;
            let (error, temporary) = match download_direct(python_command(app)?, ffmpeg, &attempt, &url, format, label, progress).await {
                Ok((path, extracted)) => {
                    if memory.is_some() { progress.stage("Verifying downloaded recording"); }
                    let verified = extracted.as_ref().and_then(|data| {
                        verified_metadata_source(data, provider, metadata, expected.as_ref())
                    });
                    if linked.is_some_and(|(family, id)| !extracted.as_ref().is_some_and(|data|
                        linked_recording_matches(data, family, id, metadata.2))) {
                        ("The downloaded audio could not be verified as the linked recording.".into(), false)
                    } else if use_saved && verified.is_none() {
                        let reason = if let Some(availability) = extracted.as_ref().and_then(restricted_availability) {
                            format!("Provider access restricted (remembered source availability: {availability}).")
                        } else {
                            format!("{label}: Download metadata no longer verifies the remembered recording.")
                        };
                        (reason, false)
                    } else {
                        // A full decode after tagging supersedes the header-only FFprobe check.
                        // Keep validation in the provider attempt so invalid audio can fall back.
                        let linked_metadata = linked.and_then(|(family, _)| {
                            parse_provider_tracks(extracted.as_ref()?, family).into_iter().next()
                        });
                        let title = linked_metadata.as_ref().map(|track| track.title.as_str())
                            .filter(|title| !title.is_empty()).unwrap_or(metadata.0);
                        let artist = linked_metadata.as_ref().map(|track| track.artists.as_str())
                            .filter(|artist| !artist.is_empty()).unwrap_or(metadata.1);
                        match finish_download(python_command(app)?, ffmpeg, &path, title, artist, progress).await {
                            Ok(mut track) => {
                                track.artwork_url = linked_metadata.and_then(|metadata| metadata.artwork_url);
                                return Ok((track, path, verified));
                            }
                            Err(error) => (error, false),
                        }
                    }
                }
                Err(error) => {
                    let temporary = temporary_connection_failure(&error);
                    (error, temporary)
                }
            };
            if let Some(saved) = saved.filter(|_| use_saved) { forget(saved); }
            if needs_match {
                record_playlist_match(app, &format!("{label} attempt failed for {url:?}: {error:?}"));
            }
            let stop = !use_saved || temporary || saved_source_access_failure(&error);
            if stop {
                if temporary { retryable = true; }
                else { block_provider(provider); }
            }
            errors.push(error);
            if stop { break; }
        }
    }
    if errors.is_empty() {
        return Err("No matching public audio source was available. Search for the track again.".into());
    }
    Err(DownloadFailure { message: errors.join("\n\n"), retryable })
}

fn linked_recording_matches(data: &Value, provider: &str, id: &str, duration: Option<f64>) -> bool {
    restricted_availability(data).is_none()
        && data.get("live_status").and_then(Value::as_str) != Some("is_live")
        && value_string(data, &["id"]).and_then(|id| link_import::recording_id(provider, &id)).as_deref() == Some(id)
        && duration.filter(|duration| duration.is_finite() && *duration > 0.0).is_none_or(|expected|
            data.get("duration").and_then(Value::as_f64).is_some_and(|duration|
                duration.is_finite() && duration > 0.0 && (duration - expected).abs() <= 15.0))
}

fn saved_source_access_failure(error: &str) -> bool {
    let summary = error.lines().next().unwrap_or_default();
    ["Provider requires authentication", "Provider denied the request", "Provider rate limit reached",
        "Provider access restricted", "Media is DRM protected"].iter().any(|category| summary.starts_with(category))
}

#[cfg(test)]
mod media_tests {
    use super::*;

    #[test]
    fn candidates_deduplicate_by_provider_and_id_without_discarding_better_evidence() {
        let yt = SavedSource { provider: "youtube".into(), id: "12345678901".into(),
            url: "https://www.youtube.com/watch?v=12345678901".into() };
        let music = SavedSource { url: "https://music.youtube.com/watch?v=12345678901".into(), ..yt.clone() };
        let sc = SavedSource { provider: "soundcloud".into(),
            url: "https://api.soundcloud.com/tracks/12345678901".into(), ..yt.clone() };
        let mut candidates = Vec::new();
        add_match(&mut candidates, 90, yt.url.clone(), Some(yt.clone()));
        add_match(&mut candidates, 110, music.url.clone(), Some(music.clone()));
        add_match(&mut candidates, 95, sc.url.clone(), Some(sc));
        assert_eq!(candidates.len(), 2);
        assert_eq!(candidates[0].2, Some(music));
    }

    #[test]
    fn remembered_sources_require_the_same_id_recording_and_public_access() {
        for (id, title, artist, requested_title, requested_artist, duration, wrong_version) in [
            ("Ds7dm99OuLw", "run it up", "Dolo", "run it up", "dolo2000", 102.164_f64, "Run It Up (Remix)"),
            ("pMwO43MVsps", "masquerade", "siouxxie sixxsta", "masquerade", "siouxxie siouxxa", 144.535, "masquerade II"),
            ("FWvOFPZzWes", "DIVE IN! (SPED UP!)", "JELEEL!", "DIVE IN! - SPED UP!", "JELEEL!", 80.445, "DIVE IN! (SLOWED REVERB!)"),
        ] {
            let source = SavedSource { provider: "youtube".into(), id: id.into(),
                url: format!("https://www.youtube.com/watch?v={id}") };
            assert!(valid_saved_source(&source));
            let wrong_url = SavedSource { url: "https://www.youtube.com/watch?v=AAAAAAAAAAA".into(), ..source.clone() };
            assert!(!valid_saved_source(&wrong_url));
            let expected = (requested_title, requested_artist, Some(duration));
            let mut result = serde_json::json!({
                "id": id, "title": title, "track": title, "artist": artist,
                "duration": duration.round(), "webpage_url": source.url, "availability": "public"
            });
            assert!(saved_metadata_matches(&source, &result, expected));
            result["availability"] = "needs_auth".into();
            assert!(!saved_metadata_matches(&source, &result, expected));
            result["availability"] = "public".into();
            result["id"] = "AAAAAAAAAAA".into();
            assert!(!saved_metadata_matches(&source, &result, expected));
            result["id"] = id.into();
            result["track"] = wrong_version.into();
            assert!(!saved_metadata_matches(&source, &result, expected));
        }
        assert!(saved_source_access_failure("Provider denied the request (HTTP 403)"));
        assert!(!saved_source_access_failure("Media unavailable (HTTP 404)"));
    }

    #[test]
    fn accepts_only_soundcloud_track_endpoints_on_the_api_host() {
        assert!(media_source_url("https://api.soundcloud.com/tracks/soundcloud%3Atracks%3A254112129"));
        assert!(!media_source_url("https://api.soundcloud.com/users/123"));
        assert!(!media_source_url("https://api.soundcloud.com/tracks/123/stream"));
        assert!(!media_source_url("https://api.soundcloud.com.evil.example/tracks/123"));
        assert!(!media_source_url("https://user@api.soundcloud.com/tracks/123"));
    }

    #[test]
    fn reports_spotdl_stdout_even_when_the_process_exits_successfully() {
        let output = std::process::Output {
            status: std::process::ExitStatus::default(),
            stdout: b"LookupError: No results found for song: Daft Punk - One More Time\n".to_vec(),
            stderr: Vec::new(),
        };
        let error = download_tool_error("spotDL", &output);
        assert!(error.starts_with("No matching audio found"));
        assert!(error.contains("LookupError: No results found for song: Daft Punk - One More Time"));
    }

    #[test]
    fn preserves_the_underlying_tool_diagnostic() {
        for (line, expected) in [
            ("ERROR: ffmpeg not found", "Media runtime dependency unavailable"),
            ("ERROR: Sign in to confirm your age", "Provider requires authentication"),
            ("ERROR: This video is DRM protected", "Media is DRM protected"),
            ("ERROR: HTTP Error 403: Forbidden", "Provider denied the request (HTTP 403)"),
            ("ERROR: HTTP Error 429: Too Many Requests", "Provider rate limit reached"),
            ("ERROR: HTTP Error 404: File not found", "Media unavailable"),
            ("ERROR: Connection reset", "Network or provider connection failed"),
            ("ERROR: Postprocessing: Invalid data found when processing input", "Audio conversion failed"),
            ("WARNING: Error running Deno", "YouTube JavaScript challenge failed"),
            ("ERROR: Unable to extract player response", "Provider extraction failed"),
        ] {
            let output = std::process::Output {
                status: std::process::ExitStatus::default(),
                stdout: Vec::new(),
                stderr: line.as_bytes().to_vec(),
            };
            let error = download_tool_error("yt-dlp", &output);
            assert!(error.starts_with(expected), "{error}");
            assert!(error.contains(line));
        }
    }

    #[cfg(windows)]
    #[tokio::test(flavor = "current_thread")]
    #[ignore = "requires a staged Windows media runtime and a loopback socket"]
    async fn bundled_download_pipeline() {
        use std::process::Stdio;
        use tokio::io::{AsyncBufReadExt, BufReader};

        let runtime = std::env::var_os("REFRACT_TEST_MEDIA_RUNTIME").map(PathBuf::from)
            .unwrap_or_else(|| Path::new(env!("CARGO_MANIFEST_DIR")).join(".media-runtime-build"));
        let bin = runtime.join("bin");
        let ffmpeg = bin.join("ffmpeg.exe");
        let fixture = tempfile::tempdir().unwrap();
        let python = || {
            let mut command = Command::new(runtime.join("python/python.exe"));
            command.args(["-I", "-B", "-X", "utf8"])
                .env("PATH", &bin).env("PYTHONHOME", fixture.path().join("missing-system-python"))
                .env("USERPROFILE", fixture.path()).env("YTDLP_NO_PLUGINS", "1");
            command
        };
        let tone = fixture.path().join("tone.wav");
        let wave = run_download_tool(Command::new(&ffmpeg).args(["-v", "error", "-f", "lavfi",
            "-i", "sine=frequency=440:duration=0.4"]).arg(&tone), "FFmpeg fixture generation", 10).await.unwrap();
        assert!(wave.status.success(), "{:?}", wave);
        let http = r#"from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from functools import partial
import sys
class Handler(SimpleHTTPRequestHandler):
    def do_GET(self):
        if self.path in ('/401.wav', '/403.wav', '/429.wav'):
            self.send_error(int(self.path[1:4]))
        else:
            super().do_GET()
    def log_message(self, *args):
        pass
server = ThreadingHTTPServer(('127.0.0.1', 0), partial(Handler, directory=sys.argv[1]))
print(server.server_port, flush=True)
server.serve_forever()"#;
        let mut server = python().args(["-u", "-c", http]).arg(fixture.path())
            .stdout(Stdio::piped()).kill_on_drop(true).spawn().unwrap();
        let server_job = media_process::download_job(&server).unwrap();
        let mut port = String::new();
        tokio::time::timeout(std::time::Duration::from_secs(10),
            BufReader::new(server.stdout.take().unwrap()).read_line(&mut port)).await.unwrap().unwrap();
        let url = |name: &str| format!("http://127.0.0.1:{}/{name}", port.trim());
        for format in ["mp3", "m4a"] {
            let staging = tempfile::tempdir_in(fixture.path()).unwrap();
            let progress = DownloadProgress::default();
            let (path, extracted) = download_direct(python(), &ffmpeg, staging.path(), &url("tone.wav"), format, "Fixture", &progress).await.unwrap();
            assert_eq!(extracted.as_ref().and_then(|info| info.get("id")).and_then(Value::as_str), Some("tone"));
            let track = finish_download(python(), &ffmpeg, &path, "Jóga (Fixture)", "Refract QA", &progress).await.unwrap();
            assert_eq!(track.title, "Jóga (Fixture)");
            assert_eq!(track.artist, "Refract QA");
            assert!(track.duration.is_some_and(|duration| duration > 0.0));
        }
        std::fs::write(fixture.path().join("corrupt.wav"), "invalid WAV data").unwrap();
        for (name, expected) in [("401.wav", "HTTP Error 401"), ("403.wav", "HTTP Error 403"),
            ("404.wav", "HTTP Error 404"), ("429.wav", "HTTP Error 429"), ("corrupt.wav", "conversion")] {
            let staging = tempfile::tempdir_in(fixture.path()).unwrap();
            let path = staging.path().to_path_buf();
            let error = download_direct(python(), &ffmpeg, &path, &url(name), "mp3", "Fixture", &DownloadProgress::default()).await.unwrap_err();
            assert!(error.contains(expected), "{error}");
            let reported = clean_failed_download(staging, error).await;
            assert!(reported.contains(expected));
            assert!(!path.exists(), "Failed attempt left a staging folder.");
        }
        let marker = fixture.path().join("orphan-process");
        let spawn = r#"import subprocess, sys, time
subprocess.Popen([sys.executable, "-I", "-c", "import pathlib,sys,time;time.sleep(4);pathlib.Path(sys.argv[1]).touch()", sys.argv[1]])
print("converter started", file=sys.stderr, flush=True)
time.sleep(20)"#;
        let interrupted = run_download_tool(python().args(["-c", spawn]).arg(&marker), "Fixture parent", 2)
            .await.unwrap_err();
        assert!(interrupted.contains("converter started"), "{interrupted}");
        tokio::time::sleep(std::time::Duration::from_secs(4)).await;
        assert!(!marker.exists(), "A timed-out download left a running child.");
        drop(server_job);
        let _ = server.wait().await;
    }
}

fn fallback_downloaded_track(path: &Path) -> DownloadedTrack {
    let name = path.file_stem().and_then(|value| value.to_str()).unwrap_or("Unknown track");
    let (artist, title) = name.split_once(" - ").unwrap_or(("", name));
    DownloadedTrack {
        path: path.to_string_lossy().into_owned(),
        title: title.to_string(),
        artist: artist.to_string(),
        album: String::new(),
        duration: None,
        artwork_data_url: None,
        artwork_url: None,
    }
}

fn downloads_directory(app: &AppHandle, playlist_only: bool) -> Result<PathBuf, String> {
    Ok(app.path().app_data_dir()
        .map_err(|error| format!("Could not locate the app data folder: {error}"))?
        .join(if playlist_only { "playlist-downloads" } else { "downloads" }))
}

fn saved_audio_paths(app: &AppHandle, playlist_only: bool) -> Result<Vec<PathBuf>, String> {
    let downloads_dir = downloads_directory(app, playlist_only)?;
    std::fs::create_dir_all(&downloads_dir)
        .map_err(|error| format!("Could not create the downloads folder: {error}"))?;
    let mut paths = std::fs::read_dir(&downloads_dir)
        .map_err(|error| format!("Could not read the downloads folder: {error}"))?
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| {
            path.is_file()
                && matches!(path.extension().and_then(|ext| ext.to_str()).map(str::to_ascii_lowercase).as_deref(), Some("mp3" | "m4a"))
        })
        .collect::<Vec<_>>();
    paths.sort();
    Ok(paths)
}

#[tauri::command]
async fn list_downloaded_tracks(app: AppHandle, playlist_only: Option<bool>) -> Result<Vec<DownloadedTrack>, String> {
    let playlist_only = playlist_only.unwrap_or_default();
    let paths = saved_audio_paths(&app, playlist_only)?;
    if paths.is_empty() {
        return Ok(Vec::new());
    }
    let originals_path = app.path().app_data_dir().map_err(|error| error.to_string())?.join("artwork-sources.json");
    let originals: std::collections::HashMap<String, String> = std::fs::read(originals_path)
        .ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default();
    let folder = if playlist_only { "playlist-downloads" } else { "downloads" };

    let metadata_script = r#"import base64, json, sys
from mutagen import File
items = []
name_tag = chr(0xa9) + "nam"
artist_tag = chr(0xa9) + "ART"
for p in sys.argv[1:]:
    result = {"path": p, "title": "", "artist": "", "duration": None, "artwork_data_url": None}
    try:
        audio = File(p)
        if audio is not None:
            tags = audio.tags or {}
            def first(keys):
                for key in keys:
                    value = tags.get(key)
                    if value is not None:
                        if isinstance(value, (list, tuple)):
                            value = value[0] if value else ""
                        return str(value)
                return ""
            result["title"] = first(["TIT2", "title", name_tag])
            result["artist"] = first(["TPE1", "artist", artist_tag])
            result["album"] = first(["TALB", "album", chr(0xa9) + "alb"])
            result["duration"] = getattr(getattr(audio, "info", None), "length", None)
            pictures = getattr(audio, "pictures", [])
            image = pictures[0].data if pictures else None
            mime = "image/jpeg"
            if image is None:
                for value in tags.values():
                    if value.__class__.__name__ == "APIC":
                        image = value.data
                        mime = getattr(value, "mime", "image/jpeg")
                        break
                    if isinstance(value, list) and value and value[0].__class__.__name__ == "MP4Cover":
                        image = bytes(value[0])
                        mime = "image/png" if getattr(value[0], "imageformat", 0) == 14 else "image/jpeg"
                        break
            if image:
                result["artwork_data_url"] = "data:" + mime + ";base64," + base64.b64encode(image).decode("ascii")
    except Exception:
        pass
    items.append(result)
print(json.dumps(items))"#;
    let mut tracks = Vec::with_capacity(paths.len());
    // Keep each command line within Windows' argument length limit.
    for batch in paths.chunks(16) {
        let metadata = if let Ok(mut command) = python_command(&app) {
            command.args(["-c", metadata_script]).args(batch).output().await.ok()
        } else {
            None
        }
            .filter(|output| output.status.success())
            .and_then(|output| serde_json::from_slice::<Vec<Value>>(&output.stdout).ok());
        tracks.extend(batch.iter().enumerate().map(|(index, path)| {
            let mut fallback = fallback_downloaded_track(path);
            fallback.artwork_url = path.file_name().and_then(|name| name.to_str())
                .and_then(|name| originals.get(&format!("{folder}/{name}"))).cloned();
            let Some(value) = metadata.as_ref().and_then(|items| items.get(index)) else { return fallback; };
            DownloadedTrack {
                path: path.to_string_lossy().into_owned(),
                title: value_string(value, &["title"]).filter(|value| !value.trim().is_empty()).unwrap_or(fallback.title),
                artist: value_string(value, &["artist"]).filter(|value| !value.trim().is_empty()).unwrap_or(fallback.artist),
                album: value_string(value, &["album"]).unwrap_or_default(),
                duration: value.get("duration").and_then(Value::as_f64),
                artwork_data_url: value_string(value, &["artwork_data_url"]),
                artwork_url: fallback.artwork_url,
            }
        }));
    }
    Ok(tracks)
}

#[tauri::command]
fn delete_downloaded_track(app: AppHandle, path: String) -> Result<(), String> {
    let path = PathBuf::from(path);
    let allowed = [false, true].into_iter().any(|playlist_only| {
        let Ok(directory) = downloads_directory(&app, playlist_only).and_then(|directory|
            directory.canonicalize().map_err(|error| error.to_string())) else { return false; };
        path.parent().and_then(|parent| parent.canonicalize().ok()).is_some_and(|parent| parent == directory)
    });
    let audio = path.extension().and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("m4a") || extension.eq_ignore_ascii_case("mp3"));
    if !allowed || !audio || !std::fs::symlink_metadata(&path).is_ok_and(|metadata| metadata.is_file()) {
        return Err("Only audio saved by RefractPlayer can be deleted.".into());
    }
    std::fs::remove_file(path).map_err(|error| format!("Could not delete this song: {error}"))
}

#[tauri::command]
fn clear_downloaded_tracks(app: AppHandle) -> Result<usize, String> {
    let paths = saved_audio_paths(&app, false)?.into_iter().chain(saved_audio_paths(&app, true)?);
    let mut removed = 0;
    for path in paths {
        std::fs::remove_file(&path)
            .map_err(|error| format!("Could not remove {}: {error}", path.display()))?;
        removed += 1;
    }
    Ok(removed)
}

#[tauri::command]
async fn download_spotify_track(
    app: AppHandle,
    query: String,
    provider: String,
    spotify_url: Option<String>,
    source_url: Option<String>,
    source_urls: Option<Vec<String>>,
    linked_recording_id: Option<String>,
    audio_format: String,
    title: Option<String>,
    artist: Option<String>,
    duration: Option<f64>,
    playlist_only: Option<bool>,
    job_id: Option<String>,
    progress: tauri::ipc::Channel<DownloadEvent>,
) -> Result<DownloadedTrack, String> {
    let job = job_id.map(DownloadJob::register).transpose()?;
    let progress = DownloadProgress(Some(progress));
    let never_cancel = tokio::sync::Notify::new();
    let cancel = job.as_ref().map(|job| job.cancel.as_ref()).unwrap_or(&never_cancel);
    progress.stage("Queued");
    let recording_id = spotify_url.as_deref().and_then(source_memory::spotify_track_id);
    let linked = match linked_recording_id.as_deref() {
        Some(key) => Some(source_url.as_deref().and_then(|url| link_import::linked_download(key, url))
            .ok_or("This link does not identify a supported recording.")?),
        None => None,
    };
    let playlist_only = playlist_only.unwrap_or_default();
    if playlist_only && recording_id.is_none() && linked.is_none() {
        return Err("This playlist track has no valid recording ID.".into());
    }
    let downloads_dir = downloads_directory(&app, playlist_only)?;
    std::fs::create_dir_all(&downloads_dir)
        .map_err(|error| format!("Could not create the downloads folder: {error}"))?;
    let memory_path = app.path().app_local_data_dir().ok()
        .map(|directory| directory.join("media-profile/source-memory.json"));
    let memory = memory_path.as_deref().zip(recording_id.as_deref());
    let source_urls: Vec<String> = source_url.into_iter()
        .chain(source_urls.filter(|_| linked.is_none()).unwrap_or_default()).collect();
    let metadata = (title.as_deref().unwrap_or_default(), artist.as_deref().unwrap_or_default(), duration);
    let permanent_failures = Mutex::new(std::collections::HashSet::new());
    let (mut track, path, verified, _staging) = retry_download(cancel, &progress, std::time::Duration::from_secs(2), || async {
        let _worker = tokio::select! {
            biased;
            _ = cancel.notified() => return Err("Download canceled.".into()),
            worker = WORKERS.acquire() => worker.map_err(|error| error.to_string())?,
        };
        let staging = tempfile::tempdir_in(&downloads_dir)
            .map_err(|error| format!("Could not create a temporary download folder: {error}"))?;
        let result = tokio::select! {
            biased;
            _ = cancel.notified() => Err("Download canceled.".into()),
            result = download_track_to_directory(
                &app, staging.path(), &query, linked.map(|(family, _)| family).unwrap_or(&provider),
                spotify_url.as_deref().filter(|_| linked.is_none()),
                source_urls.clone(), memory, &audio_format, metadata, &progress,
                &permanent_failures, linked,
            ) => result,
        };
        match result {
            Ok((track, path, verified)) => Ok((track, path, verified, staging)),
            Err(error) => {
                let message = clean_failed_download(staging, error.message).await;
                Err(DownloadFailure { retryable: error.retryable, message })
            }
        }
    }).await?;
    progress.stage("Saving to library");
    static SAVE_DOWNLOAD: Mutex<()> = Mutex::new(());
    let _save = SAVE_DOWNLOAD.lock().map_err(|error| error.to_string())?;
    let extension = path.extension().unwrap_or_default().to_string_lossy();
    let stem = if playlist_only {
        if let Some((provider, id)) = linked { format!("{provider}-{id}").into() }
        else { recording_id.as_deref().ok_or("Missing Spotify track ID.")?.into() }
    } else {
        path.file_stem().ok_or("Downloaded audio has no file name.")?.to_string_lossy()
    };
    let mut destination = downloads_dir.join(format!("{stem}.{extension}"));
    for suffix in 2.. {
        if !destination.exists() { break; }
        destination = downloads_dir.join(format!("{stem} ({suffix}).{extension}"));
    }
    std::fs::rename(&path, &destination)
        .map_err(|error| format!("Could not save downloaded audio: {error}"))?;
    if let (Some((memory_path, key)), Some(source)) = (memory, verified.filter(valid_saved_source)) {
        if let Err(error) = source_memory::remember(memory_path, key, source) {
            record_playlist_match(&app, &format!("Could not remember validated source: {error}"));
        }
    }
    track.path = destination.to_string_lossy().into_owned();
    Ok(track)
}

async fn clean_failed_download(staging: tempfile::TempDir, mut error: String) -> String {
    // Retry briefly while Windows releases handles from the terminated process tree.
    let path = staging.keep();
    for attempt in 0..5 {
        match tokio::fs::remove_dir_all(&path).await {
            Ok(()) => break,
            Err(cleanup) if cleanup.kind() == std::io::ErrorKind::NotFound => break,
            Err(cleanup) if attempt == 4 => error.push_str(&format!(
                "\nCould not remove the temporary download directory: {cleanup}"
            )),
            Err(_) => tokio::time::sleep(std::time::Duration::from_millis(250)).await,
        }
    }
    error
}

async fn download_track_to_directory(
    app: &AppHandle,
    directory: &Path,
    query: &str,
    provider: &str,
    spotify_url: Option<&str>,
    source_urls: Vec<String>,
    memory: Option<(&Path, &str)>,
    audio_format: &str,
    track_metadata: (&str, &str, Option<f64>),
    progress: &DownloadProgress,
    permanent_failures: &Mutex<std::collections::HashSet<&'static str>>,
    linked: Option<(&str, &str)>,
) -> Result<(DownloadedTrack, PathBuf, Option<SavedSource>), DownloadFailure> {
    let audio_provider = match provider {
        "auto" | "soundcloud" | "youtube" | "youtube-music" => provider,
        _ => return Err("Unsupported audio provider.".into()),
    };
    let output_format = match audio_format {
        "m4a" | "mp3" => audio_format,
        _ => return Err("Unsupported audio format.".into()),
    };
    let query = query.trim();
    if query.is_empty() {
        return Err("Track title and artist are required.".into());
    }

    let needs_match = spotify_url
        .is_some_and(|url| url.starts_with("https://open.spotify.com/track/"));
    let ffmpeg = ffmpeg_path(app)?;
    download_from_providers(
        app, directory, &ffmpeg, audio_provider, source_urls, needs_match, memory,
        track_metadata, output_format, progress, permanent_failures, linked,
    ).await
}

async fn finish_download(
    mut tagger: Command,
    ffmpeg: &Path,
    path: &Path,
    title: &str,
    artist: &str,
    progress: &DownloadProgress,
) -> Result<DownloadedTrack, String> {
    let fallback_title = path.file_stem().and_then(|name| name.to_str()).unwrap_or("Unknown track");
    let metadata_script = r#"import base64, json, sys
from mutagen import File
from mutagen.id3 import TIT2, TPE1
from mutagen.mp3 import MP3
from mutagen.mp4 import MP4
p, selected_title, selected_artist = sys.argv[1:]
result = {"title": "", "artist": "", "duration": None, "artwork_data_url": None}
audio = File(p)
if audio is not None:
    if (selected_title or selected_artist) and isinstance(audio, (MP3, MP4)):
        if audio.tags is None:
            audio.add_tags()
        if isinstance(audio, MP3):
            if selected_title:
                audio.tags.add(TIT2(encoding=3, text=[selected_title]))
            if selected_artist:
                audio.tags.add(TPE1(encoding=3, text=[selected_artist]))
        else:
            if selected_title:
                audio.tags["\xa9nam"] = [selected_title]
            if selected_artist:
                audio.tags["\xa9ART"] = [selected_artist]
        audio.save()
    tags = audio.tags or {}
    def first(keys):
        for key in keys:
            value = tags.get(key)
            if value is not None:
                if isinstance(value, (list, tuple)):
                    value = value[0] if value else ""
                return str(value)
        return ""
    result["title"] = first(["TIT2", "title", "©nam"])
    result["artist"] = first(["TPE1", "artist", "©ART"])
    result["album"] = first(["TALB", "album", chr(0xa9) + "alb"])
    result["duration"] = getattr(getattr(audio, "info", None), "length", None)
    pictures = getattr(audio, "pictures", [])
    image = pictures[0].data if pictures else None
    if image is None:
        for value in tags.values():
            if value.__class__.__name__ == "APIC":
                image = value.data
                mime = getattr(value, "mime", "image/jpeg")
                break
            if isinstance(value, list) and value and value[0].__class__.__name__ == "MP4Cover":
                image = bytes(value[0])
                mime = "image/png" if getattr(value[0], "imageformat", 0) == 14 else "image/jpeg"
                break
    if image:
        result["artwork_data_url"] = "data:" + locals().get("mime", "image/jpeg") + ";base64," + base64.b64encode(image).decode("ascii")
print(json.dumps(result))"#;
    progress.stage("Writing tags and reading artwork");
    let tagged = run_download_tool(tagger.args(["-c", metadata_script]).arg(path)
        .args([title, artist]), "audio metadata", 15).await?;
    if !tagged.status.success() {
        return Err(download_tool_error("audio metadata", &tagged));
    }
    let metadata: Value = serde_json::from_slice(&tagged.stdout)
        .map_err(|error| format!("Could not read the downloaded audio metadata: {error}"))?;
    // Decode the final file after tagging. A header alone can survive a truncated download.
    progress.stage("Validating audio with FFmpeg");
    let mut decoder = Command::new(ffmpeg);
    #[cfg(windows)]
    decoder.creation_flags(0x08000000);
    let decoded = run_download_tool(decoder.args(["-nostdin", "-v", "error", "-xerror", "-i"])
        .arg(path).args(["-map", "0:a:0", "-f", "null", "-"]), "FFmpeg audio validation", 25).await?;
    if !decoded.status.success() {
        return Err(format!("Downloaded audio failed validation.\n{}",
            download_tool_error("FFmpeg", &decoded)));
    }

    Ok(DownloadedTrack {
        path: String::new(),
        title: value_string(&metadata, &["title"]).filter(|value| !value.trim().is_empty()).unwrap_or_else(|| fallback_title.to_string()),
        artist: value_string(&metadata, &["artist"]).unwrap_or_default(),
        album: value_string(&metadata, &["album"]).unwrap_or_default(),
        duration: metadata.get("duration").and_then(Value::as_f64),
        artwork_data_url: value_string(&metadata, &["artwork_data_url"]),
        artwork_url: None,
    })
}

static DISCORD_CLIENT: OnceLock<Mutex<Option<discord_rich_presence::DiscordIpcClient>>> = OnceLock::new();

fn discord_client_slot() -> &'static Mutex<Option<discord_rich_presence::DiscordIpcClient>> {
    DISCORD_CLIENT.get_or_init(|| Mutex::new(None))
}

fn ensure_discord_client_connected() -> Result<(), String> {
    use discord_rich_presence::{DiscordIpc, DiscordIpcClient};

    let mut slot = discord_client_slot()
        .lock()
        .map_err(|_| "Discord IPC client lock was poisoned".to_string())?;
    if slot.is_none() {
        let mut client = DiscordIpcClient::new("1573525946106118284")
            .map_err(|error| format!("Could not create Discord IPC client: {error}"))?;
        client.connect()
            .map_err(|error| format!("Could not connect to Discord IPC pipe: {error}"))?;
        *slot = Some(client);
    }
    Ok(())
}

fn send_discord_presence(title: String, artist: String) -> Result<(), String> {
    use discord_rich_presence::{activity, DiscordIpc};

    ensure_discord_client_connected()?;
    let mut slot = discord_client_slot()
        .lock()
        .map_err(|_| "Discord IPC client lock was poisoned".to_string())?;
    let client = slot.as_mut().ok_or_else(|| "Discord IPC client is not connected".to_string())?;

    let result = if title.trim().is_empty() {
        client.clear_activity()
            .map_err(|error| format!("Could not clear Discord activity: {error}"))
    } else {
        let title = title.trim();
        let artist = if artist.trim().is_empty() { "Unknown artist" } else { artist.trim() };
        let activity = activity::Activity::new()
            .details(title)
            .state(artist)
            .activity_type(activity::ActivityType::Listening)
            .assets(activity::Assets::new().large_image("refract_logo"));
        client.set_activity(activity)
            .map_err(|error| format!("Could not set Discord activity: {error}"))
    };

    if result.is_err() {
        *slot = None;
    }
    result
}

#[tauri::command]
async fn update_discord_presence(title: String, artist: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || send_discord_presence(title, artist))
        .await
        .map_err(|error| format!("Discord presence task failed: {error}"))?
}

#[tauri::command]
async fn cache_track_artwork(app: AppHandle, url: String) -> Result<tauri::ipc::Response, String> {
    use std::hash::{DefaultHasher, Hash, Hasher};
    use std::io::Write;
    // Use the same approved image hosts as the webview.
    const HOSTS: &[&str] = &["i.scdn.co", "i.ytimg.com", "i1.sndcdn.com", "is1-ssl.mzstatic.com",
        "is2-ssl.mzstatic.com", "is3-ssl.mzstatic.com", "is4-ssl.mzstatic.com", "is5-ssl.mzstatic.com"];
    let parsed = tauri::Url::parse(&url).map_err(|_| "Invalid artwork URL.")?;
    if parsed.scheme() != "https" || !parsed.username().is_empty() || parsed.password().is_some()
        || parsed.port().is_some() || !parsed.host_str().is_some_and(|host| HOSTS.contains(&host)) {
        return Err("Unsupported artwork URL.".into());
    }
    let directory = app.path().app_data_dir().map_err(|error| error.to_string())?.join("artwork-cache");
    let mut hasher = DefaultHasher::new();
    url.hash(&mut hasher);
    let key = format!("{:016x}", hasher.finish());
    for extension in ["jpg", "png", "webp"] {
        let path = directory.join(format!("{key}.{extension}"));
        if let Ok(image) = std::fs::read(path) {
            if !image.is_empty() && image.len() <= 2_000_000 {
                return Ok(tauri::ipc::Response::new(image));
            }
        }
    }
    const FETCH: &str = r#"
import sys
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, build_opener

url, *hosts = sys.argv[1:]
class ArtworkRedirect(HTTPRedirectHandler):
    def redirect_request(self, request, file, code, message, headers, target):
        parsed = urlsplit(target)
        if parsed.scheme != "https" or parsed.hostname not in hosts or parsed.username or parsed.password or parsed.port:
            raise ValueError("Unsupported artwork redirect")
        return super().redirect_request(request, file, code, message, headers, target)

with build_opener(ArtworkRedirect()).open(url, timeout=5) as response:
    image = response.read(2_000_001)
if len(image) > 2_000_000:
    raise ValueError("Artwork exceeds size limit")
sys.stdout.buffer.write(image)
"#;
    let mut command = python_command(&app)?;
    let output = run_download_tool(command.args(["-c", FETCH, &url]).args(HOSTS), "Artwork cache", 8).await?;
    if !output.status.success() { return Err("Artwork could not be cached.".into()); }
    let image = &output.stdout;
    let extension = if image.starts_with(&[0xff, 0xd8, 0xff]) { "jpg" }
        else if image.starts_with(b"\x89PNG\r\n\x1a\n") { "png" }
        else if image.starts_with(b"RIFF") && image.get(8..12) == Some(b"WEBP") { "webp" }
        else { return Err("Unsupported artwork format.".into()); };
    std::fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
    let path = directory.join(format!("{key}.{extension}"));
    let mut staging = tempfile::NamedTempFile::new_in(&directory).map_err(|error| error.to_string())?;
    staging.write_all(image).map_err(|error| error.to_string())?;
    staging.persist(&path).map_err(|error| error.to_string())?;
    Ok(tauri::ipc::Response::new(output.stdout))
}

#[tauri::command]
async fn lookup_lrclib(
    app: AppHandle,
    title: String,
    artist: String,
    duration: Option<u32>,
) -> Result<Value, String> {
    const LOOKUP: &str = r#"
import json
import sys
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

title, artist, duration = sys.argv[1:]
params = {"track_name": title, "artist_name": artist}
endpoint = "search"
if duration:
    endpoint = "get"
    params["duration"] = duration
request = Request("https://lrclib.net/api/" + endpoint + "?" + urlencode(params),
                  headers={"User-Agent": "RefractPlayer/0.1"})
try:
    with urlopen(request, timeout=4) as response:
        body = response.read(2_000_001)
    if len(body) > 2_000_000:
        raise ValueError("LRCLIB response exceeded the size limit")
    result = json.loads(body)
except HTTPError as error:
    if error.code not in (400, 404):
        raise
    result = None
print(json.dumps(result))
"#;
    if title.trim().is_empty() || artist.trim().is_empty() {
        return Ok(Value::Null);
    }
    let mut command = python_command(&app)?;
    let duration = duration.map(|seconds| seconds.to_string()).unwrap_or_default();
    command.args(["-c", LOOKUP, &title, &artist, &duration]).kill_on_drop(true);
    let output = tokio::time::timeout(std::time::Duration::from_secs(5), command.output())
        .await
        .map_err(|_| "LRCLIB lookup timed out.".to_string())?
        .map_err(|error| format!("Could not start the LRCLIB lookup: {error}"))?;
    if !output.status.success() {
        return Err("Could not retrieve lyrics from LRCLIB.".into());
    }
    serde_json::from_slice(&output.stdout).map_err(|_| "LRCLIB returned an unexpected response.".into())
}

#[cfg(windows)]
mod smtc;
mod island;
#[cfg(windows)]
mod island_audio;
#[cfg(windows)]
mod island_desktop;

#[tauri::command]
fn smtc_update(state: String, position: f64, duration: f64) -> Result<(), String> {
    #[cfg(windows)]
    return smtc::update(&state, position, duration);
    #[cfg(not(windows))]
    { let _ = (state, position, duration); Ok(()) }
}

#[tauri::command]
async fn smtc_metadata(title: String, artist: String, album: String, artwork: Option<String>) -> Result<(), String> {
    #[cfg(windows)]
    return smtc::metadata(&title, &artist, &album, artwork.as_deref()).await;
    #[cfg(not(windows))]
    { let _ = (title, artist, album, artwork); Ok(()) }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(all(windows, debug_assertions))]
    let builder = {
        use std::sync::atomic::{AtomicBool, Ordering};
        let first_main_load = AtomicBool::new(true);
        builder.on_page_load(move |webview, payload| {
            if webview.label() == "main"
                && matches!(payload.event(), tauri::webview::PageLoadEvent::Finished)
                && first_main_load.swap(false, Ordering::Relaxed)
            {
                let window = webview.window();
                if let Err(error) = window.show().and_then(|()| window.set_focus()) {
                    eprintln!("Could not bring the dev window forward: {error}");
                }
            }
        })
    };
    #[cfg(windows)]
    let builder = builder.manage(island::Island::default()).on_window_event(|window, event| {
        if window.label() == "main" && matches!(event, tauri::WindowEvent::Destroyed) {
            island::shutdown(window.app_handle());
        }
        if let tauri::WindowEvent::DragDrop(drag) = event {
            island::drag_event(window, drag);
        }
    });
    builder
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            smtc_update,
            smtc_metadata,
            island::island_displays,
            island::island_status,
            island::island_configure,
            island::island_interaction,
            island::island_desktop_action,
            island::island_search,
            island::island_icon,
            inspect_import_link,
            search_streaming_services,
            download_spotify_track,
            download_state::cancel_download,
            list_downloaded_tracks,
            clear_downloaded_tracks,
            delete_downloaded_track,
            write_background_video_chunk,
            list_background_videos,
            update_discord_presence,
            cache_track_artwork,
            lookup_lrclib,
        ])
        .setup(|_app| {
            #[cfg(windows)]
            if let Err(error) = smtc::initialize(_app.handle()) { eprintln!("SMTC initialization failed: {error}"); }
            if let Err(error) = ensure_discord_client_connected() {
                eprintln!("Discord IPC connection unavailable at startup: {error}");
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
    }   
