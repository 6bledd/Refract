export const islandSections = ['home', 'applications', 'music', 'audio', 'productivity', 'system'] as const;
export type IslandSection = typeof islandSections[number];

export const sectionNames: Record<IslandSection, string> = {
  home: 'Home', applications: 'Applications', music: 'Music',
  audio: 'Audio', productivity: 'Productivity', system: 'System',
};

export const islandKey = 'glass-player-refract-island';
export const islandDefaults = {
  layoutVersion: 2,
  enabled: false,
  monitor: '',
  region: 'center',
  activationDelay: 150,
  dismissalDelay: 500,
  animation: 240,
  width: 620,
  height: 292,
  radius: 22,
  opacity: 79,
  accent: '#aabffa',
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
    const saved = JSON.parse(value ?? '{}') as Partial<IslandSettings>;
    if (!saved || typeof saved !== 'object') return { ...islandDefaults };
    const sections = Array.isArray(saved.sections) ? saved.sections.filter((item) => islandSections.includes(item)) : [];
    const disabled = Array.isArray(saved.disabled) ? saved.disabled.filter((item) => item !== 'home' && islandSections.includes(item)) : [];
    const settings = { ...islandDefaults, ...saved, sections: [...new Set([...sections, ...islandSections])], disabled };
    if (saved.layoutVersion !== islandDefaults.layoutVersion) {
      if (saved.width === 840 && saved.height === 440) {
        settings.width = islandDefaults.width;
        settings.height = islandDefaults.height;
      }
      if (saved.opacity === 96) settings.opacity = islandDefaults.opacity;
      if (saved.animation === 180) settings.animation = islandDefaults.animation;
      settings.layoutVersion = islandDefaults.layoutVersion;
    }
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
  lyrics: string[];
  shuffle: boolean;
  repeat: boolean;
  levels?: number[];
};

export type IslandMessage =
  | { type: 'subscribe' | 'unsubscribe' | 'request' }
  | { type: 'request-tint' }
  | { type: 'tint'; value: string }
  | { type: 'snapshot'; snapshot: MusicSnapshot }
  | { type: 'command'; name: string; value?: number };
