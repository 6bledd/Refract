import type { LyricWord } from './lyrics-sources';

export function scrollToLyric(list: HTMLElement, line: HTMLElement | undefined, smooth: boolean) {
  // Layout offsets keep the scroll target steady during the floating animation.
  const top = line ? line.offsetTop + (line.offsetHeight - list.clientHeight) / 2 : 0;
  list.scrollTo({ top, behavior: smooth ? 'smooth' : 'instant' });
}

export function buildLyricLines(lyricWords: LyricWord[]) {
  const lyricWordElements: HTMLElement[] = [];
  const lyricLineElements: HTMLElement[] = [];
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
  return { fragment, lyricWordElements, lyricLineElements };
}

export function createLyricRenderer(lyricWords: LyricWord[], lyricWordElements: HTMLElement[], lyricLineElements: HTMLElement[]) {
  let activeLyricLine = -2;
  let glowingLyricWords = new Set<number>();
  return {
    reset() {
      glowingLyricWords.forEach((index) => lyricWordElements[index]?.removeAttribute('style'));
      glowingLyricWords.clear();
      activeLyricLine = -2;
    },
    update(time: number, lyricStyle: string, reducedMotion: boolean) {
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
          if (!element) return;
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
          const progress = reducedMotion ? 1 : Math.min(1, (time - word.start) / (word.end - word.start));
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
      return { activeLine: nextLine, lineChanged };
    },
  };
}
