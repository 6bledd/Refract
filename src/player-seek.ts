export function bindSeekVisual(control: HTMLElement) {
  let observer: ResizeObserver | undefined;
  const seekWavePath = control.querySelector<SVGPathElement>('.seek-wave-base');
  const seekWaveProgress = control.querySelector<SVGPathElement>('.seek-wave-progress');
  const seekWaveDot = control.querySelector<HTMLElement>('.seek-wave-dot');
  const seekControl = seekWaveDot?.parentElement;
  let seekControlWidth = seekControl?.getBoundingClientRect().width ?? 0;
  let seekControlHeight = seekControl?.getBoundingClientRect().height ?? 0;
  let seekWaveLength = 0;
  try { seekWaveLength = seekWavePath?.getTotalLength() ?? 0; } catch { /* SVG can initialize after layout. */ }
  if (seekControl && typeof ResizeObserver !== 'undefined') {
    observer = new ResizeObserver(([entry]) => {
      seekControlWidth = entry.contentRect.width;
      seekControlHeight = entry.contentRect.height;
    });
    observer.observe(seekControl);
  }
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
  return { update: updateSeekVisual, dispose: () => observer?.disconnect() };
}
