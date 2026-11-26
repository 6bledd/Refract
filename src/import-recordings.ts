type RecordingSource = { spotify_url: string; linked_recording_id?: string };

const linkedKeyPattern = /^(?:youtube:[A-Za-z0-9_-]{11}|soundcloud:\d{1,24})$/;

export function recordingKey(source: RecordingSource): string | undefined {
  if (source.linked_recording_id && linkedKeyPattern.test(source.linked_recording_id)) return source.linked_recording_id;
  const spotifyId = /^https:\/\/open\.spotify\.com\/track\/([A-Za-z0-9]{22})(?:[?#]|$)/.exec(source.spotify_url)?.[1];
  return spotifyId ? `spotify:${spotifyId}` : undefined;
}

export function recordingKeyFromFilename(name: string): string | undefined {
  const stem = /^(.*?)(?: \(\d+\))?\.(?:mp3|m4a)$/i.exec(name)?.[1];
  if (!stem) return;
  if (/^[A-Za-z0-9]{22}$/.test(stem)) return `spotify:${stem}`;
  const key = stem.replace('-', ':');
  if (linkedKeyPattern.test(key)) return key;
}
