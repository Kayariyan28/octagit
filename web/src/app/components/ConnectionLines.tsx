"use client";
import { motion } from "framer-motion";

export default function ConnectionLines() {
  return (
    <svg
      className="absolute inset-0 w-full h-full pointer-events-none"
      xmlns="http://www.w3.org/2000/svg"
      style={{ overflow: "visible" }}
    >
      <defs>
        <marker id="dot" markerWidth="6" markerHeight="6" refX="3" refY="3">
          <circle cx="3" cy="3" r="2.5" fill="#F48120" />
        </marker>
      </defs>

      {/* vertical stem from start node */}
      <motion.line
        x1="32" y1="28" x2="32" y2="120"
        stroke="#F48120" strokeWidth="1.5" strokeDasharray="4 3"
        initial={{ pathLength: 0, opacity: 0 }}
        animate={{ pathLength: 1, opacity: 1 }}
        transition={{ duration: 0.8, delay: 0.6 }}
        markerEnd="url(#dot)"
      />

      {/* horizontal to right panel */}
      <motion.line
        x1="32" y1="120" x2="52%" y2="120"
        stroke="#000" strokeWidth="1" strokeDasharray="4 3" opacity="0.2"
        initial={{ scaleX: 0 }}
        animate={{ scaleX: 1 }}
        transition={{ duration: 0.7, delay: 0.9 }}
        style={{ transformOrigin: "left center" }}
      />

      {/* animated travelling dot on the path */}
      <motion.circle
        r="3" fill="#F48120"
        initial={{ offsetDistance: "0%" } as never}
        animate={{ offsetDistance: "100%" } as never}
        transition={{ duration: 2.5, delay: 1.2, repeat: Infinity, ease: "linear" }}
        style={{
          offsetPath: "path('M32,28 L32,120 L800,120')",
        } as never}
      />
    </svg>
  );
}
