import type { LyricWord } from './lyrics-sources';

export const islandSections = ['home', 'applications', 'music', 'audio', 'productivity', 'system'] as const;
export type IslandSection = typeof islandSections[number];

export const sectionNames: Record<IslandSection, string> = {
  home: 'Home', applications: 'Applications', music: 'Music',
  audio: 'Audio', productivity: 'Productivity', system: 'System',
};

export const islandKey = 'glass-player-refract-island';
export const islandDefaults = {
  layoutVersion: 3,
  enabled: false,
  monitor: '',
  region: 'center',
  activationDelay: 150,
  dismissalDelay: 500,
  animation: 240,
  width: 620,
  height: 292,
  radius: 22,
  opacity: 100,
  accent: '#c2c2c2',
  fullscreen: false,
  maximized: false,
  shortcut: false,
  clipboard: false,
  visualizer: false,
  sections: [...islandSections],
  disabled: [] as IslandSection[],
};

export type IslandSettings = typeof islandDefaults;

export function readIsland(value: string | null): IslandSettings {
  try {
    const saved = JSON.parse(value ?? '{}') as Partial<IslandSettings> & Record<string, unknown>;
    if (!saved || typeof saved !== 'object') return { ...islandDefaults };
    // Discard settings belonging to the removed experimental island.
    for (const key of ['appearance', 'dynamicGlass', 'dynamicAlbumAccent', 'dynamicAlbumBackground', 'dynamicOpacity', 'dynamicOffset', 'dynamicLyrics', 'dynamicInlineLyrics', 'dynamicIdleClock']) delete saved[key];
    const sections = Array.isArray(saved.sections) ? saved.sections.filter((item) => islandSections.includes(item)) : [];
    const disabled = Array.isArray(saved.disabled) ? saved.disabled.filter((item) => item !== 'home' && islandSections.includes(item)) : [];
    const settings = { ...islandDefaults, ...saved, sections: [...new Set([...sections, ...islandSections])], disabled };
    if (typeof settings.accent !== 'string' || /^#aabffa$/i.test(settings.accent)) settings.accent = islandDefaults.accent;
    if ((saved.layoutVersion ?? 0) < 2) {
      if (saved.width === 840 && saved.height === 440) {
        settings.width = islandDefaults.width;
        settings.height = islandDefaults.height;
      }
      if (saved.opacity === 96) settings.opacity = islandDefaults.opacity;
      if (saved.animation === 180) settings.animation = islandDefaults.animation;
    }
    if ((saved.layoutVersion ?? 0) < 3 && saved.opacity === 79) settings.opacity = islandDefaults.opacity;
    settings.layoutVersion = islandDefaults.layoutVersion;
    return settings;
  } catch {
    return { ...islandDefaults };
  }
}

export type MusicSnapshot = {
  title: string;
  artist: string;
  artwork?: string;
  time: number;
  duration: number;
  playing: boolean;
  lyrics?: LyricWord[];
  lyricStyle: string;
  lyricOffset: number;
  shuffle: boolean;
  repeat: boolean;
};

export type IslandMessage =
  | { type: 'subscribe' | 'unsubscribe' | 'request' }
  | { type: 'enable-clipboard' }
  | { type: 'request-tint' }
  | { type: 'tint'; value: string; artwork?: string }
  | { type: 'spectrum'; samples: Uint8Array | null }
  | { type: 'snapshot'; snapshot: MusicSnapshot }
  | { type: 'command'; name: string; value?: number };
