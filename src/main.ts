import { getCurrentWindow } from '@tauri-apps/api/window';
import { Channel, convertFileSrc, invoke } from '@tauri-apps/api/core';
import { chooseLyricMatch, fetchLrcLib, fetchLrcMux, readLyricPreferences, type LyricMatch, type LyricWord } from './lyrics-sources';
import { recordingKey, recordingKeyFromFilename } from './import-recordings';
import { setupIslandSettings } from './island-settings';

type ImportTrack = {
  title: string;
  artists: string;
  spotify_url: string;
  linked_recording_id?: string;
  artwork_url?: string;
  source_url?: string;
  source_urls?: string[];
  duration?: number;
};

type LinkImport = {
  tracks: ImportTrack[];
  collection_id?: string;
  collection_name?: string;
};

type StreamingSearchTrack = {
  title: string;
  artists: string;
  provider: 'spotify' | 'youtube' | 'soundcloud';
  source_url: string;
  spotify_url?: string;
  artwork_url?: string;
  duration?: number;
  sources: { provider: 'spotify' | 'youtube' | 'soundcloud'; id?: string; url: string; fallback_eligible: boolean }[];
};

type DownloadedTrack = {
  path: string;
  title: string;
  artist: string;
  duration?: number;
  artwork_data_url?: string;
  artwork_url?: string;
};

type BackgroundVideo = {
  name: string;
  path: string;
};

type LibraryTrack = {
  name: string;
  title: string;
  artist: string;
  file?: File;
  path?: string;
  artworkDataUrl?: string;
  artworkUrl?: string;
  cachedArtworkUrl?: string;
  artworkPromise?: Promise<string | undefined>;
  artworkRetryAfter?: number;
  duration?: number;
  downloadStatus?: 'queued' | 'downloading' | 'failed';
  downloadError?: string;
  importTrack?: ImportTrack;
  downloadIdentity?: string;
  downloadProvider?: string;
  playlistRecordingId?: string;
};

type Playlist = {
  id: string;
  name: string;
  trackIds: string[];
  spotifyImport?: { id: string; provider: string; tracks: ImportTrack[]; summary?: ImportSummary };
};

type ImportSummary = {
  total: number;
  imported: number;
  unavailable: { source: ImportTrack; reason: string }[];
};

function initializeControls() {
  const appWindow = getCurrentWindow();
  void appWindow.onFocusChanged(({ payload: focused }) => {
    document.body.classList.toggle('window-inactive', !focused);
  }).catch(console.error);

  document.getElementById('btn-close')?.addEventListener('click', () => {
    void appWindow.close().catch(console.error);
  });

  document.getElementById('btn-minimize')?.addEventListener('click', () => {
    void appWindow.minimize().catch(console.error);
  });

  document.getElementById('btn-maximize')?.addEventListener('click', () => {
    void appWindow.toggleMaximize().catch(console.error);
  });

  const titlebar = document.querySelector<HTMLElement>('.titlebar');
  titlebar?.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || !(event.target instanceof Element)) return;
    if (event.target.closest('button, a, input, select, textarea, [role="button"]')) return;
    void appWindow.startDragging().catch(console.error);
  });

  const playerGrid = document.querySelector<HTMLElement>('.player-grid');
  const queueScreen = document.getElementById('queue-screen');
  const playlistsScreen = document.getElementById('playlists-screen');
  const lyricsScreen = document.getElementById('lyrics-screen');
  const sourceToggle = document.querySelector<HTMLElement>('.source-toggle');
  let sourcePillTimeout = 0;
  let activeMainView = 'library';
  const animatePanel = (panel: HTMLElement | null) => {
    if (!panel) return;
    panel.classList.remove('panel-enter');
    void panel.offsetWidth;
    panel.classList.add('panel-enter');
  };
  document.querySelectorAll<HTMLButtonElement>('.source-option').forEach((option) => {
    option.addEventListener('click', () => {
      const nextView = option.dataset.view ?? 'library';
      const changedView = nextView !== activeMainView;
      activeMainView = nextView;
      const viewIndex = ['library', 'playlists', 'lyrics', 'queue'].indexOf(nextView);
      document.querySelectorAll('.source-option').forEach((item) => {
        const active = item === option;
        item.classList.toggle('is-active', active);
        item.setAttribute('aria-pressed', String(active));
      });
      if (sourceToggle && changedView && viewIndex >= 0) {
        sourceToggle.dataset.index = String(viewIndex);
        sourceToggle.classList.remove('is-transitioning');
        void sourceToggle.offsetWidth;
        sourceToggle.classList.add('is-transitioning');
        window.clearTimeout(sourcePillTimeout);
        sourcePillTimeout = window.setTimeout(() => sourceToggle.classList.remove('is-transitioning'), 440);
      }
      const showLibrary = nextView === 'library';
      const showQueue = nextView === 'queue';
      if (playerGrid) playerGrid.hidden = !showLibrary;
      if (queueScreen) queueScreen.hidden = !showQueue;
      if (playlistsScreen) playlistsScreen.hidden = nextView !== 'playlists';
      if (lyricsScreen) lyricsScreen.hidden = nextView !== 'lyrics';
      if (changedView) animatePanel(showLibrary ? playerGrid : showQueue ? queueScreen : nextView === 'playlists' ? playlistsScreen : lyricsScreen);
      if (changedView && nextView === 'lyrics') {
        updateLyrics(audio?.currentTime ?? 0);
        scrollToLyricLine(false);
      }
    });
  });

  const settingsDialog = document.getElementById('settings-dialog') as HTMLDialogElement | null;
  const settingsButton = document.querySelector<HTMLButtonElement>('.settings-button');
  let settingsButtonPlaceholder: HTMLSpanElement | null = null;
  let settingsButtonWasDisabled = false;
  settingsDialog?.addEventListener('close', () => {
    if (!settingsButton || !settingsButtonPlaceholder) return;
    settingsButton.classList.remove('settings-corner-gear', 'is-spinning', 'is-reversing');
    settingsButton.disabled = settingsButtonWasDisabled;
    settingsButton.removeAttribute('aria-hidden');
    settingsButton.tabIndex = 0;
    settingsButtonPlaceholder.replaceWith(settingsButton);
    settingsButtonPlaceholder = null;
  });
  settingsButton?.addEventListener('animationend', (event) => {
    if (event.animationName === 'settings-gear-spin') settingsButton.classList.remove('is-spinning');
    if (event.animationName === 'settings-gear-reverse') settingsButton.classList.remove('is-reversing');
  });
  const openSettings = () => {
    if (!settingsDialog || settingsDialog.open) return;
    settingsButton?.classList.remove('is-spinning');
    if (settingsButton) void settingsButton.offsetWidth;
    settingsButton?.classList.add('is-spinning');
    settingsDialog.showModal();
    if (settingsButton?.parentElement) {
      settingsButtonPlaceholder = document.createElement('span');
      settingsButtonPlaceholder.className = 'settings-button-placeholder';
      settingsButtonPlaceholder.style.width = `${settingsButton.offsetWidth}px`;
      settingsButtonPlaceholder.style.height = `${settingsButton.offsetHeight}px`;
      settingsButtonPlaceholder.style.flex = `0 0 ${settingsButton.offsetWidth}px`;
      settingsButton.before(settingsButtonPlaceholder);
      settingsButtonWasDisabled = settingsButton.disabled;
      settingsButton.disabled = true;
      settingsButton.setAttribute('aria-hidden', 'true');
      settingsButton.tabIndex = -1;
      settingsDialog.append(settingsButton);
      settingsButton.classList.add('settings-corner-gear');
    }
    requestAnimationFrame(() => settingsDialog.classList.add('is-open'));
  };
  const closeSettings = () => {
    if (!settingsDialog?.open) return;
    settingsButton?.classList.remove('is-spinning');
    if (settingsButton) {
      void settingsButton.offsetWidth;
      settingsButton.classList.add('is-reversing');
    }
    settingsDialog.classList.remove('is-open');
    window.setTimeout(() => {
      if (settingsDialog.open && !settingsDialog.classList.contains('is-open')) settingsDialog.close();
    }, 320);
  };
  document.querySelector('.settings-button')?.addEventListener('click', openSettings);
  document.getElementById('settings-close')?.addEventListener('click', closeSettings);
  settingsDialog?.addEventListener('click', (event) => {
    if (event.target === settingsDialog) closeSettings();
  });
  settingsDialog?.addEventListener('cancel', (event) => {
    event.preventDefault();
    closeSettings();
  });

  const readSetting = (key: string, fallback: string) => {
    try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; }
  };
  const storeSetting = (key: string, value: string) => {
    try { localStorage.setItem(key, value); } catch { /* Settings still work for this session. */ }
  };
  const removeSetting = (key: string) => {
    try { localStorage.removeItem(key); } catch { /* Settings still work for this session. */ }
  };
  const settingsTabs = [...document.querySelectorAll<HTMLButtonElement>('[data-settings-tab]')];
  const settingsTabNav = document.getElementById('settings-tabs');
  const settingsScrollContent = settingsDialog?.querySelector('.settings-scroll-content');
  let settingsTabAnimationTimeout = 0;
  const activateSettingsTab = (name: string, animate = false) => {
    const activeIndex = settingsTabs.findIndex((tab) => tab.dataset.settingsTab === name);
    const changedTab = activeIndex >= 0 && activeIndex !== Number(settingsTabNav?.dataset.index ?? 0);
    if (settingsTabNav && activeIndex >= 0) {
      settingsTabNav.dataset.index = String(activeIndex);
      if (animate && changedTab) {
        settingsTabNav.classList.remove('is-transitioning');
        void settingsTabNav.offsetWidth;
        settingsTabNav.classList.add('is-transitioning');
        window.clearTimeout(settingsTabAnimationTimeout);
        settingsTabAnimationTimeout = window.setTimeout(() => settingsTabNav.classList.remove('is-transitioning'), 440);
      }
    }
    settingsTabs.forEach((tab) => {
      const active = tab.dataset.settingsTab === name;
      tab.classList.toggle('is-active', active);
      tab.setAttribute('aria-selected', String(active));
    });
    document.querySelectorAll<HTMLElement>('[data-settings-panel]').forEach((panel) => {
      panel.hidden = panel.dataset.settingsPanel !== name;
      if (animate && changedTab && !panel.hidden) animatePanel(panel);
    });
    if (changedTab && settingsScrollContent) settingsScrollContent.scrollTop = 0;
  };
  settingsTabs.forEach((tab) => tab.addEventListener('click', () => activateSettingsTab(tab.dataset.settingsTab ?? 'appearance', true)));
  const videoElement = document.getElementById('app-background-video') as HTMLVideoElement | null;
  const videoSelect = document.getElementById('background-video-select') as HTMLSelectElement | null;
  const videoStatus = document.getElementById('background-video-status');
  const savedVideos: BackgroundVideo[] = [];
  const activateBackgroundVideo = (name: string) => {
    const selected = savedVideos.find((video) => video.name === name);
    if (!videoElement) return;
    if (!selected) {
      videoElement.pause();
      videoElement.removeAttribute('src');
      videoElement.load();
      videoElement.hidden = true;
      document.body.classList.remove('has-background-video');
      return;
    }
    videoElement.src = convertFileSrc(selected.path);
    videoElement.hidden = false;
    document.body.classList.add('has-background-video');
    videoElement.load();
    void videoElement.play().catch((error: unknown) => console.warn('Could not play the selected background video:', error));
  };
  const refreshBackgroundVideos = async (selectName?: string) => {
    const videos = await invoke<BackgroundVideo[]>('list_background_videos');
    savedVideos.splice(0, savedVideos.length, ...videos);
    if (videoSelect) {
      videoSelect.replaceChildren(new Option('No video background', ''));
      videos.forEach((video) => videoSelect.add(new Option(video.name, video.name)));
      const preferredName = selectName ?? readSetting('glass-player-background-video', '');
      const selectedName = videos.some((video) => video.name === preferredName) ? preferredName : '';
      videoSelect.value = selectedName;
      if (selectedName) storeSetting('glass-player-background-video', selectedName);
      else removeSetting('glass-player-background-video');
      activateBackgroundVideo(selectedName);
    }
  };
  void refreshBackgroundVideos().catch((error: unknown) => {
    console.error('Could not list saved background videos:', error);
    if (videoStatus) videoStatus.textContent = 'Could not load saved videos.';
  });
  videoSelect?.addEventListener('change', () => {
    const name = videoSelect.value;
    storeSetting('glass-player-background-video', name);
    activateBackgroundVideo(name);
  });
  const videoFileInput = document.getElementById('background-video-file') as HTMLInputElement | null;
  document.getElementById('upload-background-video')?.addEventListener('click', () => videoFileInput?.click());
  videoFileInput?.addEventListener('change', () => {
    const file = videoFileInput.files?.[0];
    if (!file) return;
    void (async () => {
      const status = videoStatus;
      const chunkSize = 256 * 1024;
      let savedName = '';
      try {
        if (file.size === 0) throw new Error('The selected video is empty.');
        for (let start = 0, chunkIndex = 0; start < file.size; start += chunkSize, chunkIndex += 1) {
          const end = Math.min(start + chunkSize, file.size);
          const bytes = Array.from(new Uint8Array(await file.slice(start, end).arrayBuffer()));
          savedName = await invoke<string>('write_background_video_chunk', {
            fileName: file.name,
            chunkIndex,
            isLast: end === file.size,
            bytes,
          });
          if (status) status.textContent = `Saving video… ${Math.round((end / file.size) * 100)}%`;
        }
        await refreshBackgroundVideos(savedName);
        if (videoSelect) videoSelect.value = savedName;
        storeSetting('glass-player-background-video', savedName);
        activateBackgroundVideo(savedName);
        if (status) status.textContent = 'Video saved and playing.';
      } catch (error) {
        if (status) status.textContent = error instanceof Error ? error.message : String(error);
      } finally {
        videoFileInput.value = '';
      }
    })();
  });
  const sourceControl = document.getElementById('default-audio-source');
  const validSources = ['auto', 'youtube-music', 'soundcloud'];
  let defaultAudioSource = readSetting('glass-player-default-audio-source', 'auto');
  if (!validSources.includes(defaultAudioSource)) defaultAudioSource = 'auto';
  const formatControl = document.getElementById('audio-format');
  let audioFormat = readSetting('glass-player-audio-format', 'm4a');
  if (!['m4a', 'mp3'].includes(audioFormat)) audioFormat = 'm4a';
  const bindRangeSetting = (inputId: string, valueId: string, storageKey: string, defaultValue: number, max: number, unit: string, apply: (value: number) => void) => {
    const input = document.getElementById(inputId) as HTMLInputElement | null;
    const output = document.getElementById(valueId) as HTMLOutputElement | null;
    if (!input) return;
    const stored = Number(readSetting(storageKey, String(defaultValue)));
    const initial = Number.isFinite(stored) ? Math.max(0, Math.min(max, stored)) : defaultValue;
    input.value = String(initial);
    const update = () => {
      const value = Number(input.value);
      if (output) output.value = `${value}${unit}`;
      storeSetting(storageKey, String(value));
      apply(value);
    };
    if (output) output.value = `${initial}${unit}`;
    apply(initial);
    input.addEventListener('input', update);
  };
  const selectSegment = (control: HTMLElement | null, value: string) => {
    if (!control) return;
    const buttons = [...control.querySelectorAll<HTMLButtonElement>('.settings-segment')];
    const index = buttons.findIndex((button) => button.dataset.value === value);
    control.dataset.index = String(Math.max(index, 0));
    buttons.forEach((button, buttonIndex) => {
      const active = buttonIndex === index;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
    });
  };
  selectSegment(sourceControl, defaultAudioSource);
  selectSegment(formatControl, audioFormat);
  let uiTransparency = 88;
  let backgroundTransparency = 0;
  let uiBlur = 24;
  let backgroundBlur = 24;
  const applyUiBlur = () => document.body.style.setProperty('--ui-blur', `${uiBlur * Math.min(1, (100 - uiTransparency) / 12)}px`);
  const applyBackgroundBlur = () => document.body.style.setProperty('--background-blur', `${backgroundBlur * Math.min(1, (100 - backgroundTransparency) / 12)}px`);
  bindRangeSetting('ui-transparency', 'ui-transparency-value', 'glass-player-ui-transparency', 88, 100, '%', (value) => {
    uiTransparency = value;
    const opacity = (baseline: number) => String(Math.min(1, (baseline * (100 - value)) / 12).toFixed(3));
    document.body.style.setProperty('--ui-panel-alpha', opacity(0.04));
    document.body.style.setProperty('--ui-card-alpha', opacity(0.075));
    document.body.style.setProperty('--ui-control-alpha', opacity(0.09));
    document.body.style.setProperty('--ui-primary-alpha', opacity(0.2));
    document.body.style.setProperty('--ui-modal-alpha', opacity(0.65));
    applyUiBlur();
  });
  bindRangeSetting('background-transparency', 'background-transparency-value', 'glass-player-background-transparency', 0, 100, '%', (value) => {
    backgroundTransparency = value;
    document.body.style.setProperty('--background-visibility', String(1 - value / 100));
    applyBackgroundBlur();
  });
  bindRangeSetting('ui-blur', 'ui-blur-value', 'glass-player-ui-blur', 24, 48, 'px', (value) => {
    uiBlur = value;
    applyUiBlur();
  });
  bindRangeSetting('background-blur', 'background-blur-value', 'glass-player-background-blur', 24, 48, 'px', (value) => {
    backgroundBlur = value;
    applyBackgroundBlur();
  });
  sourceControl?.querySelectorAll<HTMLButtonElement>('.settings-segment').forEach((button) => {
    button.addEventListener('click', () => {
      defaultAudioSource = button.dataset.value ?? 'auto';
      selectSegment(sourceControl, defaultAudioSource);
      storeSetting('glass-player-default-audio-source', defaultAudioSource);
    });
  });
  formatControl?.querySelectorAll<HTMLButtonElement>('.settings-segment').forEach((button) => {
    button.addEventListener('click', () => {
      audioFormat = button.dataset.value === 'mp3' ? 'mp3' : 'm4a';
      selectSegment(formatControl, audioFormat);
      storeSetting('glass-player-audio-format', audioFormat);
    });
  });
  const ambientGlowToggle = document.getElementById('ambient-glow-toggle') as HTMLInputElement | null;
  let ambientArtworkGlow = readSetting('glass-player-ambient-artwork-glow', 'true') !== 'false';
  if (ambientGlowToggle) ambientGlowToggle.checked = ambientArtworkGlow;
  ambientGlowToggle?.addEventListener('change', () => {
    ambientArtworkGlow = ambientGlowToggle.checked;
    storeSetting('glass-player-ambient-artwork-glow', String(ambientArtworkGlow));
    if (ambientArtworkGlow) {
      const cover = audio?.dataset.cover;
      if (cover) applyAmbientCover(cover);
    } else {
      document.body.style.removeProperty('--album-glow');
    }
  });
  const discordPresenceToggle = document.getElementById('discord-presence-toggle') as HTMLInputElement | null;
  let discordPresenceEnabled = readSetting('glass-player-discord-presence', 'false') === 'true';
  if (discordPresenceToggle) discordPresenceToggle.checked = discordPresenceEnabled;
  discordPresenceToggle?.addEventListener('change', () => {
    discordPresenceEnabled = discordPresenceToggle.checked;
    storeSetting('glass-player-discord-presence', String(discordPresenceEnabled));
    refreshDiscordPresence(discordPresenceEnabled && !!audio && !audio.paused);
  });
  document.getElementById('reset-blur-transparency')?.addEventListener('click', () => {
    const defaults: Array<[string, number]> = [
      ['ui-transparency', 88],
      ['background-transparency', 0],
      ['ui-blur', 24],
      ['background-blur', 24],
    ];
    defaults.forEach(([id, value]) => {
      const input = document.getElementById(id) as HTMLInputElement | null;
      if (!input) return;
      input.value = String(value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  });

  const spotifyInput = document.getElementById('spotify-link') as HTMLInputElement | null;
  const spotifySearch = document.getElementById('search-spotify') as HTMLButtonElement | null;
  const searchStatus = document.getElementById('search-status');
  const spotifyResults = document.getElementById('spotify-results');
  const clearDownloadsButton = document.getElementById('clear-downloads') as HTMLButtonElement | null;
  const storageStatus = document.getElementById('storage-status');
  const downloadAllRow = document.getElementById('download-all-row') as HTMLDivElement | null;
  const downloadAllButton = document.getElementById('download-all') as HTMLButtonElement | null;
  const cancelPlaylistImportButton = document.getElementById('cancel-playlist-import') as HTMLButtonElement | null;
  let loadedLinkImport: LinkImport | undefined;

  const renderImportResults = (result: LinkImport) => {
    if (!spotifyResults) return;
    loadedLinkImport = result;
    if (downloadAllRow) downloadAllRow.hidden = !result.collection_id;
    spotifyResults.replaceChildren(...result.tracks.map((track) => {
      const card = document.createElement('article');
      card.className = 'spotify-result';
      const heading = document.createElement('strong');
      heading.textContent = track.title;
      const byline = document.createElement('span');
      byline.textContent = track.artists || (track.linked_recording_id?.startsWith('soundcloud:') ? 'SoundCloud'
        : track.linked_recording_id ? 'YouTube Music' : 'Spotify');
      const links = document.createElement('div');
      links.className = 'service-links';
      const services = track.linked_recording_id ? [['Download', 'auto']] : [
        ['SoundCloud', 'soundcloud'],
        ['YouTube Music', 'youtube-music'],
        ['YouTube', 'youtube'],
      ];
      for (const [name, provider] of services) {
        const link = document.createElement('button');
        link.type = 'button';
        link.className = 'service-link';
        link.textContent = name;
        link.addEventListener('click', () => enqueueLinkDownload(track, provider));
        links.append(link);
      }
      card.append(heading, byline, links);
      return card;
    }));
  };

  const searchImportLink = async () => {
    const url = spotifyInput?.value.trim();
    if (!url || !spotifySearch || spotifySearch.disabled) return;
    spotifySearch.disabled = true;
    spotifySearch.classList.add('is-loading');
    spotifySearch.setAttribute('aria-busy', 'true');
    spotifySearch.textContent = 'Searching…';
    if (searchStatus) searchStatus.textContent = 'Checking link…';
    spotifyResults?.replaceChildren();
    loadedLinkImport = undefined;
    if (downloadAllRow) downloadAllRow.hidden = true;
    try {
      const result = await invoke<LinkImport>('inspect_import_link', { url });
      renderImportResults(result);
      if (searchStatus) searchStatus.textContent = result.collection_id
        ? `Found ${result.tracks.length} tracks in ${result.collection_name || 'this collection'}. Import it into Playlists.`
        : result.tracks[0]?.linked_recording_id ? 'Ready to download the linked track.' : 'Choose a provider to download this track.';
    } catch (error) {
      if (searchStatus) searchStatus.textContent = String(error);
    } finally {
      spotifySearch.disabled = false;
      spotifySearch.classList.remove('is-loading');
      spotifySearch.removeAttribute('aria-busy');
      spotifySearch.textContent = 'Check link';
    }
  };
  spotifySearch?.addEventListener('click', () => void searchImportLink());
  spotifyInput?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') void searchImportLink();
  });

  const audio = document.getElementById('audio-player') as HTMLAudioElement | null;
  const filePicker = document.getElementById('audio-files') as HTMLInputElement | null;
  const importButton = document.getElementById('import-audio');
  const libraryFilter = document.getElementById('library-filter') as HTMLInputElement | null;
  const library = document.getElementById('library-list');
  library?.addEventListener('scroll', () => {
    library.classList.toggle('is-scrolled', library.scrollTop > 0);
  }, { passive: true });
  const queueList = document.getElementById('queue-list');
  const title = document.getElementById('track-title');
  const artist = document.getElementById('track-artist');
  const playButton = document.getElementById('toggle-playback');
  const volumeSlider = document.getElementById('volume-slider') as HTMLInputElement | null;
  const setPlaybackButton = (playing: boolean) => {
    if (!playButton) return;
    playButton.innerHTML = playing
      ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5h4v14H7zM14 5h4v14h-4z" /></svg>'
      : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5l11 7-11 7z" /></svg>';
    playButton.setAttribute('aria-label', playing ? 'Pause' : 'Play');
    playButton.title = playing ? 'Pause' : 'Play';
  };
  if (audio && volumeSlider) volumeSlider.value = String(audio.volume);
  volumeSlider?.addEventListener('input', () => {
    if (audio) audio.volume = Number(volumeSlider.value);
  });
  const seek = document.getElementById('seek-slider') as HTMLInputElement | null;
  const seekWavePath = document.querySelector<SVGPathElement>('.seek-wave-base');
  const seekWaveProgress = document.getElementById('seek-wave-progress') as SVGPathElement | null;
  const seekWaveDot = document.getElementById('seek-wave-dot');
  const seekControl = seekWaveDot?.parentElement;
  let seekControlWidth = seekControl?.getBoundingClientRect().width ?? 0;
  let seekControlHeight = seekControl?.getBoundingClientRect().height ?? 0;
  let seekWaveLength = 0;
  try { seekWaveLength = seekWavePath?.getTotalLength() ?? 0; } catch { /* SVG can initialize after layout. */ }
  if (seekControl && typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(([entry]) => {
      seekControlWidth = entry.contentRect.width;
      seekControlHeight = entry.contentRect.height;
    }).observe(seekControl);
  }
  const artwork = document.getElementById('artwork-placeholder');
  let tracks: LibraryTrack[] = [];
  let currentTrack = -1;
  let activePlaybackPlaylistId: string | null = null;
  const playlistStorageKey = 'glass-player-playlists';
  const playlistSelectionKey = 'glass-player-selected-playlist';
  const playlists: Playlist[] = (() => {
    try {
      const value: unknown = JSON.parse(readSetting(playlistStorageKey, '[]'));
      if (!Array.isArray(value)) return [];
      return value.filter((item): item is Playlist => Boolean(item && typeof item.id === 'string' && typeof item.name === 'string' && Array.isArray(item.trackIds) && item.trackIds.every((id: unknown) => typeof id === 'string')));
    } catch { return []; }
  })();
  let selectedPlaylistId = readSetting(playlistSelectionKey, '') || playlists[0]?.id || '';
  let libraryPlaylistId: string | null = null;
  const refreshDiscordPresence = (isPlaying: boolean) => {
    void invoke('update_discord_presence', {
      title: discordPresenceEnabled && isPlaying
        ? tracks[currentTrack]?.title?.trim() || tracks[currentTrack]?.name?.trim() || 'Unknown track'
        : '',
      artist: discordPresenceEnabled && isPlaying
        ? tracks[currentTrack]?.artist?.trim() || 'Unknown artist'
        : '',
    }).catch((error: unknown) => console.error('Could not update Discord Rich Presence:', error));
  };
  const lyricWordList = document.getElementById('lyrics-word-list');
  const lyricStatus = document.getElementById('lyrics-status');
  const lyricHeading = document.getElementById('lyrics-track-heading');
  const lyricControls = document.getElementById('lyric-controls');
  const lyricSourceSelect = document.querySelector<HTMLSelectElement>('#lyric-source-select');
  const lyricSourceAvailability = document.getElementById('lyric-source-availability');
  const lyricSourceMessage = document.getElementById('lyric-source-message');
  const lyricOffsetValue = document.getElementById('lyric-offset-value');
  const lyricOffsetReset = document.querySelector<HTMLButtonElement>('#lyric-offset-reset');
  const lyricStyleSelect = document.querySelector<HTMLSelectElement>('#lyric-style-select');
  const lyricStyleKey = 'glass-player-lyric-style';
  const lyricReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  let lyricStyle = 'classic';
  let lyricWords: LyricWord[] = [];
  let lyricWordElements: HTMLElement[] = [];
  let lyricLineElements: HTMLElement[] = [];
  let activeLyricLine = -1;
  let glowingLyricWords = new Set<number>();
  let lyricRequest: AbortController | undefined;
  let lyricPreferencesKey = '';
  let lyricPreferences = readLyricPreferences('');
  let lyricMatches: LyricMatch[] = [];
  let automaticLyricMatch: LyricMatch | undefined;
  const playlistTrackId = (track: LibraryTrack) => {
    if (track.playlistRecordingId) return track.playlistRecordingId;
    if (track.file) return `local:${track.file.name}:${track.file.size}:${track.file.lastModified}`;
    const metadataKey = `${track.artist.trim()}\u0000${track.title.trim()}`.normalize('NFKC').toLocaleLowerCase();
    return `track:${metadataKey}`;
  };
  const tracksForPlaylist = (playlist?: Playlist) => {
    const indexed = tracks.map((track, index) => ({ track, index }));
    if (!playlist) {
      const standalone = indexed.filter(({ track }) => !track.playlistRecordingId);
      const paths = new Set(standalone.map(({ track }) => track.path));
      const recordings = new Set(standalone.map(({ track }) => track.downloadIdentity));
      return indexed.filter(({ track }) => !track.playlistRecordingId ||
        (!!track.path && !track.downloadStatus && !paths.has(track.path) &&
          !recordings.has(track.playlistRecordingId)));
    }
    const byId = new Map(indexed.map((entry) => [playlistTrackId(entry.track), entry]));
    return playlist.trackIds.flatMap((id) => {
      const entry = byId.get(id);
      return entry ? [entry] : [];
    });
  };
  const savePlaylists = () => {
    const batch = activePlaylistImport;
    const saved = batch ? playlists.map((playlist) => playlist.id === batch.playlistId ? {
      ...playlist,
      trackIds: playlist.trackIds.filter((id) => !batch.pendingIds.has(id) || batch.initialIds.has(id)),
    } : playlist) : playlists;
    storeSetting(playlistStorageKey, JSON.stringify(saved));
    storeSetting(playlistSelectionKey, selectedPlaylistId);
  };
  const renderLyricMatch = (match?: LyricMatch) => {
    lyricWords = match?.words ?? [];
    lyricWordElements = [];
    lyricLineElements = [];
    activeLyricLine = -2;
    glowingLyricWords.clear();
    if (!lyricWordList) return;
    const fragment = document.createDocumentFragment();
    lyricWords.forEach((word, index) => {
      let line = lyricLineElements[word.line];
      if (!line) {
        line = document.createElement('p');
        line.className = 'lyrics-line';
        line.classList.toggle('has-line-timing', !!word.lineOnly);
        lyricLineElements[word.line] = line;
        fragment.append(line);
      }
      const element = document.createElement('span');
      element.className = 'lyrics-word';
      element.textContent = word.text;
      line.append(element);
      lyricWordElements[index] = element;
    });
    lyricWordList.replaceChildren(fragment);
    lyricWordList.scrollTop = 0;
    updateLyrics(audio?.currentTime ?? 0);
    scrollToLyricLine(false);
    audio?.dispatchEvent(new Event('refract-lyrics-change'));
  };

  const resetLyricLookup = (track?: LibraryTrack) => {
    lyricRequest?.abort();
    lyricRequest = undefined;
    lyricPreferencesKey = '';
    lyricMatches = [];
    automaticLyricMatch = undefined;
    if (lyricControls) lyricControls.hidden = true;
    if (lyricSourceAvailability) lyricSourceAvailability.hidden = true;
    renderLyricMatch();
    if (lyricHeading) lyricHeading.textContent = track ? `${track.title}${track.artist ? ` · ${track.artist}` : ''}` : 'Lyrics';
    if (lyricStatus) lyricStatus.textContent = track ? 'Looking up synchronized lyrics…' : '';
  };

  const updateLyricOffsetControl = () => {
    const offset = lyricPreferences.offset;
    if (lyricOffsetValue) lyricOffsetValue.textContent = `${offset > 0 ? '+' : ''}${offset.toFixed(1)} s`;
    if (lyricOffsetReset) lyricOffsetReset.disabled = offset === 0;
  };

  const describeLyricMatch = (match: LyricMatch) => {
    const provider = match.source === 'lrcmux' && match.provider !== 'LRCMux' ? `LRCMux · ${match.provider}` : match.provider;
    return `${provider} (${match.level === 'word' ? 'word sync' : 'line sync'})`;
  };

  const loadLyrics = async (track: LibraryTrack) => {
    resetLyricLookup(track);
    if (!track.duration || !Number.isFinite(track.duration) || track.duration <= 0) {
      if (lyricStatus) lyricStatus.textContent = 'Waiting for the track duration before checking lyrics.';
      return;
    }
    const recording = { title: track.title, artist: track.artist, duration: track.duration };
    const identity = track.path ? `file:${track.path}` : playlistTrackId(track);
    lyricPreferencesKey = `glass-player-lyric-preferences:${identity}:${Math.round(recording.duration)}`;
    lyricPreferences = readLyricPreferences(readSetting(lyricPreferencesKey, ''));
    updateLyricOffsetControl();

    const controller = new AbortController();
    lyricRequest = controller;
    const results = await Promise.allSettled([
      fetchLrcMux(recording, AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)])),
      fetchLrcLib(recording, AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]),
        (duration) => invoke('lookup_lrclib', { title: recording.title, artist: recording.artist, duration })),
    ]);
    if (lyricRequest !== controller) return;
    lyricMatches = results.flatMap((result) => result.status === 'fulfilled' && result.value ? [result.value] : []);
    automaticLyricMatch = chooseLyricMatch(lyricMatches, recording);
    const selected = chooseLyricMatch(lyricMatches, recording, lyricPreferences.source);
    if (!selected || !automaticLyricMatch) {
      if (lyricStatus) lyricStatus.textContent = results.some((result) => result.status === 'rejected')
        ? 'Synchronized lyrics are unavailable right now.'
        : 'No synchronized lyrics match this recording.';
      return;
    }

    if (lyricSourceSelect) {
      lyricSourceSelect.replaceChildren(
        new Option(`Automatic · ${describeLyricMatch(automaticLyricMatch)}`, 'auto'),
        ...lyricMatches.map((match) => new Option(describeLyricMatch(match), match.source)),
      );
      lyricSourceSelect.value = selected.source === lyricPreferences.source ? selected.source : 'auto';
    }
    if (lyricControls) lyricControls.hidden = false;
    if (lyricSourceAvailability && lyricSourceMessage && lyricMatches.length === 1) {
      const missingIndex = selected.source === 'lrcmux' ? 1 : 0;
      const missingName = missingIndex === 1 ? 'LRCLIB' : 'LRCMux';
      lyricSourceMessage.textContent = results[missingIndex].status === 'rejected'
        ? `${missingName} lookup failed.`
        : `${missingName} has no synced match for this recording.`;
      lyricSourceAvailability.hidden = false;
    }
    if (lyricStatus) lyricStatus.textContent = !lyricPreferences.source || selected.source === lyricPreferences.source
      ? ''
      : 'Saved lyrics source unavailable. Using the automatic source.';
    renderLyricMatch(selected);
  };

  const saveLyricPreferences = () => {
    if (lyricPreferencesKey) storeSetting(lyricPreferencesKey, JSON.stringify(lyricPreferences));
  };

  lyricSourceSelect?.addEventListener('change', () => {
    const source = lyricSourceSelect.value;
    const manual = lyricMatches.find((match) => match.source === source);
    const match = manual ?? automaticLyricMatch;
    if (!match) return;
    lyricPreferences.source = manual?.source;
    saveLyricPreferences();
    if (lyricStatus) lyricStatus.textContent = '';
    renderLyricMatch(match);
  });

  const setLyricOffset = (offset: number) => {
    if (!lyricWords.length || !Number.isSafeInteger(offset * 2)) return;
    lyricPreferences.offset = offset;
    saveLyricPreferences();
    updateLyricOffsetControl();
    updateLyrics(audio?.currentTime ?? 0);
    scrollToLyricLine(false);
    audio?.dispatchEvent(new Event('refract-lyrics-change'));
  };
  document.getElementById('lyric-offset-earlier')?.addEventListener('click', () => setLyricOffset(lyricPreferences.offset - 0.5));
  document.getElementById('lyric-offset-later')?.addEventListener('click', () => setLyricOffset(lyricPreferences.offset + 0.5));
  lyricOffsetReset?.addEventListener('click', () => setLyricOffset(0));
  document.getElementById('lyric-source-retry')?.addEventListener('click', () => {
    const track = tracks[currentTrack];
    if (track) void loadLyrics(track);
  });
  const scrollToLyricLine = (smooth: boolean) => {
    if (!lyricWordList || lyricsScreen?.hidden) return;
    const line = lyricLineElements[activeLyricLine];
    // Layout offsets keep the scroll target steady during the floating animation.
    const top = line ? line.offsetTop + (line.offsetHeight - lyricWordList.clientHeight) / 2 : 0;
    lyricWordList.scrollTo({ top, behavior: smooth && !lyricReducedMotion.matches ? 'smooth' : 'instant' });
  };
  const updateLyrics = (playbackTime: number) => {
    if (lyricsScreen?.hidden || !lyricWords.length) return;
    const time = playbackTime - lyricPreferences.offset;
    let latestStarted = -1;
    for (let index = 0; index < lyricWords.length; index += 1) {
      if (time >= lyricWords[index].start) latestStarted = index;
    }
    const nextLine = latestStarted >= 0 ? lyricWords[latestStarted].line : -1;
    const classic = lyricStyle === 'classic';
    const lineChanged = nextLine !== activeLyricLine;
    if (lineChanged) {
      activeLyricLine = nextLine;
      lyricLineElements.forEach((element, lineIndex) => {
        const distance = nextLine >= 0 ? Math.abs(lineIndex - nextLine) : Number.POSITIVE_INFINITY;
        element.classList.toggle('is-current', distance === 0);
        element.classList.toggle('is-nearby', distance === 1);
        if (classic) {
          const classicDistance = nextLine >= 0 ? distance : lineIndex + 1;
          element.style.setProperty('--classic-blur', `${Math.min(classicDistance * 0.9, 4)}px`);
          element.style.setProperty('--classic-opacity', String(Math.max(0.2, 1 - classicDistance * 0.18)));
          element.style.setProperty('--classic-scale', String(Math.max(0.94, 1 - classicDistance * 0.015)));
        }
      });
    }
    const nextGlowing = new Set<number>();
    const ease = (progress: number) => {
      const clamped = Math.max(0, Math.min(1, progress));
      return clamped * clamped * (3 - 2 * clamped);
    };
    const handoff = (left: LyricWord, right: LyricWord) => {
      const gap = right.start - left.end;
      if (left.lineOnly || right.lineOnly || left.line !== right.line || gap < -0.04 || gap > 0.10) return undefined;
      const center = (left.end + right.start) / 2;
      // Cover the whole gap and ease into both words, even on very short syllables.
      const halfWidth = Math.max(0, gap / 2) +
        Math.min(0.09, (left.end - left.start) * 0.45, (right.end - right.start) * 0.45);
      return ease((time - center + halfWidth) / (2 * halfWidth));
    };
    let firstWord = 0;
    let afterLastWord = lyricWords.length;
    if (!classic) {
      firstWord = Math.max(0, latestStarted);
      afterLastWord = firstWord;
      if (latestStarted >= 0 && lyricStyle !== 'focus') {
        while (firstWord > 0 && lyricWords[firstWord - 1].line === nextLine) firstWord -= 1;
        afterLastWord = latestStarted + 1;
      }
    }
    for (let index = firstWord; index < afterLastWord; index += 1) {
      const word = lyricWords[index];
      if (word.lineOnly) continue;
      if (!classic) {
        if (time < word.start) continue;
        const progress = lyricReducedMotion.matches ? 1 : Math.min(1, (time - word.start) / (word.end - word.start));
        const style = lyricWordElements[index]?.style;
        const sweep = `${(progress * 100).toFixed(1)}%`;
        if (style && style.getPropertyValue('--lyric-sweep') !== sweep) {
          style.setProperty('--lyric-sweep', sweep);
          if (lyricStyle !== 'karaoke') style.setProperty('--lyric-glow', progress.toFixed(3));
        }
        nextGlowing.add(index);
        continue;
      }
      // Allow for the longest bridged gap plus the easing inside the adjacent word.
      const trailDuration = 0.36;
      if (time < word.start - 0.19 || time > word.end + trailDuration) continue;
      const previous = lyricWords[index - 1];
      const next = lyricWords[index + 1];
      const fade = Math.min(0.14, (word.end - word.start) * 0.45);
      const enter = (previous && handoff(previous, word)) ?? ease((time - word.start) / fade);
      const leave = (next && handoff(word, next)) ?? ease((time - word.end + fade) / fade);
      const strength = enter * (1 - leave);
      const sweep = Math.max(0, Math.min(1, (time - word.start) / (word.end - word.start)));
      const trail = sweep > 0 ? 1 - ease((time - word.end) / trailDuration) : 0;
      if (strength > 0 || trail > 0) {
        nextGlowing.add(index);
        const style = lyricWordElements[index]?.style;
        style?.setProperty('--lyric-glow', String(Math.min(1, Math.sqrt(strength) * 1.3)));
        style?.setProperty('--lyric-trail', String(trail));
        style?.setProperty('--lyric-sweep', `${sweep * 100}%`);
      }
    }
    for (const index of glowingLyricWords) {
      if (nextGlowing.has(index)) continue;
      lyricWordElements[index]?.removeAttribute('style');
    }
    glowingLyricWords = nextGlowing;
    if (lineChanged) scrollToLyricLine(true);
  };
  const applyLyricStyle = (value: string) => {
    lyricStyle = Array.from(lyricStyleSelect?.options ?? []).some((option) => option.value === value) ? value : 'classic';
    if (lyricStyleSelect) lyricStyleSelect.value = lyricStyle;
    if (lyricsScreen) lyricsScreen.dataset.lyricStyle = lyricStyle;
    glowingLyricWords.forEach((index) => lyricWordElements[index]?.removeAttribute('style'));
    glowingLyricWords.clear();
    activeLyricLine = -2;
    updateLyrics(audio?.currentTime ?? 0);
  };
  applyLyricStyle(readSetting(lyricStyleKey, 'classic'));
  lyricStyleSelect?.addEventListener('change', () => {
    applyLyricStyle(lyricStyleSelect.value);
    storeSetting(lyricStyleKey, lyricStyle);
  });
  lyricReducedMotion.addEventListener('change', () => {
    updateLyrics(audio?.currentTime ?? 0);
    scrollToLyricLine(false);
  });
  if (lyricWordList) new ResizeObserver(() => scrollToLyricLine(false)).observe(lyricWordList);
  let streamingSearchQuery = '';
  let streamingSearchStatus = '';
  let streamingSearchResults: StreamingSearchTrack[] = [];
  let streamingSearchTimer = 0;
  let streamingSearchRequest = 0;

  const visualizerCanvas = document.getElementById('artwork-visualizer') as HTMLCanvasElement | null;
  const visualizerContext = visualizerCanvas?.getContext('2d') ?? null;
  let audioContext: AudioContext | null = null;
  let audioAnalyser: AnalyserNode | null = null;
  let audioAnalyserSource: MediaElementAudioSourceNode | null = null;
  let visualizerMonitor: HTMLAudioElement | null = null;
  let visualizerMute: GainNode | null = null;
  let visualizerSamples: Uint8Array<ArrayBuffer> | null = null;
  let visualizerFrame = 0;
  let visualizerColor = { red: 240, green: 243, blue: 250 };
  const visualizerPointCount = 160;
  const visualizerLevels = new Float32Array(visualizerPointCount);
  const visualizerPoints: Array<[number, number]> = Array.from({ length: visualizerPointCount }, () => [0, 0]);

  const drawArtworkVisualizer = () => {
    if (!visualizerCanvas || !visualizerContext) return;
    const rect = visualizerCanvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const pixelRatio = window.devicePixelRatio || 1;
    const pixelWidth = Math.round(rect.width * pixelRatio);
    const pixelHeight = Math.round(rect.height * pixelRatio);
    if (visualizerCanvas.width !== pixelWidth || visualizerCanvas.height !== pixelHeight) {
      visualizerCanvas.width = pixelWidth;
      visualizerCanvas.height = pixelHeight;
    }
    visualizerContext.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    visualizerContext.clearRect(0, 0, rect.width, rect.height);
    visualizerContext.lineCap = 'round';
    const artworkRect = visualizerCanvas.parentElement?.getBoundingClientRect();
    if (!artworkRect?.width || !artworkRect.height) return;
    const left = (rect.width - artworkRect.width) / 2;
    const top = (rect.height - artworkRect.height) / 2;
    const right = rect.width - left;
    const bottom = rect.height - top;
    const artworkCorner = Number.parseFloat(getComputedStyle(artwork!).borderTopLeftRadius) || 22;
    const corner = Math.min(artworkCorner, (right - left) / 2, (bottom - top) / 2);
    const horizontal = right - left - corner * 2;
    const vertical = bottom - top - corner * 2;
    const arcLength = (Math.PI * corner) / 2;
    const perimeter = 2 * horizontal + 2 * vertical + 4 * arcLength;
    const count = visualizerPointCount;
    const pointOnRoundedRect = (distance: number): [number, number, number, number] => {
      let d = distance % perimeter;
      if (d < horizontal) return [left + corner + d, top, 0, -1];
      d -= horizontal;
      if (d < arcLength) {
        const angle = -Math.PI / 2 + d / corner;
        return [right - corner + Math.cos(angle) * corner, top + corner + Math.sin(angle) * corner, Math.cos(angle), Math.sin(angle)];
      }
      d -= arcLength;
      if (d < vertical) return [right, top + corner + d, 1, 0];
      d -= vertical;
      if (d < arcLength) {
        const angle = d / corner;
        return [right - corner + Math.cos(angle) * corner, bottom - corner + Math.sin(angle) * corner, Math.cos(angle), Math.sin(angle)];
      }
      d -= arcLength;
      if (d < horizontal) return [right - corner - d, bottom, 0, 1];
      d -= horizontal;
      if (d < arcLength) {
        const angle = Math.PI / 2 + d / corner;
        return [left + corner + Math.cos(angle) * corner, bottom - corner + Math.sin(angle) * corner, Math.cos(angle), Math.sin(angle)];
      }
      d -= arcLength;
      if (d < vertical) return [left, bottom - corner - d, -1, 0];
      d -= vertical;
      const angle = Math.PI + d / corner;
      return [left + corner + Math.cos(angle) * corner, top + corner + Math.sin(angle) * corner, Math.cos(angle), Math.sin(angle)];
    };
    let lowBandEnergy = 0;
    if (!audio?.paused && visualizerSamples?.length) {
      const lowBandCount = Math.min(96, visualizerSamples.length);
      for (let bin = 0; bin < lowBandCount; bin++) lowBandEnergy += visualizerSamples[bin] ?? 0;
      lowBandEnergy = Math.pow((lowBandEnergy / lowBandCount) / 255, 0.62);
    }
    for (let index = 0; index < count; index++) {
      let localEnergy = 0;
      if (!audio?.paused && visualizerSamples?.length) {
        const position = (index / count) ** 1.15;
        const firstBin = Math.floor(position * visualizerSamples.length * 0.68);
        const binCount = Math.min(12, visualizerSamples.length - firstBin);
        for (let bin = 0; bin < binCount; bin++) localEnergy += visualizerSamples[firstBin + bin] ?? 0;
        localEnergy = Math.pow((localEnergy / Math.max(1, binCount)) / 255, 0.78);
      }
      const targetLevel = Math.min(0.82, localEnergy * 0.62 + lowBandEnergy * 0.38);
      const smoothing = targetLevel > visualizerLevels[index] ? 0.13 : 0.08;
      visualizerLevels[index] += (targetLevel - visualizerLevels[index]) * smoothing;
    }
    for (let index = 0; index < count; index++) {
      let neighborhood = 0;
      for (let offset = -4; offset <= 4; offset++) {
        const weight = 5 - Math.abs(offset);
        neighborhood += visualizerLevels[(index + offset + count) % count] * weight;
      }
      const level = neighborhood / 25;
      const [x, y, nx, ny] = pointOnRoundedRect((index / count) * perimeter);
      const distance = 4 + level * 13;
      visualizerPoints[index][0] = x + nx * distance;
      visualizerPoints[index][1] = y + ny * distance;
    }
    visualizerContext.beginPath();
    for (let index = 0; index < count; index++) {
      const current = visualizerPoints[index];
      const next = visualizerPoints[(index + 1) % count];
      if (index === 0) visualizerContext.moveTo((visualizerPoints[count - 1][0] + current[0]) / 2, (visualizerPoints[count - 1][1] + current[1]) / 2);
      visualizerContext.quadraticCurveTo(current[0], current[1], (current[0] + next[0]) / 2, (current[1] + next[1]) / 2);
    }
    visualizerContext.closePath();
    visualizerContext.strokeStyle = `rgba(${visualizerColor.red}, ${visualizerColor.green}, ${visualizerColor.blue}, 0.82)`;
    visualizerContext.lineWidth = 2;
    visualizerContext.shadowColor = `rgba(${visualizerColor.red}, ${visualizerColor.green}, ${visualizerColor.blue}, 0.3)`;
    visualizerContext.shadowBlur = 4;
    visualizerContext.stroke();
    visualizerContext.shadowBlur = 0;
  };
  const animateArtworkVisualizer = () => {
    if (!audio || audio.paused || !visualizerMonitor || visualizerMonitor.paused || !audioAnalyser || !visualizerSamples) {
      visualizerFrame = 0;
      return;
    }
    audioAnalyser.getByteFrequencyData(visualizerSamples);
    drawArtworkVisualizer();
    visualizerFrame = requestAnimationFrame(animateArtworkVisualizer);
  };
  const startArtworkVisualizer = async () => {
    if (!audio) return;
    try {
      if (!audioAnalyser) {
        visualizerMonitor = new Audio();
        visualizerMonitor.preload = 'auto';
        visualizerMonitor.crossOrigin = 'anonymous';
        visualizerMonitor.playbackRate = audio.playbackRate;
        visualizerMonitor.src = audio.currentSrc || audio.src;
        audioContext = new AudioContext();
        audioAnalyser = audioContext.createAnalyser();
        audioAnalyser.fftSize = 1024;
        audioAnalyser.minDecibels = -88;
        audioAnalyser.maxDecibels = -20;
        audioAnalyser.smoothingTimeConstant = 0.74;
        audioAnalyserSource = audioContext.createMediaElementSource(visualizerMonitor);
        audioAnalyserSource.connect(audioAnalyser);
        visualizerMute = audioContext.createGain();
        // Keep the analysis graph active while making the second, monitor-only stream inaudible.
        visualizerMute.gain.value = 0.0001;
        audioAnalyser.connect(visualizerMute);
        visualizerMute.connect(audioContext.destination);
        visualizerSamples = new Uint8Array(audioAnalyser.frequencyBinCount);
      }
      if (visualizerMonitor && visualizerMonitor.src !== (audio.currentSrc || audio.src)) {
        visualizerMonitor.src = audio.currentSrc || audio.src;
        visualizerMonitor.load();
      }
      const resumeContext = audioContext?.resume() ?? Promise.resolve();
      let playMonitor: Promise<void> = Promise.resolve();
      if (visualizerMonitor) {
        visualizerMonitor.playbackRate = audio.playbackRate;
        if (visualizerMonitor.readyState >= HTMLMediaElement.HAVE_METADATA) {
          visualizerMonitor.currentTime = audio.currentTime;
        }
        if (visualizerMonitor.paused) playMonitor = visualizerMonitor.play();
      }
      await Promise.all([resumeContext, playMonitor]);
    } catch (error) {
      console.error('Could not start the audio visualizer:', error);
      return;
    }
    if (!visualizerFrame) visualizerFrame = requestAnimationFrame(animateArtworkVisualizer);
  };
  drawArtworkVisualizer();
  if (visualizerCanvas && typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(() => drawArtworkVisualizer()).observe(visualizerCanvas);
  }

  let coverTintSource = '';
  const setIdleBackground = () => {
    coverTintSource = '';
    if (audio) delete audio.dataset.coverTint;
    document.body.style.removeProperty('--album-cover');
    document.body.style.removeProperty('--album-glow');
    document.body.classList.remove('has-album-cover');
  };

  const lookupItunesArtwork = async (artistName: string, titleName: string): Promise<string | undefined> => {
    if (!artistName.trim() || !titleName.trim()) return undefined;
    const term = `${artistName} ${titleName}`.trim();
    try {
      const params = new URLSearchParams({ term, entity: 'song', limit: '12' });
      const response = await fetch(`https://itunes.apple.com/search?${params}`, { signal: AbortSignal.timeout(4000) });
      if (!response.ok) return undefined;
      const result = await response.json() as { results?: Array<{ artistName?: string; trackName?: string; artworkUrl100?: string }> };
      const normalize = (value = '') => value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
      const matching = new Set(result.results?.filter((candidate) =>
        normalize(candidate.artistName) === normalize(artistName) && normalize(candidate.trackName) === normalize(titleName))
        .map((candidate) => candidate.artworkUrl100).filter(Boolean));
      const artworkUrl = matching.size === 1 ? matching.values().next().value : undefined;
      return artworkUrl?.replace(/\d+x\d+bb/, '1200x1200bb') ?? artworkUrl;
    } catch {
      return undefined;
    }
  };

  const applyTrackArtwork = (coverUrl: string) => {
    if (!artwork || !audio) return;
    artwork.textContent = '';
    artwork.style.backgroundImage = `url("${coverUrl}")`;
    artwork.classList.add('has-artwork');
    audio.dataset.cover = coverUrl;
    applyAmbientCover(coverUrl);
  };

  const applyAmbientCover = (coverUrl: string) => {
    if (coverTintSource !== coverUrl) {
      coverTintSource = coverUrl;
      if (audio) delete audio.dataset.coverTint;
    }
    document.body.style.setProperty('--album-cover', `url("${coverUrl}")`);
    document.body.classList.add('has-album-cover');
    const image = new Image();
    image.crossOrigin = 'anonymous';
    image.onload = () => {
      if (audio?.dataset.cover !== coverUrl) return;
      try {
        const canvas = document.createElement('canvas');
        canvas.width = 24;
        canvas.height = 24;
        const context = canvas.getContext('2d', { willReadFrequently: true });
        if (!context) return;
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
        let red = 0;
        let green = 0;
        let blue = 0;
        for (let i = 0; i < pixels.length; i += 4) {
          red += pixels[i];
          green += pixels[i + 1];
          blue += pixels[i + 2];
        }
        const count = pixels.length / 4;
        const averageRed = Math.round(red / count);
        const averageGreen = Math.round(green / count);
        const averageBlue = Math.round(blue / count);
        if (audio) audio.dataset.coverTint = `${averageRed} ${averageGreen} ${averageBlue}`;
        visualizerColor = {
          red: Math.round(averageRed * 0.68 + 255 * 0.32),
          green: Math.round(averageGreen * 0.68 + 255 * 0.32),
          blue: Math.round(averageBlue * 0.68 + 255 * 0.32),
        };
        if (ambientArtworkGlow) {
          document.body.style.setProperty('--album-glow', `rgba(${averageRed}, ${averageGreen}, ${averageBlue}, 0.55)`);
        } else {
          document.body.style.removeProperty('--album-glow');
        }
        drawArtworkVisualizer();
      } catch {
        document.body.style.removeProperty('--album-glow');
      }
    };
    image.src = coverUrl;
  };

  const formatDuration = (duration?: number) => duration == null || !Number.isFinite(duration)
    ? ''
    : `${Math.floor(duration / 60)}:${String(Math.floor(duration % 60)).padStart(2, '0')}`;

  const updateSeekVisual = (progress: number) => {
    if (!seekWavePath || !seekWaveProgress || !seekWaveDot) return;
    try {
      const amount = Math.max(0, Math.min(100, progress)) / 100;
      if (!seekWaveLength) seekWaveLength = seekWavePath.getTotalLength();
      const point = seekWavePath.getPointAtLength(seekWaveLength * amount);
      if (!seekWaveProgress.style.strokeDasharray) seekWaveProgress.style.strokeDasharray = String(seekWaveLength);
      seekWaveProgress.style.strokeDashoffset = String(seekWaveLength * (1 - amount));
      if (seekControlWidth && seekControlHeight) {
        seekWaveDot.style.left = '0';
        seekWaveDot.style.top = '0';
        seekWaveDot.style.transform = `translate3d(${point.x / 1000 * seekControlWidth}px, ${point.y / 48 * seekControlHeight}px, 0) translate(-50%, -50%)`;
      } else {
        seekWaveDot.style.left = `${point.x / 1000 * 100}%`;
        seekWaveDot.style.top = `${point.y / 48 * 100}%`;
      }
    } catch {
      // The range input remains usable if SVG geometry is temporarily unavailable.
    }
  };
  let seekAnimationFrame = 0;
  let estimatedPlaybackTime = 0;
  let seekFrameTime = 0;
  const animateSeekProgress = (frameTime: number) => {
    if (!audio || !seek || audio.paused || !Number.isFinite(audio.duration) || audio.duration <= 0) {
      seekAnimationFrame = 0;
      return;
    }
    if (!seekFrameTime) {
      estimatedPlaybackTime = audio.currentTime;
    } else {
      estimatedPlaybackTime += ((frameTime - seekFrameTime) / 1000) * audio.playbackRate;
      // Correct clock drift gradually so media timeupdate ticks never jerk the dot.
      estimatedPlaybackTime += (audio.currentTime - estimatedPlaybackTime) * 0.08;
    }
    seekFrameTime = frameTime;
    estimatedPlaybackTime = Math.max(0, Math.min(audio.duration, estimatedPlaybackTime));
    updateLyrics(audio.currentTime);
    const progress = (estimatedPlaybackTime / audio.duration) * 100;
    if (!seek.matches(':active')) seek.value = String(progress);
    updateSeekVisual(seek.matches(':active') ? Number(seek.value) : progress);
    seekAnimationFrame = requestAnimationFrame(animateSeekProgress);
  };
  updateSeekVisual(0);

  const readFileDuration = (file: File): Promise<number | undefined> => new Promise((resolve) => {
    const probe = document.createElement('audio');
    const source = URL.createObjectURL(file);
    let settled = false;
    const finish = (duration?: number) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timeout);
      probe.removeAttribute('src');
      probe.load();
      URL.revokeObjectURL(source);
      resolve(duration);
    };
    const timeout = window.setTimeout(() => finish(), 10000);
    probe.preload = 'metadata';
    probe.addEventListener('loadedmetadata', () => finish(Number.isFinite(probe.duration) ? probe.duration : undefined), { once: true });
    probe.addEventListener('error', () => finish(), { once: true });
    probe.src = source;
  });

  const findEmbeddedCover = async (file: File): Promise<string | undefined> => {
    const extension = file.name.toLowerCase();
    if (!extension.endsWith('.mp3')) {
      if (!extension.endsWith('.m4a') && !extension.endsWith('.mp4')) return undefined;
      const scanMp4Atoms = (bytes: Uint8Array) => {
        const readUint32 = (offset: number) => ((bytes[offset] * 0x1000000) + (bytes[offset + 1] << 16) + (bytes[offset + 2] << 8) + bytes[offset + 3]) >>> 0;
        for (let i = 4; i + 16 < bytes.length; i++) {
          if (bytes[i] !== 99 || bytes[i + 1] !== 111 || bytes[i + 2] !== 118 || bytes[i + 3] !== 114) continue;
          const atomStart = i + 4;
          const atomSize = readUint32(atomStart);
          if (bytes[atomStart + 4] !== 100 || bytes[atomStart + 5] !== 97 || bytes[atomStart + 6] !== 116 || bytes[atomStart + 7] !== 97 || atomSize < 16) continue;
          const imageStart = atomStart + 16;
          const imageEnd = Math.min(atomStart + atomSize, bytes.length);
          if (imageEnd <= imageStart) continue;
          const imageKind = readUint32(atomStart + 8);
          const mime = imageKind === 14 ? 'image/png' : 'image/jpeg';
          return URL.createObjectURL(new Blob([bytes.slice(imageStart, imageEnd)], { type: mime }));
        }
        return undefined;
      };
      const windowSize = 16 * 1024 * 1024;
      const headCover = scanMp4Atoms(new Uint8Array(await file.slice(0, windowSize).arrayBuffer()));
      if (headCover) return headCover;
      const tailStart = Math.max(0, file.size - windowSize);
      if (tailStart > 0) return scanMp4Atoms(new Uint8Array(await file.slice(tailStart).arrayBuffer()));
      return undefined;
    }
    const bytes = new Uint8Array(await file.slice(0, 16 * 1024 * 1024).arrayBuffer());
    if (String.fromCharCode(...bytes.slice(0, 3)) !== 'ID3') return undefined;
    const version = bytes[3];
    const tagSize = ((bytes[6] & 0x7f) << 21) | ((bytes[7] & 0x7f) << 14) | ((bytes[8] & 0x7f) << 7) | (bytes[9] & 0x7f);
    let offset = 10;
    const end = Math.min(offset + tagSize, bytes.length);
    while (offset + 10 <= end) {
      const frameId = String.fromCharCode(...bytes.slice(offset, offset + 4));
      if (!/^[A-Z0-9]{4}$/.test(frameId)) break;
      const frameSize = version === 4
        ? ((bytes[offset + 4] & 0x7f) << 21) | ((bytes[offset + 5] & 0x7f) << 14) | ((bytes[offset + 6] & 0x7f) << 7) | (bytes[offset + 7] & 0x7f)
        : (bytes[offset + 4] * 0x1000000) + (bytes[offset + 5] << 16) + (bytes[offset + 6] << 8) + bytes[offset + 7];
      if (frameSize <= 0 || offset + 10 + frameSize > end) break;
      if (frameId === 'APIC') {
        const frame = bytes.slice(offset + 10, offset + 10 + frameSize);
        const encoding = frame[0];
        let cursor = 1;
        while (cursor < frame.length && frame[cursor] !== 0) cursor++;
        const mime = new TextDecoder().decode(frame.slice(1, cursor)) || 'image/jpeg';
        cursor += 2; // MIME terminator and picture type
        if (encoding === 1 || encoding === 2) {
          while (cursor + 1 < frame.length && (frame[cursor] !== 0 || frame[cursor + 1] !== 0)) cursor += 2;
          cursor += 2;
        } else {
          while (cursor < frame.length && frame[cursor] !== 0) cursor++;
          cursor++;
        }
        if (cursor < frame.length) return URL.createObjectURL(new Blob([frame.slice(cursor)], { type: mime }));
      }
      offset += 10 + frameSize;
    }
    return undefined;
  };

  const selectTrack = async (index: number, playlistId: string | null = null) => {
    const track = tracks[index];
    if (!audio || !track || clearingDownloads || track.downloadStatus || !(track.file || track.path)) return;
    const sameTrack = tracks[currentTrack] === track;
    const playlistChanged = activePlaybackPlaylistId !== playlistId;
    const previousCover = trackCover(track);
    activePlaybackPlaylistId = playlistId;
    currentTrack = index;
    refreshDiscordPresence(true);
    if (seek) seek.value = '0';
    updateSeekVisual(0);
    resetLyricLookup(track);
    audio.src = track.file ? URL.createObjectURL(track.file) : convertFileSrc(track.path!);
    if (title) title.textContent = track.title;
    if (artist) artist.textContent = [track.artist || 'LOCAL AUDIO', formatDuration(track.duration)].filter(Boolean).join(' · ');
    if (previousCover) applyTrackArtwork(previousCover);
    else if (!sameTrack && artwork) {
      artwork.textContent = 'Loading artwork...';
      artwork.style.removeProperty('background-image');
      artwork.classList.remove('has-artwork');
      setIdleBackground();
    }
    if (!previousCover) delete audio.dataset.cover;
    void ensureTrackArtwork(track).then((coverUrl) => {
      if (playlistChanged || coverUrl !== previousCover) renderLibrary();
      if (tracks[currentTrack] !== track) return;
      if (coverUrl && coverUrl !== previousCover) applyTrackArtwork(coverUrl);
      else if (!coverUrl && artwork) {
        artwork.textContent = 'Artwork appears here';
        artwork.style.removeProperty('background-image');
        artwork.classList.remove('has-artwork');
        setIdleBackground();
      }
    });
    void startArtworkVisualizer();
    await audio.play().catch((error: unknown) => console.error('Could not play audio:', error));
  };

  const renderLibrary = () => {
    const libraryHeading = document.getElementById('library-heading');
    const libraryPlaylistClear = document.getElementById('library-playlist-clear') as HTMLButtonElement | null;
    const libraryPlaylist = playlists.find((playlist) => playlist.id === libraryPlaylistId);
    if (libraryHeading) libraryHeading.textContent = libraryPlaylist?.name ?? 'Library';
    if (libraryPlaylistClear) libraryPlaylistClear.hidden = !libraryPlaylist;
    const makeTrackButton = (track: LibraryTrack, index: number, playlistId: string | null) => {
      const card = document.createElement('div');
      card.className = `library-track${track.downloadStatus ? ` is-${track.downloadStatus}` : ''}`;
      const cover = document.createElement('span');
      cover.className = 'library-track-cover';
      cover.setAttribute('aria-hidden', 'true');
      const coverUrl = trackCover(track);
      if (coverUrl) { cover.style.backgroundImage = `url("${coverUrl}")`; cover.classList.add('has-cover'); }
      else cover.textContent = '?';
      const label = document.createElement('span');
      label.className = 'library-track-label';
      label.textContent = track.title;
      const byline = document.createElement('span');
      byline.className = 'library-track-artist';
      byline.textContent = track.artist;
      const info = document.createElement('span');
      info.className = 'library-track-info';
      info.append(label, byline);
      const duration = document.createElement('span');
      duration.className = 'library-track-duration';
      duration.textContent = track.downloadStatus === 'queued' || track.downloadStatus === 'downloading'
        ? 'Importing' : track.downloadStatus === 'failed' ? 'Unavailable' : formatDuration(track.duration);
      const main = document.createElement('button');
      main.type = 'button';
      main.className = 'library-track-main';
      main.setAttribute('aria-label', track.artist ? `${track.title} by ${track.artist}` : track.title);
      main.disabled = !!track.downloadStatus;
      main.append(cover, info, duration);
      if (!track.downloadStatus) main.addEventListener('click', () => void selectTrack(index, playlistId));
      const action = document.createElement('button');
      action.type = 'button';
      action.className = 'library-track-action';
      if (track.downloadStatus === 'queued' || track.downloadStatus === 'downloading') {
        action.classList.add('is-busy'); action.disabled = true;
        action.setAttribute('aria-label', 'Importing');
        const spinner = document.createElement('span'); spinner.className = 'library-download-spinner'; action.append(spinner);
      } else if (track.downloadStatus === 'failed') {
        action.classList.add('is-retry'); action.setAttribute('aria-label', 'Retry download');
        action.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13 6a5.5 5.5 0 1 0 1 3M13 2v4h-4" /></svg>';
        action.addEventListener('click', () => { if (track.importTrack) enqueueLinkDownload(track.importTrack, track.downloadProvider ?? 'youtube-music', track); });
      } else {
        action.classList.add('is-play'); action.setAttribute('aria-label', 'Play track');
        action.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2.5v11l9-5.5z" /></svg>';
        action.addEventListener('click', () => void selectTrack(index, playlistId));
      }
      card.append(main, action);
      if (!track.downloadStatus && (track.file || track.path)) {
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'library-track-action library-track-delete';
        remove.textContent = '×';
        remove.title = track.path ? 'Delete downloaded song' : 'Remove from Library';
        remove.setAttribute('aria-label', `${track.path ? 'Delete' : 'Remove'} ${track.title}`);
        remove.addEventListener('click', () => requestTrackDeletion(track));
        card.append(remove);
      }
      return card;
    };
    const filter = libraryFilter?.value.trim().toLowerCase() ?? '';
    const visibleTracks = tracksForPlaylist(libraryPlaylist)
      .filter(({ track }) => !filter || `${track.title} ${track.artist}`.toLowerCase().includes(filter));
    if (library) {
      const content: HTMLElement[] = visibleTracks.map(({ track, index }) => makeTrackButton(track, index, libraryPlaylist?.id ?? null));
      if (!libraryPlaylist && streamingSearchQuery.length >= 2) {
        const section = document.createElement('section');
        section.className = 'streaming-search-section';
        const heading = document.createElement('div');
        heading.className = 'streaming-search-heading';
        heading.textContent = 'Streaming services';
        const status = document.createElement('p');
        status.className = 'streaming-search-status';
        status.textContent = streamingSearchStatus;
        status.setAttribute('aria-live', 'polite');
        status.classList.toggle('is-loading', streamingSearchStatus.startsWith('Searching'));
        section.append(heading, status);
        streamingSearchResults.forEach((result) => {
          const card = document.createElement('article');
          card.className = 'streaming-search-result';
          const cover = document.createElement('span');
          cover.className = 'streaming-search-cover';
          cover.setAttribute('aria-hidden', 'true');
          cover.textContent = '♪';
          if (result.artwork_url) {
            const image = document.createElement('img');
            image.alt = '';
            image.loading = 'lazy';
            image.referrerPolicy = 'no-referrer';
            image.addEventListener('error', () => image.remove(), { once: true });
            image.src = result.artwork_url;
            cover.append(image);
          }
          const info = document.createElement('span');
          info.className = 'streaming-search-info';
          const title = document.createElement('strong');
          title.textContent = result.title;
          const byline = document.createElement('span');
          const serviceName = result.provider === 'spotify' ? 'Spotify' : result.provider === 'soundcloud' ? 'SoundCloud' : 'YouTube Music / YouTube';
          byline.textContent = result.artists || serviceName;
          const service = document.createElement('span');
          service.className = 'streaming-search-service';
          service.textContent = serviceName;
          info.append(title, byline, service);
          const add = document.createElement('button');
          add.type = 'button';
          add.className = 'streaming-search-add';
          add.textContent = '+';
          add.setAttribute('aria-label', `Add ${result.title} from ${serviceName} to the library`);
          add.addEventListener('click', () => {
            const provider = result.provider === 'spotify' ? defaultAudioSource : result.provider;
            const fallback = result.sources.filter(({ provider: source, fallback_eligible }) =>
              fallback_eligible && source !== 'spotify' && (provider === 'auto' ||
                source === (provider === 'youtube-music' ? 'youtube' : provider))).map(source => source.url);
            return enqueueLinkDownload({
              title: result.title,
              artists: result.artists,
              spotify_url: result.spotify_url ?? '',
              source_url: result.provider === 'spotify' ? undefined : result.source_url,
              source_urls: result.provider === 'spotify' ? fallback : undefined,
              artwork_url: result.artwork_url,
              duration: result.duration,
            }, provider);
          });
          card.append(cover, info, add);
          section.append(card);
        });
        content.push(section);
      }
      library.replaceChildren(...content);
    }
    const playbackPlaylist = playlists.find((playlist) => playlist.id === activePlaybackPlaylistId);
    if (queueList) queueList.replaceChildren(...tracksForPlaylist(playbackPlaylist)
      .map(({ track, index }) => makeTrackButton(track, index, playbackPlaylist?.id ?? null)));
    renderPlaylists();
  };

  const searchStreamingServices = (query: string) => {
    streamingSearchQuery = query.trim();
    streamingSearchResults = [];
        streamingSearchStatus = streamingSearchQuery.length >= 2 ? 'Searching Spotify, YouTube Music, and SoundCloud…' : '';
    window.clearTimeout(streamingSearchTimer);
    const request = ++streamingSearchRequest;
    renderLibrary();
    if (streamingSearchQuery.length < 2) return;
    const queryToSearch = streamingSearchQuery;
    streamingSearchTimer = window.setTimeout(() => {
      void invoke<StreamingSearchTrack[]>('search_streaming_services', { query: queryToSearch }).then((results) => {
        if (request !== streamingSearchRequest || libraryFilter?.value.trim() !== queryToSearch) return;
        streamingSearchResults = results;
        streamingSearchStatus = results.length ? `Found ${results.length} songs across Spotify, YouTube, and SoundCloud.` : 'No streaming results found.';
        renderLibrary();
      }).catch((error: unknown) => {
        if (request !== streamingSearchRequest || libraryFilter?.value.trim() !== queryToSearch) return;
        streamingSearchStatus = String(error);
        renderLibrary();
      });
    }, 500);
  };

  const renderPlaylists = () => {
    const collection = document.getElementById('playlist-collection');
    const selectedName = document.getElementById('playlist-selected-name');
    const trackCount = document.getElementById('playlist-track-count');
    const trackPicker = document.getElementById('playlist-track-picker') as HTMLSelectElement | null;
    const addTrackButton = document.getElementById('add-track-to-playlist') as HTMLButtonElement | null;
    const deleteButton = document.getElementById('delete-playlist') as HTMLButtonElement | null;
    const playlistTracks = document.getElementById('playlist-tracks');
    if (!collection || !playlistTracks) return;
    if (!playlists.some((playlist) => playlist.id === selectedPlaylistId)) selectedPlaylistId = playlists[0]?.id ?? '';
    const selected = playlists.find((playlist) => playlist.id === selectedPlaylistId);
    renderImportSummary(selected);
    collection.replaceChildren();
    if (!playlists.length) {
      const empty = document.createElement('p');
      empty.className = 'playlist-empty';
      empty.textContent = 'Create a playlist to get started.';
      collection.append(empty);
    }
    playlists.forEach((playlist) => {
      const choice = document.createElement('div');
      choice.className = `playlist-choice${playlist.id === selectedPlaylistId ? ' is-active' : ''}`;
      const details = document.createElement('button');
      details.type = 'button';
      details.className = 'playlist-choice-info';
      const name = document.createElement('span');
      name.textContent = playlist.name;
      const count = document.createElement('span');
      count.textContent = String(playlist.trackIds.length);
      details.append(name, count);
      details.setAttribute('aria-pressed', String(playlist.id === selectedPlaylistId));
      details.addEventListener('click', () => {
        selectedPlaylistId = playlist.id;
        savePlaylists();
        renderPlaylists();
      });
      const select = document.createElement('button');
      select.type = 'button';
      select.className = 'playlist-choice-select';
      select.setAttribute('aria-label', `Show ${playlist.name} in Library`);
      select.title = `Show ${playlist.name} in Library`;
      select.addEventListener('click', () => {
        selectedPlaylistId = playlist.id;
        libraryPlaylistId = playlist.id;
        activePlaybackPlaylistId = playlist.id;
        savePlaylists();
        renderPlaylists();
        renderLibrary();
        document.querySelector<HTMLButtonElement>('.source-option[data-view="library"]')?.click();
      });
      choice.append(details, select);
      collection.append(choice);
    });
    if (selectedName) selectedName.textContent = selected?.name ?? 'Select a playlist';
    if (trackCount) trackCount.textContent = selected ? `${selected.trackIds.length} ${selected.trackIds.length === 1 ? 'track' : 'tracks'}` : 'Choose a playlist or create one.';
    if (deleteButton) deleteButton.disabled = !selected || activePlaylistImport?.playlistId === selected.id;
    if (trackPicker) {
      const previousValue = trackPicker.value;
      trackPicker.replaceChildren(new Option('Choose a track from your library', ''));
      const libraryTracks = tracksForPlaylist();
      libraryTracks.forEach(({ track }) => {
        const id = playlistTrackId(track);
        const option = new Option(`${track.title}${track.artist ? ` - ${track.artist}` : ''}`, id);
        option.disabled = !!track.downloadStatus || !!selected?.trackIds.includes(id);
        trackPicker.add(option);
      });
      trackPicker.value = [...trackPicker.options].some((option) => option.value === previousValue && !option.disabled) ? previousValue : '';
      trackPicker.disabled = !selected || libraryTracks.length === 0;
      if (addTrackButton) addTrackButton.disabled = !selected || !trackPicker.value;
    }
    playlistTracks.replaceChildren();
    if (!selected) return;
    if (!selected.trackIds.length) {
      const empty = document.createElement('p');
      empty.className = 'playlist-empty';
      empty.textContent = 'Add tracks from your library to this playlist.';
      playlistTracks.append(empty);
      return;
    }
    selected.trackIds.forEach((id, playlistIndex) => {
      const trackIndex = tracks.findIndex((track) => playlistTrackId(track) === id);
      const row = document.createElement('div');
      row.className = 'playlist-track-row';
      if (trackIndex < 0) {
        const missing = document.createElement('span');
        missing.className = 'playlist-track-unavailable';
        missing.textContent = 'Track unavailable. Re-import the local file to restore it.';
        row.append(missing);
      } else {
        const track = tracks[trackIndex];
        const play = document.createElement('button');
        play.type = 'button';
        play.className = 'playlist-track-play';
        play.disabled = !!track.downloadStatus || !(track.file || track.path);
        const label = document.createElement('span');
        label.textContent = track.artist ? `${track.title} - ${track.artist}` : track.title;
        const duration = document.createElement('span');
        duration.textContent = track.downloadStatus === 'queued' || track.downloadStatus === 'downloading' ? 'Importing'
          : track.downloadStatus === 'failed' ? 'Unavailable'
          : formatDuration(track.duration);
        play.append(label, duration);
        play.addEventListener('click', () => void selectTrack(trackIndex, selected.id));
        if (!track.downloadStatus && (track.file || track.path)) {
          row.addEventListener('contextmenu', (event) => {
            event.preventDefault();
            requestTrackDeletion(track);
          });
        }
        row.append(play);
        if (track.downloadStatus === 'failed' && track.importTrack) {
          row.classList.add('has-retry');
          const retry = document.createElement('button');
          retry.type = 'button';
          retry.className = 'glass-btn';
          retry.textContent = 'Retry';
          retry.title = 'Retry download';
          retry.addEventListener('click', () => {
            if (track.importTrack) void enqueueLinkDownload(track.importTrack, track.downloadProvider ?? defaultAudioSource, track);
          });
          row.append(retry);
        }
      }
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'playlist-track-remove';
      remove.textContent = '−';
      remove.setAttribute('aria-label', `Remove track ${playlistIndex + 1} from ${selected.name}`);
      remove.disabled = activePlaylistImport?.playlistId === selected.id && activePlaylistImport.pendingIds.has(id);
      remove.addEventListener('click', () => {
        selected.trackIds.splice(playlistIndex, 1);
        if (selected.spotifyImport && !selected.trackIds.includes(id)) {
          selected.spotifyImport.tracks = selected.spotifyImport.tracks.filter((source) => recordingKey(source) !== id);
        }
        savePlaylists();
        renderPlaylists();
        renderLibrary();
      });
      row.append(remove);
      playlistTracks.append(row);
    });
  };
  const playlistNameInput = document.getElementById('playlist-name-input') as HTMLInputElement | null;
  document.getElementById('playlist-create-form')?.addEventListener('submit', (event) => {
    event.preventDefault();
    const name = playlistNameInput?.value.trim();
    if (!name) { playlistNameInput?.focus(); return; }
    const existing = playlists.find((playlist) => playlist.name.toLocaleLowerCase() === name.toLocaleLowerCase());
    if (existing) {
      selectedPlaylistId = existing.id;
    } else {
      const id = typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      playlists.push({ id, name, trackIds: [] });
      selectedPlaylistId = id;
    }
    if (playlistNameInput) playlistNameInput.value = '';
    savePlaylists();
    renderPlaylists();
  });
  document.getElementById('delete-playlist')?.addEventListener('click', () => {
    if (activePlaylistImport?.playlistId === selectedPlaylistId) return;
    const index = playlists.findIndex((playlist) => playlist.id === selectedPlaylistId);
    if (index < 0) return;
    const deletedPlaylistId = playlists[index].id;
    playlists.splice(index, 1);
    selectedPlaylistId = playlists[Math.min(index, playlists.length - 1)]?.id ?? '';
    if (libraryPlaylistId === deletedPlaylistId) libraryPlaylistId = null;
    if (activePlaybackPlaylistId && !playlists.some((playlist) => playlist.id === activePlaybackPlaylistId)) activePlaybackPlaylistId = null;
    savePlaylists();
    renderPlaylists();
    renderLibrary();
  });
  const playlistTrackPicker = document.getElementById('playlist-track-picker') as HTMLSelectElement | null;
  playlistTrackPicker?.addEventListener('change', renderPlaylists);
  document.getElementById('add-track-to-playlist')?.addEventListener('click', () => {
    const playlist = playlists.find((item) => item.id === selectedPlaylistId);
    const track = tracks.find((item) => playlistTrackId(item) === playlistTrackPicker?.value);
    if (!playlist || !track) return;
    const id = playlistTrackId(track);
    if (!playlist.trackIds.includes(id)) playlist.trackIds.push(id);
    savePlaylists();
    renderPlaylists();
    renderLibrary();
  });
  document.getElementById('library-playlist-clear')?.addEventListener('click', () => {
    libraryPlaylistId = null;
    activePlaybackPlaylistId = null;
    renderLibrary();
  });

  const isAlbumArtwork = (value: string): boolean => {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && !url.username && !url.password && !url.port &&
        (url.hostname === 'i.scdn.co' || url.hostname === 'i1.sndcdn.com' || /^is[1-5]-ssl\.mzstatic\.com$/.test(url.hostname));
    } catch {
      return false;
    }
  };
  const savedAlbumArtwork = (path: string): string | undefined => {
    const url = readSetting(`glass-player-download-artwork:${path}`, '');
    return isAlbumArtwork(url) ? url : undefined;
  };
  const trackCover = (track: LibraryTrack) =>
    track.artworkDataUrl ?? track.cachedArtworkUrl ??
    (track.downloadStatus && track.artworkUrl && isAlbumArtwork(track.artworkUrl) ? track.artworkUrl : undefined);
  const artworkCache = new Map<string, Promise<string | undefined>>();
  const readCachedArtwork = async (url: string): Promise<string | undefined> => {
    const result = await invoke<ArrayBuffer | number[]>('cache_track_artwork', { url });
    const bytes = result instanceof ArrayBuffer ? new Uint8Array(result) : Uint8Array.from(result);
    const type = bytes[0] === 0x89 ? 'image/png' : bytes[0] === 0x52 ? 'image/webp' : 'image/jpeg';
    const localUrl = URL.createObjectURL(new Blob([bytes], { type }));
    const image = new Image();
    image.src = localUrl;
    try {
      await image.decode();
      return localUrl;
    } catch {
      URL.revokeObjectURL(localUrl);
      return undefined;
    }
  };
  const artworkWaiters: (() => void)[] = [];
  let artworkWorkers = 0;
  const withArtworkSlot = async <T>(task: () => Promise<T>) => {
    if (artworkWorkers < 2) artworkWorkers += 1;
    else await new Promise<void>((ready) => artworkWaiters.push(ready));
    try {
      return await task();
    } finally {
      const next = artworkWaiters.shift();
      if (next) next();
      else artworkWorkers -= 1;
    }
  };

  const ensureTrackArtwork = (track: LibraryTrack): Promise<string | undefined> => {
    if (track.artworkDataUrl || track.cachedArtworkUrl) return Promise.resolve(trackCover(track));
    if ((track.artworkRetryAfter ?? 0) > Date.now()) return Promise.resolve(undefined);
    if (!track.artworkPromise) {
      track.artworkPromise = (async () => {
        const embedded = track.file ? await findEmbeddedCover(track.file) : undefined;
        if (embedded) {
          track.artworkDataUrl = embedded;
          return embedded;
        }
        const tryArtwork = async (url?: string) => {
          if (!url || !isAlbumArtwork(url)) return false;
          let cached = artworkCache.get(url);
          if (!cached) {
            cached = withArtworkSlot(async () => {
              const local = await readCachedArtwork(url).catch(() => undefined);
              if (local) return local;
              const image = new Image();
              image.src = url;
              return image.decode().then(() => url, () => undefined);
            }).then((cover) => {
              if (!cover) artworkCache.delete(url);
              return cover;
            });
            artworkCache.set(url, cached);
          }
          track.cachedArtworkUrl = await cached;
          if (!track.cachedArtworkUrl) return false;
          if (track.path) storeSetting(`glass-player-download-artwork:${track.path}`, url);
          return true;
        };
        if (track.artworkUrl && isAlbumArtwork(track.artworkUrl)) {
          await tryArtwork(track.artworkUrl);
        } else {
          await tryArtwork(await withArtworkSlot(() => lookupItunesArtwork(track.artist, track.title)));
        }
        return trackCover(track);
      })().finally(() => {
        track.artworkPromise = undefined;
        track.artworkRetryAfter = trackCover(track) ? undefined : Date.now() + 30_000;
      });
    }
    return track.artworkPromise!;
  };

  const addDownloadedTrack = (downloaded: DownloadedTrack, spotifyArtworkUrl?: string) => {
    const existing = tracks.findIndex((track) => !track.playlistRecordingId && track.path === downloaded.path);
    const track: LibraryTrack = {
      name: downloaded.path.split(/[\\/]/).pop() ?? downloaded.title,
      title: downloaded.title,
      artist: downloaded.artist,
      path: downloaded.path,
      artworkDataUrl: downloaded.artwork_data_url,
      artworkUrl: downloaded.artwork_url ?? savedAlbumArtwork(downloaded.path) ?? spotifyArtworkUrl,
      downloadIdentity: readSetting(`glass-player-download:${downloaded.path}`, '') || undefined,
      duration: downloaded.duration,
    };
    if (existing >= 0) {
      tracks[existing] = track;
      return existing;
    }
    tracks.push(track);
    return tracks.length - 1;
  };

  type DownloadTask = {
    id: string;
    track: LibraryTrack;
    source: ImportTrack;
    provider: string;
    format: string;
    importId?: string;
    cancelRequested?: boolean;
    registered?: boolean;
    yieldedQueueSlot?: boolean;
    finish: (success: boolean) => void;
  };
  const downloadQueue: DownloadTask[] = [];
  const pendingDownloads = new Map<LibraryTrack, Promise<boolean>>();
  const activeDownloads = new Set<DownloadTask>();
  const downloadLimit = 2;
  let renderDownloadFrame = 0;
  let downloadSequence = 0;
  let clearingDownloads = false;
  const deleteTrackDialog = document.querySelector<HTMLDialogElement>('#delete-track-dialog');
  const deleteTrackTitle = document.getElementById('delete-track-title');
  const deleteTrackMessage = document.getElementById('delete-track-message');
  const deleteTrackError = document.getElementById('delete-track-error');
  const deleteTrackCancel = document.querySelector<HTMLButtonElement>('#delete-track-cancel');
  const deleteTrackConfirm = document.querySelector<HTMLButtonElement>('#delete-track-confirm');
  let trackToDelete: LibraryTrack | undefined;
  const requestTrackDeletion = (track: LibraryTrack) => {
    if (!deleteTrackDialog || deleteTrackDialog.open || clearingDownloads || !tracks.includes(track) ||
        track.downloadStatus || (!track.path && !track.file)) return;
    trackToDelete = track;
    if (deleteTrackTitle) deleteTrackTitle.textContent = `${track.path ? 'Delete' : 'Remove'} “${track.title}”?`;
    if (deleteTrackMessage) deleteTrackMessage.textContent = track.path
      ? 'This deletes the downloaded file and removes the song from the Library and its playlists.'
      : 'This removes the song from the Library and its playlists. Your original audio file stays on disk.';
    if (deleteTrackError) deleteTrackError.textContent = '';
    if (deleteTrackConfirm) deleteTrackConfirm.textContent = track.path ? 'Delete song' : 'Remove song';
    deleteTrackDialog.showModal();
  };
  deleteTrackCancel?.addEventListener('click', () => deleteTrackDialog?.close());
  deleteTrackDialog?.addEventListener('close', () => { trackToDelete = undefined; });
  deleteTrackDialog?.addEventListener('cancel', (event) => {
    if (deleteTrackConfirm?.disabled) event.preventDefault();
  });
  deleteTrackConfirm?.addEventListener('click', async () => {
    const track = trackToDelete;
    if (!track || !tracks.includes(track) || clearingDownloads) return;
    clearingDownloads = true;
    deleteTrackConfirm.disabled = true;
    if (deleteTrackCancel) deleteTrackCancel.disabled = true;
    const activeTrack = tracks[currentTrack];
    const removedTracks = new Set(tracks.filter((candidate) => candidate === track || (track.path && candidate.path === track.path)));
    const removingActive = !!activeTrack && removedTracks.has(activeTrack);
    const previousSrc = removingActive ? audio?.src : undefined;
    const previousTime = audio?.currentTime ?? 0;
    const wasPlaying = !!audio && !audio.paused;
    if (removingActive && audio) {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      visualizerMonitor?.removeAttribute('src');
      visualizerMonitor?.load();
    }
    try {
      if (track.path) await invoke('delete_downloaded_track', { path: track.path });
      tracks = tracks.filter((candidate) => !removedTracks.has(candidate));
      const remainingIds = new Set(tracks.map(playlistTrackId));
      const removedIds = new Set([...removedTracks].map(playlistTrackId).filter((id) => !remainingIds.has(id)));
      for (const playlist of playlists) {
        playlist.trackIds = playlist.trackIds.filter((id) => !removedIds.has(id));
      }
      if (track.path) {
        removeSetting(`glass-player-download:${track.path}`);
        removeSetting(`glass-player-download-artwork:${track.path}`);
      }
      currentTrack = activeTrack ? tracks.indexOf(activeTrack) : -1;
      if (removingActive) {
        if (previousSrc?.startsWith('blob:')) URL.revokeObjectURL(previousSrc);
        if (audio) delete audio.dataset.cover;
        if (title) title.textContent = 'Nothing playing';
        if (artist) artist.textContent = 'LOCAL AUDIO';
        if (artwork) {
          artwork.textContent = 'Artwork appears here';
          artwork.style.removeProperty('background-image');
          artwork.classList.remove('has-artwork');
        }
        if (seek) seek.value = '0';
        updateSeekVisual(0);
        resetLyricLookup();
        setIdleBackground();
        refreshDiscordPresence(false);
      }
      savePlaylists();
      deleteTrackDialog?.close();
      renderLibrary();
    } catch (error) {
      if (removingActive && audio && previousSrc) {
        audio.addEventListener('loadedmetadata', () => {
          if (audio.src === previousSrc) audio.currentTime = previousTime;
        }, { once: true });
        audio.src = previousSrc;
        if (wasPlaying) void audio.play().catch(console.error);
      }
      if (deleteTrackError) deleteTrackError.textContent = String(error);
    } finally {
      clearingDownloads = false;
      deleteTrackConfirm.disabled = false;
      if (deleteTrackCancel) deleteTrackCancel.disabled = false;
    }
  });
  let activePlaylistImport: {
    id: string;
    playlistId: string;
    canceled: boolean;
    cancellation: Promise<void>;
    resolveCancellation: () => void;
    pendingIds: Set<string>;
    initialIds: Set<string>;
  } | undefined;

  const scheduleDownloadRender = () => {
    if (renderDownloadFrame) return;
    renderDownloadFrame = requestAnimationFrame(() => {
      renderDownloadFrame = 0;
      renderLibrary();
    });
  };

  const downloadIdentity = (source: ImportTrack): string | undefined => {
    const key = recordingKey(source);
    if (key) return key;
    const url = source.source_url;
    return url ? `media:${url}` : undefined;
  };

  const savedLibraryRecording = (id: string) => tracks.find((track) =>
    !track.playlistRecordingId && !track.downloadStatus && !!track.path && track.downloadIdentity === id);

  const removeTemporaryDownload = (track: LibraryTrack) => {
    if (track.path || track.file || pendingDownloads.has(track)) return;
    const active = tracks[currentTrack];
    tracks = tracks.filter((candidate) => candidate !== track);
    currentTrack = active ? tracks.indexOf(active) : -1;
  };

  const enqueueLinkDownload = async (source: ImportTrack, provider: string, existingTrack?: LibraryTrack,
      keepSettingsOpen = false, playlistRecordingId = existingTrack?.playlistRecordingId, importId?: string) => {
    await restoreDownloadedTracks;
    if (clearingDownloads) return false;
    if (importId && activePlaylistImport?.id === importId && activePlaylistImport.canceled) return false;
    const identity = downloadIdentity(source);
    const key = recordingKey(source);
    if (key && !playlistRecordingId) {
      const playlistTrack = tracks.find((track) => track.playlistRecordingId === key);
      const pending = playlistTrack && pendingDownloads.get(playlistTrack);
      if (pending || (playlistTrack?.path && !playlistTrack.downloadStatus)) {
        if (!keepSettingsOpen) closeSettings();
        return pending ?? true;
      }
    } else if (playlistRecordingId) {
      const standalone = tracks.find((track) => !track.playlistRecordingId &&
        track.downloadIdentity === playlistRecordingId);
      const pending = standalone && pendingDownloads.get(standalone);
      if (pending) {
        const batch = importId && activePlaylistImport?.id === importId ? activePlaylistImport : undefined;
        if (batch) await Promise.race([pending, batch.cancellation]);
        else await pending;
        if (batch?.canceled || clearingDownloads) return false;
      }
    }
    const existing = existingTrack ?? tracks.find((item) => playlistRecordingId
      ? item.playlistRecordingId === playlistRecordingId
      : !item.playlistRecordingId && !!identity && item.downloadIdentity === identity);
    if (existing) {
      const pending = pendingDownloads.get(existing);
      if (pending) return pending;
      if (!existing.downloadStatus && existing.path) return true;
    }
    const track: LibraryTrack = existing ?? { name: source.title, title: source.title, artist: source.artists,
      artworkUrl: source.artwork_url, duration: source.duration, playlistRecordingId, downloadIdentity: identity };
    track.importTrack = source;
    track.downloadProvider = provider;
    const savedRecording = playlistRecordingId ? savedLibraryRecording(playlistRecordingId) : undefined;
    if (savedRecording) {
      Object.assign(track, {
        path: savedRecording.path,
        duration: savedRecording.duration,
        artworkDataUrl: savedRecording.artworkDataUrl,
        artworkUrl: savedRecording.artworkUrl ?? source.artwork_url,
        downloadStatus: undefined,
        downloadError: undefined,
      });
      if (!existing) tracks.push(track);
      scheduleDownloadRender();
      return true;
    }
    track.downloadStatus = 'queued';
    track.downloadError = undefined;
    if (!existing) tracks.push(track);
    const completion = new Promise<boolean>((finish) => {
      downloadQueue.push({ id: `${Date.now()}-${++downloadSequence}`, track, source, provider, format: audioFormat, importId, finish });
    });
    pendingDownloads.set(track, completion);
    scheduleDownloadRender();
    if (!keepSettingsOpen) closeSettings();
    runDownloadQueue();
    return completion;
  };

  const cancelRegisteredDownload = (task: DownloadTask) => {
    if (task.registered) void invoke('cancel_download', { jobId: task.id }).catch(console.error);
  };

  const runDownloadTask = async (task: DownloadTask) => {
    const progress = new Channel<{ kind: 'stage' | 'retry_wait'; message: string }>();
    progress.onmessage = ({ kind, message }) => {
      console.debug(`[Import] ${task.source.title} — ${message}`);
      if (!activeDownloads.has(task)) return;
      task.registered = true;
      if (task.cancelRequested) {
        cancelRegisteredDownload(task);
        return;
      }
      if (kind === 'retry_wait' && !task.yieldedQueueSlot) {
        task.yieldedQueueSlot = true;
        runDownloadQueue();
      }
    };
    try {
      const previousPlaylistTrackId = playlistTrackId(task.track);
      const downloaded = await invoke<DownloadedTrack>('download_spotify_track', {
        query: `${task.source.artists} - ${task.source.title}`.trim().replace(/^ - /, ''),
        provider: task.provider,
        spotifyUrl: task.source.spotify_url,
        sourceUrl: task.source.source_url ?? null,
        sourceUrls: task.source.source_urls ?? [],
        linkedRecordingId: task.source.linked_recording_id ?? null,
        audioFormat: task.format,
        title: task.source.title,
        artist: task.source.artists,
        duration: task.source.duration ?? null,
        playlistOnly: !!task.track.playlistRecordingId,
        jobId: task.id,
        progress,
      });
      Object.assign(task.track, {
        name: downloaded.path.split(/[\\/]/).pop() ?? downloaded.title,
        title: task.source.linked_recording_id ? downloaded.title || task.source.title : task.source.title || downloaded.title,
        artist: task.source.linked_recording_id ? downloaded.artist || task.source.artists : task.source.artists || downloaded.artist,
        path: downloaded.path,
        duration: downloaded.duration,
        artworkDataUrl: downloaded.artwork_data_url,
        artworkUrl: downloaded.artwork_url ?? task.source.artwork_url,
        downloadStatus: undefined,
      });
      if (task.track.downloadIdentity) storeSetting(`glass-player-download:${downloaded.path}`, task.track.downloadIdentity);
      if (task.track.artworkUrl) storeSetting(`glass-player-download-artwork:${downloaded.path}`, task.track.artworkUrl);
      const nextPlaylistTrackId = playlistTrackId(task.track);
      if (previousPlaylistTrackId !== nextPlaylistTrackId) {
        for (const playlist of playlists) {
          playlist.trackIds = playlist.trackIds.map((id) => id === previousPlaylistTrackId ? nextPlaylistTrackId : id);
        }
        savePlaylists();
      }
      void ensureTrackArtwork(task.track).then(scheduleDownloadRender);
    } catch (error) {
      if (!task.cancelRequested) console.error(`Could not download ${task.source.title}:`, error);
      task.track.downloadStatus = 'failed';
      task.track.downloadError = error instanceof Error ? error.message : String(error);
    } finally {
      activeDownloads.delete(task);
      pendingDownloads.delete(task.track);
      if (task.track.downloadStatus === 'failed' && !task.track.playlistRecordingId) removeTemporaryDownload(task.track);
      task.finish(task.track.downloadStatus !== 'failed');
      scheduleDownloadRender();
      runDownloadQueue();
    }
  };

  const runDownloadQueue = () => {
    // Retrying jobs stay registered for cancellation. Rust queues each retry
    // behind the same global worker semaphore as the newly dispatched songs.
    let reservedSlots = [...activeDownloads].filter((task) => !task.yieldedQueueSlot).length;
    while (reservedSlots < downloadLimit && downloadQueue.length) {
      const task = downloadQueue.shift()!;
      task.track.downloadStatus = 'downloading';
      activeDownloads.add(task);
      reservedSlots += 1;
      void runDownloadTask(task);
    }
  };

  const cancelPlaylistImport = () => {
    const batch = activePlaylistImport;
    if (!batch || batch.canceled) return;
    batch.canceled = true;
    batch.resolveCancellation();
    if (cancelPlaylistImportButton) cancelPlaylistImportButton.disabled = true;
    if (searchStatus) searchStatus.textContent = 'Canceling remaining downloads…';
    for (let index = downloadQueue.length - 1; index >= 0; index -= 1) {
      const task = downloadQueue[index];
      if (task.importId !== batch.id) continue;
      downloadQueue.splice(index, 1);
      task.track.downloadStatus = 'failed';
      task.track.downloadError = 'Download canceled.';
      pendingDownloads.delete(task.track);
      task.finish(false);
    }
    for (const task of activeDownloads) {
      if (task.importId !== batch.id) continue;
      task.cancelRequested = true;
      cancelRegisteredDownload(task);
    }
    scheduleDownloadRender();
  };
  cancelPlaylistImportButton?.addEventListener('click', cancelPlaylistImport);
  clearDownloadsButton?.addEventListener('click', () => {
    if (!clearDownloadsButton || clearDownloadsButton.disabled) return;
    if (pendingDownloads.size) {
      if (storageStatus) storageStatus.textContent = 'Wait for the current downloads before clearing saved audio.';
      return;
    }
    void (async () => {
      clearingDownloads = true;
      clearDownloadsButton.disabled = true;
      clearDownloadsButton.textContent = 'Clearing...';
      if (storageStatus) storageStatus.textContent = 'Removing saved audio files...';
      const activeTrack = tracks[currentTrack];
      if (activeTrack?.path && audio) {
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
        currentTrack = -1;
        setIdleBackground();
      }
      try {
        const removed = await invoke<number>('clear_downloaded_tracks');
        for (const track of tracks) if (track.path) {
          removeSetting(`glass-player-download:${track.path}`);
          removeSetting(`glass-player-download-artwork:${track.path}`);
        }
        tracks = tracks.filter((track) => !track.path);
        restoreMissingPlaylistTracks();
        if (activeTrack && !activeTrack.path) currentTrack = tracks.indexOf(activeTrack);
        if (activeTrack?.path) {
          if (title) title.textContent = 'Nothing playing';
          if (artist) artist.textContent = 'LOCAL AUDIO';
          if (artwork) {
            artwork.textContent = 'Artwork appears here';
            artwork.style.removeProperty('background-image');
            artwork.classList.remove('has-artwork');
          }
        }
        renderLibrary();
        if (storageStatus) storageStatus.textContent = `Cleared ${removed} downloaded ${removed === 1 ? 'song' : 'songs'}.`;
      } catch (error) {
        if (storageStatus) storageStatus.textContent = `Could not clear downloads: ${String(error)}`;
      } finally {
        clearingDownloads = false;
        clearDownloadsButton.disabled = false;
        clearDownloadsButton.textContent = 'Clear downloaded songs';
      }
    })();
  });

  const summaryText = (summary: ImportSummary) =>
    `${summary.imported} of ${summary.total} ${summary.total === 1 ? 'song' : 'songs'} imported successfully${summary.unavailable.length ? ` — ${summary.unavailable.length} unavailable` : ''}`;
  const importSummary = document.getElementById('playlist-import-summary');
  const importSummaryText = document.getElementById('playlist-import-summary-text');
  const failedImports = document.querySelector<HTMLDetailsElement>('#playlist-failed-imports');
  const failedImportsLabel = document.getElementById('playlist-failed-imports-label');
  const importUnavailable = document.getElementById('playlist-import-unavailable');
  const retryUnavailable = document.querySelector<HTMLButtonElement>('#retry-unavailable-tracks');
  const dismissFailures = document.querySelector<HTMLButtonElement>('#dismiss-failed-imports');
  const cancelPlaylistSummary = document.querySelector<HTMLButtonElement>('#cancel-playlist-summary');
  let summaryPlaylistId: string | undefined;
  cancelPlaylistSummary?.addEventListener('click', cancelPlaylistImport);
  const renderImportSummary = (playlist?: Playlist) => {
    if (!importSummary || !importSummaryText || !failedImports || !failedImportsLabel || !importUnavailable ||
        !retryUnavailable || !dismissFailures || !cancelPlaylistSummary) return;
    const summary = playlist?.spotifyImport?.summary;
    const unavailable = summary?.unavailable ?? [];
    const batch = activePlaylistImport;
    const importing = !!batch && batch.playlistId === playlist?.id;
    const busy = !!batch || clearingDownloads;
    importSummary.hidden = !summary && !importing;
    importSummaryText.textContent = importing ? 'Importing' : summary ? summaryText(summary) : '';
    cancelPlaylistSummary.hidden = !importing;
    cancelPlaylistSummary.disabled = !!batch?.canceled;
    if (summaryPlaylistId !== playlist?.id || !unavailable.length) failedImports.open = false;
    summaryPlaylistId = playlist?.id;
    failedImports.hidden = !unavailable.length;
    failedImportsLabel.textContent = `Failed imports (${unavailable.length})`;
    retryUnavailable.disabled = busy;
    dismissFailures.disabled = busy;
    importUnavailable.replaceChildren(...unavailable.map(({ source }) => {
      const item = document.createElement('li');
      const track = document.createElement('span');
      track.className = 'failed-import-track';
      const title = document.createElement('strong');
      title.textContent = source.title;
      const artist = document.createElement('span');
      artist.textContent = source.artists;
      track.append(title, artist);
      const id = recordingKey(source);
      const status = document.createElement('span');
      status.className = 'failed-import-status';
      status.textContent = importing && id && batch.pendingIds.has(id) ? 'Importing' : 'Unavailable';
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'glass-btn';
      retry.textContent = 'Retry';
      retry.setAttribute('aria-label', `Retry ${source.title}`);
      retry.disabled = busy;
      retry.addEventListener('click', () => {
        if (playlist && summary && id) void runPlaylistImport(playlist, new Map([[id, source]]), summary);
      });
      item.append(track, status, retry);
      return item;
    }));
  };

  const runPlaylistImport = async (playlist: Playlist, sources: Map<string, ImportTrack>, previous?: ImportSummary) => {
    const saved = playlist.spotifyImport;
    if (!saved || !sources.size || activePlaylistImport || clearingDownloads) return;
    const ids = [...sources.keys()];
    let resolveCancellation = () => {};
    const cancellation = new Promise<void>((resolve) => { resolveCancellation = resolve; });
    const batch = { id: `${Date.now()}-${++downloadSequence}`, playlistId: playlist.id, canceled: false, cancellation, resolveCancellation,
      pendingIds: new Set(ids), initialIds: new Set(playlist.trackIds) };
    activePlaylistImport = batch;
    if (!previous) playlist.trackIds = [...new Set(ids.concat(playlist.trackIds))];
    selectedPlaylistId = playlist.id;
    if (downloadAllButton) downloadAllButton.disabled = true;
    if (spotifySearch) spotifySearch.disabled = true;
    if (clearDownloadsButton) clearDownloadsButton.disabled = true;
    if (cancelPlaylistImportButton) {
      cancelPlaylistImportButton.hidden = false;
      cancelPlaylistImportButton.disabled = false;
    }
    savePlaylists();
    restoreMissingPlaylistTracks(playlist.id);
    renderLibrary();
    let imported = previous?.imported ?? 0;
    const total = previous?.total ?? sources.size;
    const unavailable = new Map((previous?.unavailable ?? []).map((failure) => [recordingKey(failure.source), failure]));
    const originalOrder = new Map(saved.tracks.map((source, index) => [recordingKey(source), index]));
    const updateSummary = () => {
      const remaining = [...unavailable.values()].sort((left, right) =>
        (originalOrder.get(recordingKey(left.source)) ?? 0)
        - (originalOrder.get(recordingKey(right.source)) ?? 0));
      saved.summary = { total, imported, unavailable: remaining };
    };
    const reportProgress = () => {
      if (searchStatus && !batch.canceled) searchStatus.textContent = `Importing — ${imported} of ${total} songs imported`;
    };
    reportProgress();
    try {
      await Promise.all([...sources].map(async ([id, source]) => {
        const key = id;
        let success = false;
        let error: string | undefined;
        try {
          success = await enqueueLinkDownload(source, saved.provider, undefined, true, id, batch.id);
        } catch (cause) {
          error = String(cause);
        }
        const track = tracks.find((candidate) => candidate.playlistRecordingId === id);
        if (success || track?.path || track?.file) {
          imported += 1;
          unavailable.delete(id);
          if (!playlist.trackIds.includes(key)) {
            const position = playlist.trackIds.findIndex((trackId) =>
              (originalOrder.get(trackId) ?? Infinity) > (originalOrder.get(key) ?? Infinity));
            playlist.trackIds.splice(position < 0 ? playlist.trackIds.length : position, 0, key);
          }
        } else {
          const reason = error ?? track?.downloadError ?? (batch.canceled ? 'Download canceled.' : 'Download unavailable.');
          console.error(`[Import] ${source.title} — ${reason}`);
          unavailable.set(id, { source, reason: reason.slice(0, 2000) });
          playlist.trackIds = playlist.trackIds.filter((trackId) => trackId !== key);
          if (track) removeTemporaryDownload(track);
        }
        batch.pendingIds.delete(key);
        updateSummary();
        savePlaylists();
        reportProgress();
        scheduleDownloadRender();
      }));
      if (searchStatus && saved.summary) searchStatus.textContent = summaryText(saved.summary);
    } finally {
      activePlaylistImport = undefined;
      savePlaylists();
      if (cancelPlaylistImportButton) cancelPlaylistImportButton.hidden = true;
      if (downloadAllButton) downloadAllButton.disabled = false;
      if (spotifySearch) spotifySearch.disabled = false;
      if (clearDownloadsButton) clearDownloadsButton.disabled = false;
      scheduleDownloadRender();
    }
  };

  const sourcesByRecording = (sources: ImportTrack[]) => {
    const byId = new Map<string, ImportTrack>();
    for (const source of sources) {
      const id = recordingKey(source);
      if (id && !byId.has(id)) byId.set(id, source);
    }
    return byId;
  };

  downloadAllButton?.addEventListener('click', () => {
    const result = loadedLinkImport;
    if (activePlaylistImport || clearingDownloads || !result?.collection_id) return;
    const sources = sourcesByRecording(result.tracks);
    if (!sources.size) {
      if (searchStatus) searchStatus.textContent = 'No songs in this collection could be imported.';
      return;
    }
    const collectionId = result.collection_id;
    let playlist = playlists.find((item) => item.spotifyImport?.id === collectionId);
    if (!playlist) {
      const id = /^(playlist|album):/.test(collectionId) ? `spotify:${collectionId}` : collectionId;
      playlist = { id, name: result.collection_name?.trim() || 'Imported collection', trackIds: [] };
      playlists.push(playlist);
    }
    const knownSources = sourcesByRecording(playlist.spotifyImport?.tracks ?? []);
    for (const [id, source] of sources) knownSources.set(id, source);
    playlist.spotifyImport = { id: collectionId, provider: defaultAudioSource, tracks: [...knownSources.values()] };
    void runPlaylistImport(playlist, sources);
  });

  retryUnavailable?.addEventListener('click', () => {
    const playlist = playlists.find((item) => item.id === selectedPlaylistId);
    const summary = playlist?.spotifyImport?.summary;
    if (!playlist || !summary) return;
    void runPlaylistImport(playlist, sourcesByRecording(summary.unavailable.map(({ source }) => source)), summary);
  });
  dismissFailures?.addEventListener('click', () => {
    if (activePlaylistImport || clearingDownloads) return;
    const saved = playlists.find((item) => item.id === selectedPlaylistId)?.spotifyImport;
    if (!saved?.summary?.unavailable.length) return;
    if (searchStatus?.textContent === summaryText(saved.summary)) searchStatus.textContent = '';
    delete saved.summary;
    savePlaylists();
    renderPlaylists();
  });
  importButton?.addEventListener('click', () => filePicker?.click());
  document.getElementById('toggle-library-search')?.addEventListener('click', () => {
    if (!libraryFilter) return;
    const opening = libraryFilter.hidden;
    libraryFilter.hidden = !opening;
    document.getElementById('toggle-library-search')?.setAttribute('aria-expanded', String(opening));
    if (opening) libraryFilter.focus();
    else {
      libraryFilter.value = '';
      searchStreamingServices('');
    }
  });
  libraryFilter?.addEventListener('input', () => searchStreamingServices(libraryFilter.value));
  filePicker?.addEventListener('change', () => {
    const firstImportedIndex = tracks.length;
    const importedTracks = [...(filePicker.files ?? [])]
      .filter((file) => !tracks.some((track) => track.file && track.file.name === file.name && track.file.size === file.size))
      .map((file) => {
        const name = file.name.replace(/\.[^.]+$/, '');
        const separator = name.indexOf(' - ');
        return {
          name: file.name,
          title: separator >= 0 ? name.slice(separator + 3) : name,
          artist: separator >= 0 ? name.slice(0, separator) : '',
          file,
        };
      });
    tracks.push(...importedTracks);
    renderLibrary();
    tracks.forEach((track, index) => {
      if (track.file) {
        void readFileDuration(track.file).then((duration) => {
          track.duration = duration;
          renderLibrary();
          if (currentTrack === index && artist) {
            artist.textContent = [track.artist || 'LOCAL AUDIO', formatDuration(duration)].filter(Boolean).join(' Â· ');
          }
        });
      }
      void ensureTrackArtwork(track).then((coverUrl) => {
        renderLibrary();
        if (coverUrl && currentTrack === index) applyTrackArtwork(coverUrl);
      });
    });
    if (importedTracks.length) void selectTrack(firstImportedIndex);
  });
  playButton?.addEventListener('click', () => {
    if (!audio) return;
    if (audio.paused) {
      if (currentTrack < 0) advancePlayback(1);
      else {
        void startArtworkVisualizer();
        void audio.play().catch((error: unknown) => console.error('Could not play audio:', error));
      }
    } else audio.pause();
  });
  let shufflePlayback = false;
  let repeatTrack = false;
  const advancePlayback = (direction: -1 | 1) => {
    const playlist = playlists.find((item) => item.id === activePlaybackPlaylistId);
    const playable = tracksForPlaylist(playlist).filter(({ track }) => !track.downloadStatus && (track.file || track.path));
    if (!playable.length) return;
    const position = playable.findIndex(({ index }) => index === currentTrack);
    const nextPosition = shufflePlayback && playable.length > 1 && position >= 0
      ? (position + 1 + Math.floor(Math.random() * (playable.length - 1))) % playable.length
      : position < 0 ? 0 : (position + direction + playable.length) % playable.length;
    void selectTrack(playable[nextPosition].index, playlist?.id ?? null);
  };
  document.getElementById('previous-track')?.addEventListener('click', () => advancePlayback(-1));
  document.getElementById('next-track')?.addEventListener('click', () => advancePlayback(1));
  audio?.addEventListener('playing', () => {
    refreshDiscordPresence(true);
    setPlaybackButton(true);
    document.querySelector('.main-pane')?.classList.add('is-playing');
    void startArtworkVisualizer();
    const cover = audio.dataset.cover;
    if (cover) applyAmbientCover(cover);
    if (!seekAnimationFrame) {
      estimatedPlaybackTime = audio.currentTime;
      seekFrameTime = 0;
      seekAnimationFrame = requestAnimationFrame(animateSeekProgress);
    }
  });
  audio?.addEventListener('pause', () => {
    refreshDiscordPresence(false);
    setPlaybackButton(false);
    document.querySelector('.main-pane')?.classList.remove('is-playing');
    visualizerMonitor?.pause();
    if (visualizerFrame) cancelAnimationFrame(visualizerFrame);
    visualizerFrame = 0;
    visualizerLevels.fill(0);
    drawArtworkVisualizer();
    if (seekAnimationFrame) cancelAnimationFrame(seekAnimationFrame);
    seekAnimationFrame = 0;
    seekFrameTime = 0;
    updateLyrics(audio.currentTime);
    if (audio.duration && seek) updateSeekVisual((audio.currentTime / audio.duration) * 100);
  });
  audio?.addEventListener('volumechange', () => {
    if (volumeSlider) volumeSlider.value = String(audio.volume);
  });
  audio?.addEventListener('ended', () => {
    if (repeatTrack && audio) {
      audio.currentTime = 0;
      void audio.play().catch(console.error);
    } else advancePlayback(1);
  });
  setupIslandSettings(readSetting, storeSetting, audio, (includeArtwork, visualizer) => {
    const track = tracks[currentTrack];
    const time = audio?.currentTime ?? 0;
    const lyricTime = time - lyricPreferences.offset;
    let active = -1;
    for (let index = lyricWords.length - 1; index >= 0; index -= 1) {
      if (lyricWords[index].start <= lyricTime) {
        active = lyricWords[index].line;
        break;
      }
    }
    const lines = Array.from({ length: 3 }, (_, index) => {
      const line = lyricLineElements[active + index];
      return line ? Array.from(line.children, (word) => word.textContent?.trim() ?? '').join(' ') : '';
    });
    return {
      title: track?.title || track?.name || '',
      artist: track?.artist || '',
      artwork: includeArtwork ? audio?.dataset.cover ?? '' : undefined,
      time, duration: Number.isFinite(audio?.duration) ? audio!.duration : 0,
      playing: !!audio && !audio.paused,
      lyrics: lines,
      shuffle: shufflePlayback,
      repeat: repeatTrack,
      levels: visualizer ? Array.from(visualizerLevels) : undefined,
    };
  }, (command, value) => {
    switch (command) {
      case 'play': playButton?.click(); break;
      case 'previous': advancePlayback(-1); break;
      case 'next': advancePlayback(1); break;
      case 'shuffle': shufflePlayback = !shufflePlayback; break;
      case 'repeat': repeatTrack = !repeatTrack; break;
      case 'resetIsland': shufflePlayback = repeatTrack = false; break;
      case 'seek':
        if (seek && audio?.duration && value !== undefined && Number.isFinite(value)) {
          seek.value = String(Math.min(100, Math.max(0, value)));
          seek.dispatchEvent(new Event('input'));
        }
        break;
    }
  }, audio);
  audio?.addEventListener('loadedmetadata', () => {
    const activeTrack = tracks[currentTrack];
    if (activeTrack && Number.isFinite(audio.duration) && audio.duration > 0) {
      activeTrack.duration = audio.duration;
      void loadLyrics(activeTrack);
    }
    if (audio.duration && seek) {
      estimatedPlaybackTime = audio.currentTime;
      seekFrameTime = 0;
      const progress = (audio.currentTime / audio.duration) * 100;
      seek.value = String(progress);
      updateSeekVisual(progress);
    }
  });
  audio?.addEventListener('timeupdate', () => {
    if (!seekAnimationFrame || audio.paused) updateLyrics(audio.currentTime);
    if (audio.duration && seek) {
      const progress = (audio.currentTime / audio.duration) * 100;
      if (!seek.matches(':active')) seek.value = String(progress);
      if (!seekAnimationFrame) updateSeekVisual(seek.matches(':active') ? Number(seek.value) : progress);
    }
    if (visualizerMonitor && !visualizerMonitor.paused && Math.abs(visualizerMonitor.currentTime - audio.currentTime) > 0.5) {
      try { visualizerMonitor.currentTime = audio.currentTime; } catch { /* Wait for the monitor media to become seekable. */ }
    }
  });
  seek?.addEventListener('input', () => {
    const progress = Number(seek.value);
    if (audio) estimatedPlaybackTime = (progress / 100) * audio.duration;
    updateSeekVisual(progress);
    if (audio?.duration) {
      audio.currentTime = (progress / 100) * audio.duration;
      updateLyrics(audio.currentTime);
      if (visualizerMonitor?.readyState && visualizerMonitor.readyState >= HTMLMediaElement.HAVE_METADATA) {
        try { visualizerMonitor.currentTime = audio.currentTime; } catch { /* Wait for the monitor media to become seekable. */ }
      }
    }
  });
  audio?.addEventListener('seeked', () => refreshDiscordPresence(!!audio && !audio.paused));

  const restoreMissingPlaylistTracks = (queuedPlaylistId?: string) => {
    const available = new Set(tracks.map(playlistTrackId));
    for (const playlist of playlists) {
      const saved = playlist.spotifyImport;
      if (!saved || !Array.isArray(saved.tracks)) continue;
      const membership = new Set(playlist.trackIds);
      for (const source of saved.tracks) {
        if (!source || typeof source.spotify_url !== 'string' || typeof source.title !== 'string' || typeof source.artists !== 'string') continue;
        const id = recordingKey(source);
        if (!id || !membership.has(id) || available.has(id)) continue;
        available.add(id);
        const savedRecording = savedLibraryRecording(id);
        tracks.push({
          name: source.title, title: source.title, artist: source.artists, artworkUrl: source.artwork_url,
          path: savedRecording?.path, artworkDataUrl: savedRecording?.artworkDataUrl,
          duration: savedRecording?.duration ?? source.duration, playlistRecordingId: id, importTrack: source, downloadProvider: saved.provider,
          downloadStatus: savedRecording ? undefined : queuedPlaylistId === playlist.id ? 'queued' : 'failed',
        });
      }
    }
  };
  renderPlaylists();
  const restoreDownloadedTracks = Promise.allSettled([
    invoke<DownloadedTrack[]>('list_downloaded_tracks', { playlistOnly: false }),
    invoke<DownloadedTrack[]>('list_downloaded_tracks', { playlistOnly: true }),
  ]).then(([libraryDownloads, playlistDownloads]) => {
    if (libraryDownloads.status === 'fulfilled') {
      for (const saved of libraryDownloads.value) {
        const index = addDownloadedTrack(saved);
        void ensureTrackArtwork(tracks[index]).then(scheduleDownloadRender);
      }
    } else console.error('Could not restore Library downloads:', libraryDownloads.reason);
    if (playlistDownloads.status === 'fulfilled') {
      const restored = new Set<string>();
      const savedSources = new Map<string, ImportTrack>();
      for (const playlist of playlists) {
        for (const source of playlist.spotifyImport?.tracks ?? []) {
          if (typeof source?.spotify_url !== 'string') continue;
          const id = recordingKey(source);
          if (id) savedSources.set(id, source);
        }
      }
      for (const saved of playlistDownloads.value) {
        const name = saved.path.split(/[\\/]/).pop() ?? '';
        const id = recordingKeyFromFilename(name);
        if (!id || restored.has(id)) continue;
        restored.add(id);
        const source = savedSources.get(id);
        const downloaded: LibraryTrack = { name, title: source?.linked_recording_id ? saved.title : source?.title ?? saved.title,
          artist: source?.linked_recording_id ? saved.artist : source?.artists ?? saved.artist, path: saved.path,
          duration: saved.duration ?? source?.duration, artworkDataUrl: saved.artwork_data_url,
          artworkUrl: saved.artwork_url ?? savedAlbumArtwork(saved.path) ?? source?.artwork_url,
          playlistRecordingId: id, downloadStatus: undefined };
        const placeholder = tracks.find((track) => track.playlistRecordingId === id);
        if (placeholder) Object.assign(placeholder, downloaded);
        else tracks.push(downloaded);
        void ensureTrackArtwork(placeholder ?? downloaded).then(scheduleDownloadRender);
      }
    } else console.error('Could not restore playlist downloads:', playlistDownloads.reason);
    restoreMissingPlaylistTracks();
    renderLibrary();
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initializeControls, { once: true });
} else {
  initializeControls();
}
