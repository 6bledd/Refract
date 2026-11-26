import { invoke } from '@tauri-apps/api/core';
import { islandDefaults, islandKey, readIsland, sectionNames, type IslandMessage, type IslandSection, type MusicSnapshot } from './island-shared';

const icons: Record<string, string> = {
  home: 'M3 10l9-7 9 7v10h-6v-6H9v6H3z',
  applications: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z',
  music: 'M8 18V5l12-2v13M8 18c0 2-5 3-5 0s5-4 5 0zm12-2c0 2-5 3-5 0s5-4 5 0z',
  audio: 'M3 9h4l5-4v14l-5-4H3zm13 0a4 4 0 010 6m2-9a8 8 0 010 12',
  muted: 'M3 9h4l5-4v14l-5-4H3zm13 1l5 5m0-5l-5 5',
  productivity: 'M5 5h14v15H5zM8 5V3h8v2M8 10h8m-8 4h8',
  system: 'M3 4h18v13H3zm5 16h8m-4-3v3',
  pin: 'M9 3h6l-1 7 4 4H6l4-4zm3 11v7',
  close: 'M6 6l12 12M18 6L6 18',
  play: 'M8 5l12 7-12 7z',
  pause: 'M9 5v14m6-14v14',
  previous: 'M5 6v12m14-12L8 12l11 6z',
  next: 'M19 6v12M5 6l11 6-11 6z',
  repeat: 'M20 7H7a3 3 0 00-3 3m13-6l3 3-3 3M4 17h13a3 3 0 003-3M7 14l-3 3 3 3',
  shuffle: 'M4 6h3c4 0 6 12 10 12h3m-3-3l3 3-3 3M4 18h3c1 0 2-1 3-3m4-6c1-2 2-3 3-3h3m-3-3l3 3-3 3',
  shelf: 'M4 4h16l2 10v6H2v-6zm-2 10h6l2 2h4l2-2h6',
  settings: 'M12 9a3 3 0 100 6 3 3 0 000-6zM8 4l1 2h6l1-2 4 3-1 2 1 2h2v4h-2l-1 2 1 2-4 2-1-2H9l-1 2-4-2 1-2-1-2H2v-4h2l1-2-1-2z',
  bluetooth: 'M7 7l10 10-5 4V3l5 4L7 17',
  region: 'M8 3H3v5m13-5h5v5m0 8v5h-5m-8 0H3v-5',
  screenshot: 'M3 6h5l2-2h4l2 2h5v14H3zm9 4a3 3 0 100 6 3 3 0 000-6z',
  record: 'M12 3a9 9 0 100 18 9 9 0 000-18zm0 5a4 4 0 100 8 4 4 0 000-8z',
  colour: 'M5 19l2-6 9-9a2 2 0 013 3l-9 9zm7-11l4 4',
};

function icon(name: string) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.classList.add('svg-icon');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', icons[name]);
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.65');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.append(path);
  return svg;
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = '') {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function button(label: string, click: () => void, glyph?: string, compact = false) {
  const node = element('button');
  node.type = 'button';
  if (glyph) node.append(icon(glyph));
  if (!compact) node.append(element('span', '', label));
  node.ariaLabel = label;
  node.title = label;
  node.onclick = click;
  return node;
}

const shell = document.querySelector<HTMLElement>('#island')!;
const nav = document.querySelector<HTMLElement>('#island-nav')!;
const content = document.querySelector<HTMLElement>('#island-content')!;
const status = document.querySelector<HTMLElement>('#island-status')!;
const pin = document.querySelector<HTMLButtonElement>('#pin')!;
const dismiss = document.querySelector<HTMLButtonElement>('#dismiss')!;
const channel = new BroadcastChannel('refract-island-v1');
let musicSubscribed = false;
let draggingControl = false;
let externalControl = false;

function syncMusic() {
  const next = visible && !!updateMusic;
  if (next === musicSubscribed) return;
  musicSubscribed = next;
  channel.postMessage({ type: next ? 'subscribe' : 'unsubscribe' } satisfies IslandMessage);
}

function syncInteraction() {
  if (!visible) return;
  const searching = document.hasFocus() && document.activeElement?.matches('input[type=search]');
  void interact('control', draggingControl || externalControl || !!searching).catch(console.error);
}
let settings = readIsland(localStorage.getItem(islandKey));
let section: IslandSection = 'home';
let visible = false;
let pinned = false;
let statusTimer = 0;
let music: MusicSnapshot = { title: '', artist: '', time: 0, duration: 0, playing: false, lyrics: [], shuffle: false, repeat: false };
let updateMusic: (() => void) | undefined;
let refreshTimer = 0;
let cleanupView: (() => void) | undefined;
let viewGeneration = 0;
let shelf: string[] = [];
const pathsKey = 'glass-player-island-shortcuts';
let shortcuts: string[] = [];
try {
  const saved: unknown = JSON.parse(localStorage.getItem(pathsKey) ?? '[]');
  if (Array.isArray(saved)) shortcuts = saved.filter((value): value is string => typeof value === 'string').slice(0, 40);
} catch { /* The shortcuts can be re-added. */ }

function info(message: unknown) {
  status.textContent = String(message);
  status.hidden = false;
  window.clearTimeout(statusTimer);
  statusTimer = window.setTimeout(() => { status.hidden = true; }, 4500);
}

function desktop<T = void>(action: string, args: Record<string, unknown> = {}) {
  return invoke<T>('island_desktop_action', { action, ...args });
}

function action(name: string, args?: Record<string, unknown>) {
  void desktop(name, args).catch(info);
}

function interact(kind: string, active = true) {
  return invoke('island_interaction', { kind, active });
}

function send(name: string, value?: number) {
  channel.postMessage({ type: 'command', name, value } satisfies IslandMessage);
}

function applySettings() {
  const style = document.documentElement.style;
  style.setProperty('--accent', /^#[0-9a-f]{6}$/i.test(settings.accent) ? settings.accent : islandDefaults.accent);
  style.setProperty('--radius', `${settings.radius}px`);
  style.setProperty('--motion', `${settings.animation}ms`);
  style.setProperty('--opacity', String(settings.opacity / 100));
  if (settings.disabled.includes(section)) section = 'home';
  if (visible) render();
}

function updatePin(active: boolean) {
  pinned = active;
  pin.ariaPressed = String(active);
  pin.title = active ? 'Unpin Island' : 'Pin Island';
  pin.ariaLabel = pin.title;
}

pin.append(icon('pin'));
pin.onclick = () => { void interact('pin', !pinned).then(() => updatePin(!pinned)).catch(info); };
dismiss.append(icon('close'));
dismiss.onclick = () => { void interact('dismiss').catch(info); };

function phase(value: string) {
  shell.dataset.phase = value;
  if (value === 'shown' && !visible) {
    visible = true;
    render();
    channel.postMessage({ type: 'request-tint' } satisfies IslandMessage);
    void invoke<[boolean, boolean]>('island_status').then(([, pinState]) => updatePin(pinState)).catch(console.error);
  }
  if (value === 'hidden' && visible) {
    visible = false;
    viewGeneration++;
    cleanupView?.();
    cleanupView = undefined;
    updateMusic = undefined;
    window.clearInterval(refreshTimer);
    window.clearTimeout(statusTimer);
    status.hidden = true;
    content.replaceChildren();
    shell.style.removeProperty('--album-tint');
    syncMusic();
    draggingControl = externalControl = false;
    updatePin(false);
  }
}

function remaining(seconds: number) {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

function musicCard(expanded = false) {
  const node = element('section', `card music-card${expanded ? ' expanded' : ''}`);
  node.ariaLabel = 'Music';
  const track = element('div', 'track');
  const art = element('div', 'artwork');
  const image = element('img');
  image.alt = '';
  image.hidden = true;
  image.onerror = () => { image.hidden = true; };
  art.append(icon('music'), image);
  const title = element('div', 'track-title');
  const artist = element('p', 'track-artist');
  const meta = element('div', 'metadata');
  const details = element('div');
  details.append(title, artist);
  meta.append(art, details);
  const seek = element('input');
  seek.type = 'range';
  seek.min = '0';
  seek.max = '100';
  seek.step = '0.1';
  seek.ariaLabel = 'Playback position';
  seek.oninput = () => send('seek', seek.valueAsNumber);
  const timing = element('div', 'time');
  const elapsed = element('span');
  const duration = element('span');
  timing.append(elapsed, duration);
  const timeline = element('div');
  timeline.append(seek, timing);
  const controls = element('div', 'controls');
  const shuffle = button('Shuffle', () => send('shuffle'), 'shuffle', true);
  const play = button('Play', () => send('play'), 'play', true);
  play.dataset.play = 'play';
  const repeat = button('Repeat track', () => send('repeat'), 'repeat', true);
  controls.append(shuffle, button('Previous track', () => send('previous'), 'previous', true), play,
    button('Next track', () => send('next'), 'next', true), repeat);
  track.append(meta, timeline, controls);
  const lyric = element('div', 'lyrics');
  lyric.ariaLabel = 'Synchronised lyrics';
  const lines = [element('p', 'current'), element('p'), element('p')];
  lyric.append(...lines);
  const spectrum = element('canvas', 'visualizer');
  spectrum.width = 240;
  spectrum.height = 24;
  if (settings.visualizer) track.append(spectrum);
  const ctx = settings.visualizer ? spectrum.getContext('2d') : undefined;
  node.append(track, lyric);
  updateMusic = () => {
    title.textContent = music.title || 'No track selected';
    artist.textContent = music.artist;
    const artwork = music.artwork ?? '';
    if (image.getAttribute('src') !== artwork) {
      image.hidden = !artwork;
      if (artwork) image.src = artwork;
      else image.removeAttribute('src');
    }
    seek.disabled = !music.duration;
    if (!seek.matches(':active')) seek.value = String(music.duration ? music.time * 100 / music.duration : 0);
    elapsed.textContent = remaining(music.time);
    duration.textContent = remaining(music.duration);
    const playState = music.playing ? 'Pause' : 'Play';
    if (play.title !== playState) play.replaceChildren(icon(music.playing ? 'pause' : 'play'));
    play.title = play.ariaLabel = playState;
    shuffle.ariaPressed = String(music.shuffle);
    repeat.ariaPressed = String(music.repeat);
    lines.forEach((line, index) => { line.textContent = music.lyrics[index] ?? ''; });
    if (!music.lyrics.some(Boolean)) lines[0].textContent = 'No synced lyrics';
    if (ctx) {
      ctx.clearRect(0, 0, spectrum.width, spectrum.height);
      ctx.fillStyle = settings.accent;
      const values = music.levels ?? [];
      const width = spectrum.width / Math.max(1, values.length);
      values.forEach((value, index) => {
        const height = 2 + (music.playing ? Math.min(1, value) * 22 : 0);
        ctx.fillRect(index * width, 24 - height, Math.max(1, width - 2), height);
      });
    }
  };
  updateMusic();
  return node;
}

type Level = { volume: number; muted: boolean };
type Session = Level & { id: string; name: string };
type Mixer = Level & { output: string; sessions: Session[] };

function setLevel(input: HTMLInputElement, mute: HTMLButtonElement, value: Level) {
  if (!input.matches(':active') && document.activeElement !== input) input.value = String(value.volume);
  if (mute.ariaPressed !== String(value.muted)) mute.replaceChildren(icon(value.muted ? 'muted' : 'audio'));
  mute.ariaPressed = String(value.muted);
}

function volumeControls(label: string, session?: string) {
  const slider = element('input');
  slider.type = 'range';
  slider.min = '0';
  slider.max = '1';
  slider.step = '.01';
  slider.disabled = true;
  slider.ariaLabel = `${label} volume`;
  // Coalesce rapid slider input so a drag does not flood native audio calls.
  let pending = false;
  const setVolume = () => {
    if (pending) return;
    pending = true;
    window.setTimeout(() => {
      pending = false;
      if (slider.isConnected && visible) action('adjust', { text: session, volume: slider.valueAsNumber });
    }, 42);
  };
  slider.oninput = setVolume;
  const mute = button(`Mute ${label}`, () => {
    const next = mute.ariaPressed !== 'true';
    void desktop('adjust', { text: session, mute: next }).then(() => {
      mute.ariaPressed = String(next);
      mute.replaceChildren(icon(next ? 'muted' : 'audio'));
    }).catch(info);
  }, 'audio', true);
  mute.disabled = true;
  return {
    slider, mute,
    update: (level: Level) => {
      slider.disabled = mute.disabled = false;
      setLevel(slider, mute, level);
    },
  };
}

function poll(work: () => Promise<void>, interval: number) {
  let busy = false;
  const generation = viewGeneration;
  const tick = () => {
    if (!visible || busy) return;
    busy = true;
    void work().catch((error) => {
      if (generation === viewGeneration) info(error);
    }).finally(() => { busy = false; });
  };
  refreshTimer = window.setInterval(tick, interval);
  tick();
}

function audioCard(expanded = false) {
  const card = element('section', 'card audio-card');
  const master = volumeControls('System');
  const output = button('Windows sound output', () => action('sound'), 'system');
  output.className = 'outputs';
  card.append(master.mute, master.slider, output);
  const apps = element('section', 'card stack');
  const rows = new Map<string, { node: HTMLElement; update: (level: Level) => void }>();
  apps.append(element('h2', '', 'Application volume'));
  const empty = element('p', 'quiet', 'No audio sessions on the default device.');
  apps.append(empty);
  poll(async () => {
    const state = await desktop<Mixer>(expanded ? 'mixer' : 'master');
    if (!card.isConnected) return;
    master.update(state);
    output.lastElementChild!.textContent = state.output;
    output.title = `Choose sound output in Windows · ${state.output}`;
    empty.hidden = state.sessions.length > 0;
    for (const [id, row] of rows) {
      if (state.sessions.some((session) => session.id === id)) continue;
      row.node.remove();
      rows.delete(id);
    }
    for (const session of state.sessions) {
      let row = rows.get(session.id);
      if (!row) {
        const controls = volumeControls(session.name, session.id);
        const node = element('div', 'mixer-row');
        node.append(element('span', '', session.name), controls.slider, controls.mute);
        row = { node, update: controls.update };
        rows.set(session.id, row);
        apps.append(node);
      }
      row.update(session);
    }
  }, 2200);
  if (!expanded) return card;
  const wrapper = element('div', 'stack');
  wrapper.append(card, apps);
  return wrapper;
}

function basename(path: string) { return path.split(/[\\/]/).pop() ?? path; }

function updateShelf(paths: string[]) {
  shelf = paths;
  action('shelf', { paths });
  render();
}

function fileShelf() {
  const node = element('section', 'card shelf');
  node.ariaLabel = 'Temporary file shelf';
  node.append(icon('shelf'));
  if (!shelf.length) node.append(element('span', 'quiet', 'Drop files to keep them within reach'));
  shelf.forEach((path, index) => {
    const item = element('div', 'file');
    const open = button(basename(path), () => action('open', { text: path }));
    open.firstElementChild?.classList.add('file-name');
    open.title = path;
    item.append(open, button(`Remove ${basename(path)}`, () => updateShelf(shelf.filter((_, itemIndex) => itemIndex !== index)), 'close', true));
    node.append(item);
  });
  if (shelf.length > 1) node.append(button('Clear', () => updateShelf([])));
  return node;
}

type DesktopApp = { name: string; path: string | null; window: number | null };
const iconCache = new Map<string, Promise<string | null>>();
function attachIcon(node: HTMLElement, path: string) {
  if (iconCache.size >= 90) iconCache.clear();
  if (!iconCache.has(path)) iconCache.set(path, invoke<string | null>('island_icon', { path }).catch(() => null));
  void iconCache.get(path)?.then((source) => {
    if (!node.isConnected || !source) return;
    const image = element('img');
    image.alt = '';
    image.src = source;
    node.firstChild?.replaceWith(image);
  });
}

function applicationItem(app: DesktopApp, pinnedItem = false) {
  const node = element('div', 'app-item');
  const launch = button(app.name, () => {
    if (app.window) action('switch', { id: app.window });
    else if (app.path) action('open', { text: app.path });
  }, 'applications');
  launch.lastElementChild?.classList.add('app-label');
  node.append(launch);
  const path = app.path;
  if (path) {
    attachIcon(launch, path);
    const changePin = () => {
      if (pinnedItem) shortcuts = shortcuts.filter((item) => item !== path);
      else if (!shortcuts.includes(path) && shortcuts.length < 40) shortcuts.push(path);
      saveShortcuts();
      render();
    };
    if (pinnedItem || !shortcuts.includes(path)) node.append(button(pinnedItem ? `Unpin ${app.name}` : `Pin ${app.name}`, changePin, pinnedItem ? 'close' : 'pin', true));
  }
  if (pinnedItem && path) {
    node.draggable = true;
    node.ondragstart = (event) => {
      event.dataTransfer?.setData('application/x-refract-shortcut', path);
      externalControl = true;
      syncInteraction();
    };
    node.ondragend = () => { externalControl = false; syncInteraction(); };
    node.ondragover = (event) => {
      if (event.dataTransfer?.types.includes('application/x-refract-shortcut')) event.preventDefault();
    };
    node.ondrop = (event) => {
      const source = event.dataTransfer?.getData('application/x-refract-shortcut');
      if (!source || source === path || !shortcuts.includes(source)) return;
      event.preventDefault();
      const index = shortcuts.indexOf(path);
      shortcuts.splice(shortcuts.indexOf(source), 1);
      shortcuts.splice(index, 0, source);
      saveShortcuts();
      externalControl = false;
      syncInteraction();
      render();
    };
  }
  return node;
}

function saveShortcuts() { localStorage.setItem(pathsKey, JSON.stringify(shortcuts)); }

function searchApplications() {
  const card = element('section', 'card stack');
  const input = element('input', 'search');
  input.type = 'search';
  input.placeholder = 'Search Start menu shortcuts';
  input.ariaLabel = 'Search applications';
  const results = element('div', 'app-items');
  let timer = 0;
  let version = 0;
  input.addEventListener('input', () => {
    window.clearTimeout(timer);
    const query = input.value.trim();
    const current = ++version;
    results.replaceChildren();
    if (!query) return;
    timer = window.setTimeout(() => {
      void invoke<DesktopApp[]>('island_search', { query }).then((apps) => {
        if (current !== version || !results.isConnected) return;
        results.replaceChildren(...(apps.length ? apps.map((app) => applicationItem(app)) : [element('p', 'quiet', 'No matching shortcuts')]));
      }).catch((error) => { if (results.isConnected) info(error); });
    }, 190);
  });
  cleanupView = () => { window.clearTimeout(timer); };
  card.append(input, results);
  return card;
}

function applications() {
  const wrapper = element('div', 'stack');
  const pins = element('section', 'card pins stack');
  const items = element('div', 'app-items');
  pins.append(element('h2', '', 'Pinned applications'), items);
  items.append(...shortcuts.map((path) => applicationItem({ name: basename(path).replace(/\.(lnk|exe)$/i, ''), path, window: null }, true)));
  if (!shortcuts.length) items.append(element('p', 'quiet', 'Drop an app shortcut or pin an application below.'));
  const running = element('section', 'card stack');
  const windows = element('div', 'app-items');
  running.append(element('h2', '', 'Running applications'), windows);
  const update = () => {
    void desktop<DesktopApp[]>('running').then((apps) => {
      if (!windows.isConnected) return;
      windows.replaceChildren(...apps.map((app) => applicationItem(app)));
      if (!apps.length) windows.append(element('p', 'quiet', 'No application windows.'));
    }).catch(info);
  };
  running.firstElementChild?.append(' ', button('Refresh', update));
  wrapper.append(pins, searchApplications(), running);
  update();
  return wrapper;
}

type EyeDropper = { open: (options?: { signal: AbortSignal }) => Promise<{ sRGBHex: string }> };
const eyedropper = (window as Window & { EyeDropper?: new () => EyeDropper }).EyeDropper;

function quickActions() {
  const entries = [
    ['Windows settings', 'settings', 'settings'],
    ['Bluetooth', 'bluetooth', 'bluetooth'],
    ['Region capture', 'region', 'region'],
    ['Full screenshot', 'screenshot', 'screenshot'],
    ['Record app', 'record', 'record'],
    ['Display', 'display', 'system'],
  ];
  return entries.map(([label, id, glyph]) => {
    const item = button(label, () => action(id), glyph);
    if (id === 'record') item.title = 'Start or stop Xbox Game Bar recording for the active app (Win + Alt + R)';
    if (id === 'screenshot') item.title = 'Save a desktop screenshot to Windows Pictures';
    return item;
  });
}

function productivity() {
  const wrapper = element('div', 'stack');
  const tools = element('section', 'card action-row');
  tools.append(...quickActions().slice(2, 5));
  if (eyedropper) {
    const colorButton = button('Pick colour', () => {
      externalControl = true;
      syncInteraction();
      void new eyedropper().open().then(({ sRGBHex }) => {
        void desktop('copy', { text: sRGBHex }).then(() => info(`${sRGBHex} copied`)).catch(info);
      }).catch((error: unknown) => {
        if (!(error instanceof DOMException && error.name === 'AbortError')) info(error);
      }).finally(() => { externalControl = false; syncInteraction(); });
    }, 'colour');
    tools.append(colorButton);
  }
  wrapper.append(tools, fileShelf(), searchApplications());
  if (settings.clipboard) {
    const card = element('section', 'card stack');
    const header = element('div', 'action-row');
    const clips = element('div', 'clips');
    let previous = '';
    function showClips(items: string[]) {
      if (!clips.isConnected) return;
      const signature = JSON.stringify(items);
      if (signature === previous) return;
      previous = signature;
      clips.replaceChildren(...items.map((text) => button(text.replace(/\s+/g, ' ').slice(0, 170), () => {
        void desktop('copy', { text }).then(() => info('Copied')).catch(info);
      })));
      if (!items.length) clips.append(element('p', 'quiet', 'Copy text to add it here.'));
    }
    header.append(element('h2', '', 'Clipboard history'), button('Clear', () => {
      void desktop<string[]>('clearClipboard').then(showClips).catch(info);
    }));
    card.append(header, clips);
    wrapper.append(card);
    poll(async () => showClips(await desktop<string[]>('clipboard')), 1400);
  } else {
    wrapper.append(element('p', 'quiet', 'Enable clipboard history in RefractPlayer settings.'));
  }
  return wrapper;
}

type Metrics = { idle: number; total: number; memory: number; battery: number | null; charging: boolean; plugged_in: boolean };

function system() {
  const layout = element('div', 'system-grid');
  const time = element('section', 'card stack');
  const clock = element('p', 'clock');
  const month = element('h2');
  const calendar = element('div', 'calendar');
  time.append(clock, month, calendar);
  const card = element('section', 'card stack');
  const cpu = element('span');
  const ram = element('span');
  const battery = element('span');
  const metric = (label: string, value: HTMLElement) => {
    const line = element('div', 'metric');
    line.append(element('span', 'quiet', label), value);
    return line;
  };
  const batteryRow = metric('Battery', battery);
  batteryRow.hidden = true;
  card.append(metric('CPU', cpu), metric('Memory', ram), batteryRow, quickActions()[0]);
  layout.append(time, card);
  let lastDate = '';
  let previous: Metrics | undefined;
  poll(async () => {
    const now = new Date();
    clock.textContent = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    if (lastDate !== now.toDateString()) {
      lastDate = now.toDateString();
      month.textContent = now.toLocaleDateString([], { month: 'long', year: 'numeric' });
      const first = new Date(now.getFullYear(), now.getMonth(), 1);
      const days = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
      const names = Array.from({ length: 7 }, (_, index) =>
        element('span', 'quiet', new Date(2024, 0, index + 1).toLocaleDateString([], { weekday: 'short' })));
      const leading = (first.getDay() + 6) % 7;
      calendar.replaceChildren(...names, ...Array.from({ length: leading }, () => element('span')));
      for (let day = 1; day <= days; day++) {
        const cell = element('span', '', String(day));
        if (day === now.getDate()) cell.setAttribute('aria-current', 'date');
        calendar.append(cell);
      }
    }
    const sample = await desktop<Metrics>('system');
    if (!card.isConnected) return;
    const delta = sample.total - (previous?.total ?? sample.total);
    cpu.textContent = delta > 0 && previous ? `${Math.round(100 * (1 - (sample.idle - previous.idle) / delta))}%` : 'Sampling…';
    previous = sample;
    ram.textContent = `${sample.memory}%`;
    batteryRow.hidden = sample.battery === null;
    battery.textContent = `${sample.battery}%${sample.charging ? ' · Charging' : sample.plugged_in ? ' · Plugged in' : ''}`;
  }, 2000);
  return layout;
}

function home() {
  const grid = element('div', 'home');
  const enabled = (name: IslandSection) => !settings.disabled.includes(name);
  if (enabled('music')) grid.append(musicCard());
  if (enabled('system') || enabled('productivity')) {
    const quick = element('div', 'quick');
    const entries = quickActions();
    if (enabled('system')) quick.append(entries[0], entries[1], entries[5]);
    if (enabled('productivity')) quick.append(entries[2], entries[3], entries[4]);
    grid.append(quick);
  }
  if (enabled('audio')) grid.append(audioCard());
  if (enabled('productivity')) grid.append(fileShelf());
  if (!grid.children.length) grid.append(element('p', 'card empty-home', 'Choose modules in RefractPlayer settings.'));
  return grid;
}

function render() {
  viewGeneration++;
  cleanupView?.();
  cleanupView = undefined;
  updateMusic = undefined;
  window.clearInterval(refreshTimer);
  nav.replaceChildren(...settings.sections.filter((name) => !settings.disabled.includes(name)).map((name) => {
    const tab = button(sectionNames[name], () => {
      if (section === name) return;
      section = name;
      render();
    }, name);
    if (name === section) tab.setAttribute('aria-current', 'page');
    return tab;
  }));
  const build = {
    home, applications, music: () => musicCard(true), audio: () => audioCard(true), productivity, system,
  };
  content.replaceChildren(build[section]());
  syncMusic();
  content.scrollTop = 0;
}

channel.onmessage = ({ data }: MessageEvent<IslandMessage>) => {
  if (data.type === 'request' && musicSubscribed) channel.postMessage({ type: 'subscribe' } satisfies IslandMessage);
  if (data.type === 'tint' && visible) {
    if (/^\d{1,3} \d{1,3} \d{1,3}$/.test(data.value)) shell.style.setProperty('--album-tint', `rgb(${data.value})`);
    else shell.style.removeProperty('--album-tint');
  }
  if (data.type !== 'snapshot' || !musicSubscribed) return;
  music = { ...data.snapshot, artwork: data.snapshot.artwork ?? music.artwork };
  updateMusic?.();
};

window.addEventListener('storage', (event) => {
  if (event.key !== islandKey) return;
  settings = readIsland(event.newValue);
  applySettings();
  if (musicSubscribed) channel.postMessage({ type: 'request' } satisfies IslandMessage);
});
window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') void interact('dismiss').catch(info);
});
shell.addEventListener('pointerdown', (event) => {
  if (!(event.target instanceof HTMLInputElement)) return;
  const input = event.target;
  if (input.type === 'search') {
    void interact('focus').then(() => { input.focus(); syncInteraction(); }).catch(info);
  }
  if (input.type === 'range') {
    draggingControl = true;
    input.setPointerCapture(event.pointerId);
    syncInteraction();
  }
});
for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  window.addEventListener(event, () => {
    if (!draggingControl) return;
    draggingControl = false;
    syncInteraction();
  });
}
shell.addEventListener('focusin', syncInteraction);
shell.addEventListener('focusout', () => queueMicrotask(syncInteraction));
window.addEventListener('blur', () => {
  draggingControl = false;
  syncInteraction();
});
applySettings();
window.addEventListener('refract-island-phase', (event) => phase((event as CustomEvent<string>).detail));
type FileDrop =
  | { type: 'leave' }
  | { type: 'over'; position: { x: number; y: number } }
  | { type: 'drop'; position: { x: number; y: number }; paths: string[] };
window.addEventListener('refract-island-drag', (event) => {
  const { detail: payload } = event as CustomEvent<FileDrop>;
  const target = content.querySelector<HTMLElement>(section === 'applications' ? '.pins' : '.shelf');
  if (!target || !visible) return;
  if (payload.type === 'leave') { target.classList.remove('is-drop'); return; }
  const bounds = target.getBoundingClientRect();
  const x = payload.position.x / devicePixelRatio;
  const y = payload.position.y / devicePixelRatio;
  const inside = x >= bounds.left && x < bounds.right && y >= bounds.top && y < bounds.bottom;
  target.classList.toggle('is-drop', inside && payload.type === 'over');
  if (!inside || payload.type !== 'drop') return;
  if (section === 'applications') {
    const apps = payload.paths.filter((path) => /\.(lnk|exe)$/i.test(path));
    if (!apps.length) { info('Drop a Windows shortcut or executable.'); return; }
    shortcuts = [...new Set([...shortcuts, ...apps])].slice(0, 40);
    saveShortcuts();
    render();
  } else {
    updateShelf([...new Set([...shelf, ...payload.paths])].slice(0, 40));
  }
});
const [initialShelf, [shown]] = await Promise.all([
  desktop<string[]>('shelf'),
  invoke<[boolean, boolean]>('island_status'),
]);
shelf = initialShelf;
if (visible && shelf.length) render();
if (shown) requestAnimationFrame(() => phase('shown'));
window.addEventListener('pagehide', () => {
  phase('hidden');
  channel.close();
}, { once: true });
