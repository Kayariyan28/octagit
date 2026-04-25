"use client";
import { motion } from "framer-motion";

const LAYERS = 18;

export default function HeroText() {
  return (
    <div className="relative overflow-hidden select-none" style={{ height: "clamp(320px, 42vw, 640px)" }}>
      {Array.from({ length: LAYERS }).map((_, i) => {
        const fromBottom = LAYERS - 1 - i;
        const opacity = i === LAYERS - 1 ? 1 : Math.max(0.06, 1 - (fromBottom * 0.055));
        const layerY = fromBottom * (i === LAYERS - 1 ? 0 : -1);

        return (
          <motion.div
            key={i}
            className="absolute inset-x-0 hero-text px-6 whitespace-nowrap"
            style={{
              bottom: `${fromBottom * 14}px`,
              opacity,
              color: i === LAYERS - 1 ? "#000" : `rgba(0,0,0,${opacity})`,
            }}
            initial={{ opacity: 0, y: 30 }}
            animate={{ opacity, y: layerY }}
            transition={{
              duration: 0.7,
              delay: (LAYERS - 1 - i) * 0.025,
              ease: [0.22, 1, 0.36, 1],
            }}
          >
            OctaGit
          </motion.div>
        );
      })}
    </div>
  );
}
