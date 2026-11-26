import assert from 'node:assert/strict';
import test from 'node:test';
import { chooseLyricMatch, fetchLrcLib, fetchLrcMux, parseLrcLib, parseLrcMux, readLyricPreferences } from '../src/lyrics-sources.ts';

const recording = { title: '16 Mirrors', artist: 'Alex G', duration: 87 };
const deezerData = {
  track: recording,
  meta: { level: 'word', source: { name: 'Deezer' } },
  lines: [
    { start: 8737, words: [{ text: 'First', start: 8737, end: 9225 }] },
    { start: 16300, words: [{ text: 'Second', start: 16300, end: 16312 }] },
  ],
};
const lrcLibData = {
  trackName: recording.title, artistName: recording.artist, duration: 87,
  syncedLyrics: '[00:00.00]\n[00:17.07] First\n[00:20.94] Second',
};

test('the 16 Mirrors match uses LRCLIB in automatic mode and retains both sources as manual choices', () => {
  const deezer = parseLrcMux(deezerData, recording);
  const lrclib = parseLrcLib(lrcLibData, recording);
  assert.deepEqual(deezer.words.map(({ start }) => start), [8.737, 16.3]);
  assert.deepEqual(lrclib.words.map(({ start }) => start), [17.07, 20.94]);
  assert.equal(chooseLyricMatch([deezer, lrclib], recording), lrclib);
  assert.equal(chooseLyricMatch([deezer, lrclib], recording, 'lrcmux'), deezer);
  assert.equal(chooseLyricMatch([deezer, lrclib], recording, 'lrclib'), lrclib);
  assert.equal(chooseLyricMatch([deezer], recording, 'lrclib'), deezer);
  assert.equal(chooseLyricMatch([lrclib], recording, 'lrcmux'), lrclib);
  assert.equal(chooseLyricMatch([], recording), undefined);
});

test('automatic mode preserves LRCMux when there is no verified timing problem', () => {
  const deezer = parseLrcMux(deezerData, recording);
  const lrclib = parseLrcLib(lrcLibData, recording);
  const corrected = { ...deezer, words: [{ ...deezer.words[0], start: 17.07, end: 17.4 }] };
  assert.equal(chooseLyricMatch([corrected, lrclib], recording), corrected);
  assert.equal(chooseLyricMatch([deezer, lrclib], { ...recording, title: 'Another track' }), deezer);
  assert.equal(chooseLyricMatch([deezer, lrclib], { ...recording, duration: 95 }), deezer);
});

test('both providers must match title, artist and duration', () => {
  for (const mismatch of [{ title: 'Different' }, { artist: 'Different' }, { duration: 90 }]) {
    assert.equal(parseLrcMux(deezerData, { ...recording, ...mismatch }), undefined);
    assert.equal(parseLrcLib(lrcLibData, { ...recording, ...mismatch }), undefined);
  }
});

test('invalid word timestamps fall back to valid line timing', () => {
  const result = parseLrcMux({
    ...deezerData,
    lines: [{ text: 'First', start: 8737, words: [{ text: 'First', start: 8737, end: 100000 }] }],
  }, recording);
  assert.equal(result.level, 'line');
  assert.deepEqual(result.words, [{ text: 'First', start: 8.737, end: 8.737, line: 0, lineOnly: true }]);
});

test('LRCMux retries line sync when word sync is unavailable', async (t) => {
  const requested = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const level = new URL(url).searchParams.get('level');
    requested.push(level);
    return level === 'word'
      ? new Response(null, { status: 404 })
      : Response.json({ ...deezerData, meta: { level: 'line' }, lines: [{ text: 'First', start: 8737 }] });
  });
  const result = await fetchLrcMux(recording, new AbortController().signal);
  assert.deepEqual(requested, ['word', 'line']);
  assert.equal(result.level, 'line');
});

test('LRCLIB search recovers an exact recording when the signature lookup fails', async (t) => {
  const requested = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const { pathname } = new URL(url);
    requested.push(pathname);
    if (pathname === '/api/get') throw new TypeError('Network unavailable');
    return Response.json([
      { ...lrcLibData, trackName: 'Different' },
      { ...lrcLibData, duration: 94 },
      { ...lrcLibData, syncedLyrics: null },
      lrcLibData,
    ]);
  });
  const result = await fetchLrcLib(recording, new AbortController().signal);
  assert.deepEqual(requested, ['/api/get', '/api/search']);
  assert.equal(result.words[0].start, 17.07);
});

test('desktop LRCLIB lookup uses the native transport for both requests', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected webview request'); });
  const requested = [];
  const result = await fetchLrcLib(recording, new AbortController().signal, async (duration) => {
    requested.push(duration);
    return duration === null ? [lrcLibData] : null;
  });
  assert.deepEqual(requested, [87, null]);
  assert.equal(result.words[0].start, 17.07);
});

test('saved preferences restore either offset direction and ignore invalid data', () => {
  for (const offset of [-2.5, 0, 3.5]) {
    const saved = { source: 'lrclib', offset };
    assert.deepEqual(readLyricPreferences(JSON.stringify(saved)), saved);
  }
  assert.deepEqual(readLyricPreferences('{"source":"unknown","offset":0.1}'), { source: undefined, offset: 0 });
  assert.deepEqual(readLyricPreferences('corrupt'), { offset: 0 });
});
