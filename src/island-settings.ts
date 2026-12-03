import { invoke } from '@tauri-apps/api/core';
import { islandDefaults, islandKey, readIsland, sectionNames, type IslandMessage, type IslandSettings, type MusicSnapshot } from './island-shared';

export function setupIslandSettings(
  read: (key: string, fallback: string) => string,
  store: (key: string, value: string) => void,
  audio: HTMLAudioElement | null,
  snapshot: (includeArtwork: boolean, includeLyrics: boolean) => MusicSnapshot,
  control: (name: string, value?: number) => void,
  sampleSpectrum: () => Uint8Array | null,
) {
  const panel = document.querySelector<HTMLElement>('#settings-island');
  if (!panel) return;
  const storedSettings = read(islandKey, '');
  let settings = readIsland(storedSettings);
  // Persist the migration so removed Dynamic Island options do not linger.
  if (/"(?:appearance|dynamicGlass|dynamicAlbumAccent|dynamicAlbumBackground|dynamicOpacity|dynamicOffset|dynamicLyrics|dynamicInlineLyrics|dynamicIdleClock)"\s*:/.test(storedSettings)) {
    store(islandKey, JSON.stringify(settings));
  }
  let channel: BroadcastChannel | undefined;
  let subscriptions: AbortController | undefined;
  let subscribed = false;
  let artworkDirty = true;
  let lyricsDirty = true;
  let artworkObserver: MutationObserver | undefined;
  let spectrumTimer = 0;
  let applyQueue = Promise.resolve();
  const form = panel.querySelector<HTMLFormElement>('form')!;
  const order = panel.querySelector<HTMLElement>('.island-module-order')!;
  const status = panel.querySelector<HTMLElement>('[role=status]')!;
  const accent = form.elements.namedItem('accent') as HTMLInputElement;
  const accentValue = form.querySelector<HTMLOutputElement>('.island-colour-field output')!;

  function publish() {
    if (!subscribed) return;
    channel?.postMessage({ type: 'snapshot', snapshot: snapshot(artworkDirty, lyricsDirty) } satisfies IslandMessage);
    artworkDirty = lyricsDirty = false;
  }

  function publishTint(includeArtwork = false) {
    channel?.postMessage({
      type: 'tint',
      value: audio?.dataset.coverTint ?? '',
      artwork: includeArtwork ? audio?.dataset.cover ?? '' : undefined,
    } satisfies IslandMessage);
  }

  function syncSpectrum() {
    const active = subscribed && settings.visualizer && audio && !audio.paused;
    if (active && !spectrumTimer) {
      spectrumTimer = window.setInterval(() => {
        channel?.postMessage({ type: 'spectrum', samples: sampleSpectrum() } satisfies IslandMessage);
      }, 32);
    } else if (!active && spectrumTimer) {
      window.clearInterval(spectrumTimer);
      spectrumTimer = 0;
    }
  }

  function disconnect() {
    channel?.close();
    channel = undefined;
    subscriptions?.abort();
    artworkObserver?.disconnect();
    subscribed = false;
    syncSpectrum();
  }

  function connect() {
    if (channel) return;
    subscriptions = new AbortController();
    channel = new BroadcastChannel('refract-island-v1');
    channel.onmessage = ({ data }: MessageEvent<IslandMessage>) => {
      if (data.type === 'enable-clipboard') {
        if (!settings.clipboard) {
          settings = { ...settings, clipboard: true };
          apply(true);
        }
      } else if (data.type === 'subscribe' || data.type === 'request') {
        subscribed = true;
        artworkDirty = lyricsDirty = true;
        publish();
        syncSpectrum();
      } else if (data.type === 'unsubscribe') {
        subscribed = false;
        syncSpectrum();
      } else if (data.type === 'request-tint') {
        publishTint(true);
      } else if (data.type === 'command' && subscribed) {
        control(data.name, data.value);
        publish();
      }
    };
    for (const event of ['timeupdate', 'loadedmetadata', 'seeked']) {
      audio?.addEventListener(event, publish, { signal: subscriptions.signal });
    }
    audio?.addEventListener('refract-lyrics-change', () => {
      lyricsDirty = true;
      publish();
    }, { signal: subscriptions.signal });
    for (const event of ['playing', 'pause', 'ended', 'emptied']) {
      audio?.addEventListener(event, () => {
        publish();
        publishTint(true);
        syncSpectrum();
      }, { signal: subscriptions.signal });
    }
    if (audio) {
      artworkObserver = new MutationObserver((changes) => {
        const coverChanged = changes.some(({ attributeName }) => attributeName === 'data-cover');
        if (coverChanged) {
          artworkDirty = true;
          publish();
        }
        if (coverChanged || changes.some(({ attributeName }) => attributeName === 'data-cover-tint')) publishTint(coverChanged);
      });
      artworkObserver.observe(audio, { attributes: true, attributeFilter: ['data-cover', 'data-cover-tint'] });
    }
    channel.postMessage({ type: 'request' } satisfies IslandMessage);
    publishTint(true);
  }

  function apply(persist: boolean) {
    const next = settings;
    if (persist) store(islandKey, JSON.stringify(next));
    applyQueue = applyQueue.then(async () => {
      try {
        if (next.enabled) connect();
        else {
          disconnect();
          if (persist) control('resetIsland');
        }
        syncSpectrum();
        if (next.enabled || persist) await invoke('island_configure', { config: { ...next, clipboard: next.clipboard && !next.disabled.includes('productivity') } });
        status.textContent = '';
      } catch (error) {
        status.textContent = String(error);
        disconnect();
      }
    });
  }

  function renderOrder() {
    order.replaceChildren(...settings.sections.map((section, index) => {
      const row = document.createElement('li');
      row.className = 'island-module-row';
      if (section === 'home') {
        const home = document.createElement('div');
        home.className = 'island-switch-row';
        const state = document.createElement('span');
        state.className = 'island-module-state';
        state.textContent = 'Always shown';
        home.append(sectionNames[section], state);
        row.append(home);
      } else {
        const label = document.createElement('label');
        label.className = 'island-switch-row settings-switch-row';
        const flag = document.createElement('input');
        flag.type = 'checkbox';
        flag.setAttribute('role', 'switch');
        flag.className = 'settings-switch-input';
        flag.checked = !settings.disabled.includes(section);
        flag.addEventListener('change', () => {
          settings = { ...settings, disabled: flag.checked ? settings.disabled.filter((item) => item !== section) : [...settings.disabled, section] };
          apply(true);
        });
        const indicator = document.createElement('span');
        indicator.className = 'settings-switch';
        indicator.setAttribute('aria-hidden', 'true');
        indicator.append(document.createElement('span'));
        label.append(sectionNames[section], flag, indicator);
        row.append(label);
      }
      const moves = document.createElement('div');
      moves.className = 'island-module-moves';
      for (const delta of [-1, 1]) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'glass-btn';
        button.textContent = delta === -1 ? '\u2191' : '\u2193';
        button.ariaLabel = `Move ${sectionNames[section]} ${delta === -1 ? 'up' : 'down'}`;
        button.title = button.ariaLabel;
        button.disabled = index + delta < 0 || index + delta >= settings.sections.length;
        button.onclick = () => {
          const sections = [...settings.sections];
          [sections[index], sections[index + delta]] = [sections[index + delta], sections[index]];
          settings = { ...settings, sections };
          renderOrder();
          const buttons = order.children[index + delta].querySelectorAll<HTMLButtonElement>('button');
          const sameDirection = buttons[delta === -1 ? 0 : 1];
          (sameDirection.disabled ? buttons[delta === -1 ? 1 : 0] : sameDirection).focus();
          apply(true);
        };
        moves.append(button);
      }
      row.append(moves);
      return row;
    }));
  }

  function render() {
    for (const control of Array.from(form.elements)) {
      if (!(control instanceof HTMLInputElement || control instanceof HTMLSelectElement)) continue;
      const value = settings[control.name as keyof IslandSettings];
      if (control instanceof HTMLInputElement && control.type === 'checkbox') control.checked = Boolean(value);
      else control.value = String(value);
    }
    accentValue.value = accent.value.toUpperCase();
    renderOrder();
  }

  accent.addEventListener('input', () => { accentValue.value = accent.value.toUpperCase(); });
  form.addEventListener('submit', (event) => event.preventDefault());
  form.addEventListener('change', (event) => {
    const control = event.target;
    if (!(control instanceof HTMLInputElement || control instanceof HTMLSelectElement) || !(control.name in islandDefaults)) return;
    let value: string | number | boolean = control.value;
    if (control instanceof HTMLInputElement) {
      if (control.type === 'checkbox') value = control.checked;
      if (control.type === 'number') {
        const fallback = islandDefaults[control.name as keyof IslandSettings] as number;
        value = Math.min(Number(control.max), Math.max(Number(control.min), Number.isFinite(control.valueAsNumber) ? Math.round(control.valueAsNumber) : fallback));
        control.value = String(value);
      }
    }
    settings = { ...settings, [control.name]: value };
    apply(true);
  });
  panel.querySelector('button[data-reset]')?.addEventListener('click', () => {
    settings = { ...islandDefaults };
    render();
    apply(true);
  });
  document.querySelector('#tab-island')?.addEventListener('click', () => {
    void invoke<{ id: string; name: string }[]>('island_displays').then((displays) => {
      const select = form.elements.namedItem('monitor') as HTMLSelectElement;
      const options = [new Option('Monitor under cursor', ''), ...displays.map(({ id, name }) => new Option(name, id))];
      if (settings.monitor && !displays.some(({ id }) => id === settings.monitor)) {
        options.push(new Option('Saved monitor (disconnected)', settings.monitor));
      }
      select.replaceChildren(...options);
      select.value = settings.monitor;
    }).catch((error) => { status.textContent = String(error); });
  });
  window.addEventListener('pagehide', disconnect, { once: true });
  render();
  apply(false);
}
