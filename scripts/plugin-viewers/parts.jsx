// Shared viewer controls. Bundled by node scripts/plugin-viewers/build.mjs from each package.
import {
  TextQuote,
  Copy,
  Target,
  Map as MapIcon,
  ClipboardList,
  Flag,
  Lightbulb,
  Split,
  Eye,
  SearchCheck,
  BookOpen,
  StickyNote,
  ScrollText,
  Repeat,
  LoaderCircle,
  CircleCheck,
  UserRoundClock,
  CircleX,
  Cpu,
  ListChecks,
  ArrowLeft,
  Plus,
  Minus,
  Search,
  PanelLeft,
  PanelRight,
  Maximize2,
  Minimize2,
  X,
  RefreshCw,
  ChevronDown,
  ChevronRight,
  ArrowUp,
  Check,
  Ellipsis,
  SlidersHorizontal,
  FlaskConical,
  Workflow,
  Bot,
  GitPullRequest,
  GitBranch,
  Scan,
  Pause,
  Square,
  Play,
  ExternalLink,
  Paperclip,
  FileText,
  Terminal,
  MessageSquare,
  Folder,
  SquarePen,
  LayoutGrid,
  Clock,
  Shield,
  Funnel,
  ChartNetwork,
  Gauge,
} from "lucide";
import { menuKey, menuOffset } from "./menu.ts";
import style from "./parts.css";

const types = {
  Goal: Target,
  Roadmap: MapIcon,
  Plan: ClipboardList,
  Milestone: Flag,
  Todo: ListChecks,
  Hypothesis: Lightbulb,
  Decision: Split,
  Observation: Eye,
  Finding: SearchCheck,
  Literature: BookOpen,
  Note: StickyNote,
  Report: FileText,
  Manuscript: ScrollText,
  Run: Play,
};
const icons = {
  ...types,
  repeat: Repeat,
  loader: LoaderCircle,
  "check-circle": CircleCheck,
  human: UserRoundClock,
  failure: CircleX,
  back: ArrowLeft,
  compute: Cpu,
  taskforge: ListChecks,
  footage: ChartNetwork,
  plus: Plus,
  minus: Minus,
  search: Search,
  "panel-left": PanelLeft,
  "panel-right": PanelRight,
  maximize: Maximize2,
  minimize: Minimize2,
  close: X,
  refresh: RefreshCw,
  "chevron-down": ChevronDown,
  "chevron-right": ChevronRight,
  "arrow-up": ArrowUp,
  check: Check,
  more: Ellipsis,
  settings: SlidersHorizontal,
  research: FlaskConical,
  spur: Workflow,
  hone: Gauge,
  rein: Bot,
  "pull-request": GitPullRequest,
  branch: GitBranch,
  fit: Scan,
  pause: Pause,
  stop: Square,
  play: Play,
  external: ExternalLink,
  attach: Paperclip,
  "text-quote": TextQuote,
  copy: Copy,
  document: FileText,
  terminal: Terminal,
  chat: MessageSquare,
  folder: Folder,
  "new-session": SquarePen,
  plugins: LayoutGrid,
  clock: Clock,
  shield: Shield,
  filter: Funnel,
};

export function Icon({ name, size = 16, stroke = 1.75 }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth={stroke}
      aria-hidden="true"
    >
      {icons[name].map(([tag, props], key) => React.createElement(tag, { ...props, key }))}
    </svg>
  );
}
export function IconButton({ icon, label, disabled, onClick, ...props }) {
  return (
    <button
      type="button"
      className="tv-icon"
      title={label}
      aria-label={label}
      aria-disabled={disabled}
      onClick={disabled ? undefined : onClick}
      {...props}
    >
      <Icon name={icon} />
    </button>
  );
}

export function TypeIcon({ type }) {
  return types[type] ? (
    <span className="tv-type">
      <Icon name={type} size={14} />
    </span>
  ) : null;
}
export function paint(progress) {
  const tone = progress?.tone;
  if (!tone) return {};
  return {
    "--fill": "var(--tack-" + tone + "-fill)",
    "--outline": "var(--tack-" + tone + "-border)",
    "--ink": "var(--tack-" + tone + "-text)",
    "--fraction": (progress.fraction ?? 0) * 100 + "%",
  };
}
export function State({ value }) {
  if (!value?.label) return null;
  return (
    <span className="tv-state">
      {value.icon && <Icon name={value.icon} size={13} stroke={2.25} />}
      {value.repeats > 1 && (
        <>
          <Icon name="repeat" size={11} stroke={2.25} />×{value.repeats}
        </>
      )}
      <span className="tv-clip">{value.label}</span>
    </span>
  );
}
function Swatch({ tone }) {
  return <i className="tv-swatch" data-progress={tone} style={paint({ tone, fraction: tone === "partial" ? 0.5 : 1 })} />;
}
export function Legend() {
  return (
    <div className="tv-legend">
      {[
        [null, "Not started"],
        ["partial", "In progress"],
        ["done", "Done"],
        ["you", "Needs you"],
        ["failed", "Failed"],
      ].map(([tone, label]) => (
        <span key={label}>
          <Swatch tone={tone} />
          {label}
        </span>
      ))}
    </div>
  );
}
export function tone(status = "") {
  const key = String(status).toLowerCase().replace(/[-_]/g, " ");
  if (["running", "in progress", "finalizing", "reviewing", "working"].includes(key)) return "accent";
  if (["done", "completed", "succeeded", "merged", "met", "ready", "watching"].includes(key)) return "success";
  if (
    [
      "failed",
      "error",
      "lost",
      "polling failed",
      "stalled",
      "blocked",
      "interrupted",
      "cancelled with error",
      "below target",
    ].includes(key)
  )
    return "danger";
  if (key.startsWith("waiting") || ["paused", "needs user", "open", "draft"].includes(key)) return "warning";
  return "neutral";
}
export function Pill({ status, color = tone(status), dot = true, children }) {
  const glyph =
    color === "success" ? "check" : color === "danger" ? "close" : color === "warning" ? "clock" : null;
  return (
    <span className="tv-pill tv-label" data-tone={color}>
      {dot && (glyph ? <Icon name={glyph} size={11} stroke={2.4} /> : <i />)}
      <span className="tv-clip">{children ?? status}</span>
    </span>
  );
}
export function Step({ status }) {
  const color = tone(status);
  return (
    <span role="img" aria-label={status} className="tv-step" data-tone={color} data-status={status}>
      {color === "success" ? (
        <Icon name="check" />
      ) : color === "danger" ? (
        <Icon name="close" />
      ) : color === "warning" ? (
        <Icon name="clock" />
      ) : (
        color === "accent" && <i />
      )}
    </span>
  );
}
export function Trail({ steps, names, onPick }) {
  const last = steps.findLastIndex((s) => tone(s) === "success");
  return (
    <span className="tv-trail">
      {steps.map((s, i) => (
        <React.Fragment key={i}>
          {i > 0 && <span data-done={i <= last} />}
          <button aria-label={names[i]} title={names[i]} onClick={() => onPick(i)}>
            <Step status={s} />
          </button>
        </React.Fragment>
      ))}
    </span>
  );
}
export function Pane({ full, close, children }) {
  return (
    <div
      className="tv"
      data-full={full}
      onKeyDown={(e) => {
        if (close && e.key === "Escape" && !e.defaultPrevented && !e.target.closest(".tack-chat")) {
          e.stopPropagation();
          close();
        }
      }}
    >
      <style>{style}</style>
      {children}
    </div>
  );
}
export function ContextBar({ name, picker, status, meta, children, back }) {
  return (
    <header className="tv-head">
      {back && <IconButton icon="back" label="Back to conversation" onClick={back} />}
      {picker ??
        (name && (
          <span className="tv-row tv-strong">
            <span className="tv-clip">{name}</span>
            <Icon name="chevron-down" />
          </span>
        ))}
      {status}
      <span className="tv-clip tv-meta">{meta}</span>
      <span className="tv-grow" />
      {children}
    </header>
  );
}
export function Band({ children, tallies = [], progress }) {
  return (
    <div className="tv-band tv-row" data-progress={progress?.tone} style={paint(progress)}>
      {children}
      <span className="tv-grow" />
      {tallies.map(({ status, count, label }) => (
        <span className="tv-row tv-meta" key={status} data-tally={status}>
          <Swatch tone={status} />
          <b>{count}</b>
          {label ?? status}
        </span>
      ))}
    </div>
  );
}
export function Inspector({ label, status, actions, title, mono, meta, close, children }) {
  const panel = React.useRef(null);
  React.useLayoutEffect(() => panel.current.focus({ preventScroll: true }), []);
  return (
    <aside ref={panel} tabIndex={-1} className="tv-inspector" aria-label={title}>
      <header className="tv-head">
        <TypeIcon type={label} />
        <span className="tv-label">{label}</span>
        {status && <Pill status={status} />}
        <span className="tv-grow" />
        {actions}
        <IconButton icon="close" label="Close inspector" onClick={close} />
      </header>
      <div className="tv-scroll">
        <div className="tv-section">
          <div className={mono ? "tv-mono tv-strong" : "tv-title"}>{title}</div>
          <div className="tv-meta">{meta}</div>
        </div>
        {children}
      </div>
    </aside>
  );
}
export function Section({ label, children }) {
  return (
    <section className="tv-section">
      {label && <div className="tv-label">{label}</div>}
      {children}
    </section>
  );
}
/** How a molab knowledge relation reads on screen; a plain reference shows nothing. */
const RELATION_LABELS = {
  derived_from: "Derived from",
  supports: "Supports",
  contradicts: "Contradicts",
  cites: "Cites",
  references: "",
};
export const relationLabel = (role) => RELATION_LABELS[role] ?? "";
export function LinkRow({ icon = "document", name, label, onClick }) {
  return (
    <button className="tv-line" onClick={onClick}>
      {types[icon] ? <TypeIcon type={icon} /> : <Icon name={icon} />}
      <span className="tv-clip tv-mono">{name}</span>
      {label && <span className="tv-meta tv-clip">{label}</span>}
      <span className="tv-grow" />
      <Icon name="chevron-right" />
    </button>
  );
}
export function Log({ children, live }) {
  const ref = React.useRef(null);
  React.useLayoutEffect(() => {
    ref.current.scrollTop = ref.current.scrollHeight;
  }, [children]);
  return (
    <pre ref={ref} className="tv-log tv-mono" aria-live={live ? "polite" : undefined}>
      {children}
    </pre>
  );
}
export function Table({ columns, rows }) {
  const row = (cells, Tag) => cells.map((cell, i) => <Tag key={i}>{cell}</Tag>);
  return (
    <table>
      <thead>
        <tr>{row(columns, "th")}</tr>
      </thead>
      <tbody>
        {rows.map((r, i) => (
          <tr key={i}>{row(r, "td")}</tr>
        ))}
      </tbody>
    </table>
  );
}
export function Tabs({ tabs, value, onChange, label = "View" }) {
  function onKeyDown(e, index) {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft" && e.key !== "Home" && e.key !== "End") return;
    e.preventDefault();
    const next =
      e.key === "ArrowRight"
        ? (index + 1) % tabs.length
        : e.key === "ArrowLeft"
          ? (index - 1 + tabs.length) % tabs.length
          : e.key === "Home"
            ? 0
            : tabs.length - 1;
    onChange(tabs[next]);
    e.currentTarget.parentElement.children[next]?.focus();
  }
  return (
    <div className="tv-tabs" role="tablist" aria-label={label}>
      {tabs.map((tab, index) => (
        <button
          key={tab}
          type="button"
          role="tab"
          aria-selected={tab === value}
          tabIndex={tab === value ? 0 : -1}
          onKeyDown={(e) => onKeyDown(e, index)}
          onClick={() => onChange(tab)}
        >
          {tab}
        </button>
      ))}
    </div>
  );
}
export function EmptyState({ children }) {
  return <div className="tv-empty">{children}</div>;
}
export function ErrorBar({ message, details }) {
  const [open, set] = React.useState(false);
  return (
    <div role="alert" className="tv-error" data-tone="danger">
      <div className="tv-row">
        <i className="tv-dot" />
        <span className="tv-grow tv-clip">{message.split("\n", 1)[0]}</span>
        <button aria-expanded={open} onClick={() => set(!open)}>
          Details
        </button>
      </div>
      {open && <div>{details ?? message}</div>}
    </div>
  );
}
export function Picker({ label, items, value, select, mono }) {
  return (
    <label className="tv-picker tv-row">
      <select
        aria-label={label}
        value={value}
        className={mono ? "tv-mono tv-strong" : "tv-strong"}
        onChange={(e) => select(e.target.value)}
      >
        {items.map(({ id, label }) => (
          <option key={id} value={id}>
            {label ?? id}
          </option>
        ))}
      </select>
      <Icon name="chevron-down" />
    </label>
  );
}
export function Steps({ steps }) {
  return (
    <Section label="Steps">
      {steps.map(({ status, title, elapsed }) => (
        <div key={title} className="tv-line" data-current={status === "running"}>
          <Step status={status} />
          <span className="tv-strong tv-step-name">{title}</span>
          <span className="tv-meta tv-clip" title={elapsed}>
            {elapsed}
          </span>
        </div>
      ))}
    </Section>
  );
}
export function ContextMenu({ anchor, items, close }) {
  const menu = React.useRef(null);
  React.useLayoutEffect(() => {
    const el = menu.current;
    el.showPopover();
    el.style.left = menuOffset(anchor.x, el.offsetWidth, window.innerWidth) + "px";
    el.style.top = menuOffset(anchor.y, el.offsetHeight, window.innerHeight) + "px";
    el.firstElementChild.focus({ preventScroll: true });
    const outside = (event) => {
      if (!event.composedPath().includes(el)) close();
    };
    const listeners = ["pointerdown", "focusin", "wheel", "scroll", "resize"];
    for (const type of listeners) window.addEventListener(type, outside, true);
    return () => {
      for (const type of listeners) window.removeEventListener(type, outside, true);
    };
  }, [anchor, close]);

  function navigate(event) {
    const buttons = menu.current.children;
    const next = menuKey(event.key, Array.from(buttons).indexOf(event.target), items.length);
    if (next === undefined) return; // Native buttons activate on Enter and Space.
    if (event.key !== "Tab") event.preventDefault();
    event.stopPropagation();
    if (next === "close") {
      close();
      anchor.trigger.focus({ preventScroll: true });
    } else buttons[next].focus();
  }
  return (
    <div ref={menu} className="tv-context" popover="manual" role="menu" aria-label={anchor.label} onKeyDown={navigate}>
      {items.map(({ label, icon, action, role, detail }) => (
        <button
          key={label}
          type="button"
          role="menuitem"
          data-role={role}
          tabIndex={-1}
          onClick={() => {
            close();
            action();
          }}
        >
          {icon && <Icon name={icon} />}
          {detail ? (
            <span>
              <b>{label}</b>
              {detail}
            </span>
          ) : (
            label
          )}
        </button>
      ))}
    </div>
  );
}

export function insertInChat(inputActions, text) {
  return inputActions.insertText(text, inputActions.captureInsertion());
}

export function Reference({ onClick }) {
  return <IconButton icon="chat" label="Reference in chat" onClick={onClick} />;
}

export function Field(props) {
  return <input className="tv-field" type="text" {...props} />;
}
export function TextArea(props) {
  return <textarea className="tv-field" {...props} />;
}
export function Select(props) {
  return (
    <span className="tv-select">
      <select className="tv-field" {...props} />
      <Icon name="chevron-down" />
    </span>
  );
}
