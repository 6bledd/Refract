const playerIcons: Record<string, string> = {
  "settings": "<circle cx=\"12\" cy=\"12\" r=\"3\" /><path d=\"M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33h-.08a1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1.08-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1.08 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1.08z\" />",
  "search": "<circle cx=\"10.8\" cy=\"10.8\" r=\"6.4\" /><path d=\"m15.5 15.5 4.2 4.2\" />",
  "previous": "<path d=\"M6 5v14\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" /><path d=\"M19 6l-10 6 10 6z\" />",
  "play": "<path d=\"M8 5l11 7-11 7z\" />",
  "next": "<path d=\"M18 5v14\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" /><path d=\"M5 6l10 6-10 6z\" />",
  "audio": "<path d=\"M4 10v4h4l5 4V6l-5 4H4z\" /><path class=\"volume-wave\" d=\"M16 9a5 5 0 0 1 0 6m2-9a8 8 0 0 1 0 12\" />",
  "pause": "<path d=\"M7 5h4v14H7zM14 5h4v14h-4z\" />"
};

const outlineIcons: Record<string, string> = {
  home: 'M3 10l9-7 9 7v10h-6v-6H9v6H3z',
  applications: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z',
  music: 'M8 18V5l12-2v13M8 18c0 2-5 3-5 0s5-4 5 0zm12-2c0 2-5 3-5 0s5-4 5 0z',
  muted: 'M3 9h4l5-4v14l-5-4H3zm13 1l5 5m0-5l-5 5',
  productivity: 'M5 5h14v15H5zM8 5V3h8v2M8 10h8m-8 4h8',
  system: 'M3 4h18v13H3zm5 16h8m-4-3v3',
  pin: 'M9 3h6l-1 7 4 4H6l4-4zm3 11v7',
  close: 'M6 6l12 12M18 6L6 18',
  repeat: 'M20 7H7a3 3 0 00-3 3m13-6l3 3-3 3M4 17h13a3 3 0 003-3M7 14l-3 3 3 3',
  shuffle: 'M4 6h3c4 0 6 12 10 12h3m-3-3l3 3-3 3M4 18h3c1 0 2-1 3-3m4-6c1-2 2-3 3-3h3m-3-3l3 3-3 3',
  shelf: 'M4 4h16l2 10v6H2v-6zm-2 10h6l2 2h4l2-2h6',
  bluetooth: 'M7 7l10 10-5 4V3l5 4L7 17',
  region: 'M8 3H3v5m13-5h5v5m0 8v5h-5m-8 0H3v-5',
  screenshot: 'M3 6h5l2-2h4l2 2h5v14H3zm9 4a3 3 0 100 6 3 3 0 000-6z',
  record: 'M12 3a9 9 0 100 18 9 9 0 000-18zm0 5a4 4 0 100 8 4 4 0 000-8z',
  stop: 'M6 6h12v12H6z',
  colour: 'M5 19l2-6 9-9a2 2 0 013 3l-9 9zm7-11l4 4',
};

export function createPlayerIcon(name: string) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  if (Object.prototype.hasOwnProperty.call(playerIcons, name)) {
    svg.innerHTML = playerIcons[name];
  } else {
    const path = document.createElementNS(svg.namespaceURI, 'path');
    path.setAttribute('d', outlineIcons[name]);
    svg.append(path);
  }
  return svg;
}
