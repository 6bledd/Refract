use serde::Serialize;

#[derive(Serialize)]
pub(super) struct Source {
    pub provider: String,
    pub id: Option<String>,
    pub url: String,
    pub fallback_eligible: bool,
}

#[derive(Serialize)]
pub(super) struct Track {
    pub title: String,
    pub artists: String,
    pub provider: String,
    pub source_url: String,
    pub spotify_url: Option<String>,
    pub artwork_url: Option<String>,
    pub duration: Option<f64>,
    pub sources: Vec<Source>,
    #[serde(skip)]
    pub music_metadata: bool,
}

fn normalized(value: &str) -> String {
    value
        .to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|token| !token.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

fn contains_phrase(text: &str, phrase: &str) -> bool {
    !phrase.is_empty() && format!(" {text} ").contains(&format!(" {phrase} "))
}

fn public_artwork(url: &str) -> Option<String> {
    let parsed = tauri::Url::parse(url).ok()?;
    if parsed.scheme() != "https"
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.port().is_some()
    {
        return None;
    }
    match parsed.host_str()? {
        "i.scdn.co" | "i.ytimg.com" | "i1.sndcdn.com" => Some(parsed.into()),
        _ => None,
    }
}

pub(super) fn artwork(candidates: impl IntoIterator<Item = String>) -> Option<String> {
    candidates.into_iter().find_map(|url| public_artwork(&url))
}

pub(super) fn youtube_metadata(
    title: &str,
    channel: &str,
    artist: Option<&str>,
) -> (String, String) {
    let topic_artist = channel.strip_suffix(" - Topic");
    let channel_artist = topic_artist.unwrap_or(channel);
    let trusted_artist = artist
        .filter(|name| !name.trim().is_empty())
        .or(topic_artist);
    let mut title = title.trim();
    // Only strip known presentation labels at the end. Keep version and feature information.
    loop {
        let Some((stem, suffix)) = title.rsplit_once(['(', '[']) else {
            break;
        };
        if !suffix.ends_with([')', ']'])
            || !matches!(
                normalized(suffix).as_str(),
                "official video"
                    | "official music video"
                    | "official audio"
                    | "official lyric video"
                    | "lyric video"
                    | "official visualizer"
                    | "official hd video"
            )
        {
            break;
        }
        title = stem.trim_end();
    }
    if let Some((prefix, song)) = title.split_once(" - ") {
        let prefix_key = normalized(prefix);
        let channel_key = normalized(channel_artist);
        let matches_artist = trusted_artist.is_some_and(|name| normalized(name) == prefix_key);
        let matches_channel = !prefix_key.is_empty()
            && [
                prefix_key.clone(),
                format!("{prefix_key} official"),
                format!("{prefix_key} vevo"),
                format!("{prefix_key}vevo"),
            ]
            .contains(&channel_key);
        if matches_artist || matches_channel {
            return (
                song.trim().to_owned(),
                trusted_artist.unwrap_or(prefix).trim().to_owned(),
            );
        }
    }
    (
        title.to_owned(),
        trusted_artist.unwrap_or(channel_artist).trim().to_owned(),
    )
}

const NON_TRACK_LABELS: [&str; 10] = [
    "full album",
    "greatest hits",
    "best of",
    "compilation",
    "playlist",
    "reaction",
    "tutorial",
    "karaoke",
    "type beat",
    "hour loop",
];

fn relevance(track: &Track, query: &str) -> Option<i32> {
    let title = normalized(&track.title);
    let artist = normalized(&track.artists);
    let combined = format!("{artist} {title}");
    let tokens = query.split_whitespace();
    if !tokens.clone().all(|word| contains_phrase(&combined, word)) {
        return None;
    }
    let mut score = if matches!(track.provider.as_str(), "spotify") {
        24
    } else if track.music_metadata {
        14
    } else {
        0
    };
    if !track.music_metadata
        && artist != query
        && contains_phrase(&artist, query)
        && !contains_phrase(&title, query)
    {
        return None;
    }
    if title == query || artist == query {
        score += 35;
    }
    if combined == query || format!("{title} {artist}") == query {
        score += 70;
    }
    if contains_phrase(&combined, query) {
        score += 12;
    }
    if track.provider != "spotify"
        && NON_TRACK_LABELS
            .iter()
            .any(|label| contains_phrase(&title, label) && !contains_phrase(query, label))
    {
        score -= 75;
    }
    if !track.music_metadata && track.duration.is_some_and(|duration| duration > 1_200.0) {
        score -= 65;
    }
    if contains_phrase(&title, "reupload") && !contains_phrase(query, "reupload") {
        score -= 25;
    }
    (score >= 0).then_some(score)
}

fn same_recording(left: &Track, right: &Track) -> bool {
    if left.sources.iter().any(|a| {
        right
            .sources
            .iter()
            .any(|b| a.provider == b.provider && (a.url == b.url || a.id.is_some() && a.id == b.id))
    }) {
        return true;
    }
    let left_artist = normalized(&left.artists);
    let right_artist = normalized(&right.artists);
    let same_artist = !left_artist.is_empty()
        && !right_artist.is_empty()
        && (left_artist == right_artist
            || (left.provider == "spotify"
                && normalized(left.artists.split(',').next().unwrap_or_default()) == right_artist));
    same_artist
        && normalized(&left.title) == normalized(&right.title)
        && !matches!((left.duration, right.duration), (Some(a), Some(b)) if (a - b).abs() > 15.0)
}

// Scope observed catalog aliases to the recording. "Dolo" and "Siouxxie"
// are too broad to treat as global aliases for arbitrary searches.
fn recording_aliases(title: &str, artist: &str) -> &'static [&'static str] {
    match (title, artist) {
        ("run it up", "dolo2000" | "dolo2k" | "dolo") => &["dolo2k", "dolo", "dolo2000"],
        ("masquerade", "siouxxie siouxxa" | "siouxxie sixxsta" | "siouxxie") => {
            &["siouxxie sixxsta", "siouxxie", "siouxxie siouxxa"]
        }
        _ => &[],
    }
}

pub(super) fn fallback_query(title: &str, artists: &str) -> String {
    let lead = artists.split(',').next().unwrap_or(artists).trim();
    let key = normalized(lead);
    let name = recording_aliases(&normalized(title), &key)
        .iter()
        .copied()
        .find(|alias| *alias != key)
        .unwrap_or(lead);
    format!("{title} {name}")
}

pub(super) fn quoted_title_query(title: &str, artists: &str) -> String {
    let lead = artists
        .split(',')
        .next()
        .unwrap_or(artists)
        .trim()
        .replace('"', " ");
    let title = title.replace('"', " ");
    format!("{lead} \"{}\"", title.trim())
}

fn credited_title(title: &str) -> (String, Vec<String>) {
    fn has_version(words: &str) -> bool {
        words.split_whitespace().any(|word| {
            matches!(
                word,
                "sped"
                    | "speed"
                    | "slowed"
                    | "nightcore"
                    | "remix"
                    | "live"
                    | "original"
                    | "version"
                    | "edit"
                    | "reverb"
            )
        })
    }
    let mut remaining = title;
    let mut name = String::new();
    let mut features = Vec::new();
    while let Some(open) = remaining.find(['(', '[']) {
        let closing = if remaining.as_bytes()[open] == b'(' {
            ')'
        } else {
            ']'
        };
        let Some(close) = remaining[open + 1..].find(closing).map(|i| open + 1 + i) else {
            break;
        };
        let content = &remaining[open + 1..close];
        let key = normalized(content);
        if key
            .split_whitespace()
            .next()
            .is_some_and(|word| matches!(word, "feat" | "ft" | "featuring"))
            && !has_version(&key)
        {
            name.push_str(&remaining[..open]);
            name.push(' ');
            let credit = content.trim_start();
            let start = credit
                .find(|c: char| !c.is_alphabetic())
                .unwrap_or(credit.len());
            features.extend(artist_credits(
                credit[start..].trim_start_matches(['.', ' ']),
            ));
        } else {
            name.push_str(&remaining[..=close]);
        }
        remaining = &remaining[close + 1..];
    }
    name.push_str(remaining);
    let lower = name.to_ascii_lowercase();
    if let Some((index, separator)) = [" feat. ", " ft. ", " featuring "]
        .into_iter()
        .find_map(|separator| lower.find(separator).map(|index| (index, separator)))
    {
        let suffix = &name[index + separator.len()..];
        if !suffix.contains(['(', '[', ')', ']'])
            && !suffix.contains(" - ")
            && !has_version(&normalized(suffix))
        {
            features.extend(artist_credits(suffix));
            name.truncate(index);
        }
    }
    (normalized(&name), features)
}

fn artist_credits(value: &str) -> Vec<String> {
    value
        .replace(" x ", ",")
        .replace(" X ", ",")
        .split([',', '&', ';', '+'])
        .map(normalized)
        .filter(|name| !name.is_empty())
        .collect()
}

fn equal_credit(a: &str, b: &str) -> bool {
    a == b
        || (!a.is_empty()
            && a.chars()
                .filter(|c| *c != ' ')
                .eq(b.chars().filter(|c| *c != ' ')))
}

pub(super) fn assess_download(
    candidate: &Track,
    title: &str,
    artist: &str,
    duration: Option<f64>,
) -> Result<i32, &'static str> {
    if !candidate
        .sources
        .iter()
        .any(|source| source.fallback_eligible)
    {
        return Err("source is not eligible for automatic matching");
    }
    let (title, mut features) = credited_title(title);
    let (candidate_title, mut candidate_features) = credited_title(&candidate.title);
    if title.is_empty() || candidate_title != title {
        return Err("title or recording version differs");
    }
    let primary = artist_credits(artist);
    let candidate_primary = artist_credits(&candidate.artists);
    if primary.is_empty() || candidate_primary.is_empty() {
        return Err("missing artist credit");
    }
    let aliases = recording_aliases(&title, &primary[0]);
    let aliases_match =
        |a: &str, b: &str| equal_credit(a, b) || (aliases.contains(&a) && aliases.contains(&b));
    if !candidate_primary
        .iter()
        .any(|credit| aliases_match(&primary[0], credit))
    {
        return Err("primary artist credit does not match");
    }
    let mut expected = primary.clone();
    expected.append(&mut features);
    let mut actual = candidate_primary.clone();
    actual.append(&mut candidate_features);
    if actual
        .iter()
        .any(|credit| !expected.iter().any(|name| aliases_match(name, credit)))
    {
        return Err("unrecognized additional artist credit");
    }
    let full_credit = expected
        .iter()
        .all(|credit| actual.iter().any(|name| equal_credit(name, credit)));
    let valid_duration = |duration: &f64| duration.is_finite() && *duration > 0.0;
    let delta = duration
        .filter(valid_duration)
        .zip(candidate.duration.filter(valid_duration))
        .map(|(a, b)| (a - b).abs());
    if !full_credit && (!candidate.music_metadata || !delta.is_some_and(|d| d <= 6.0)) {
        return Err("alias or incomplete credits lack corroborating music metadata and duration");
    }
    if delta.is_some_and(|difference| difference > 15.0) {
        return Err("duration differs by more than 15 seconds");
    }
    Ok(if full_credit { 100 } else { 75 }
        + if candidate.music_metadata { 10 } else { 0 }
        + delta.map_or(0, |difference| 15 - difference.round() as i32))
}

pub(super) fn rank(query: &str, tracks: Vec<Track>) -> Vec<Track> {
    let query = normalized(query);
    if query.is_empty() {
        return Vec::new();
    }
    let catalog_titles: Vec<_> = tracks
        .iter()
        .filter(|track| track.provider == "spotify")
        .map(|track| {
            (
                format!(
                    "{} {}",
                    normalized(&track.artists),
                    normalized(&track.title)
                ),
                track.title.clone(),
                track.artists.clone(),
                track.duration,
            )
        })
        .collect();
    let mut ranked: Vec<_> = tracks.into_iter().filter_map(|mut track| {
        if track.provider != "spotify" && !track.music_metadata && track.title.contains(" - ") {
            let key = normalized(&track.title);
            if let Some((_, title, artist, _)) = catalog_titles.iter().find(|(name, _, _, duration)| {
                *name == key && !matches!((track.duration, duration), (Some(a), Some(b)) if (a - b).abs() > 15.0)
            }) {
                // An uploader can repeat an exact catalog title without being the performer.
                // Preserve its URL but keep it out of automatic download fallbacks.
                track.title.clone_from(title);
                track.artists.clone_from(artist);
                for source in &mut track.sources { source.fallback_eligible = false; }
            }
        }
        Some((relevance(&track, &query)?, track))
    }).collect();
    ranked.sort_by_key(|(score, _)| std::cmp::Reverse(*score));
    let mut results: Vec<Track> = Vec::new();
    for (_, mut track) in ranked {
        if let Some(existing) = results
            .iter_mut()
            .find(|existing| same_recording(existing, &track))
        {
            if track.provider == "spotify" && existing.provider != "spotify" {
                std::mem::swap(existing, &mut track);
            }
            if existing.artwork_url.is_none() {
                existing.artwork_url = track.artwork_url;
            }
            for source in track.sources {
                if !existing
                    .sources
                    .iter()
                    .any(|item| item.provider == source.provider && item.url == source.url)
                {
                    existing.sources.push(source);
                }
            }
        } else {
            results.push(track);
        }
    }
    results
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quoted_fallback_preserves_titles_and_version_labels() {
        for (title, artists, query) in [
            ("run it up", "dolo2000", "dolo2000 \"run it up\""),
            (
                "masquerade",
                "siouxxie siouxxa",
                "siouxxie siouxxa \"masquerade\"",
            ),
            (
                "DIVE IN! (SPED UP!)",
                "JELEEL!",
                "JELEEL! \"DIVE IN! (SPED UP!)\"",
            ),
            (
                "Freak Show",
                "Bartschuh, PunchinFace",
                "Bartschuh \"Freak Show\"",
            ),
        ] {
            assert_eq!(quoted_title_query(title, artists), query);
        }
    }

    fn matches_download(
        candidate: &Track,
        title: &str,
        artist: &str,
        duration: Option<f64>,
    ) -> bool {
        assess_download(candidate, title, artist, duration).is_ok()
    }

    fn track(provider: &str, title: &str, artist: &str, id: &str, duration: f64) -> Track {
        Track {
            title: title.into(),
            artists: artist.into(),
            provider: provider.into(),
            source_url: format!("https://{provider}.example/{id}"),
            spotify_url: None,
            artwork_url: None,
            duration: Some(duration),
            sources: vec![Source {
                provider: provider.into(),
                id: Some(id.into()),
                url: format!("https://{provider}.example/{id}"),
                fallback_eligible: true,
            }],
            music_metadata: provider == "spotify",
        }
    }

    #[test]
    fn strips_presentation_without_losing_track_versions() {
        assert_eq!(
            youtube_metadata(
                "Daft Punk - One More Time (Radio Edit) [Official Audio]",
                "Daft Punk",
                None
            ),
            ("One More Time (Radio Edit)".into(), "Daft Punk".into())
        );
        assert_eq!(
            youtube_metadata("Weird Fishes / Arpeggi", "Radiohead - Topic", None),
            ("Weird Fishes / Arpeggi".into(), "Radiohead".into())
        );
        assert_eq!(
            youtube_metadata(
                "A Tribe Called Quest - Electric Relaxation",
                "Real Hip Hop",
                None
            ),
            (
                "A Tribe Called Quest - Electric Relaxation".into(),
                "Real Hip Hop".into()
            )
        );
    }

    #[test]
    fn ranks_exact_canonical_result_and_keeps_matching_source_ids() {
        let results = rank(
            "Daft Punk One More Time",
            vec![
                track(
                    "youtube",
                    "One More Time (12 Mix)",
                    "Daft Punk",
                    "mix",
                    490.0,
                ),
                track("soundcloud", "One More Time", "Daft Punk", "cloud", 320.0),
                track("spotify", "One More Time", "Daft Punk", "album", 320.0),
                track("youtube", "One More Time", "Daft Punk", "video", 323.0),
                track(
                    "youtube",
                    "Daft Punk One More Time Full Album",
                    "Other",
                    "compilation",
                    2540.0,
                ),
                track(
                    "youtube",
                    "One More Time",
                    "Unrelated artist",
                    "unrelated",
                    180.0,
                ),
            ],
        );
        assert_eq!(results.len(), 2);
        assert_eq!(results[0].provider, "spotify");
        assert_eq!(results[0].sources.len(), 3);
        assert!(
            results[0]
                .sources
                .iter()
                .any(|source| source.id.as_deref() == Some("cloud"))
        );
        assert_eq!(results[1].title, "One More Time (12 Mix)");
    }

    #[test]
    fn keeps_label_video_as_secondary_and_filters_unrelated_alex_g_channel() {
        let results = rank(
            "Alex G",
            vec![
                track(
                    "youtube",
                    "Bugatti CEO Was Right",
                    "Alex G Was Here",
                    "unrelated",
                    700.0,
                ),
                track("youtube", "Alex G - Harvey", "Lucky Number", "label", 108.0),
                track("spotify", "Harvey", "Alex G", "original", 106.0),
            ],
        );
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].title, "Harvey");
        assert!(
            !results[0]
                .sources
                .iter()
                .find(|source| source.provider == "youtube")
                .unwrap()
                .fallback_eligible
        );
    }

    #[test]
    fn artwork_stays_on_existing_csp_hosts() {
        assert_eq!(
            artwork([
                "https://i.ytimg.com.evil.example/cover.jpg".into(),
                "https://user@i.scdn.co/image/id".into(),
                "https://i1.sndcdn.com/artworks-test-mini.jpg".into(),
            ])
            .as_deref(),
            Some("https://i1.sndcdn.com/artworks-test-mini.jpg")
        );
    }

    #[test]
    fn download_lookup_rejects_covers_edits_and_untrusted_matches() {
        let mut original = track(
            "youtube",
            "Waiting For You (Bonus Track)",
            "Alex G",
            "official",
            190.0,
        );
        assert!(matches_download(
            &original,
            "Waiting For You - Bonus Track",
            "Alex G",
            Some(192.0)
        ));
        assert!(!matches_download(
            &original,
            "Waiting For You - Bonus Track",
            "Different artist",
            Some(192.0)
        ));
        assert!(!matches_download(
            &original,
            "Waiting For You",
            "Alex G",
            Some(192.0)
        ));
        assert!(!matches_download(
            &original,
            "Waiting For You - Bonus Track",
            "Alex G",
            Some(70.0)
        ));
        original.sources[0].fallback_eligible = false;
        assert!(!matches_download(
            &original,
            "Waiting For You - Bonus Track",
            "Alex G",
            Some(192.0)
        ));
    }

    #[test]
    fn playlist_regressions_use_evidence_for_recording_scoped_aliases() {
        let mut dolo = track("youtube", "run it up", "Dolo", "Ds7dm99OuLw", 102.0);
        dolo.music_metadata = true;
        assert!(matches_download(
            &dolo,
            "run it up",
            "dolo2000",
            Some(102.164)
        ));
        assert!(!matches_download(&dolo, "run it up", "dolo2000", None));
        dolo.artists = "DOLO BIT3H".into();
        assert_eq!(
            assess_download(&dolo, "run it up", "dolo2000", Some(102.164)),
            Err("primary artist credit does not match")
        );
        assert_eq!(fallback_query("run it up", "dolo2000"), "run it up dolo2k");

        let mut masquerade = track(
            "youtube",
            "masquerade",
            "siouxxie sixxsta",
            "pMwO43MVsps",
            145.0,
        );
        masquerade.music_metadata = true;
        assert!(matches_download(
            &masquerade,
            "masquerade",
            "siouxxie siouxxa",
            Some(144.535)
        ));
        masquerade.title = "masquerade (BabySantana Remix)".into();
        assert_eq!(
            assess_download(&masquerade, "masquerade", "siouxxie siouxxa", Some(144.535)),
            Err("title or recording version differs")
        );

        let wrong = track(
            "youtube",
            "Freak Show",
            "SUCKERPUNCH!",
            "uwUW_D9cxzU",
            164.0,
        );
        assert_eq!(
            assess_download(&wrong, "Freak Show", "Bartschuh, PunchinFace", None),
            Err("primary artist credit does not match")
        );
        assert_eq!(
            fallback_query("Freak Show", "Bartschuh, PunchinFace"),
            "Freak Show Bartschuh"
        );
    }

    #[test]
    fn featured_credits_and_version_punctuation_preserve_the_recording() {
        let mut collaboration = track(
            "youtube",
            "Freak Show (feat. PunchinFace)",
            "Bartschuh",
            "co-credit",
            160.0,
        );
        collaboration.music_metadata = true;
        assert!(matches_download(
            &collaboration,
            "Freak Show",
            "Bartschuh, PunchinFace",
            Some(159.0)
        ));
        collaboration.title = "Freak Show feat. PunchinFace".into();
        assert!(matches_download(
            &collaboration,
            "Freak Show",
            "Bartschuh, PunchinFace",
            Some(159.0)
        ));
        collaboration.title = "Freak Show (feat. someone else)".into();
        assert_eq!(
            assess_download(
                &collaboration,
                "Freak Show",
                "Bartschuh, PunchinFace",
                Some(159.0)
            ),
            Err("unrecognized additional artist credit")
        );
        collaboration.title = "Freak Show".into();
        assert!(matches_download(
            &collaboration,
            "Freak Show",
            "Bartschuh, PunchinFace",
            Some(159.0)
        ));
        assert!(!matches_download(
            &collaboration,
            "Freak Show",
            "Bartschuh, PunchinFace",
            None
        ));
        let mut dive = track(
            "youtube",
            "DIVE IN! (SPED UP!)",
            "JELEEL!",
            "FWvOFPZzWes",
            81.0,
        );
        assert!(matches_download(
            &dive,
            "DIVE IN! - SPED UP!",
            "JELEEL!",
            Some(80.445)
        ));
        for version in [
            "DIVE IN!",
            "DIVE IN! (SLOWED REVERB!)",
            "DIVE IN! (LIVE)",
            "DIVE IN! (Warehouse Remix)",
        ] {
            dive.title = version.into();
            assert!(!matches_download(
                &dive,
                "DIVE IN! - SPED UP!",
                "JELEEL!",
                Some(80.445)
            ));
        }
    }
}
