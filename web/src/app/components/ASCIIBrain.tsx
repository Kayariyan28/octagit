"use client";
import { useEffect, useRef } from "react";

// ── point-cloud generation ─────────────────────────────────────────────────

type Pt3 = [number, number, number];

function uniformSphere(): Pt3 {
  const u     = Math.random();
  const v     = Math.random();
  const theta = 2 * Math.PI * u;
  const phi   = Math.acos(2 * v - 1);
  return [
    Math.sin(phi) * Math.cos(theta),
    Math.sin(phi) * Math.sin(theta),
    Math.cos(phi),
  ];
}

function generateBrainCloud(n = 2600): Pt3[] {
  const pts: Pt3[] = [];

  // Surface shell of an ellipsoid, clipped to its own side of x = GAP
  const GAP = 0.06; // interhemispheric fissure half-width
  const addLobe = (cx: number, cy: number, rx: number, ry: number, rz: number, target: number) => {
    const side = Math.sign(cx);
    while (pts.length < target) {
      const [sx, sy, sz] = uniformSphere();
      const t  = 0.86 + 0.16 * Math.random();
      const px = cx + sx * rx * t;
      // hard clip: no point may cross into the opposite hemisphere or gap
      if (side * px < GAP) continue;
      pts.push([px, cy + sy * ry * t, sz * rz * t]);
    }
  };

  addLobe(-0.68, 0.08, 0.56, 0.68, 0.54, Math.floor(n * 0.46));
  addLobe( 0.68, 0.08, 0.56, 0.68, 0.54, Math.floor(n * 0.92));

  // brainstem — thin cylinder below
  for (let i = 0; i < n * 0.08; i++) {
    const theta = 2 * Math.PI * Math.random();
    const t     = Math.random();
    const r     = (0.11 - t * 0.04) * (0.8 + 0.2 * Math.random());
    pts.push([r * Math.cos(theta), -0.78 - t * 0.28, r * Math.sin(theta)]);
  }

  return pts;
}

const BRAIN_PTS = generateBrainCloud();

// ── component ──────────────────────────────────────────────────────────────

interface Props { readonly size?: number }

export default function ASCIIBrain({ size = 380 }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rafRef    = useRef<number>(0);
  const rotY      = useRef(0);
  const rotX      = useRef(-0.18);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const dpr = Math.min(window.devicePixelRatio ?? 1, 2);
    canvas.width        = size * dpr;
    canvas.height       = size * dpr;
    canvas.style.width  = `${size}px`;
    canvas.style.height = `${size}px`;

    const ctxRaw = canvas.getContext("2d");
    if (!ctxRaw) return;
    const ctx = ctxRaw;   // narrowed: CanvasRenderingContext2D (not null)
    ctx.scale(dpr, dpr);

    const scale = size * 0.385;
    const cx    = size / 2;
    const cy    = size / 2 - size * 0.04;

    function draw() {
      ctx.clearRect(0, 0, size, size);

      const cosY = Math.cos(rotY.current);
      const sinY = Math.sin(rotY.current);
      const cosX = Math.cos(rotX.current);
      const sinX = Math.sin(rotX.current);

      const proj = BRAIN_PTS.map(([x, y, z]) => {
        const x1 = x * cosY - z * sinY;
        const z1 = x * sinY + z * cosY;
        const y2 = y * cosX - z1 * sinX;
        const z2 = y * sinX + z1 * cosX;
        const fov    = 3.8;
        const persp  = fov / (fov + z2 + 1.6);
        const alpha  = Math.min(0.95, Math.max(0.05, 0.18 + (2.2 - z2) * 0.38));
        const ptSize = Math.max(0.8, persp * 2.6);
        return { px: cx + x1 * scale * persp, py: cy + y2 * scale * persp, z: z2, alpha, ptSize };
      });

      proj.sort((a, b) => b.z - a.z);

      for (const { px, py, alpha, ptSize } of proj) {
        ctx.fillStyle = `rgba(195,210,255,${alpha.toFixed(3)})`;
        ctx.fillRect(px - ptSize / 2, py - ptSize / 2, ptSize, ptSize);
      }

      rotY.current += 0.0038;
      rafRef.current = requestAnimationFrame(draw);
    }

    draw();
    return () => cancelAnimationFrame(rafRef.current);
  }, [size]);

  return <canvas ref={canvasRef} />;
}
