// Shared request lifetime, polling and mutation state. Bundled by build.mjs.
export async function read(url, signal, body) {
  const response = await fetch(url, {
    signal,
    credentials: "same-origin",
    cache: "no-store",
    ...(body && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    const result = await response.json().catch(() => ({}));
    throw Object.assign(new Error(result.error || response.statusText), { status: response.status });
  }
  return response.json();
}
export function useJson(url, revision, interval = 0) {
  const [state, set] = React.useState({});
  const [tick, refresh] = React.useReducer((n) => n + 1, 0);
  React.useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    let timer;
    let wait = interval;
    async function load() {
      wait = interval;
      try {
        const data = await read(url, controller.signal);
        if (!controller.signal.aborted) set({ url, data });
      } catch (error) {
        // Nothing is served here: a part that is switched off, or a host still starting.
        if (error.status === 404) wait = Math.max(interval, 60_000);
        if (!controller.signal.aborted) set({ url, error: error.message, status: error.status });
      } finally {
        if (interval && !controller.signal.aborted) timer = setTimeout(poll, wait);
      }
    }
    function poll() {
      if (document.hidden) timer = setTimeout(poll, interval);
      else void load();
    }
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [url, revision, tick, interval]);
  return { ...(url && url === state.url ? state : {}), refresh };
}
export function useAction(url, refresh) {
  const [busy, setBusy] = React.useState(false),
    [error, fail] = React.useState("");
  async function act(body, done) {
    setBusy(true);
    fail("");
    try {
      const data = await read(url, undefined, body);
      done?.(data);
      refresh();
    } catch (e) {
      fail(e.message);
    } finally {
      setBusy(false);
    }
  }
  return { act, busy, error, fail };
}
