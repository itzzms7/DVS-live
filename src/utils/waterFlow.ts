export interface WaterRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface WaterFlowOptions {
  duration?: number;
  bloomDuration?: number;
  skipInitialBloom?: boolean;
}

export function measureWaterRect(el: HTMLElement | null): WaterRect | null {
  if (!el) return null;
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  return {
    left: rect.left,
    top: rect.top,
    width: rect.width,
    height: rect.height,
  };
}

export function measureOffsetRect(el: HTMLElement | null): WaterRect | null {
  if (!el) return null;
  const width = el.offsetWidth;
  const height = el.offsetHeight;
  if (width <= 0 || height <= 0) return null;
  return {
    left: el.offsetLeft,
    top: el.offsetTop,
    width,
    height,
  };
}

export function animateWaterCapsuleFlow(
  activeEl: HTMLElement,
  prevRect: WaterRect | null,
  nextRect: WaterRect,
  options: WaterFlowOptions = {}
): void {
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reducedMotion || typeof activeEl.animate !== 'function') {
    return;
  }

  const duration = options.duration ?? 480;
  const bloomDuration = options.bloomDuration ?? 360;

  try {
    if (prevRect) {
      const dx = prevRect.left - nextRect.left;
      const dy = prevRect.top - nextRect.top;
      const dw = Math.abs(prevRect.width - nextRect.width);
      const dh = Math.abs(prevRect.height - nextRect.height);

      if (Math.abs(dx) > 1 || Math.abs(dy) > 1 || dw > 1 || dh > 1) {
        const isHorizontal = Math.abs(dx) >= Math.abs(dy);
        const midW = isHorizontal
          ? Math.max(prevRect.width, nextRect.width) * 1.12
          : (prevRect.width + nextRect.width) * 0.5 * 0.95;
        const midH = isHorizontal
          ? (prevRect.height + nextRect.height) * 0.5 * 0.93
          : Math.max(prevRect.height, nextRect.height) * 1.08;
        const midLeft = dx * 0.44 - (midW - (prevRect.width + nextRect.width) * 0.5) * 0.5;
        const midTop = dy * 0.44 - (midH - (prevRect.height + nextRect.height) * 0.5) * 0.5;

        activeEl.animate(
          [
            {
              left: `${dx}px`,
              top: `${dy}px`,
              width: `${prevRect.width}px`,
              height: `${prevRect.height}px`,
            },
            {
              left: `${midLeft}px`,
              top: `${midTop}px`,
              width: `${midW}px`,
              height: `${midH}px`,
              offset: 0.46,
            },
            {
              left: '0px',
              top: '0px',
              width: `${nextRect.width}px`,
              height: `${nextRect.height}px`,
            },
          ],
          {
            pseudoElement: '::before',
            duration,
            easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
          }
        );
      }
    } else if (!options.skipInitialBloom) {
      activeEl.animate(
        [
          { opacity: 0, transform: 'scale(0.86)' },
          { opacity: 1, transform: 'scale(1)' },
        ],
        {
          pseudoElement: '::before',
          duration: bloomDuration,
          easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
        }
      );
    }
  } catch {
    // Gracefully fall back to static active water-style capsule
  }
}
