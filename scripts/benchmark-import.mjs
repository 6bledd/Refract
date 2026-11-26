// Run from the repository root with: node scripts/benchmark-import.mjs baseline|optimized
// Uses the Windows bundled runtime and a local six-track playlist fixture.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';

const mode = process.argv[2];
assert.ok(['baseline', 'optimized'].includes(mode), 'Supply baseline or optimized.');
const root = await mkdtemp(join(tmpdir(), 'refract-import-benchmark-'));
const runtime = resolve('src-tauri/.media-runtime-build');
const bin = join(runtime, 'bin');
const python = join(runtime, 'python/python.exe');
const ffmpeg = join(bin, 'ffmpeg.exe');
const ffprobe = join(bin, 'ffprobe.exe');
const rust = await readFile('src-tauri/src/lib.rs', 'utf8');
const tagger = [...rust.matchAll(/let metadata_script = r#"([\s\S]*?)"#;/g)]
  .map((match) => match[1]).find((script) => script.includes('selected_title'));
assert.ok(tagger, 'Could not locate the production tagger.');
const tracks = Array.from({ length: 6 }, (_, i) => ({ id: i, title: `Fixture ${i + 1}`, artist: 'Fixture Artist', duration: 18 }));
const timings = {};
const report = (name, milliseconds) => { timings[name] = (timings[name] ?? 0) + milliseconds; };
const delay = (ms) => new Promise((done) => setTimeout(done, ms));

function run(executable, args, onOutput = () => {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { windowsHide: true, env: { ...process.env, PATH: bin } });
    let output = '';
    let error = '';
    child.stdout.on('data', (chunk) => { output += chunk; onOutput(output); });
    child.stderr.on('data', (chunk) => { error += chunk; });
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve(output) : reject(new Error(error || `Exit ${code}`)));
  });
}
async function measure(name, action) {
  const start = performance.now();
  const result = await action();
  report(name, performance.now() - start);
  return result;
}

const cover = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR42mNgAAIAAAUAAToNocwAAAAASUVORK5CYII=', 'base64');
const embedCover = (path) => run(python, ['-I', '-c',
  "from mutagen.mp4 import MP4, MP4Cover; import sys; a=MP4(sys.argv[1]); a['covr']=[MP4Cover(open(sys.argv[2],'rb').read(), imageformat=MP4Cover.FORMAT_PNG)]; a.save()",
  path, join(root, 'cover.png')]);
const server = createServer(async (request, response) => {
  const path = new URL(request.url, 'http://localhost').pathname;
  if (path === '/metadata') {
    await delay(150);
    response.end(JSON.stringify(tracks));
  } else if (path.startsWith('/search/')) {
    await delay(180);
    response.end(JSON.stringify(tracks[Number(path.split('/').at(-1))]));
  } else if (/^\/\d+\.m4a$/.test(path)) {
    const data = await readFile(join(root, path.slice(1)));
    response.setHeader('Content-Type', 'audio/mp4');
    response.setHeader('Content-Length', data.length);
    for (let offset = 0; offset < data.length; offset += 32768) {
      await delay(45);
      response.write(data.subarray(offset, offset + 32768));
    }
    response.end();
  } else {
    response.writeHead(404).end();
  }
});

try {
  await writeFile(join(root, 'cover.png'), cover);
  for (const track of tracks) {
    await run(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', `sine=frequency=${440 + track.id * 50}:duration=18`,
      '-c:a', 'aac', '-b:a', '128k', join(root, `${track.id}.m4a`)]);
  }
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const fetchJson = async (path) => (await fetch(origin + path)).json();
  const started = performance.now();
  const playlist = await measure('metadata (fixture HTTP)', () => fetchJson('/metadata'));
  const ready = [];
  async function download(track) {
    const match = await measure('source search (fixture HTTP)', () => fetchJson(`/search/${track.id}`));
    await measure('match verification (fixture)', () => assert.deepEqual(match, track));
    const dir = join(root, `staging-${track.id}`);
    await mkdir(dir);
    let extracting = performance.now();
    let downloading;
    let processing;
    const args = ['-I', '-u', '-m', 'yt_dlp', '--ignore-config', '--no-playlist', '--no-progress', '--no-simulate',
      '-f', 'bestaudio/best', '--embed-metadata', '-x', '--audio-format', 'm4a', '--ffmpeg-location', bin,
      '--print', 'before_dl:BENCH_DOWNLOAD %(id)s', '--print', 'post_process:BENCH_PROCESS %(id)s', '--print', 'after_move:BENCH_DONE %(id)s',
      '-o', join(dir, 'audio.%(ext)s'), `${origin}/${match.id}.m4a`];
    // The optimized path lets yt-dlp keep its lossless AAC handling. It skips the
    // redundant FFprobe subprocess when the final file is always fully decoded.
    await run(python, args, (data) => {
      if (!downloading && data.includes('BENCH_DOWNLOAD')) {
        downloading = performance.now();
        report('extractor setup and probe', downloading - extracting);
      }
      if (!processing && data.includes('BENCH_PROCESS')) {
        processing = performance.now();
        report('audio download', processing - downloading);
      }
      if (extracting && data.includes('BENCH_DONE')) {
        report('FFmpeg post-processing', performance.now() - processing);
        extracting = 0;
      }
    });
    const path = join(dir, 'audio.m4a');
    if (mode === 'baseline') {
      await measure('FFprobe', () => run(ffprobe, ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', path]));
    }
    await measure('artwork embedding (fixture)', () => embedCover(path));
    const tagged = await measure('metadata tagging and artwork read', () => run(python, ['-I', '-X', 'utf8', '-c', tagger, path, track.title, track.artist]));
    const metadata = JSON.parse(tagged);
    assert.ok(metadata.artwork_data_url, 'Artwork was lost.');
    await measure('FFmpeg full validation', () => run(ffmpeg, ['-nostdin', '-v', 'error', '-xerror', '-i', path, '-map', '0:a:0', '-f', 'null', '-']));
    await measure('library insertion (file + object)', async () => {
      const destination = join(root, `saved-${track.id}.m4a`);
      await rename(path, destination);
      ready.push({ id: track.id, ...metadata, path: destination });
    });
  }
  const concurrency = mode === 'baseline' ? 1 : 2;
  let next = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (next < playlist.length) await download(playlist[next++]);
  }));
  const elapsedMs = performance.now() - started;
  assert.equal(ready.length, playlist.length);
  const packetHash = (path) => run(ffmpeg, ['-v', 'error', '-i', path, '-map', '0:a:0', '-c:a', 'copy', '-f', 'hash', '-']);
  for (const track of ready) {
    assert.equal(await packetHash(track.path), await packetHash(join(root, `${track.id}.m4a`)), 'AAC audio was re-encoded.');
  }
  console.log(JSON.stringify({ mode, tracks: ready.length, concurrency, elapsedMs: Math.round(elapsedMs), audioPacketsUnchanged: true,
    stagesMs: Object.fromEntries(Object.entries(timings).map(([stage, ms]) => [stage, Math.round(ms)])) }, null, 2));
} finally {
  server.close();
  server.closeAllConnections();
  const verifiedRoot = await realpath(root);
  assert.equal(dirname(verifiedRoot), await realpath(tmpdir()));
  assert.ok(basename(verifiedRoot).startsWith('refract-import-benchmark-'));
  await rm(verifiedRoot, { recursive: true, force: true });
}
