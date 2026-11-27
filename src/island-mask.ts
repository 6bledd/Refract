// Calculate coverage on the actual device pixel grid. Only the two edge strips
// need sampling. The middle of the notch is fully opaque.
export function createNotchMask(width: number, height: number, dpr: number, shoulder: number, bottom: number) {
  const mask = document.createElement('canvas');
  mask.width = Math.max(1, Math.round(width * dpr));
  mask.height = Math.max(1, Math.round(height * dpr));
  const context = mask.getContext('2d');
  if (!context) return;

  const scaleX = mask.width / width;
  const scaleY = mask.height / height;
  const stripWidth = Math.min(Math.ceil((shoulder + bottom) * scaleX), Math.floor(mask.width / 2));
  context.fillRect(stripWidth, 0, mask.width - 2 * stripWidth, mask.height);
  if (!stripWidth) return mask.toDataURL();

  const strip = document.createElement('canvas');
  strip.width = stripWidth;
  strip.height = mask.height;
  const stripContext = strip.getContext('2d');
  if (!stripContext) return;
  const edge = stripContext.createImageData(stripWidth, mask.height);
  const bottomStart = height - bottom;
  const insetAt = (y: number) => {
    if (y < shoulder) return Math.sqrt(y * (2 * shoulder - y));
    if (y <= bottomStart) return shoulder;
    return shoulder + bottom - Math.sqrt(Math.max(0, bottom ** 2 - (y - bottomStart) ** 2));
  };

  // Integrate horizontal coverage over subpixel rows. This preserves smooth
  // curves without feathering solid interior pixels or adding an outer rim.
  const samples = new Float64Array(16);
  for (let y = 0; y < mask.height; y++) {
    for (let index = 0; index < samples.length; index++) {
      samples[index] = insetAt((y + (index + .5) / samples.length) / scaleY) * scaleX;
    }
    const first = Math.floor(samples[0]);
    const opaque = Math.ceil(samples[samples.length - 1]);
    for (let x = first; x < stripWidth; x++) {
      let combined = samples.length;
      if (x < opaque) {
        combined = 0;
        for (const inset of samples) combined += Math.max(0, Math.min(1, x + 1 - inset));
      }
      edge.data[(y * stripWidth + x) * 4 + 3] = Math.round(combined * 255 / samples.length);
    }
  }
  stripContext.putImageData(edge, 0, 0);
  context.drawImage(strip, 0, 0);
  context.translate(mask.width, 0);
  context.scale(-1, 1);
  context.drawImage(strip, 0, 0);
  return mask.toDataURL();
}
