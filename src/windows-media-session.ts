import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

type TrackMetadata = { title?: string; name?: string; artist?: string; album?: string };

/** Connect the existing player to the Windows media session; playback remains owned by the audio element. */
export function setupWindowsMediaSession(audio: HTMLAudioElement, currentTrack: () => TrackMetadata | undefined, advance: (direction: -1 | 1) => void) {
  let metadataRevision = 0;
  let metadataQueue = Promise.resolve();
  let stateQueue = Promise.resolve();
  const publishState = () => {
    const state = !currentTrack() || !audio.currentSrc || audio.ended ? 'stopped' : audio.paused ? 'paused' : 'playing';
    const position = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
    const duration = Number.isFinite(audio.duration) ? audio.duration : 0;
    stateQueue = stateQueue.then(() => invoke<void>('smtc_update', { state, position, duration })).catch(console.error);
  };
  const publishMetadata = () => {
    const revision = ++metadataRevision;
    const track = currentTrack();
    const cover = track ? audio.dataset.cover : undefined;
    void (async () => {
      let artwork: string | null = null;
      if (cover) {
        try {
          if (/^data:image\/[\w.+-]+;base64,/i.test(cover)) artwork = cover.slice(cover.indexOf(',') + 1);
          else {
            let blob: Blob;
            if (cover.startsWith('https:')) {
              // The existing backend validates and caches permitted artwork hosts.
              const result = await invoke<ArrayBuffer | number[]>('cache_track_artwork', { url: cover });
              blob = new Blob([result instanceof ArrayBuffer ? new Uint8Array(result) : Uint8Array.from(result)]);
            } else {
              const response = await fetch(cover);
              if (!response.ok) throw new Error(`Artwork request failed (${response.status})`);
              blob = await response.blob();
            }
            artwork = await new Promise<string>((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
              reader.onerror = reject;
              reader.readAsDataURL(blob);
            });
          }
        } catch (error) { console.error('Could not load SMTC artwork:', error); }
      }
      if (revision !== metadataRevision) return;
      metadataQueue = metadataQueue.then(() => revision === metadataRevision ? invoke<void>('smtc_metadata', {
        title: track?.title?.trim() || track?.name?.trim() || '',
        artist: track?.artist?.trim() || '', album: track?.album?.trim() || '', artwork,
      }) : undefined).catch(console.error);
    })();
  };
  // Windows advances the timeline while playing; update it only on discontinuities.
  for (const event of ['playing', 'pause', 'ended', 'loadedmetadata', 'durationchange', 'seeked', 'emptied']) audio.addEventListener(event, publishState);
  audio.addEventListener('loadstart', publishMetadata);
  audio.addEventListener('emptied', publishMetadata);
  new MutationObserver(publishMetadata).observe(audio, { attributes: true, attributeFilter: ['data-cover'] });
  void listen<[string, number]>('smtc-command', ({ payload: [action, value] }) => {
    switch (action) {
      case 'play': if (audio.paused) { if (!currentTrack()) advance(1); else void audio.play().catch(console.error); } break;
      case 'pause': audio.pause(); break;
      case 'next': advance(1); break;
      case 'previous': advance(-1); break;
      case 'seek': if (Number.isFinite(value) && Number.isFinite(audio.duration)) audio.currentTime = Math.max(0, Math.min(audio.duration, value)); break;
    }
  }).catch(console.error);
  publishMetadata();
  publishState();
}
