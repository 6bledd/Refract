export function artworkAccent(red: number, green: number, blue: number) {
  const highlight = (channel: number) => Math.round(channel * 0.68 + 255 * 0.32);
  return { red: highlight(red), green: highlight(green), blue: highlight(blue) };
}

export function artworkGlow(red: number, green: number, blue: number) {
  return `rgba(${red}, ${green}, ${blue}, 0.55)`;
}
