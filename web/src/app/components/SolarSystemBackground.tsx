"use client";
import { useEffect, useRef } from "react";

/**
 * Pixel-art animated solar system — full-screen fixed background.
 * Palette is drawn from the uploaded aesthetic (bold red, warm beige,
 * cream, dark navy). Kept at low opacity so it doesn't overpower content.
 *
 * Drawn at a small internal resolution then scaled up with nearest-neighbour
 * to preserve chunky-pixel bitmap feel.
 */

// Internal (pre-scale) resolution. Larger = more detail, smaller = chunkier pixels.
const BMP_W = 260;
const BMP_H = 160;

const PALETTE = {
  bg:      "#0d0e11",   // scene backing (almost-black so it blends into #111 app bg)
  sun:     "#e41e26",   // octopus red — the star
  orbit:   "#2b2a27",   // faint orbit ring
  planet1: "#d9cfb8",   // warm beige (inner planet)
  planet2: "#e41e26",   // red planet (matches uploaded dots)
  planet3: "#8b8677",   // tan (outer)
  planet4: "#1a1a1a",   // dark navy (outermost)
  rocket:  "#f4efe1",   // cream rocket body
  rocketFlame: "#e41e26",
  star:    "#4a453c",   // dim stars
};

interface Planet {
  radius: number;      // orbit radius in bitmap pixels
  speed:  number;      // rad/s
  phase:  number;      // initial angle
  size:   number;      // blob size in px
  color:  string;
}

const PLANETS: Planet[] = [
  { radius: 22, speed: 1.40, phase: 0.0, size: 2, color: PALETTE.planet1 },
  { radius: 38, speed: 0.85, phase: 1.7, size: 3, color: PALETTE.planet2 },
  { radius: 56, speed: 0.55, phase: 3.2, size: 2, color: PALETTE.planet3 },
  { radius: 78, speed: 0.32, phase: 5.0, size: 4, color: PALETTE.planet4 },
];

const ROCKET_ORBIT    = 46;      // rocket's own orbit radius
const ROCKET_SPEED    = 1.1;
const SUN_RADIUS      = 7;
const STAR_COUNT      = 60;

export default function SolarSystemBackground() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const offscreenRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    // offscreen buffer at the low internal resolution
    const off = document.createElement("canvas");
    off.width  = BMP_W;
    off.height = BMP_H;
    const octx = off.getContext("2d");
    if (!octx) return;
    offscreenRef.current = off;

    // randomised background stars
    const stars = Array.from({ length: STAR_COUNT }, () => ({
      x: Math.random() * BMP_W,
      y: Math.random() * BMP_H,
      phase: Math.random() * Math.PI * 2,
    }));

    let raf = 0;
    let running = true;

    function fitCanvas() {
      if (!canvas) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width  = window.innerWidth  * dpr;
      canvas.height = window.innerHeight * dpr;
      canvas.style.width  = window.innerWidth  + "px";
      canvas.style.height = window.innerHeight + "px";
      ctx!.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx!.imageSmoothingEnabled = false;
    }

    fitCanvas();
    window.addEventListener("resize", fitCanvas);

    const cx = BMP_W / 2;
    const cy = BMP_H / 2;

    // helper: set a block of pixels (pseudo "pixel" rendering on the offscreen)
    function pxBlock(c: CanvasRenderingContext2D, x: number, y: number, s: number, color: string) {
      c.fillStyle = color;
      c.fillRect(Math.round(x - s / 2), Math.round(y - s / 2), s, s);
    }

    // dashed pixel circle (for orbits)
    function dashedRing(c: CanvasRenderingContext2D, x: number, y: number, r: number, color: string) {
      const steps = Math.max(32, Math.floor(r * 2.2));
      for (let i = 0; i < steps; i++) {
        if (i % 3 === 0) continue;       // create gaps
        const a = (i / steps) * Math.PI * 2;
        c.fillStyle = color;
        c.fillRect(Math.round(x + Math.cos(a) * r), Math.round(y + Math.sin(a) * r), 1, 1);
      }
    }

    // rocket glyph — small arrow pointing along the tangent of motion
    function drawRocket(c: CanvasRenderingContext2D, x: number, y: number, angleTangent: number) {
      const nose  = { x: x + Math.cos(angleTangent) * 2, y: y + Math.sin(angleTangent) * 2 };
      const tail  = { x: x - Math.cos(angleTangent) * 2, y: y - Math.sin(angleTangent) * 2 };
      const left  = { x: x + Math.cos(angleTangent + Math.PI * 0.7) * 1.5, y: y + Math.sin(angleTangent + Math.PI * 0.7) * 1.5 };
      const right = { x: x + Math.cos(angleTangent - Math.PI * 0.7) * 1.5, y: y + Math.sin(angleTangent - Math.PI * 0.7) * 1.5 };

      // flame trail (3 pixels behind)
      for (let i = 1; i <= 3; i++) {
        c.fillStyle = i === 1 ? PALETTE.rocketFlame : (i === 2 ? "#a1161c" : "#5c0d10");
        c.fillRect(Math.round(tail.x - Math.cos(angleTangent) * i), Math.round(tail.y - Math.sin(angleTangent) * i), 1, 1);
      }
      // body
      c.fillStyle = PALETTE.rocket;
      c.fillRect(Math.round(nose.x),  Math.round(nose.y),  1, 1);
      c.fillRect(Math.round(x),       Math.round(y),       1, 1);
      c.fillRect(Math.round(left.x),  Math.round(left.y),  1, 1);
      c.fillRect(Math.round(right.x), Math.round(right.y), 1, 1);
    }

    const t0 = performance.now();
    function frame(now: number) {
      if (!running || !ctx) return;
      const t = (now - t0) / 1000;

      // clear both canvases
      octx!.fillStyle = PALETTE.bg;
      octx!.fillRect(0, 0, BMP_W, BMP_H);

      // background stars (twinkle)
      for (const s of stars) {
        const tw = 0.5 + 0.5 * Math.sin(t * 1.4 + s.phase);
        octx!.fillStyle = tw > 0.6 ? PALETTE.star : PALETTE.bg;
        octx!.fillRect(s.x | 0, s.y | 0, 1, 1);
      }

      // orbits
      for (const p of PLANETS) dashedRing(octx!, cx, cy, p.radius, PALETTE.orbit);
      dashedRing(octx!, cx, cy, ROCKET_ORBIT, "#3a332a");

      // sun (pulsing)
      const sunPulse = SUN_RADIUS + Math.round(Math.sin(t * 1.8) * 0.8);
      // soft halo
      for (let r = sunPulse + 3; r >= sunPulse; r--) {
        octx!.fillStyle = r === sunPulse ? PALETTE.sun : "#5c0d10";
        // filled "blocky" circle
        for (let y = -r; y <= r; y++) {
          for (let x = -r; x <= r; x++) {
            if (x * x + y * y <= r * r) octx!.fillRect((cx + x) | 0, (cy + y) | 0, 1, 1);
          }
        }
      }
      // bright core
      octx!.fillStyle = "#fff5c9";
      octx!.fillRect(cx - 1, cy - 1, 2, 2);

      // planets
      for (const p of PLANETS) {
        const angle = p.phase + t * p.speed;
        const x = cx + Math.cos(angle) * p.radius;
        const y = cy + Math.sin(angle) * p.radius;
        pxBlock(octx!, x, y, p.size, p.color);
      }

      // rocket (follows its own orbit, nose points along tangent)
      const ra = t * ROCKET_SPEED;
      const rx = cx + Math.cos(ra) * ROCKET_ORBIT;
      const ry = cy + Math.sin(ra) * ROCKET_ORBIT;
      drawRocket(octx!, rx, ry, ra + Math.PI / 2);

      // blit offscreen → fullscreen canvas (letterboxed cover)
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const scale = Math.max(vw / BMP_W, vh / BMP_H);
      const dw = BMP_W * scale;
      const dh = BMP_H * scale;
      const dx = (vw - dw) / 2;
      const dy = (vh - dh) / 2;

      ctx.imageSmoothingEnabled = false;
      ctx.clearRect(0, 0, vw, vh);
      ctx.drawImage(off, dx, dy, dw, dh);

      raf = requestAnimationFrame(frame);
    }
    raf = requestAnimationFrame(frame);

    return () => {
      running = false;
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", fitCanvas);
    };
  }, []);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className="fixed inset-0 pointer-events-none z-0"
      style={{ opacity: 0.28, imageRendering: "pixelated", mixBlendMode: "screen" }}
    />
  );
}
