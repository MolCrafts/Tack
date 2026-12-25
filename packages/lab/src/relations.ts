/** The trailing Markdown list in molab's knowledge document format. */
const roles = ["derived_from", "cites", "supports", "contradicts", "references"] as const;
export type Relation = { role: typeof roles[number]; label: string; target: string };

function labelRole(raw: string) {
  return roles.find((token) => raw === "@" + token || raw.startsWith("@" + token + " "));
}

export function splitRelations(body: string) {
  const links: Relation[] = [];
  let end = body.trimEnd().length;
  let start = body.length;
  while (end > 0) {
    const line = body.lastIndexOf("\n", end - 1) + 1;
    const match = /^- \[([^\]\r\n]*)\]\(([^)\r\n]+)\)$/.exec(body.slice(line, end));
    if (!match) break;
    const raw = match[1]!;
    const role = labelRole(raw);
    links.push({ role: role ?? "references", label: role ? raw.slice(role.length + 2) : raw, target: match[2]! });
    start = line;
    end = line - 1;
    if (body[end - 1] === "\r") end--;
    while (body[end - 1] === " " || body[end - 1] === "\t") end--;
  }
  return { narrative: body.slice(0, start), links: links.reverse() };
}

export function withRelations(body: string, links: Relation[]) {
  const parts = splitRelations(body);
  const prose = parts.narrative
    .replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1[ \t]*\r?$/gm, "")
    .replace(/(?<!`)(`+)(?!`)[\s\S]+?(?<!`)\1(?!`)/g, "");
  for (const match of prose.matchAll(/\[([^\]]*)\]\([^)]+\)/g)) {
    if (labelRole(match[1]!)) throw new Error("Role sigil outside the trailing relations block");
  }
  if (!links.length) return body;
  const lines = links.map(({ role, label, target }) => {
    if (!roles.includes(role) || /[[\]\r\n]/.test(label) || labelRole(label) || !target || /[()\r\n]/.test(target)) {
      throw new Error("Invalid knowledge relation");
    }
    const text = role === "references" ? label : ("@" + role + " " + label).trimEnd();
    return "- [" + text + "](" + target + ")";
  });
  const separator = !body.trimEnd() ? "" : parts.links.length ? "\n" : "\n\n";
  return body.trimEnd() + separator + lines.join("\n") + "\n";
}
