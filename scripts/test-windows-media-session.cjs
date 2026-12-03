// Exercise the player-to-SMTC bridge without requiring a live Windows session.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');

const calls = [];
let command;
let observer;
let now = 0;
const mocks = {
  '@tauri-apps/api/core': { invoke: async (name, args) => { calls.push({ name, args }); } },
  '@tauri-apps/api/event': { listen: async (_name, handler) => { command = handler; } },
};
const source = fs.readFileSync('src/windows-media-session.ts', 'utf8');
const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
const moduleObject = { exports: {} };
const MutationObserver = class { constructor(callback) { observer = callback; } observe() {} };
new Function('require', 'exports', 'module', 'MutationObserver', 'performance', js)(
  (name) => mocks[name], moduleObject.exports, moduleObject, MutationObserver, { now: () => now },
);
const events = new Map();
const audio = {
  dataset: {}, currentSrc: '', currentTime: 0, duration: NaN, paused: true, ended: false,
  addEventListener(name, callback) { events.set(name, callback); },
  play() { this.paused = false; return Promise.resolve(); },
  pause() { this.paused = true; },
};
let track;
const advances = [];
const flush = () => new Promise((resolve) => setImmediate(resolve));
(async () => {
  moduleObject.exports.setupWindowsMediaSession(audio, () => track, (direction) => advances.push(direction));
  await flush();
  assert.equal(calls.find((call) => call.name === 'smtc_update').args.state, 'stopped');
  track = { title: '', name: 'Local filename', artist: 'Artist', album: 'Album' };
  audio.dataset.cover = 'data:image/png;base64,aGVsbG8=';
  audio.currentSrc = 'blob:track'; audio.duration = 120; audio.currentTime = 12; audio.paused = false;
  events.get('loadstart')(); events.get('playing')();
  await flush(); await flush();
  const metadata = calls.filter((call) => call.name === 'smtc_metadata').at(-1).args;
  assert.deepEqual(metadata, { title: 'Local filename', artist: 'Artist', album: 'Album', artwork: 'aGVsbG8=' });
  assert.deepEqual(calls.filter((call) => call.name === 'smtc_update').at(-1).args, { state: 'playing', position: 12, duration: 120 });
  now = 1500; audio.currentTime = 13.5; events.get('seeked')(); await flush();
  assert.equal(calls.filter((call) => call.name === 'smtc_update').at(-1).args.position, 13.5);
  command({ payload: ['seek', 200] }); assert.equal(audio.currentTime, 120);
  events.get('seeked')(); await flush();
  assert.equal(calls.filter((call) => call.name === 'smtc_update').at(-1).args.position, 120);
  command({ payload: ['previous', 0] }); command({ payload: ['next', 0] }); assert.deepEqual(advances, [-1, 1]);
  command({ payload: ['pause', 0] }); assert.equal(audio.paused, true);
  events.get('pause')(); await flush();
  assert.equal(calls.filter((call) => call.name === 'smtc_update').at(-1).args.state, 'paused');
  command({ payload: ['play', 0] }); assert.equal(audio.paused, false);
  track = { title: 'Second song', artist: 'Second artist', album: 'Second album' };
  delete audio.dataset.cover; events.get('loadstart')(); await flush(); await flush();
  assert.deepEqual(calls.filter((call) => call.name === 'smtc_metadata').at(-1).args,
    { title: 'Second song', artist: 'Second artist', album: 'Second album', artwork: null });
  track = undefined; delete audio.dataset.cover; observer(); await flush(); await flush();
  assert.equal(calls.filter((call) => call.name === 'smtc_metadata').at(-1).args.title, '');
  console.log('SMTC bridge metadata, artwork, timeline and transport commands passed');
})().catch((error) => { console.error(error); process.exitCode = 1; });
