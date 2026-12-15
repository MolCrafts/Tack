// Shared viewer controls. Bundled by node scripts/plugin-viewers/build.mjs from each package.
import {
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
} from "lucide";
import style from "./parts.css";

const icons = {
  back: ArrowLeft,
  compute: Cpu,
  taskforge: ListChecks,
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
  autodev: Workflow,
  superagent: Bot,
  "pull-request": GitPullRequest,
  branch: GitBranch,
  fit: Scan,
  pause: Pause,
  stop: Square,
  play: Play,
  external: ExternalLink,
  attach: Paperclip,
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

export function Icon({ name }) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.75"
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

const families = {
  accent: ["Goal", "Roadmap", "Plan", "Milestone", "Todo"],
  violet: ["Hypothesis", "Decision"],
  success: ["Observation", "Finding", "Literature"],
  neutral: ["Note", "Report", "Manuscript"],
};
export const family = (cls) => Object.keys(families).find((t) => families[t].includes(cls)) ?? "neutral";
export function tone(status = "") {
  const key = String(status).toLowerCase().replace(/[-_]/g, " ");
  if (["running", "in progress", "finalizing", "reviewing", "working"].includes(key)) return "accent";
  if (["done", "completed", "succeeded", "landed", "met", "ready", "watching"].includes(key)) return "success";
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
  return (
    <span className="tv-pill tv-label" data-tone={color}>
      {dot && <i />}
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
          {onPick ? (
            <button aria-label={names[i]} title={names[i]} onClick={() => onPick(i)}>
              <Step status={s} />
            </button>
          ) : (
            <span className="tv-mark">
              <Step status={s} />
              {names && <span className="tv-meta">{names[i]}</span>}
            </span>
          )}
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
export function Band({ children, tallies = [] }) {
  return (
    <div className="tv-band tv-row">
      {children}
      <span className="tv-grow" />
      {tallies.map(({ status, count, label }) => (
        <span className="tv-row tv-meta" key={status} data-tone={tone(status)}>
          <i className="tv-dot" />
          <span className="tv-strong">{count}</span>
          {label ?? status}
        </span>
      ))}
    </div>
  );
}
export function Inspector({ label, color = "neutral", status, actions, title, mono, meta, close, children }) {
  const panel = React.useRef(null);
  React.useLayoutEffect(() => panel.current.focus({ preventScroll: true }), []);
  return (
    <aside ref={panel} tabIndex={-1} className="tv-inspector" aria-label={title}>
      <header className="tv-head">
        <span className="tv-label" data-tone={color}>
          {label}
        </span>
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
export function LinkRow({ icon = "document", name, role, onClick }) {
  return (
    <button className="tv-line" onClick={onClick}>
      <Icon name={icon} />
      <span className="tv-clip tv-mono">{name}</span>
      {role && <span className="tv-meta tv-clip">@{role}</span>}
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
export function Tabs({ tabs, value, onChange }) {
  return (
    <div className="tv-tabs">
      {tabs.map((tab) => (
        <button key={tab} aria-pressed={tab === value} onClick={() => onChange(tab)}>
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
export function Reference({ inputActions, text }) {
  return (
    inputActions && (
      <IconButton
        icon="chat"
        label="Reference in chat"
        onClick={() => inputActions.insertText(text + " ", inputActions.captureInsertion())}
      />
    )
  );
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
