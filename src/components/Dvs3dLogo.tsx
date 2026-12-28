import React, { useEffect, useRef } from 'react';

interface GlyphDef {
  cx: number;
  pts: Array<[number, number]>;
}

const EXTRUDE_DEPTH = 26;
const MAX_DPR = 2;

const PALETTE = {
  faceDark: [26, 30, 42] as const,
  faceSheen: [78, 88, 110] as const,
  sideBase: [72, 80, 98] as const,
  sideLit: [152, 164, 186] as const,
  edgeRim: 'rgba(26, 30, 42, 0.85)',
  shadow: 'rgba(24, 18, 32, 0.16)',
};

function buildSmoothGlyphs(): { D: GlyphDef; V: GlyphDef; S: GlyphDef } {
  const arc = (
    pts: Array<[number, number]>,
    cx: number,
    cy: number,
    rx: number,
    ry: number,
    a0: number,
    a1: number,
    steps: number
  ) => {
    for (let i = 0; i <= steps; i++) {
      const a = a0 + (a1 - a0) * (i / steps);
      pts.push([cx + rx * Math.cos(a), cy + ry * Math.sin(a)]);
    }
  };

  const dPts: Array<[number, number]> = [[-254, 51]];
  arc(dPts, -138, 0, 54, 51, Math.PI * 0.5, -Math.PI * 0.5, 24);
  dPts.push([-254, -51], [-256, -49], [-227, -24]);
  arc(dPts, -140, 0, 26, 24, -Math.PI * 0.5, Math.PI * 0.5, 20);
  dPts.push([-225, 24], [-225, -10], [-254, -10], [-256, -8], [-256, 49]);

  const vPts: Array<[number, number]> = [
    [-74, -51],
    [-76, -49],
    [-18, 49],
    [-16, 51],
    [16, 51],
    [18, 49],
    [76, -49],
    [74, -51],
    [44, -51],
    [42, -49],
    [2.2, 16.5],
    [-2.2, 16.5],
    [-42, -49],
    [-44, -51],
  ];

  const sPts: Array<[number, number]> = [[93, 51]];
  arc(sPts, 224, 20, 33, 31, Math.PI * 0.5, -Math.PI * 0.5, 20);
  arc(sPts, 132, -19, 8, 7, Math.PI * 0.5, Math.PI * 1.5, 12);
  sPts.push([242, -26], [255, -49], [253, -51]);
  arc(sPts, 126, -19.5, 34, 31.5, -Math.PI * 0.5, -Math.PI * 1.5, 20);
  arc(sPts, 216, 19.5, 9, 6.5, -Math.PI * 0.5, Math.PI * 0.5, 12);
  sPts.push([106, 26], [91, 49]);

  return {
    D: { cx: -170.0, pts: dPts },
    V: { cx: 0.0, pts: vPts },
    S: { cx: 174.0, pts: sPts },
  };
}

function project3D(
  x: number,
  y: number,
  z: number,
  rotY: number,
  rotX: number,
  cx: number,
  cy: number,
  scale: number
) {
  const cosY = Math.cos(rotY);
  const sinY = Math.sin(rotY);
  const x1 = x * cosY - z * sinY;
  const z1 = z * cosY + x * sinY;

  const cosX = Math.cos(rotX);
  const sinX = Math.sin(rotX);
  const y2 = y * cosX - z1 * sinX;
  const z2 = z1 * cosX + y * sinX;

  const focal = 960;
  const persp = focal / (focal - z2);
  return {
    x: cx + x1 * scale * persp,
    y: cy + y2 * scale * persp,
    z: z2,
  };
}

function drawExtrudedGlyph(
  ctx: CanvasRenderingContext2D,
  pts: Array<[number, number]>,
  depth: number,
  rotY: number,
  rotX: number,
  cx: number,
  cy: number,
  scale: number,
  sheenPos: number
) {
  const halfD = depth * 0.5;
  const n = pts.length;
  const frontPts = new Array(n);
  const backPts = new Array(n);

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  for (let i = 0; i < n; i++) {
    const gx = pts[i][0];
    const gy = pts[i][1];
    const fp = project3D(gx, gy, halfD, rotY, rotX, cx, cy, scale);
    frontPts[i] = fp;
    backPts[i] = project3D(gx, gy, -halfD, rotY, rotX, cx, cy, scale);
    if (fp.x < minX) minX = fp.x;
    if (fp.x > maxX) maxX = fp.x;
    if (fp.y < minY) minY = fp.y;
    if (fp.y > maxY) maxY = fp.y;
  }

  const sides = new Array(n);
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const f1 = frontPts[i];
    const f2 = frontPts[j];
    const b2 = backPts[j];
    const b1 = backPts[i];

    const dx = pts[j][0] - pts[i][0];
    const dy = pts[j][1] - pts[i][1];
    const len = Math.hypot(dx, dy) || 1;
    const nx = dy / len;
    const ny = -dx / len;
    const lightDot = Math.max(0, Math.min(1, 0.42 + (nx * -0.55 + ny * -0.65) * 0.55));
    const avgZ = (f1.z + f2.z + b1.z + b2.z) * 0.25;

    sides[i] = { f1, f2, b2, b1, avgZ, lightDot };
  }
  sides.sort((a, b) => a.avgZ - b.avgZ);

  const sb = PALETTE.sideBase;
  const sl = PALETTE.sideLit;
  for (let i = 0; i < n; i++) {
    const s = sides[i];
    const r = (sb[0] + (sl[0] - sb[0]) * s.lightDot) | 0;
    const g = (sb[1] + (sl[1] - sb[1]) * s.lightDot) | 0;
    const b = (sb[2] + (sl[2] - sb[2]) * s.lightDot) | 0;

    ctx.beginPath();
    ctx.moveTo(s.f1.x, s.f1.y);
    ctx.lineTo(s.f2.x, s.f2.y);
    ctx.lineTo(s.b2.x, s.b2.y);
    ctx.lineTo(s.b1.x, s.b1.y);
    ctx.closePath();
    ctx.fillStyle = `rgb(${r}, ${g}, ${b})`;
    ctx.fill();
    ctx.strokeStyle = `rgba(${r}, ${g}, ${b}, 0.85)`;
    ctx.lineWidth = 0.6;
    ctx.stroke();
  }

  ctx.beginPath();
  ctx.moveTo(frontPts[0].x, frontPts[0].y);
  for (let i = 1; i < n; i++) {
    ctx.lineTo(frontPts[i].x, frontPts[i].y);
  }
  ctx.closePath();

  const fd = PALETTE.faceDark;
  const fs = PALETTE.faceSheen;
  const faceGrad = ctx.createLinearGradient(minX, minY, maxX, maxY);
  const s0 = Math.max(0, Math.min(1, sheenPos - 0.28));
  const s1 = Math.max(0, Math.min(1, sheenPos));
  const s2 = Math.max(0, Math.min(1, sheenPos + 0.28));

  faceGrad.addColorStop(0, `rgb(${fd[0]}, ${fd[1]}, ${fd[2]})`);
  if (s1 > 0.02 && s1 < 0.98) {
    faceGrad.addColorStop(s0, `rgb(${fd[0]}, ${fd[1]}, ${fd[2]})`);
    faceGrad.addColorStop(s1, `rgb(${fs[0]}, ${fs[1]}, ${fs[2]})`);
    faceGrad.addColorStop(s2, `rgb(${fd[0]}, ${fd[1]}, ${fd[2]})`);
  }
  faceGrad.addColorStop(1, `rgb(${fd[0]}, ${fd[1]}, ${fd[2]})`);

  ctx.fillStyle = faceGrad;
  ctx.fill();

  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.strokeStyle = PALETTE.edgeRim;
  ctx.lineWidth = 0.75;
  ctx.stroke();
  ctx.restore();
}

function glyphPointsToSvgPath(pts: Array<[number, number]>): string {
  if (pts.length === 0) return '';
  let d = `M${pts[0][0].toFixed(2)} ${pts[0][1].toFixed(2)}`;
  for (let i = 1; i < pts.length; i++) {
    d += `L${pts[i][0].toFixed(2)} ${pts[i][1].toFixed(2)}`;
  }
  return `${d}Z`;
}

const WORDMARK_PATHS = (() => {
  const glyphs = buildSmoothGlyphs();
  return [
    glyphPointsToSvgPath(glyphs.D.pts),
    glyphPointsToSvgPath(glyphs.V.pts),
    glyphPointsToSvgPath(glyphs.S.pts),
  ];
})();

export const DvsWordmarkSvg: React.FC<{ className?: string }> = ({ className = 'logo-svg' }) => (
  <svg
    className={className}
    viewBox="-262 -56 524 112"
    fill="currentColor"
    aria-hidden="true"
    focusable="false"
  >
    {WORDMARK_PATHS.map((d, idx) => (
      <path key={idx} d={d} />
    ))}
  </svg>
);

export const Dvs3dLogo: React.FC = () => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d', { alpha: true });
    if (!ctx) return;

    const glyphs = buildSmoothGlyphs();
    const reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
    let prefersReducedMotion = reducedMotionQuery.matches;

    let width = 0;
    let height = 0;
    let dpr = 1;
    let elapsed = 0;
    let lastTime = performance.now();
    let targetRotY = -0.18;
    let targetRotX = 0.1;
    let rotY = -0.18;
    let rotX = 0.1;
    let dragging = false;
    let lastPointerX = 0;
    let lastPointerY = 0;
    let rafId = 0;

    const resize = () => {
      dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
      width = canvas.clientWidth || 720;
      height = canvas.clientHeight || 260;
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    const render = () => {
      if (!width || !height) return;
      ctx.clearRect(0, 0, width, height);

      const scale = Math.min(width / 700, height / 250) * 0.66;
      const cx = width * 0.5;
      const cy = height * 0.46;
      const sheenPos = prefersReducedMotion ? 0.35 : (elapsed / 4.8) % 1.25;

      const shadowW = 290 * scale;
      const shadowY = cy + 72 * scale;
      const shadowGrad = ctx.createRadialGradient(cx, shadowY, 4, cx, shadowY, shadowW);
      shadowGrad.addColorStop(0, PALETTE.shadow);
      shadowGrad.addColorStop(1, 'rgba(24, 18, 32, 0)');
      ctx.save();
      ctx.fillStyle = shadowGrad;
      ctx.beginPath();
      ctx.ellipse(cx, shadowY, shadowW, 18 * scale, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      const list =
        rotY >= 0 ? [glyphs.S, glyphs.V, glyphs.D] : [glyphs.D, glyphs.V, glyphs.S];

      for (let i = 0; i < list.length; i++) {
        drawExtrudedGlyph(
          ctx,
          list[i].pts,
          EXTRUDE_DEPTH,
          rotY,
          rotX,
          cx,
          cy,
          scale,
          sheenPos
        );
      }
    };

    const step = (now: number) => {
      const dt = Math.min(0.05, (now - lastTime) * 0.001);
      lastTime = now;
      if (!prefersReducedMotion) {
        elapsed += dt;
      }

      const swayY = dragging || prefersReducedMotion ? 0 : Math.sin(elapsed * 0.78) * 0.05;
      const swayX = dragging || prefersReducedMotion ? 0 : Math.cos(elapsed * 0.62) * 0.02;
      rotY += (targetRotY + swayY - rotY) * 0.12;
      rotX += (targetRotX + swayX - rotX) * 0.12;

      render();
      rafId = window.requestAnimationFrame(step);
    };

    const onPointerDown = (e: PointerEvent) => {
      dragging = true;
      lastPointerX = e.clientX;
      lastPointerY = e.clientY;
      try {
        canvas.setPointerCapture(e.pointerId);
      } catch {
        // Ignore capture failures on synthetic events
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      if (!dragging) return;
      const dx = e.clientX - lastPointerX;
      const dy = e.clientY - lastPointerY;
      lastPointerX = e.clientX;
      lastPointerY = e.clientY;
      targetRotY = Math.max(-0.95, Math.min(0.95, targetRotY + dx * 0.008));
      targetRotX = Math.max(-0.65, Math.min(0.65, targetRotX + dy * 0.008));
    };

    const endDrag = () => {
      dragging = false;
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        targetRotY = Math.max(-0.95, targetRotY - 0.08);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        targetRotY = Math.min(0.95, targetRotY + 0.08);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        targetRotX = Math.max(-0.65, targetRotX - 0.08);
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        targetRotX = Math.min(0.65, targetRotX + 0.08);
      } else if (e.key === 'Home' || e.key === 'Escape') {
        targetRotY = -0.18;
        targetRotX = 0.1;
      }
    };

    const onReducedMotionChange = (e: MediaQueryListEvent) => {
      prefersReducedMotion = e.matches;
    };

    const ro = new ResizeObserver(() => {
      resize();
      render();
    });
    ro.observe(canvas);

    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);
    canvas.addEventListener('keydown', onKeyDown);
    reducedMotionQuery.addEventListener('change', onReducedMotionChange);

    resize();
    rafId = window.requestAnimationFrame(step);

    return () => {
      window.cancelAnimationFrame(rafId);
      ro.disconnect();
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', endDrag);
      canvas.removeEventListener('pointercancel', endDrag);
      canvas.removeEventListener('keydown', onKeyDown);
      reducedMotionQuery.removeEventListener('change', onReducedMotionChange);
    };
  }, []);

  return (
    <div className="landing-3d-logo-wrap">
      <canvas
        ref={canvasRef}
        id="dvs-3d-logo-bright"
        className="landing-3d-logo-canvas"
        role="img"
        aria-label="DVS interactive 3D logo"
        tabIndex={0}
      />
    </div>
  );
};
