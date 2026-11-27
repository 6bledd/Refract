export type VisualizerColor = { red: number; green: number; blue: number };

export function createArtworkVisualizer(visualizerCanvas: HTMLCanvasElement, artwork: HTMLElement) {
  const visualizerContext = visualizerCanvas.getContext('2d');
  const visualizerPointCount = 160;
  const visualizerLevels = new Float32Array(visualizerPointCount);
  const visualizerPoints: Array<[number, number]> = Array.from({ length: visualizerPointCount }, () => [0, 0]);

  return (visualizerSamples: Uint8Array | null, visualizerColor: VisualizerColor, reset = false) => {
    if (reset) visualizerLevels.fill(0);
    if (!visualizerContext) return;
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
    const artworkCorner = Number.parseFloat(getComputedStyle(artwork).borderTopLeftRadius) || 22;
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
    if (visualizerSamples?.length) {
      const lowBandCount = Math.min(96, visualizerSamples.length);
      for (let bin = 0; bin < lowBandCount; bin++) lowBandEnergy += visualizerSamples[bin] ?? 0;
      lowBandEnergy = Math.pow((lowBandEnergy / lowBandCount) / 255, 0.62);
    }
    for (let index = 0; index < count; index++) {
      let localEnergy = 0;
      if (visualizerSamples?.length) {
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
}
