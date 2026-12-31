// The mark of one item, in its colour and shape, wherever the panel shows it, and what its drawings share.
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

/** A spark on its way along a path, for as long as the run is going. */
export const Spark = ({ tone = undefined, r, dur, begin = "-0.1s", path }) => (
  <circle className="ad-spark" data-tone={tone} r={r}>
    <animateMotion dur={dur} begin={begin} repeatCount="indefinite" path={path} />
  </circle>
);

/** Makes a part of a drawing a button for the keyboard. */
export const pressable = (press) => ({
  role: "button",
  tabIndex: 0,
  onKeyDown: (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    press();
  },
});
