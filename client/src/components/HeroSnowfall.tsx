import { useState, type CSSProperties } from "react";
import { Snowflake } from "lucide-react";
import type { Lang } from "@/contexts/LanguageContext";

// Fixed positions and phases keep the scene calm and stable across rerenders.
// Most crystals fall on the open river side; the few on the text side are faint.
const positions = [
  6, 79, 93, 64, 88, 38, 72, 97, 57, 83, 18, 69, 91, 77,
  46, 86, 61, 95, 27, 74, 90, 53, 81, 98, 11, 67, 85, 43,
  76, 92, 59, 71,
];
const particles = positions.map((left, index) => {
  const foreground = index % 11 === 2;
  const duration = foreground ? 20 + (index % 3) : 10 + ((index * 5) % 13);
  return {
    size: foreground ? 30 : 12 + ((index * 7) % 17),
    style: {
      left: `${left}%`,
      color: index % 3 === 0 ? "#c5e8fa" : "#f5fbff",
      "--snow-duration": `${duration}s`,
      "--snow-delay": `${-(((index * 7) % 29) + 2) * duration / 32}s`,
      "--snow-opacity": left < 50 ? 0.16 : foreground ? 0.62 : 0.32 + (index % 4) * 0.07,
      "--snow-drift": `${(index % 2 === 0 ? 1 : -1) * (12 + (index * 3) % 25)}px`,
      "--snow-rotation": `${(index * 37) % 180}deg`,
      "--snow-turn": `${index % 2 === 0 ? 95 : -80}deg`,
    } as CSSProperties,
  };
});

/** Hero-only decoration. Motion is entirely CSS; the control stores no preference. */
export default function HeroSnowfall({ lang }: { lang: Lang }) {
  const [enabled, setEnabled] = useState(true);
  const label = lang === "ko"
    ? enabled ? "눈 효과 끄기" : "눈 효과 켜기"
    : enabled ? "Turn snow off" : "Turn snow on";

  return (
    <>
      {enabled && (
        <div className="hero-snowfall" aria-hidden="true">
          {particles.map(({ size, style }, index) => (
            <span className="hero-snowfall__particle" key={index} style={style}>
              <Snowflake
                className="hero-snowfall__crystal"
                size={size}
                strokeWidth={1.25}
                aria-hidden="true"
                focusable="false"
              />
            </span>
          ))}
        </div>
      )}
      <button
        type="button"
        className="hero-snowfall__toggle"
        aria-pressed={enabled}
        onClick={() => setEnabled(value => !value)}
      >
        {label}
      </button>
    </>
  );
}
