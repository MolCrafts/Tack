// The run is a molab document. DSH owns the tab, selection and fullscreen mode.
const kind = "molab-run";
const id = "@tack/research/run";
const scheme = "dsh-resource://molab-run";

export function runPage(node) {
  const { project, experiment, run, experimentName } = node.latest;
  const path = "/projects/" + encodeURIComponent(project) + "/experiments/" + encodeURIComponent(experiment) + "/runs/" + encodeURIComponent(run);
  return { path, title: [node.name, experimentName].filter(Boolean).join(" · ") };
}

export function openRun(actions, page, search = "") {
  actions.openResource(scheme + page.path, { params: { title: page.title, search } });
}

export function RunFrame({ tabId, page, search = "", close, expand }) {
  const ref = React.useRef(null);
  React.useEffect(() => {
    if (!close) return;
    function receive(event) {
      if (event.origin !== location.origin || event.source !== ref.current?.contentWindow) return;
      if (event.data?.type === "molab.close") close();
      if (event.data?.type === "molab.expand") expand(ref.current, event.data.search);
    }
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [close, expand]);
  return <iframe ref={ref} data-run-tab={tabId} title={page.title} name={close ? "molab-side" : "molab-tab"}
    src={"molab/embed" + page.path + search}
    style={{ display: "block", border: 0, width: close ? "min(392px, 100%)" : "100%", flexShrink: 0, height: "100%" }} />;
}

function RunTitle({useTabInfo}) {
  const {tab} = useTabInfo();
  const [title, setTitle] = React.useState(tab.navigation.params?.title);
  React.useEffect(() => {
    function receive(event) {
      if (event.origin !== location.origin || event.data?.type !== "molab.title") return;
      if (event.source?.frameElement?.dataset.runTab === String(tab.id)) setTitle(event.data.title);
    }
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [tab.id]);
  return <span className="tack-tab">{title}</span>;
}

export function registerRuns(ctx) {
  ctx.effect(() => ctx.sidebarRightTabs.register({
    id, kind, patterns: [scheme + "/**"], priority: "extension",
    title: () => "Run",
  }), "research: run tabs");
  for (const [name, component] of [
    ["sidebar.right.pane.tab", ({ useTabInfo }) => {
      const { id: tabId, navigation: {address, params} } = useTabInfo().tab;
      return <RunFrame tabId={tabId} page={{ path: new URL(address).pathname, title: params?.title }} search={params?.search} />;
    }],
    ["sidebar.right.pane.tab.title", RunTitle],
  ]) ctx.slots.inject(name, () => ctx.slots.register({ name, key: id }, component));
}
