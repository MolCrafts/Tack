// Produce plain-text canvas excerpts from Markdown. Bundled by build.mjs.
import { marked } from "marked";
export function plainText(body) {
  const text = (tokens) =>
    tokens
      .map((t) => {
        if (t.type === "list") return text(t.items);
        if (t.type === "table")
          return [t.header, ...t.rows]
            .flat()
            .map((c) => text(c.tokens))
            .join(" ");
        if (t.type === "html") return "";
        return (
          (t.tokens ? text(t.tokens) : (t.text ?? "")) +
          (t.type === "heading" || t.type === "paragraph" || t.type === "list_item" || t.type === "br" ? " " : "")
        );
      })
      .join("");
  return text(marked.lexer(body)).replace(/\s+/g, " ").trim();
}
