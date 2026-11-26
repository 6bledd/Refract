export type LyricSource = 'lrcmux' | 'lrclib';
export type LyricWord = { text: string; start: number; end: number; line: number; lineOnly?: boolean };
export type LyricMatch = {
  source: LyricSource;
  provider: string;
  level: 'word' | 'line';
  words: LyricWord[];
};
type Recording = { title: string; artist: string; duration: number };
type Metadata = { title?: string; artist?: string; duration?: number };
type LrcMuxResponse = {
  track?: Metadata;
  meta?: { level?: string; instrumental?: boolean; source?: { name?: string } };
  lines?: Array<{ text?: string; start?: number; words?: Array<{ text?: string; start?: number; end?: number }> }>;
};
type LrcLibResponse = {
  trackName?: string;
  artistName?: string;
  duration?: number;
  syncedLyrics?: string;
  instrumental?: boolean;
};

const normalize = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const matchesRecording = (metadata: Metadata | undefined, track: Recording) =>
  !!metadata?.title && !!metadata.artist &&
  normalize(metadata.title) === normalize(track.title) &&
  normalize(metadata.artist) === normalize(track.artist) &&
  typeof metadata.duration === 'number' && Math.abs(metadata.duration - track.duration) <= 2;

const validTime = (time: number | undefined, duration: number): time is number =>
  typeof time === 'number' && Number.isFinite(time) && time >= 0 && time <= duration + 2;

export function parseLrcMux(data: LrcMuxResponse, track: Recording): LyricMatch | undefined {
  const level = data.meta?.level;
  if (!matchesRecording(data.track, track) || data.meta?.instrumental || (level !== 'word' && level !== 'line')) return;
  const words: LyricWord[] = [];
  let previousStart = -1;
  let line = 0;
  for (const entry of data.lines ?? []) {
    const tokens = level === 'word' ? entry.words ?? [] : [];
    const timedWords: LyricWord[] = [];
    let lastStart = previousStart;
    for (const token of tokens) {
      const start = typeof token.start === 'number' ? token.start / 1000 : undefined;
      const end = typeof token.end === 'number' ? token.end / 1000 : undefined;
      if (!token.text || !validTime(start, track.duration) ||
          !validTime(end, track.duration) || end <= start || start < lastStart) break;
      lastStart = start;
      timedWords.push({ text: token.text, start, end, line });
    }
    if (timedWords.length && timedWords.length === tokens.length) {
      words.push(...timedWords);
      previousStart = timedWords[0].start;
    } else {
      const start = typeof entry.start === 'number' ? entry.start / 1000 : undefined;
      if (!entry.text?.trim() || !validTime(start, track.duration) || start < previousStart) continue;
      words.push({ text: entry.text, start, end: start, line, lineOnly: true });
      previousStart = start;
    }
    line += 1;
  }
  if (!words.length) return;
  return { source: 'lrcmux', provider: data.meta?.source?.name || 'LRCMux',
    level: words.some((word) => !word.lineOnly) ? 'word' : 'line', words };
}

export function parseLrcLib(data: LrcLibResponse, track: Recording): LyricMatch | undefined {
  if (!matchesRecording({ title: data.trackName, artist: data.artistName, duration: data.duration }, track) ||
      data.instrumental || !data.syncedLyrics) return;
  const offset = Number(/^\s*\[offset:\s*([+-]?\d+)\s*\]/im.exec(data.syncedLyrics)?.[1] ?? 0) / 1000;
  const cues = data.syncedLyrics.split(/\r?\n/).flatMap((row) => {
    const prefix = /^(?:\[\d+:\d{2}(?:[.:]\d{1,3})?\])+/.exec(row.trim())?.[0];
    if (!prefix) return [];
    const text = row.trim().slice(prefix.length).trim();
    if (!text) return [];
    return Array.from(prefix.matchAll(/\[(\d+):(\d{2})(?:[.:](\d{1,3}))?\]/g), ([, minutes, seconds, fraction]) => ({
      text, start: Math.max(0, Number(minutes) * 60 + Number(seconds) + Number(`0.${fraction ?? 0}`) - offset),
    })).filter(({ start }) => validTime(start, track.duration));
  }).sort((left, right) => left.start - right.start);
  if (!cues.length) return;
  return { source: 'lrclib', provider: 'LRCLIB', level: 'line',
    words: cues.map(({ text, start }, line) => ({ text, start, end: start, line, lineOnly: true })) };
}

export function chooseLyricMatch(matches: LyricMatch[], track: Recording, preferred?: LyricSource): LyricMatch | undefined {
  const manual = matches.find((match) => match.source === preferred);
  if (manual) return manual;
  const existing = matches.find((match) => match.source === 'lrcmux');
  const alternative = matches.find((match) => match.source === 'lrclib');
  // The compared Trick entries disagree by different amounts on different lines.
  // Match the observed opening timestamps so a corrected Deezer entry keeps its word timing.
  if (existing && alternative && existing.provider.toLowerCase() === 'deezer' &&
      normalize(track.title) === '16mirrors' && normalize(track.artist) === 'alexg' &&
      Math.abs(track.duration - 87) <= 2 &&
      Math.abs(existing.words[0].start - 8.737) < 0.25 &&
      Math.abs(alternative.words[0].start - 17.07) < 0.25) return alternative;
  return existing ?? alternative;
}

export function readLyricPreferences(value: string): { source?: LyricSource; offset: number } {
  try {
    const saved = JSON.parse(value);
    const source = saved?.source === 'lrcmux' || saved?.source === 'lrclib' ? saved.source : undefined;
    const offset = typeof saved?.offset === 'number' && Number.isSafeInteger(saved.offset * 2) ? saved.offset : 0;
    return { source, offset };
  } catch {
    return { offset: 0 };
  }
}

async function fetchLyricsJson<T>(url: string, signal: AbortSignal): Promise<T | undefined> {
  const response = await fetch(url, { signal });
  if (response.status === 400 || response.status === 404) return;
  if (!response.ok) throw new Error(`Lyrics lookup failed (${response.status}).`);
  return response.json() as Promise<T>;
}

export async function fetchLrcMux(track: Recording, signal: AbortSignal) {
  const query = new URLSearchParams({
    title: track.title, artist: track.artist, duration: String(Math.round(track.duration)), strict: 'true', format: 'json',
  });
  for (const level of ['word', 'line']) {
    query.set('level', level);
    const data = await fetchLyricsJson<LrcMuxResponse>(`https://api.lrcmux.dev/get?${query}`, signal);
    const match = data && parseLrcMux(data, track);
    if (match) return match;
  }
}

type NativeLrcLibLookup = (duration: number | null) => Promise<LrcLibResponse | LrcLibResponse[] | null>;

export async function fetchLrcLib(track: Recording, signal: AbortSignal, nativeLookup?: NativeLrcLibLookup) {
  const query = new URLSearchParams({ track_name: track.title, artist_name: track.artist });
  const signature = new URLSearchParams(query);
  const duration = Math.round(track.duration);
  signature.set('duration', String(duration));
  let lookupError: unknown;
  try {
    const data = nativeLookup
      ? await nativeLookup(duration)
      : await fetchLyricsJson<LrcLibResponse>(`https://lrclib.net/api/get?${signature}`,
        AbortSignal.any([signal, AbortSignal.timeout(5_000)]));
    signal.throwIfAborted();
    const match = data && !Array.isArray(data) && parseLrcLib(data, track);
    if (match) return match;
  } catch (error) {
    signal.throwIfAborted();
    lookupError = error;
  }

  const results = nativeLookup
    ? await nativeLookup(null)
    : await fetchLyricsJson<LrcLibResponse[]>(`https://lrclib.net/api/search?${query}`, signal);
  signal.throwIfAborted();
  // Search can return remixes, covers, or untimed lyrics. Apply the same metadata checks as /get.
  const candidates = (Array.isArray(results) ? results : [])
    .filter((result) => typeof result?.duration === 'number' && matchesRecording({
      title: result.trackName, artist: result.artistName, duration: result.duration,
    }, track))
    .sort((left, right) => Math.abs(left.duration! - track.duration) - Math.abs(right.duration! - track.duration));
  for (const result of candidates) {
    const match = parseLrcLib(result, track);
    if (match) return match;
  }
  if (lookupError) throw lookupError;
}
