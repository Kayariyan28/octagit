"use client";
import { motion } from "framer-motion";

interface Props {
  sentences: string[];
  /** Height of the viewport — controls the cylinder radius. */
  height?: number;
  /** Seconds each face is held before rotating to the next. */
  holdSeconds?: number;
  className?: string;
}

/**
 * Renders each sentence as a face of a vertical 3D cylinder that slowly
 * rotates so one face at a time is front-on.
 */
export default function CylinderText({
  sentences,
  height = 130,
  holdSeconds = 3.2,
  className = "",
}: Props) {
  const n = sentences.length;
  if (n === 0) return null;

  const faceAngle = 360 / n;
  // Radius must push each face outward enough that it's vertically behind the
  // one above/below — approx height / (2 * tan(π/n)).
  const radius = Math.round(height / (2 * Math.tan(Math.PI / n)));

  // Animate from 0° through the full rotation, one step per face.
  const angles = Array.from({ length: n + 1 }, (_, i) => -i * faceAngle);

  return (
    <div
      className={className}
      style={{ perspective: 1400, perspectiveOrigin: "50% 50%" }}
    >
      <div
        className="relative w-full"
        style={{ height, transformStyle: "preserve-3d" }}
      >
        <motion.div
          className="absolute inset-0"
          style={{ transformStyle: "preserve-3d" }}
          animate={{ rotateX: angles }}
          transition={{
            duration: holdSeconds * n,
            times: angles.map((_, i) => i / (angles.length - 1)),
            repeat: Infinity,
            ease: "easeInOut",
          }}
        >
          {sentences.map((s, i) => (
            <div
              key={i}
              className="absolute inset-0 flex items-center justify-start"
              style={{
                transform: `rotateX(${i * faceAngle}deg) translateZ(${radius}px)`,
                backfaceVisibility: "hidden",
              }}
            >
              <span className="font-mono text-[9px] leading-[1.8] text-[#888] tracking-wider uppercase text-justify">
                {s}
              </span>
            </div>
          ))}
        </motion.div>
      </div>
    </div>
  );
}
