import React, { useLayoutEffect, useRef } from 'react';

interface DvsLandingIntroProps {
  onMaskCovered?: () => void;
  onComplete: () => void;
}

interface Pt2D {
  x: number;
  y: number;
  z: number;
}

interface SideQuad {
  f1: Pt2D;
  f2: Pt2D;
  b2: Pt2D;
  b1: Pt2D;
  avgZ: number;
  lightDot: number;
}

interface GlyphBuffer {
  cx: number;
  pts: Array<[number, number]>;
  normals: Float32Array;
  frontPts: Pt2D[];
  backPts: Pt2D[];
  sides: SideQuad[];
}

interface CrystalParticle {
  bx: number;
  by: number;
  r: number;
  dx: number;
  dy: number;
  speed: number;
  phase: number;
  twinkleSpeed: number;
  peak: number;
  rgb: string;
  isFacet: boolean;
}

const MASK_COVER_TIME = 5.0;
const CYCLE_DURATION = 5.85;
const EXTRUDE_DEPTH = 26;
const MAX_DPR = 2;

const PALETTE = {
  bgBase: '0, 0, 0',
  faceDark: [238, 244, 255] as const,
  faceSheen: [255, 255, 255] as const,
  sideBase: [130, 145, 168] as const,
  sideLit: [208, 218, 232] as const,
  edgeRim: 'rgba(255, 255, 255, 0.55)',
  shadow: 'rgba(0, 0, 0, 0.65)',
};

const PEAKS = [
  { bx: 0.37, by: 1.04, rx: 0.54, ry: 0.72, rot: -0.14, peak: 0.54 },
  { bx: 0.68, by: 1.06, rx: 0.64, ry: 0.58, rot: 0.18, peak: 0.45 },
  { bx: 0.13, by: 1.07, rx: 0.46, ry: 0.46, rot: -0.08, peak: 0.32 },
  { bx: 0.53, by: 1.08, rx: 0.5, ry: 0.52, rot: 0.06, peak: 0.36 },
] as const;

function smootherstep(t: number): number {
  const c = Math.max(0, Math.min(1, t));
  return c * c * c * (c * (c * 6 - 15) + 10);
}

function easeInOutSine(t: number): number {
  const c = Math.max(0, Math.min(1, t));
  return -(Math.cos(Math.PI * c) - 1) * 0.5;
}

function createGlyphBuffer(cx: number, pts: Array<[number, number]>): GlyphBuffer {
  const n = pts.length;
  const frontPts: Pt2D[] = new Array(n);
  const backPts: Pt2D[] = new Array(n);
  const normals = new Float32Array(n);

  for (let i = 0; i < n; i++) {
    frontPts[i] = { x: 0, y: 0, z: 0 };
    backPts[i] = { x: 0, y: 0, z: 0 };
    const j = (i + 1) % n;
    const dx = pts[j][0] - pts[i][0];
    const dy = pts[j][1] - pts[i][1];
    const len = Math.hypot(dx, dy) || 1;
    const nx = dy / len;
    const ny = -dx / len;
    normals[i] = Math.max(0, Math.min(1, 0.42 + (nx * -0.55 + ny * -0.65) * 0.55));
  }

  const sides: SideQuad[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    sides[i] = {
      f1: frontPts[i],
      f2: frontPts[j],
      b2: backPts[j],
      b1: backPts[i],
      avgZ: 0,
      lightDot: normals[i],
    };
  }

  return { cx, pts, normals, frontPts, backPts, sides };
}

function buildGlyphBuffers(): { D: GlyphBuffer; V: GlyphBuffer; S: GlyphBuffer } {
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

  const dPts: Array<[number, number]> = [[-253, 50]];
  arc(dPts, -138, 0, 53, 50, Math.PI * 0.5, -Math.PI * 0.5, 24);
  dPts.push([-253, -50], [-255, -48], [-230, -28]);
  arc(dPts, -140, 0, 30, 28, -Math.PI * 0.5, Math.PI * 0.5, 20);
  dPts.push([-228, 28], [-228, -10], [-253, -10], [-255, -8], [-255, 48]);

  const vPts: Array<[number, number]> = [
    [-73, -50],
    [-75, -48],
    [-17, 48],
    [-15, 50],
    [15, 50],
    [17, 48],
    [75, -48],
    [73, -50],
    [47, -50],
    [45, -48],
    [1.5, 20.5],
    [-1.5, 20.5],
    [-45, -48],
    [-47, -50],
  ];

  const sPts: Array<[number, number]> = [[94, 50]];
  arc(sPts, 224, 20, 32, 30, Math.PI * 0.5, -Math.PI * 0.5, 20);
  arc(sPts, 132, -19, 10, 9, Math.PI * 0.5, Math.PI * 1.5, 12);
  sPts.push([241, -28], [254, -48], [252, -50]);
  arc(sPts, 126, -19.5, 33, 30.5, -Math.PI * 0.5, -Math.PI * 1.5, 20);
  arc(sPts, 216, 19.5, 11, 8.5, -Math.PI * 0.5, Math.PI * 0.5, 12);
  sPts.push([107, 28], [92, 48]);

  return {
    D: createGlyphBuffer(-170.0, dPts),
    V: createGlyphBuffer(0.0, vPts),
    S: createGlyphBuffer(174.0, sPts),
  };
}

function buildCrystalDust(): CrystalParticle[] {
  const colors = ['125, 211, 252', '56, 189, 248', '186, 230, 253'];
  return Array.from({ length: 22 }, (_, i) => {
    const h1 = (i * 0.61803398875) % 1;
    const h2 = (i * 0.38196601125 + 0.17) % 1;
    return {
      bx: 0.05 + h1 * 0.9,
      by: 0.04 + Math.pow(h2, 1.35) * 0.3,
      r: 0.85 + (i % 4) * 0.35,
      dx: 0.008 + (i % 3) * 0.004,
      dy: 0.005 + (i % 2) * 0.004,
      speed: 0.22 + (i % 5) * 0.06,
      phase: i * 1.47,
      twinkleSpeed: 0.85 + (i % 4) * 0.35,
      peak: 0.16 + (i % 5) * 0.055,
      rgb: colors[i % colors.length],
      isFacet: i % 4 === 0,
    };
  });
}

function projectInto(
  out: Pt2D,
  x: number,
  y: number,
  z: number,
  cosY: number,
  sinY: number,
  cosX: number,
  sinX: number,
  cx: number,
  cy: number,
  scale: number
) {
  const x1 = x * cosY - z * sinY;
  const z1 = z * cosY + x * sinY;
  const y2 = y * cosX - z1 * sinX;
  const z2 = z1 * cosX + y * sinX;
  const persp = 960 / (960 - z2);
  out.x = cx + x1 * scale * persp;
  out.y = cy + y2 * scale * persp;
  out.z = z2;
}

function drawExtrudedGlyph(
  ctx: CanvasRenderingContext2D,
  glyph: GlyphBuffer,
  offsetX: number,
  offsetZ: number,
  depth: number,
  rotY: number,
  rotX: number,
  cx: number,
  cy: number,
  scale: number,
  alpha: number,
  sheenPos: number
) {
  if (alpha <= 0.002) return;
  const halfD = depth * 0.5;
  const { pts, frontPts, backPts, sides } = glyph;
  const n = pts.length;

  const cosY = Math.cos(rotY);
  const sinY = Math.sin(rotY);
  const cosX = Math.cos(rotX);
  const sinX = Math.sin(rotX);

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  const zFront = halfD + offsetZ;
  const zBack = -halfD + offsetZ;

  for (let i = 0; i < n; i++) {
    const gx = pts[i][0] + offsetX;
    const gy = pts[i][1];
    const fp = frontPts[i];
    const bp = backPts[i];
    projectInto(fp, gx, gy, zFront, cosY, sinY, cosX, sinX, cx, cy, scale);
    projectInto(bp, gx, gy, zBack, cosY, sinY, cosX, sinX, cx, cy, scale);
    if (fp.x < minX) minX = fp.x;
    if (fp.x > maxX) maxX = fp.x;
    if (fp.y < minY) minY = fp.y;
    if (fp.y > maxY) maxY = fp.y;
  }

  for (let i = 0; i < n; i++) {
    const s = sides[i];
    s.avgZ = (s.f1.z + s.f2.z + s.b1.z + s.b2.z) * 0.25;
  }
  sides.sort((a, b) => a.avgZ - b.avgZ);

  const sb = PALETTE.sideBase;
  const sl = PALETTE.sideLit;
  ctx.lineWidth = 0.6;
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
    ctx.fillStyle = `rgba(${r}, ${g}, ${b}, ${alpha})`;
    ctx.fill();
    ctx.strokeStyle = `rgba(${r}, ${g}, ${b}, ${alpha * 0.85})`;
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

  faceGrad.addColorStop(0, `rgba(${fd[0]}, ${fd[1]}, ${fd[2]}, ${alpha})`);
  if (s1 > 0.02 && s1 < 0.98) {
    faceGrad.addColorStop(s0, `rgba(${fd[0]}, ${fd[1]}, ${fd[2]}, ${alpha})`);
    faceGrad.addColorStop(s1, `rgba(${fs[0]}, ${fs[1]}, ${fs[2]}, ${alpha})`);
    faceGrad.addColorStop(s2, `rgba(${fd[0]}, ${fd[1]}, ${fd[2]}, ${alpha})`);
  }
  faceGrad.addColorStop(1, `rgba(${fd[0]}, ${fd[1]}, ${fd[2]}, ${alpha})`);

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

export const DvsLandingIntro: React.FC<DvsLandingIntroProps> = ({
  onMaskCovered,
  onComplete,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const onMaskCoveredRef = useRef(onMaskCovered);
  const onCompleteRef = useRef(onComplete);
  onMaskCoveredRef.current = onMaskCovered;
  onCompleteRef.current = onComplete;

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d', { alpha: true });
    if (!ctx) return;

    const glyphs = buildGlyphBuffers();
    const crystalDust = buildCrystalDust();

    let width = 0;
    let height = 0;
    let dpr = 1;
    let elapsed = 0;
    let seqTime = 0;
    let lastTime = 0;
    let rafId = 0;
    let maskCoveredNotified = false;
    let finished = false;

    const resize = () => {
      dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
      width = canvas.clientWidth || window.innerWidth;
      height = canvas.clientHeight || window.innerHeight;
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    const drawStageBackground = (stageAlpha: number) => {
      if (stageAlpha <= 0.002) return;
      ctx.fillStyle = `rgba(${PALETTE.bgBase}, ${stageAlpha})`;
      ctx.fillRect(0, 0, width, height);

      ctx.save();
      ctx.globalCompositeOperation = 'screen';

      const baseWash = ctx.createLinearGradient(0, height * 0.18, 0, height);
      baseWash.addColorStop(0, 'rgba(56, 70, 114, 0)');
      baseWash.addColorStop(0.22, `rgba(98, 92, 148, ${0.045 * stageAlpha})`);
      baseWash.addColorStop(0.42, `rgba(168, 122, 174, ${0.11 * stageAlpha})`);
      baseWash.addColorStop(0.62, `rgba(226, 172, 206, ${0.2 * stageAlpha})`);
      baseWash.addColorStop(0.8, `rgba(255, 218, 238, ${0.36 * stageAlpha})`);
      baseWash.addColorStop(0.93, `rgba(255, 238, 247, ${0.5 * stageAlpha})`);
      baseWash.addColorStop(1, `rgba(255, 248, 252, ${0.62 * stageAlpha})`);
      ctx.fillStyle = baseWash;
      ctx.fillRect(0, height * 0.18, width, height * 0.82);

      for (let i = 0; i < PEAKS.length; i++) {
        const pk = PEAKS[i];
        const breathe = Math.sin(elapsed * 0.25 + i * 1.7) * 0.015;
        const cx = width * (pk.bx + breathe * 0.6);
        const cy = height * pk.by;
        const radX = width * pk.rx;
        const radY = height * (pk.ry + breathe);

        ctx.save();
        ctx.translate(cx, cy);
        ctx.rotate(pk.rot);
        ctx.scale(1, radY / radX);

        const g = ctx.createRadialGradient(0, 0, 0, 0, 0, radX);
        const a = pk.peak * stageAlpha;
        g.addColorStop(0, `rgba(255, 248, 252, ${a})`);
        g.addColorStop(0.18, `rgba(255, 232, 244, ${a * 0.72})`);
        g.addColorStop(0.36, `rgba(242, 194, 222, ${a * 0.44})`);
        g.addColorStop(0.54, `rgba(186, 134, 184, ${a * 0.23})`);
        g.addColorStop(0.72, `rgba(116, 102, 158, ${a * 0.1})`);
        g.addColorStop(0.88, `rgba(68, 78, 126, ${a * 0.032})`);
        g.addColorStop(1, 'rgba(56, 70, 114, 0)');

        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(0, 0, radX, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }

      ctx.restore();
    };

    const drawCrystalDust = (stageAlpha: number) => {
      if (stageAlpha <= 0.002) return;
      ctx.save();
      ctx.globalCompositeOperation = 'screen';
      for (let i = 0; i < crystalDust.length; i++) {
        const d = crystalDust[i];
        const x = width * (d.bx + Math.sin(elapsed * d.speed + d.phase) * d.dx);
        const y = height * (d.by + Math.cos(elapsed * d.speed * 0.8 + d.phase) * d.dy);
        const shimmer =
          0.4 + 0.6 * (0.5 + 0.5 * Math.sin(elapsed * d.twinkleSpeed + d.phase * 1.7));
        const a = d.peak * shimmer * stageAlpha;
        if (a <= 0.003) continue;

        const haloR = d.r * 4.5;
        const g = ctx.createRadialGradient(x, y, 0, x, y, haloR);
        g.addColorStop(0, `rgba(224, 242, 254, ${a})`);
        g.addColorStop(0.35, `rgba(${d.rgb}, ${a * 0.58})`);
        g.addColorStop(1, `rgba(${d.rgb}, 0)`);
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(x, y, haloR, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = `rgba(224, 242, 254, ${a * 0.9})`;
        ctx.beginPath();
        ctx.arc(x, y, d.r * 0.75, 0, Math.PI * 2);
        ctx.fill();

        if (d.isFacet) {
          const s = d.r * 2.5;
          ctx.strokeStyle = `rgba(224, 242, 254, ${a * 0.9})`;
          ctx.lineWidth = 0.65;
          ctx.beginPath();
          ctx.moveTo(x - s, y);
          ctx.lineTo(x + s, y);
          ctx.moveTo(x, y - s);
          ctx.lineTo(x, y + s);
          ctx.stroke();
        }
      }
      ctx.restore();
    };

    const render = () => {
      if (!width || !height) return;
      ctx.clearRect(0, 0, width, height);

      const t = seqTime;

      if (t >= MASK_COVER_TIME) {
        const revealProgress = easeInOutSine(
          (t - MASK_COVER_TIME) / (CYCLE_DURATION - MASK_COVER_TIME)
        );
        const whiteFade = 1 - revealProgress;
        if (whiteFade > 0.002) {
          ctx.fillStyle = `rgba(255, 255, 255, ${whiteFade})`;
          ctx.fillRect(0, 0, width, height);
        }
        return;
      }

      drawStageBackground(1);
      drawCrystalDust(1);

      const rawLogoFade = t > 4.05 ? Math.min(1, (t - 4.05) / 0.9) : 0;
      const rawZ = t > 3.95 ? Math.min(1, (t - 3.95) / 1.05) : 0;

      if (rawLogoFade < 0.998) {
        const enterAlpha = easeInOutSine(t / 1.25);
        const zFallEase = smootherstep(rawZ);
        const logoFade = easeInOutSine(rawLogoFade);
        const masterAlpha = enterAlpha * (1 - logoFade);

        if (masterAlpha > 0.002) {
          const expand = t > 1.75 ? smootherstep((t - 1.75) / 1.55) : 0;
          const vReveal = t > 1.95 ? smootherstep((t - 1.95) / 1.3) : 0;
          const sReveal = t > 2.2 ? smootherstep((t - 2.2) / 1.3) : 0;

          const idleBlend = 1 - rawLogoFade;
          const baseRotY =
            (-0.34 * (1 - enterAlpha) + Math.sin(t * 0.78) * 0.06) * idleBlend;
          const baseRotX =
            (0.18 * (1 - enterAlpha) + 0.08 + Math.cos(t * 0.62) * 0.025) * idleBlend;
          const sheenPos = (t / 4.8) % 1.25;

          const scale = Math.min(width, height) * 0.00145 * (0.95 + 0.05 * enterAlpha);
          const cx = width * 0.5;
          const cy = height * 0.48;
          const zFallOffset = -220 * zFallEase;

          const shadowWidth = (180 + 260 * expand) * scale * (1 - 0.3 * zFallEase);
          const shadowY = cy + 72 * scale * (1 - 0.2 * zFallEase);
          const shadowGrad = ctx.createRadialGradient(
            cx,
            shadowY,
            4,
            cx,
            shadowY,
            shadowWidth
          );
          shadowGrad.addColorStop(0, PALETTE.shadow);
          shadowGrad.addColorStop(1, 'rgba(15, 23, 42, 0)');
          ctx.save();
          ctx.globalAlpha = masterAlpha * 0.85;
          ctx.fillStyle = shadowGrad;
          ctx.beginPath();
          ctx.ellipse(
            cx,
            shadowY,
            shadowWidth,
            16 * scale * (1 - 0.3 * zFallEase),
            0,
            0,
            Math.PI * 2
          );
          ctx.fill();
          ctx.restore();

          const dOffsetX = -glyphs.D.cx * (1 - expand);
          const dRotY = baseRotY - 0.15 * (1 - expand) * idleBlend;

          drawExtrudedGlyph(
            ctx,
            glyphs.D,
            dOffsetX,
            zFallOffset,
            EXTRUDE_DEPTH,
            dRotY,
            baseRotX,
            cx,
            cy,
            scale,
            masterAlpha,
            sheenPos
          );

          if (vReveal > 0.008) {
            drawExtrudedGlyph(
              ctx,
              glyphs.V,
              0,
              -48 * (1 - vReveal) + zFallOffset,
              EXTRUDE_DEPTH * vReveal,
              baseRotY + 0.2 * (1 - vReveal) * idleBlend,
              baseRotX,
              cx,
              cy,
              scale * (0.88 + 0.12 * vReveal),
              masterAlpha * vReveal,
              sheenPos
            );
          }

          if (sReveal > 0.008) {
            drawExtrudedGlyph(
              ctx,
              glyphs.S,
              0,
              -60 * (1 - sReveal) + zFallOffset,
              EXTRUDE_DEPTH * sReveal,
              baseRotY + 0.24 * (1 - sReveal) * idleBlend,
              baseRotX,
              cx,
              cy,
              scale * (0.88 + 0.12 * sReveal),
              masterAlpha * sReveal,
              sheenPos
            );
          }
        }
      }

      if (t > 3.85) {
        const whiteRise = easeInOutSine((t - 3.85) / (MASK_COVER_TIME - 3.85));
        if (whiteRise > 0.002) {
          ctx.fillStyle = `rgba(255, 255, 255, ${whiteRise})`;
          ctx.fillRect(0, 0, width, height);
        }
      }
    };

    const tick = (now: number) => {
      if (finished) return;
      if (lastTime === 0) {
        lastTime = now;
      } else {
        const dt = Math.min(0.05, Math.max(0, (now - lastTime) * 0.001));
        lastTime = now;
        elapsed += dt;
        seqTime += dt;
      }

      if (!maskCoveredNotified && seqTime >= MASK_COVER_TIME) {
        maskCoveredNotified = true;
        onMaskCoveredRef.current?.();
      }

      if (seqTime >= CYCLE_DURATION) {
        seqTime = CYCLE_DURATION;
        finished = true;
        render();
        onCompleteRef.current();
        return;
      }

      render();
      rafId = window.requestAnimationFrame(tick);
    };

    const ro = new ResizeObserver(() => {
      resize();
      render();
    });
    ro.observe(canvas);

    resize();
    render();
    rafId = window.requestAnimationFrame(tick);

    return () => {
      finished = true;
      window.cancelAnimationFrame(rafId);
      ro.disconnect();
    };
  }, []);

  return (
    <div className="dvs-intro-stage" aria-hidden="true">
      <canvas ref={canvasRef} className="dvs-intro-canvas" />
    </div>
  );
};
