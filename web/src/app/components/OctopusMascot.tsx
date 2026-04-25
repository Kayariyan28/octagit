"use client";
import { useEffect, useRef, useState } from "react";
import { motion, useAnimationControls } from "framer-motion";
import OctopusIcon from "./OctopusIcon";

type Behavior = "walk" | "run" | "fall" | "dance" | "fight" | "idle";

interface Props {
  /** How big the mascot is, in pixels. */
  size?: number;
  /** Extra margin to keep the mascot off the edges. */
  safeInset?: number;
}

function rng(min: number, max: number): number {
  return min + Math.random() * (max - min);
}

function choice<T>(arr: T[]): T {
  return arr[Math.floor(Math.random() * arr.length)];
}

/**
 * Pet-like octopus that wanders the analyzer surface.
 * - walk: slow horizontal drift with gentle bob
 * - run : fast zig-zag burst across the viewport
 * - fall: drops from above with physics + wobble
 * - dance: stays in place, rotates + bobs + scales
 * - fight: quick jabs forward and back with tentacle swings
 *
 * pointer-events: none everywhere, so it can float above buttons without
 * blocking clicks.
 */
export default function OctopusMascot({ size = 38, safeInset = 60 }: Props) {
  const controls = useAnimationControls();
  const rotateControls = useAnimationControls();
  const [mounted, setMounted] = useState(false);
  const [behavior, setBehavior] = useState<Behavior>("walk");
  const lastXYRef = useRef<{ x: number; y: number }>({ x: 100, y: 100 });
  const cancelRef = useRef(false);

  useEffect(() => { setMounted(true); }, []);

  // Random behavior scheduler
  useEffect(() => {
    if (!mounted) return;
    cancelRef.current = false;

    function viewport() {
      return {
        w: window.innerWidth,
        h: window.innerHeight,
      };
    }

    async function runOnce() {
      while (!cancelRef.current) {
        const b: Behavior = choice<Behavior>([
          "walk", "walk", "run", "fall", "dance", "fight", "idle",
        ]);
        setBehavior(b);
        const { w, h } = viewport();
        const cx = lastXYRef.current.x;
        const cy = lastXYRef.current.y;

        if (b === "walk") {
          // Ambling horizontal stroll, 6–10s
          const dir = Math.random() < 0.5 ? -1 : 1;
          const targetX = Math.min(w - safeInset, Math.max(safeInset, cx + dir * rng(120, 320)));
          const targetY = Math.min(h - safeInset, Math.max(safeInset, cy + rng(-30, 30)));
          const duration = rng(4, 7);
          const bobs = Math.ceil(duration * 2);
          const yKeyframes = Array.from({ length: bobs + 1 }, (_, i) => {
            const base = cy + ((targetY - cy) * i) / bobs;
            return base + (i % 2 === 0 ? 0 : -6);
          });
          await controls.start({
            x: targetX,
            y: yKeyframes,
            rotate: [0, -2, 0, 2, 0],
            transition: { duration, ease: "easeInOut" },
          });
          lastXYRef.current = { x: targetX, y: targetY };

        } else if (b === "run") {
          // Fast zig-zag, 1.8–3.2s
          const steps = 6;
          const duration = rng(1.8, 3.2);
          const dir = Math.random() < 0.5 ? -1 : 1;
          const totalDX = dir * Math.min(w * 0.7, rng(360, 720));
          const xs: number[] = [];
          const ys: number[] = [];
          for (let i = 0; i <= steps; i++) {
            const t = i / steps;
            xs.push(Math.min(w - safeInset, Math.max(safeInset, cx + totalDX * t)));
            ys.push(Math.min(h - safeInset, Math.max(safeInset, cy + (i % 2 === 0 ? 0 : -18))));
          }
          await controls.start({
            x: xs,
            y: ys,
            rotate: dir > 0 ? [-4, 4, -4, 4, -4] : [4, -4, 4, -4, 4],
            transition: { duration, ease: "linear" },
          });
          lastXYRef.current = { x: xs[xs.length - 1], y: ys[ys.length - 1] };

        } else if (b === "fall") {
          // Drop from above to a random landing spot
          const landX = rng(safeInset, w - safeInset);
          const landY = rng(h * 0.55, h - safeInset);
          // Teleport to top first (instant)
          await controls.start({
            x: landX, y: -size, rotate: 0,
            transition: { duration: 0 },
          });
          // Fall down
          await controls.start({
            y: landY,
            rotate: [0, 180, 360, 540],
            transition: { duration: rng(1.2, 1.8), ease: [0.33, 0, 0.67, 1] },
          });
          // Bounce
          await controls.start({
            y: [landY, landY - 20, landY, landY - 8, landY],
            rotate: 540,
            transition: { duration: 0.55, ease: "easeOut" },
          });
          lastXYRef.current = { x: landX, y: landY };

        } else if (b === "dance") {
          // Stay in place, spin + bob + scale ~4s
          await controls.start({
            y: [cy, cy - 14, cy, cy - 10, cy, cy - 16, cy],
            scale: [1, 1.15, 0.9, 1.12, 0.95, 1.08, 1],
            rotate: [0, -20, 20, -18, 18, -10, 0],
            transition: { duration: 3.5, ease: "easeInOut" },
          });

        } else if (b === "fight") {
          // Lunge forward and back twice, with rotation jabs
          const lungeX = cx + (Math.random() < 0.5 ? -1 : 1) * 40;
          await controls.start({
            x: [cx, lungeX, cx, lungeX, cx],
            rotate: [0, -25, 0, 25, 0],
            scale: [1, 1.15, 1, 1.15, 1],
            transition: { duration: 1.1, ease: "easeOut" },
          });

        } else {
          // idle — small breathing-in-place
          await controls.start({
            scale: [1, 1.05, 1, 1.03, 1],
            rotate: [0, 2, -2, 0],
            transition: { duration: 2.4, ease: "easeInOut" },
          });
        }

        // Tiny breather between behaviors
        await new Promise((r) => setTimeout(r, 250 + Math.random() * 400));
      }
    }

    // Initial place in a random spot
    const init = {
      x: rng(safeInset, window.innerWidth - safeInset),
      y: rng(safeInset, window.innerHeight - safeInset),
    };
    lastXYRef.current = init;
    controls.set({ x: init.x, y: init.y, rotate: 0, scale: 1 });
    runOnce();

    return () => { cancelRef.current = true; };
  }, [mounted, controls, safeInset, size]);

  // Keep mascot inside the viewport when the user resizes.
  useEffect(() => {
    function clampToViewport() {
      const { x, y } = lastXYRef.current;
      const nx = Math.min(window.innerWidth  - safeInset, Math.max(safeInset, x));
      const ny = Math.min(window.innerHeight - safeInset, Math.max(safeInset, y));
      if (nx !== x || ny !== y) {
        lastXYRef.current = { x: nx, y: ny };
        controls.start({ x: nx, y: ny, transition: { duration: 0.4 } });
      }
    }
    window.addEventListener("resize", clampToViewport);
    return () => window.removeEventListener("resize", clampToViewport);
  }, [controls, safeInset]);

  if (!mounted) return null;

  // Tentacle-wobble speed picks up during fight/run, slows for dance/idle.
  const wobbleDuration =
    behavior === "run" || behavior === "fight" ? 0.6 :
    behavior === "dance" ? 1.8 :
    behavior === "fall" ? 0.9 : 2.4;

  return (
    <motion.div
      aria-hidden="true"
      className="fixed left-0 top-0 pointer-events-none z-[50]"
      style={{ width: size, height: size, willChange: "transform" }}
      animate={controls}
      initial={{ x: 100, y: 100 }}
    >
      {/* little shadow puff so the octopus feels grounded */}
      <motion.span
        className="absolute left-1/2 -translate-x-1/2 rounded-full bg-black"
        style={{ bottom: -6, width: size * 0.6, height: 4 }}
        animate={{ opacity: [0.35, 0.25, 0.35], scaleX: [1, 0.9, 1] }}
        transition={{ duration: wobbleDuration, repeat: Infinity }}
      />
      <motion.div
        animate={rotateControls}
        style={{ width: "100%", height: "100%" }}
      >
        <OctopusIcon size={size} color="#e41e26" />
      </motion.div>
    </motion.div>
  );
}
