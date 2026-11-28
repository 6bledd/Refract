import { createPlayerIcon } from './player-icons';
import { artworkAccent, artworkGlow } from './artwork-colour';
import { createNotchMask } from './island-mask';
import { createArtworkVisualizer, type VisualizerColor } from './artwork-visualizer';
import { buildLyricLines, createLyricRenderer, scrollToLyric } from './lyric-renderer';
import { bindSeekVisual } from './player-seek';
import { invoke } from '@tauri-apps/api/core';
import { islandDefaults, islandKey, readIsland, sectionNames, type IslandMessage, type IslandSection, type MusicSnapshot } from './island-shared';

function icon(name: string) {
  const svg = createPlayerIcon(name);
  svg.classList.add('svg-icon');
  svg.dataset.icon = name;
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
  node.className = 'glass-btn';
  if (glyph) node.append(icon(glyph));
  if (!compact) node.append(element('span', '', label));
  node.ariaLabel = label;
  if (compact) node.dataset.tooltip = label;
  node.onclick = click;
  return node;
}

const shell = document.querySelector<HTMLElement>('#island')!;
const nav = document.querySelector<HTMLElement>('#island-nav')!;
const content = document.querySelector<HTMLElement>('#island-content')!;
const status = document.querySelector<HTMLElement>('#island-status')!;
const pin = document.querySelector<HTMLButtonElement>('#pin')!;
const dismiss = document.querySelector<HTMLButtonElement>('#dismiss')!;
const tooltip = document.querySelector<HTMLElement>('#island-tooltip')!;
let tooltipTarget: HTMLElement | undefined;
let tooltipTimer = 0;

function hideTooltip() {
  clearTimeout(tooltipTimer);
  tooltipTarget = undefined;
  tooltip.hidden = true;
}

function showTooltip(target: EventTarget | null) {
  const control = target instanceof Element ? target.closest<HTMLElement>('[data-tooltip]') : null;
  if (control === tooltipTarget) return;
  hideTooltip();
  if (!control?.dataset.tooltip) return;
  tooltipTarget = control;
  tooltipTimer = window.setTimeout(() => {
    if (!control.isConnected || !control.dataset.tooltip) return;
    tooltip.textContent = control.dataset.tooltip;
    tooltip.hidden = false;
    const bounds = shell.getBoundingClientRect();
    const anchor = control.getBoundingClientRect();
    const width = tooltip.offsetWidth;
    const height = tooltip.offsetHeight;
    const below = anchor.bottom - bounds.top + 7;
    const x = (anchor.left + anchor.right) / 2 - bounds.left - width / 2;
    tooltip.style.left = `${Math.max(8, Math.min(bounds.width - width - 8, x))}px`;
    tooltip.style.top = `${below + height + 8 <= bounds.height ? below : Math.max(8, anchor.top - bounds.top - height - 7)}px`;
  }, 450);
}

shell.addEventListener('pointerover', (event) => showTooltip(event.target));
shell.addEventListener('pointerleave', hideTooltip);
shell.addEventListener('pointerdown', hideTooltip);
shell.addEventListener('focusin', (event) => {
  if (event.target instanceof Element && event.target.matches(':focus-visible')) showTooltip(event.target);
});
shell.addEventListener('focusout', hideTooltip);
content.addEventListener('scroll', hideTooltip, { passive: true });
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
  const editing = document.hasFocus() && document.activeElement?.matches('input:is([type=search], [type=text], [type=password], :not([type]))');
  void interact('control', draggingControl || externalControl || !!editing).catch(console.error);
}
let settings = readIsland(localStorage.getItem(islandKey));
let section: IslandSection = 'home';
let visible = false;
let pinned = false;
let statusTimer = 0;
let music: MusicSnapshot = {
  title: '', artist: '', time: 0, duration: 0, playing: false, lyrics: [],
  lyricStyle: 'classic', lyricOffset: 0, shuffle: false, repeat: false,
};
let spectrumSamples: Uint8Array | null = null;
const neutralVisualizer = { red: 240, green: 243, blue: 250 };
let visualizerColor: VisualizerColor = neutralVisualizer;
let albumTint = '';
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
let snapshotTime = 0;
let updateMusic: (() => void) | undefined;
let refreshTimer = 0;
let cleanupView: (() => void) | undefined;
let viewGeneration = 0;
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
  style.setProperty('--idle-accent', /^#[0-9a-f]{6}$/i.test(settings.accent) ? settings.accent : islandDefaults.accent);
  updateNotch();
  style.setProperty('--motion', `${settings.animation}ms`);
  const opacity = Number(settings.opacity);
  style.setProperty('--island-opacity', String(Number.isFinite(opacity) ? Math.max(0, Math.min(100, opacity)) / 100 : 1));
  if (settings.disabled.includes(section)) section = 'home';
  if (visible) render();
}

let notchKey = '';
function updateNotch() {
  const { width, height } = shell.getBoundingClientRect();
  if (!width || !height) return;
  const radius = Math.max(0, Math.min(48, Number(settings.radius) || 0));
  const dpr = window.devicePixelRatio || 1;
  const key = [width, height, radius, dpr].join(':');
  if (key === notchKey) return;
  notchKey = key;
  // Use the same proportions as the Windows input region.
  const shoulder = Math.min(radius * .75, width / 8);
  const bottom = Math.min(radius * 1.8, width / 2 - shoulder, height - shoulder);
  const matte = radius ? createNotchMask(width, height, dpr, shoulder, bottom) : undefined;
  if (matte) shell.style.maskImage = `url("${matte}")`;
  else shell.style.removeProperty('mask-image');
  shell.style.setProperty('--shoulder', `${shoulder}px`);
  shell.style.setProperty('--bottom-curve', `${bottom}px`);
}

const notchObserver = new ResizeObserver(updateNotch);
notchObserver.observe(shell);

const themeKeys = ['glass-player-ui-transparency', 'glass-player-ui-blur', 'glass-player-background-transparency', 'glass-player-background-blur'];
function applyPlayerTheme() {
  const [uiTransparency, uiBlur, backgroundTransparency, backgroundBlur] = themeKeys;
  const read = (key: string, fallback: number, max: number) => {
    const value = Number(localStorage.getItem(key) ?? fallback);
    return Number.isFinite(value) ? Math.max(0, Math.min(max, value)) : fallback;
  };
  const uiOpacity = (100 - read(uiTransparency, 88, 100)) / 12;
  const backgroundVisibility = 1 - read(backgroundTransparency, 0, 100) / 100;
  const style = document.documentElement.style;
  style.setProperty('--ui-blur', `${read(uiBlur, 24, 48) * Math.min(1, uiOpacity)}px`);
  style.setProperty('--background-blur', `${read(backgroundBlur, 24, 48) * Math.min(1, backgroundVisibility * 100 / 12)}px`);
  style.setProperty('--player-background-visibility', String(backgroundVisibility));
  style.setProperty('--ui-panel-alpha', String(Math.min(1, .04 * uiOpacity)));
  style.setProperty('--ui-card-alpha', String(Math.min(1, .075 * uiOpacity)));
  style.setProperty('--ui-control-alpha', String(Math.min(1, .09 * uiOpacity)));
  style.setProperty('--ui-primary-alpha', String(Math.min(1, .2 * uiOpacity)));
}

function applyArtworkTint(value: string) {
  albumTint = value;
  const hasTint = /^\d{1,3} \d{1,3} \d{1,3}$/.test(value);
  shell.toggleAttribute('data-album-accent', hasTint);
  if (!hasTint) {
    shell.style.removeProperty('--album-accent');
    shell.style.removeProperty('--album-glow');
    visualizerColor = neutralVisualizer;
    return;
  }
  const [red, green, blue] = value.split(' ').map(Number);
  visualizerColor = artworkAccent(red, green, blue);
  const accent = visualizerColor;
  shell.style.setProperty('--album-accent', `rgb(${accent.red} ${accent.green} ${accent.blue})`);
  const glowEnabled = localStorage.getItem('glass-player-ambient-artwork-glow') !== 'false';
  if (glowEnabled) shell.style.setProperty('--album-glow', artworkGlow(red, green, blue));
  else shell.style.removeProperty('--album-glow');
}

function updatePin(active: boolean) {
  pinned = active;
  pin.ariaPressed = String(active);
  pin.ariaLabel = pin.dataset.tooltip = active ? 'Unpin Island' : 'Pin Island';
}

pin.append(icon('pin'));
pin.onclick = () => { void interact('pin', !pinned).then(() => updatePin(!pinned)).catch(info); };
dismiss.append(icon('close'));
dismiss.onclick = () => { void interact('dismiss').catch(info); };

function phase(value: string) {
  shell.dataset.phase = value;
  if (value !== 'shown') hideTooltip();
  if (value === 'shown' && !visible) {
    updateNotch();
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
    applyArtworkTint('');
    shell.style.removeProperty('--album-cover');
    shell.classList.remove('has-album-cover');
    spectrumSamples = null;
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
  const art = element('div', 'artwork artwork-placeholder');
  const artWrap = element('div', 'artwork-visualizer-wrap');
  artWrap.append(art);
  const image = element('img');
  image.alt = '';
  image.hidden = true;
  image.onerror = () => { image.hidden = true; };
  art.append(icon('music'), image);
  const title = element('h2', 'track-title');
  const artist = element('p', 'track-artist');
  const meta = element('div', 'metadata');
  const details = element('div', 'track-info');
  details.append(title, artist);
  meta.append(artWrap, details);
  const seek = element('input');
  seek.type = 'range';
  seek.min = '0';
  seek.max = '100';
  seek.step = '0.1';
  seek.ariaLabel = 'Playback position';
  seek.className = 'seek-slider';
  const seekControl = element('div', 'seek-control');
  seekControl.innerHTML = `<svg class="seek-waveform" viewBox="0 0 1000 48" preserveAspectRatio="none" aria-hidden="true">
              <path class="seek-wave-base" d="M0 24 Q20 13 40 24 T80 24 T120 24 T160 24 T200 24 T240 24 T280 24 T320 24 T360 24 T400 24 T440 24 T480 24 T520 24 T560 24 T600 24 T640 24 T680 24 T720 24 T760 24 T800 24 T840 24 T880 24 T920 24 T960 24 T1000 24" />
              <path class="seek-wave-progress" d="M0 24 Q20 13 40 24 T80 24 T120 24 T160 24 T200 24 T240 24 T280 24 T320 24 T360 24 T400 24 T440 24 T480 24 T520 24 T560 24 T600 24 T640 24 T680 24 T720 24 T760 24 T800 24 T840 24 T880 24 T920 24 T960 24 T1000 24" />
            </svg><span class="seek-wave-dot" aria-hidden="true"></span>`;
  seekControl.append(seek);
  const seekVisual = bindSeekVisual(seekControl);
  seek.oninput = () => {
    seekVisual.update(seek.valueAsNumber);
    send('seek', seek.valueAsNumber);
  };
  const timing = element('div', 'time');
  const elapsed = element('span');
  const duration = element('span');
  timing.append(elapsed, duration);
  const timeline = element('div');
  timeline.append(seekControl, timing);
  const controls = element('div', 'controls');
  const shuffle = button('Shuffle', () => send('shuffle'), 'shuffle', true);
  const transport = (label: string, command: 'previous' | 'play' | 'next') => {
    const control = button(label, () => send(command), undefined, true);
    control.classList.add('transport-button');
    control.append(icon(command));
    return control;
  };
  const play = transport('Play', 'play');
  play.classList.add('transport-play', 'primary');
  const repeat = button('Repeat track', () => send('repeat'), 'repeat', true);
  controls.append(shuffle, transport('Previous track', 'previous'), play, transport('Next track', 'next'), repeat);
  track.append(meta, timeline, controls);
  const lyric = element('div', 'lyrics lyrics-screen');
  lyric.ariaLabel = 'Synchronised lyrics';
  const emptyLyrics = element('p', 'quiet', 'No synced lyrics');
  const lyricList = element('div', 'lyrics-word-list');
  lyric.append(lyricList, emptyLyrics);
  let renderedWords: MusicSnapshot['lyrics'];
  let lyricLines: HTMLElement[] = [];
  let lyrics = createLyricRenderer([], [], []);
  const spectrum = element('canvas', 'artwork-visualizer');
  spectrum.ariaHidden = 'true';
  if (settings.visualizer) artWrap.prepend(spectrum);
  const drawVisualizer = settings.visualizer ? createArtworkVisualizer(spectrum, art) : undefined;
  let frame = 0;
  let lyricPositioned = false;
  const drawFrame = (now: number) => {
    frame = 0;
    const elapsed = music.playing ? (now - snapshotTime) / 1000 : 0;
    const playback = music.time + elapsed;
    const { activeLine, lineChanged } = lyrics.update(playback - music.lyricOffset, music.lyricStyle, reducedMotion.matches);
    if (lineChanged && lyricLines.length) {
      scrollToLyric(lyricList, lyricLines[activeLine], lyricPositioned && !reducedMotion.matches);
      lyricPositioned = true;
    }
    if (!seek.matches(':active')) seekVisual.update(music.duration ? playback * 100 / music.duration : 0);
    drawVisualizer?.(music.playing ? spectrumSamples : null, visualizerColor, !music.playing);
    if (music.playing) frame = requestAnimationFrame(drawFrame);
  };
  cleanupView = () => {
    cancelAnimationFrame(frame);
    seekVisual.dispose();
  };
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
    if (play.ariaLabel !== playState) play.replaceChildren(icon(music.playing ? 'pause' : 'play'));
    play.dataset.tooltip = play.ariaLabel = playState;
    artWrap.classList.toggle('is-playing', music.playing);
    shuffle.ariaPressed = String(music.shuffle);
    repeat.ariaPressed = String(music.repeat);
    if (lyric.dataset.lyricStyle !== music.lyricStyle) lyrics.reset();
    lyric.dataset.lyricStyle = music.lyricStyle;
    if (music.lyrics !== renderedWords) {
      renderedWords = music.lyrics;
      const words = renderedWords ?? [];
      const rendered = buildLyricLines(words);
      lyricLines = rendered.lyricLineElements;
      lyrics = createLyricRenderer(words, rendered.lyricWordElements, lyricLines);
      lyricList.replaceChildren(rendered.fragment);
      lyricList.hidden = !lyricLines.length;
      emptyLyrics.hidden = !!lyricLines.length;
      lyricPositioned = false;
    }
    if (!frame) frame = requestAnimationFrame(drawFrame);
  };
  updateMusic();
  return node;
}

type Level = { volume: number; muted: boolean };
type Session = Level & { id: string; name: string; path: string | null };
type Mixer = Level & { output: string; sessions: Session[] };

function setLevel(input: HTMLInputElement, mute: HTMLButtonElement, value: Level) {
  if (!input.matches(':active') && document.activeElement !== input) input.value = String(value.volume);
  if (mute.ariaPressed !== String(value.muted)) mute.replaceChildren(icon(value.muted ? 'muted' : 'audio'));
  mute.ariaPressed = String(value.muted);
}

function volumeControls(label: string, session?: string) {
  const slider = element('input', 'glass-range');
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
  output.classList.add('outputs');
  card.append(master.mute, master.slider, output);
  const apps = element('section', 'card application-mixer');
  const rows = new Map<string, { node: HTMLElement; update: (level: Level) => void; identity: HTMLElement; app: DesktopApp }>();
  apps.append(element('h2', '', 'Application volume'));
  const empty = element('p', 'quiet', 'No audio sessions on the default device.');
  apps.append(empty);
  poll(async () => {
    const state = await desktop<Mixer>(expanded ? 'mixer' : 'master');
    if (!card.isConnected) return;
    master.update(state);
    output.lastElementChild!.textContent = state.output;
    output.dataset.tooltip = `Choose sound output in Windows · ${state.output}`;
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
        const identity = element('div', 'mixer-identity');
        identity.append(icon('applications'), element('span', 'mixer-name app-label', session.name));
        controls.mute.classList.add('mixer-mute');
        node.append(identity, controls.slider, controls.mute);
        row = { node, update: controls.update, identity, app: { name: session.name, path: session.path, window: null } };
        rows.set(session.id, row);
        apps.append(node);
        attachIcon(identity, row.app);
      }
      if (row.app.name !== session.name || row.app.path !== session.path) {
        row.app = { name: session.name, path: session.path, window: null };
        row.identity.querySelector('.app-label')!.textContent = session.name;
        row.identity.dataset.tooltip = session.name;
        attachIcon(row.identity, row.app);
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

function quickNote() {
  const card = element('section', 'card quick-note');
  const input = element('input', 'glass-input');
  input.type = 'text';
  input.placeholder = 'Paste a link or write a note';
  input.ariaLabel = 'Links and notes';
  input.value = localStorage.getItem('refract-island-quick-note') ?? '';
  input.addEventListener('input', () => localStorage.setItem('refract-island-quick-note', input.value));
  card.append(input);
  return card;
}

type DesktopApp = { name: string; path: string | null; window: number | null };
type AppIdentity = { name: string | null; pixels: string | null };
const iconCache = new Map<string, Promise<{ name: string | null; image: string | null }>>();
const pendingIcons: (() => void)[] = [];
let activeIcons = 0;
async function loadIdentity(app: DesktopApp): Promise<AppIdentity> {
  if (activeIcons >= 4) await new Promise<void>((resolve) => pendingIcons.push(resolve));
  activeIcons++;
  try {
    return await invoke<AppIdentity>('island_icon', { path: app.path, id: app.window });
  } finally {
    activeIcons--;
    pendingIcons.shift()?.();
  }
}
function attachIcon(node: HTMLElement, app: DesktopApp) {
  if (!app.path && !app.window) return;
  const key = app.window ? `window:${app.window}:${app.path ?? ''}` : `path:${app.path}`;
  let identity = iconCache.get(key);
  if (!identity) {
    identity = loadIdentity(app).then(({ name, pixels }) => {
      if (!pixels) return { name, image: null };
      const binary = atob(pixels);
      if (binary.length !== 64 * 64 * 4) return { name, image: null };
      const rgba = Uint8ClampedArray.from(binary, (value) => value.charCodeAt(0));
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 64;
      const context = canvas.getContext('2d');
      if (!context) return { name, image: null };
      context.putImageData(new ImageData(rgba, 64, 64), 0, 0);
      return { name, image: canvas.toDataURL('image/png') };
    }).catch(() => ({ name: null, image: null }));
    if (iconCache.size >= 90) iconCache.delete(iconCache.keys().next().value!);
    iconCache.set(key, identity);
  }
  void identity.then(({ name, image }) => {
    if (!node.isConnected) return;
    if (name) {
      const label = node.querySelector<HTMLElement>('.app-label');
      if (label) label.textContent = name;
      node.ariaLabel = name;
      node.dataset.tooltip = name;
    }
    if (image) {
      const picture = element('img');
      picture.alt = '';
      picture.src = image;
      node.firstChild?.replaceWith(picture);
    }
  });
}

function applicationItem(app: DesktopApp, pinnedItem = false) {
  const node = element('div', 'app-item');
  const launch = button(app.name, () => {
    if (app.window) action('switch', { id: app.window });
    else if (app.path) action('open', { text: app.path });
  }, 'applications');
  launch.classList.add('app-launch');
  launch.dataset.tooltip = app.name;
  launch.lastElementChild?.classList.add('app-label');
  attachIcon(launch, app);
  node.append(launch);
  const path = app.path;
  if (path) {
    const changePin = () => {
      if (pinnedItem) shortcuts = shortcuts.filter((item) => item !== path);
      else if (!shortcuts.includes(path) && shortcuts.length < 40) shortcuts.push(path);
      saveShortcuts();
      render();
    };
    if (pinnedItem || !shortcuts.includes(path)) {
      const pinAction = button(pinnedItem ? `Unpin ${app.name}` : `Pin ${app.name}`, changePin, pinnedItem ? 'close' : 'pin', true);
      pinAction.classList.add('app-pin');
      node.append(pinAction);
    }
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
  const card = element('section', 'app-search-panel stack');
  const input = element('input', 'search glass-input');
  const field = element('div', 'app-search');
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
  field.append(icon('search'), input);
  card.append(field, results);
  return card;
}

function applications() {
  const wrapper = element('div', 'stack');
  const pins = element('section', 'card pins stack');
  const items = element('div', 'app-items');
  pins.append(element('h2', '', 'Pinned applications'), items);
  items.append(...shortcuts.map((path) => applicationItem({ name: basename(path).replace(/\.(lnk|exe)$/i, ''), path, window: null }, true)));
  if (!shortcuts.length) {
    pins.classList.add('pins-empty');
    items.append(element('p', 'quiet', 'Pin your favourite apps for one-click access. Drag an app shortcut here, or pin it from Running applications.'));
  }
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
  const runningHeader = element('div', 'app-section-heading');
  runningHeader.append(running.firstElementChild!, button('Refresh', update));
  running.prepend(runningHeader);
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
    ['OBS Studio', 'obs', 'record'],
    ['Display', 'display', 'system'],
  ];
  return entries.map(([label, id, glyph]) => {
    const item = button(label, () => {
      if (id === 'obs') {
        if (section !== 'productivity') { section = 'productivity'; render(); }
        const panel = recordingStatus();
        content.querySelector('.productivity-tools')?.after(panel);
        panel.scrollIntoView({ block: 'nearest' });
      } else action(id);
    }, glyph);
    item.classList.add('quick-action');
    if (id === 'obs') item.dataset.tooltip = 'Connect to OBS Studio using its WebSocket server';
    if (id === 'screenshot') item.dataset.tooltip = 'Save a desktop screenshot to Windows Pictures';
    return item;
  });
}

function productivity() {
  const wrapper = element('div', 'stack');
  const tools = element('section', 'card productivity-tools');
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
    colorButton.classList.add('quick-action');
    tools.append(colorButton);
  }
  wrapper.append(tools, quickNote(), searchApplications());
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
    const card = element('section', 'card clipboard-disabled');
    card.append(icon('shelf'), element('div', 'clipboard-copy', 'Clipboard history'), element('p', 'quiet', 'Keep copied text close at hand.'), button('Enable', () => channel.postMessage({ type: 'enable-clipboard' } satisfies IslandMessage), 'settings'));
    wrapper.append(card);
  }
  return wrapper;
}

let obsSocket: WebSocket | undefined;
let obsRequest = 0;
const obsRequests = new Map<string, (value: any) => void>();
let obsPanel: HTMLElement | undefined;
let obsReplayEnabled = false;
function obsSend(requestType: string, requestData: Record<string, unknown> = {}) {
  if (!obsSocket || obsSocket.readyState !== WebSocket.OPEN) return Promise.reject(new Error('Connect to OBS first.'));
  const requestId = `refract-${++obsRequest}`;
  return new Promise<any>((resolve, reject) => {
    const timer = window.setTimeout(() => { obsRequests.delete(requestId); reject(new Error('OBS did not respond.')); }, 4500);
    obsRequests.set(requestId, (response) => {
      clearTimeout(timer);
      if (response.requestStatus?.result) resolve(response.responseData ?? {});
      else reject(new Error(`${requestType} failed${response.requestStatus?.code ? ` (OBS code ${response.requestStatus.code})` : ''}${response.requestStatus?.comment ? `: ${response.requestStatus.comment}` : '.'}`));
    });
    obsSocket!.send(JSON.stringify({ op: 6, d: { requestType, requestId, requestData } }));
  });
}
function recordingStatus() {
  if (obsPanel) return obsPanel;
  const card = element('section', 'card obs-panel');
  obsPanel = card;
  const summary = element('div', 'obs-summary');
  const configuration = element('div', 'obs-configuration');
  configuration.hidden = true;
  const configure = button('OBS connection settings', () => {
    configuration.hidden = !configuration.hidden;
    configure.ariaExpanded = String(!configuration.hidden);
  }, 'settings', true);
  configure.ariaExpanded = 'false';
  const endpoint = element('input', 'glass-input obs-endpoint');
  endpoint.value = localStorage.getItem('refract-island-obs-endpoint') || 'ws://127.0.0.1:4455';
  endpoint.placeholder = 'ws://127.0.0.1:4455';
  endpoint.ariaLabel = 'OBS WebSocket address';
  endpoint.autocomplete = 'off';
  const password = element('input', 'glass-input obs-password');
  password.type = 'password'; password.placeholder = 'OBS WebSocket password'; password.ariaLabel = 'OBS WebSocket password';
  password.autocomplete = 'current-password';
  const statusLine = element('span', 'quiet obs-status', 'OBS disconnected');
  let recordActive = false;
  let recordPaused = false;
  let recordBusy = false;
  let recordVersion = 0;
  let recordingTimer = 0;
  let statusPending = false;
  const connect = button('Connect', () => {
    localStorage.setItem('refract-island-obs-endpoint', endpoint.value.trim());
    window.clearInterval(recordingTimer);
    obsSocket?.close(); obsSocket = undefined;
    let socket: WebSocket;
    try { socket = new WebSocket(endpoint.value.trim()); } catch { statusLine.textContent = 'Invalid WebSocket address. Use a ws:// or wss:// URL.'; return; }
    obsSocket = socket;
    let stage: 'connecting' | 'hello' | 'identify' | 'connected' = 'connecting';
    let failure = '';
    const policyViolation = (event: SecurityPolicyViolationEvent) => {
      if (event.effectiveDirective === 'connect-src' && obsSocket === socket && stage === 'connecting') {
        failure = 'The application security policy blocked the OBS WebSocket connection.';
      }
    };
    document.addEventListener('securitypolicyviolation', policyViolation);
    const timeout = window.setTimeout(() => {
      if (stage === 'connected' || obsSocket !== socket) return;
      failure = stage === 'connecting' ? 'Timed out opening the OBS WebSocket. Check the address and server.' : 'OBS did not complete the WebSocket handshake.';
      socket.close();
    }, 10000);
    statusLine.textContent = 'Connecting to OBS…';
    socket.onopen = () => { stage = 'hello'; };
    socket.onmessage = async ({ data }) => {
      if (obsSocket !== socket) return;
      let message: any;
      try { message = JSON.parse(String(data)); } catch {
        failure = 'OBS sent an invalid WebSocket message. Check that the address points to an OBS WebSocket v5 server.';
        socket.close(); return;
      }
      if (message.op === 0) {
        stage = 'identify';
        const identify: Record<string, unknown> = { rpcVersion: 1 };
        const secret = password.value;
        if (message.d.authentication && secret) {
          try {
            const encoder = new TextEncoder();
            const digest = async (text: string) => new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)));
            const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
            const authSecret = base64(await digest(secret + message.d.authentication.salt));
            identify.authentication = base64(await digest(authSecret + message.d.authentication.challenge));
          } catch {
            failure = 'Could not calculate OBS authentication in this WebView.';
            socket.close(); return;
          }
        } else if (message.d.authentication) { failure = 'Enter the OBS WebSocket password.'; socket.close(); return; }
        if (obsSocket !== socket || socket.readyState !== WebSocket.OPEN) return;
        identify.eventSubscriptions = 128;
        socket.send(JSON.stringify({ op: 1, d: identify }));
      } else if (message.op === 2) {
        stage = 'connected';
        clearTimeout(timeout);
        endpoint.hidden = password.hidden = connect.hidden = true;
        controls.hidden = false;
        configuration.hidden = true;
        configure.ariaExpanded = 'false';
        disconnect.hidden = false;
        record.disabled = true;
        password.value = '';
        statusLine.textContent = 'Connected · checking recording status…';
        window.clearInterval(recordingTimer);
        recordingTimer = window.setInterval(() => {
          if (obsSocket !== socket || statusPending) return;
          statusPending = true;
          const version = recordVersion;
          void obsSend('GetRecordStatus').then((state) => {
            if (obsSocket === socket && version === recordVersion) setObsStatus(state);
          }).catch(() => {}).finally(() => { statusPending = false; });
        }, 1000);
        try {
          const version = recordVersion;
          const recordState = await obsSend('GetRecordStatus');
          if (obsSocket === socket && version === recordVersion) setObsStatus(recordState);
        } catch (error) { statusLine.textContent = String(error); }
        try {
          const replayState = await obsSend('GetReplayBufferStatus');
          if (obsSocket === socket) { obsReplayEnabled = !!replayState.outputActive; replay.disabled = !obsReplayEnabled; }
        } catch { /* The replay buffer may be unavailable in OBS. */ }
      } else if (message.op === 7) {
        const resolve = obsRequests.get(message.d.requestId);
        if (resolve) { obsRequests.delete(message.d.requestId); resolve(message.d); }
      }
      else if (message.op === 5 && message.d.eventType === 'RecordStateChanged') {
        const outputState = message.d.eventData.outputState;
        if (outputState === 'OBS_WEBSOCKET_OUTPUT_STARTED') setObsStatus({ outputActive: true, outputPaused: false });
        else if (outputState === 'OBS_WEBSOCKET_OUTPUT_STOPPED') setObsStatus({ outputActive: false, outputPaused: false });
        else if (outputState === 'OBS_WEBSOCKET_OUTPUT_PAUSED') setObsStatus({ outputActive: true, outputPaused: true });
        else if (outputState === 'OBS_WEBSOCKET_OUTPUT_RESUMED') setObsStatus({ outputActive: true, outputPaused: false });
      }
      else if (message.op === 5 && message.d.eventType === 'ReplayBufferStateChanged') {
        obsReplayEnabled = !!message.d.eventData.outputActive;
        replay.disabled = !obsReplayEnabled;
      }
    };
    socket.onclose = (event) => {
      clearTimeout(timeout);
      document.removeEventListener('securitypolicyviolation', policyViolation);
      if (obsSocket !== socket) return;
      window.clearInterval(recordingTimer);
      obsSocket = undefined;
      endpoint.hidden = password.hidden = connect.hidden = false;
      controls.hidden = true;
      disconnect.hidden = true;
      obsReplayEnabled = false;
      recordBusy = false;
      if (failure) statusLine.textContent = failure;
      else if (event.code === 4009) statusLine.textContent = 'OBS rejected the WebSocket password (authentication failed).';
      else if (event.code === 4010) statusLine.textContent = 'OBS rejected the WebSocket RPC version; OBS WebSocket v5 is required.';
      else if (stage === 'connecting') statusLine.textContent = 'WebSocket connection failed before reaching OBS. Check the address, server, firewall, and WebView security policy.';
      else if (stage !== 'connected') statusLine.textContent = `OBS closed the connection during the ${stage === 'hello' ? 'Hello' : 'authentication'} handshake (code ${event.code}).`;
      else statusLine.textContent = `Disconnected from OBS (code ${event.code}).`;
    };
  });
  const controls = element('div', 'obs-controls');
  controls.hidden = true;
  const changeRecording = async (request: string, active: boolean, paused: boolean) => {
    if (recordBusy) return;
    const socket = obsSocket;
    recordBusy = true;
    record.disabled = pause.disabled = stop.disabled = true;
    try {
      await obsSend(request);
      if (obsSocket === socket) setObsStatus({ outputActive: active, outputPaused: paused });
    } catch (error) {
      if (obsSocket === socket) {
        const message = String(error);
        try { setObsStatus(await obsSend('GetRecordStatus')); } catch { /* Keep the last known state. */ }
        statusLine.textContent = message;
      }
    } finally {
      if (obsSocket === socket) {
        recordBusy = false;
        record.disabled = pause.disabled = stop.disabled = false;
      }
    }
  };
  const record = button('Start recording', () => changeRecording('StartRecord', true, false), 'record', true);
  const pause = button('Pause recording', () => changeRecording(recordPaused ? 'ResumeRecord' : 'PauseRecord', true, !recordPaused), 'pause', true);
  const stop = button('Stop recording', () => changeRecording('StopRecord', false, false), 'stop', true);
  const replay = button('Save replay', async () => {
    try { await obsSend('SaveReplayBuffer'); statusLine.textContent = 'Replay buffer saved.'; }
    catch (error) { statusLine.textContent = String(error); }
  }, 'shelf');
  const setObsStatus = (state: any) => {
    recordVersion++;
    recordActive = !!state.outputActive;
    recordPaused = !!state.outputPaused;
    record.hidden = recordActive;
    record.disabled = recordBusy;
    pause.hidden = stop.hidden = !recordActive;
    pause.firstElementChild?.replaceWith(icon(state.outputPaused ? 'play' : 'pause'));
    pause.ariaLabel = pause.dataset.tooltip = state.outputPaused ? 'Resume recording' : 'Pause recording';
    replay.disabled = !obsReplayEnabled;
    const seconds = Math.floor(Math.max(0, Number(state.outputDuration) || 0) / 1000);
    const duration = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
      .map((part) => String(part).padStart(2, '0')).join(':');
    statusLine.textContent = `Connected · ${recordActive ? recordPaused ? 'paused' : 'recording' : 'ready'}${recordActive ? ` · ${duration}` : ''}`;
  };
  pause.hidden = stop.hidden = true;
  replay.disabled = true;
  const disconnect = button('Disconnect', () => obsSocket?.close());
  disconnect.hidden = true;
  controls.append(record, pause, stop);
  summary.append(icon('record'), statusLine, controls, configure);
  configuration.append(endpoint, password, connect, replay, disconnect);
  card.append(summary, configuration);
  return card;
}

type Metrics = { idle: number; total: number; memory: number; memory_used: number; memory_total: number; battery: number | null; charging: boolean; plugged_in: boolean };

function system() {
  const layout = element('div', 'system-grid');
  const time = element('section', 'card stack');
  const clock = element('p', 'clock');
  const date = element('p', 'system-date');
  const month = element('h2');
  const calendar = element('div', 'calendar');
  time.append(clock, date, month, calendar);
  const card = element('section', 'card stack');
  const cpu = element('span');
  const ram = element('span');
  const battery = element('span');
  const cpuBar = element('div', 'metric-bar');
  const memoryBar = element('div', 'metric-bar');
  const cpuFill = element('span');
  const memoryFill = element('span');
  cpuBar.append(cpuFill); memoryBar.append(memoryFill);
  const metric = (label: string, value: HTMLElement) => {
    const line = element('div', 'metric');
    line.append(element('span', 'quiet', label), value);
    return line;
  };
  const batteryRow = metric('Battery', battery);
  batteryRow.hidden = true;
  card.append(metric('CPU', cpu), cpuBar, metric('Memory', ram), memoryBar, batteryRow, quickActions()[0]);
  layout.append(time, card);
  let lastDate = '';
  let previous: Metrics | undefined;
  poll(async () => {
    const now = new Date();
    clock.textContent = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    date.textContent = now.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' });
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
    const gib = (value: number) => `${(value / (1024 ** 3)).toFixed(1)} GB`;
    ram.textContent = `${sample.memory}% · ${gib(sample.memory_used)} / ${gib(sample.memory_total)}`;
    cpuFill.style.width = `${Math.max(0, Math.min(100, Number.parseInt(cpu.textContent) || 0))}%`;
    memoryFill.style.width = `${sample.memory}%`;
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
  if (enabled('productivity')) grid.append(quickNote());
  if (!grid.children.length) grid.append(element('p', 'card empty-home', 'Choose modules in RefractPlayer settings.'));
  return grid;
}

function render() {
  hideTooltip();
  viewGeneration++;
  cleanupView?.();
  cleanupView = undefined;
  updateMusic = undefined;
  window.clearInterval(refreshTimer);
  const modules = settings.sections.filter((name) => !settings.disabled.includes(name));
  const previousModules = Array.from(nav.children, (tab) => (tab as HTMLElement).dataset.section);
  if (modules.join() !== previousModules.join()) {
    nav.replaceChildren(...modules.map((name) => {
      const tab = button(sectionNames[name], () => {
        if (section === name) return;
        section = name;
        render();
      }, name);
      tab.className = 'source-option';
      tab.dataset.section = name;
      tab.dataset.tooltip = sectionNames[name];
      return tab;
    }));
  }
  nav.style.setProperty('--segment-count', String(modules.length));
  nav.style.setProperty('--segment-index', String(modules.indexOf(section)));
  for (const tab of nav.children) {
    const active = (tab as HTMLElement).dataset.section === section;
    tab.classList.toggle('is-active', active);
    if (active) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
  }
  const build = {
    home, applications, music: () => musicCard(true), audio: () => audioCard(true), productivity, system,
  };
  content.replaceChildren(build[section]());
  content.dataset.section = section;
  syncMusic();
  content.scrollTop = 0;
}

channel.onmessage = ({ data }: MessageEvent<IslandMessage>) => {
  if (data.type === 'request' && musicSubscribed) channel.postMessage({ type: 'subscribe' } satisfies IslandMessage);
  if (data.type === 'tint' && visible) {
    applyArtworkTint(data.value);
    if (data.artwork !== undefined) {
      shell.classList.toggle('has-album-cover', !!data.artwork);
      if (data.artwork) shell.style.setProperty('--album-cover', `url(${JSON.stringify(data.artwork)})`);
      else shell.style.removeProperty('--album-cover');
    }
    if (!music.playing) updateMusic?.();
  }
  if (data.type === 'spectrum' && musicSubscribed) spectrumSamples = data.samples;
  if (data.type !== 'snapshot' || !musicSubscribed) return;
  music = { ...data.snapshot, artwork: data.snapshot.artwork ?? music.artwork, lyrics: data.snapshot.lyrics ?? music.lyrics };
  snapshotTime = performance.now();
  if (!music.playing) spectrumSamples = null;
  updateMusic?.();
};

window.addEventListener('storage', (event) => {
  if (event.key && themeKeys.includes(event.key)) applyPlayerTheme();
  if (event.key === 'glass-player-ambient-artwork-glow') applyArtworkTint(albumTint);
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
  if (['search', 'text', 'password'].includes(input.type)) {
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
applyPlayerTheme();
applySettings();
window.addEventListener('refract-island-phase', (event) => phase((event as CustomEvent<string>).detail));
type FileDrop =
  | { type: 'leave' }
  | { type: 'over'; position: { x: number; y: number } }
  | { type: 'drop'; position: { x: number; y: number }; paths: string[] };
window.addEventListener('refract-island-drag', (event) => {
  const { detail: payload } = event as CustomEvent<FileDrop>;
  const target = section === 'applications' ? content.querySelector<HTMLElement>('.pins') : null;
  if (!target || !visible) return;
  if (payload.type === 'leave') { target.classList.remove('is-drop'); return; }
  const bounds = target.getBoundingClientRect();
  const x = payload.position.x / devicePixelRatio;
  const y = payload.position.y / devicePixelRatio;
  const inside = x >= bounds.left && x < bounds.right && y >= bounds.top && y < bounds.bottom;
  target.classList.toggle('is-drop', inside && payload.type === 'over');
  if (!inside || payload.type !== 'drop') return;
  const apps = payload.paths.filter((path) => /\.(lnk|exe)$/i.test(path));
  if (!apps.length) { info('Drop a Windows shortcut or executable.'); return; }
  shortcuts = [...new Set([...shortcuts, ...apps])].slice(0, 40);
  saveShortcuts();
  render();
});
const [shown] = await invoke<[boolean, boolean]>('island_status');
if (shown) requestAnimationFrame(() => phase('shown'));
window.addEventListener('pagehide', () => {
  phase('hidden');
  obsSocket?.close();
  obsSocket = undefined;
  obsRequests.clear();
  notchObserver.disconnect();
  channel.close();
}, { once: true });
