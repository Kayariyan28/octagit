"use client";
import { motion } from "framer-motion";

interface Props {
  size?: number;
  color?: string;
  className?: string;
}

/**
 * Animated octopus mark used next to the OctaGit wordmark.
 * SVG — no canvas, no layout cost, just two independently-wiggling tentacles
 * and a slow-blinking eye pair.
 */
export default function OctopusIcon({ size = 22, color = "#e41e26", className }: Props) {
  return (
    <motion.svg
      width={size}
      height={size}
      viewBox="0 0 28 28"
      fill="none"
      className={className}
      initial={{ y: 0 }}
      animate={{ y: [0, -1, 0, 1, 0] }}
      transition={{ repeat: Infinity, duration: 2.4, ease: "easeInOut" }}
      aria-hidden="true"
    >
      {/* head / mantle */}
      <path
        d="M14 3.5c4.6 0 7.8 3.1 7.8 7.2v4.5c0 .9-.6 1.6-1.4 1.6h-1.2c-.4 0-.8.3-.9.7l-.3 1.2c-.1.4-.5.7-.9.7h-1.2c-.4 0-.8.3-.9.7l-.3 1.2c-.1.4-.5.7-.9.7h-1.6c-.4 0-.8-.3-.9-.7l-.3-1.2c-.1-.4-.5-.7-.9-.7H9.5c-.4 0-.8-.3-.9-.7l-.3-1.2c-.1-.4-.5-.7-.9-.7H6.2c-.8 0-1.4-.7-1.4-1.6v-4.5C4.8 6.6 9 3.5 14 3.5z"
        fill={color}
      />

      {/* eyes */}
      <motion.g
        initial={{ scaleY: 1 }}
        animate={{ scaleY: [1, 1, 0.1, 1, 1, 1] }}
        transition={{ repeat: Infinity, duration: 4.5, times: [0, 0.42, 0.48, 0.54, 0.6, 1] }}
        style={{ transformOrigin: "14px 12px" }}
      >
        <circle cx="10.8" cy="12"   r="1.15" fill="#111" />
        <circle cx="17.2" cy="12"   r="1.15" fill="#111" />
        <circle cx="11.1" cy="11.6" r="0.35" fill="#fff" />
        <circle cx="17.5" cy="11.6" r="0.35" fill="#fff" />
      </motion.g>

      {/* left tentacle */}
      <motion.path
        d="M7.6 19c-.8 1.1-1.5 2.4-1.1 3.9"
        stroke={color}
        strokeWidth="1.6"
        strokeLinecap="round"
        fill="none"
        animate={{ d: [
          "M7.6 19c-.8 1.1-1.5 2.4-1.1 3.9",
          "M7.6 19c-1.2 1-2 2.6-1.5 4.2",
          "M7.6 19c-.6 1.3-1.3 2.2-.8 3.8",
          "M7.6 19c-.8 1.1-1.5 2.4-1.1 3.9",
        ]}}
        transition={{ repeat: Infinity, duration: 3.1, ease: "easeInOut" }}
      />

      {/* center-left tentacle */}
      <motion.path
        d="M11 20c-.3 1.4-.5 2.6.4 3.8"
        stroke={color}
        strokeWidth="1.6"
        strokeLinecap="round"
        fill="none"
        animate={{ d: [
          "M11 20c-.3 1.4-.5 2.6.4 3.8",
          "M11 20c-.1 1.6-.7 2.4.3 3.9",
          "M11 20c-.5 1.3-.3 2.7.5 3.7",
          "M11 20c-.3 1.4-.5 2.6.4 3.8",
        ]}}
        transition={{ repeat: Infinity, duration: 2.6, ease: "easeInOut", delay: 0.2 }}
      />

      {/* center-right tentacle */}
      <motion.path
        d="M17 20c.3 1.4.5 2.6-.4 3.8"
        stroke={color}
        strokeWidth="1.6"
        strokeLinecap="round"
        fill="none"
        animate={{ d: [
          "M17 20c.3 1.4.5 2.6-.4 3.8",
          "M17 20c.1 1.6.7 2.4-.3 3.9",
          "M17 20c.5 1.3.3 2.7-.5 3.7",
          "M17 20c.3 1.4.5 2.6-.4 3.8",
        ]}}
        transition={{ repeat: Infinity, duration: 2.8, ease: "easeInOut", delay: 0.4 }}
      />

      {/* right tentacle */}
      <motion.path
        d="M20.4 19c.8 1.1 1.5 2.4 1.1 3.9"
        stroke={color}
        strokeWidth="1.6"
        strokeLinecap="round"
        fill="none"
        animate={{ d: [
          "M20.4 19c.8 1.1 1.5 2.4 1.1 3.9",
          "M20.4 19c1.2 1 2 2.6 1.5 4.2",
          "M20.4 19c.6 1.3 1.3 2.2.8 3.8",
          "M20.4 19c.8 1.1 1.5 2.4 1.1 3.9",
        ]}}
        transition={{ repeat: Infinity, duration: 3.4, ease: "easeInOut", delay: 0.6 }}
      />
    </motion.svg>
  );
}
