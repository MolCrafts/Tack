// The mark of one item, in its colour and shape, wherever the panel shows it.
import { markPath, markWidth } from "./layout.ts";

/** Marks of one state, as one path. */
export function Marks({ tone, points, size, dim }) {
  if (points.length === 0) return null;
  return (
    <path
      className="ad-marks"
      data-tone={tone}
      data-dim={dim || undefined}
      strokeWidth={markWidth(tone, size)}
      d={points.map(({ x, y }) => markPath(tone, x, y, size)).join("")}
    />
  );
}

export function Mark({ tone, pulse }) {
  return (
    <span className="ad-mark" data-tone={tone} data-pulse={pulse || undefined}>
      <svg viewBox="0 0 11 11" aria-hidden="true">
        <Marks tone={tone} points={[{ x: 5.5, y: 5.5 }]} size={7} />
      </svg>
    </span>
  );
}
