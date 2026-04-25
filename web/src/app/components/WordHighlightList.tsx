"use client";
import { motion } from "framer-motion";

interface Props {
  lines: string[];
  /** Colour of text when not highlighted. */
  baseColor?: string;
  /** Background colour of the highlight box. */
  highlightBg?: string;
  /** Text colour while the word is sitting inside the box. */
  highlightText?: string;
  /** Seconds each word stays lit. */
  holdSeconds?: number;
  className?: string;
  itemClassName?: string;
}

/**
 * Highlighter-marker effect: a white box sweeps word-by-word across the list,
 * and the word under the box reads as black. Text-color flip + background
 * flash are synchronised so it looks like a highlighter stroke.
 */
export default function WordHighlightList({
  lines,
  baseColor     = "#c0c0c0",
  highlightBg   = "#ffffff",
  highlightText = "#000000",
  holdSeconds   = 0.75,
  className     = "",
  itemClassName = "",
}: Props) {
  const allWords: { lineIdx: number; wordIdx: number; globalIdx: number }[] = [];
  lines.forEach((line, lineIdx) => {
    line.split(/\s+/).forEach((_w, wordIdx) => {
      allWords.push({ lineIdx, wordIdx, globalIdx: allWords.length });
    });
  });

  const total = allWords.length;
  const cycleSeconds = total * holdSeconds;

  // Each word owns a slice of the cycle. Inside that slice the highlight box
  // is fully on; on either side it's fully off (with a very short snap).
  const TRANSPARENT = "rgba(255,255,255,0)";

  return (
    <ul className={className}>
      {lines.map((line, lineIdx) => (
        <li key={line} className={itemClassName}>
          {line.split(/\s+/).map((word, wordIdx) => {
            const globalIdx = allWords.find(
              (w) => w.lineIdx === lineIdx && w.wordIdx === wordIdx,
            )!.globalIdx;
            const start = globalIdx / total;
            const end   = (globalIdx + 1) / total;
            // narrow snap-in / snap-out so the box appears as a crisp block
            const snap  = Math.min(0.012, 1 / (total * 12));
            const t0 = Math.max(0,   start - snap);
            const t1 = start;
            const t2 = end;
            const t3 = Math.min(1,   end + snap);

            // Monotonic keyframe times
            const times = [0, t0, t1, t2, t3, 1].reduce<number[]>((acc, x, i) => {
              if (i === 0) { acc.push(0); return acc; }
              acc.push(Math.max(acc[i - 1] + 1e-4, x));
              return acc;
            }, []);

            return (
              <motion.span
                key={wordIdx}
                className="inline-block mr-[0.35em] px-[0.25em] py-[0.05em] rounded-[2px]"
                animate={{
                  backgroundColor: [TRANSPARENT, TRANSPARENT, highlightBg, highlightBg, TRANSPARENT, TRANSPARENT],
                  color:           [baseColor,   baseColor,   highlightText, highlightText, baseColor,   baseColor],
                }}
                transition={{
                  duration: cycleSeconds,
                  repeat: Infinity,
                  ease: "linear",
                  times,
                }}
                style={{ color: baseColor, backgroundColor: TRANSPARENT }}
              >
                {word}
              </motion.span>
            );
          })}
        </li>
      ))}
    </ul>
  );
}
