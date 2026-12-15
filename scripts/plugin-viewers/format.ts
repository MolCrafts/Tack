// Shared URL and time formatting. Bundled by build.mjs.
export const query = (url: string, params?: Record<string, string>) =>
  params ? url + "?" + new URLSearchParams(params) : url;
export function duration(from: string | number, to: string | number = Date.now()) {
  const time = (t: string | number) => (typeof t === "number" ? t : Date.parse(t));
  const s = Math.max(0, Math.round((time(to) - time(from)) / 1000));
  return s < 60
    ? s + "s"
    : s < 3600
      ? Math.floor(s / 60) + "m " + (s % 60) + "s"
      : s < 86400
        ? Math.floor(s / 3600) + "h " + Math.floor((s % 3600) / 60) + "m"
        : Math.floor(s / 86400) + "d";
}
