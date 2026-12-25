import { readFileSync } from "node:fs";
import { expect, it } from "@rstest/core";
import { splitRelations, withRelations, type Relation } from "../../packages/lab/src/relations.js";

const cases: { name: string; body: string; narrative: string; links: Relation[] }[] =
  JSON.parse(readFileSync(new URL("./relations.json", import.meta.url), "utf8"));

for (const { name, body, narrative, links } of cases) {
  it(name, () => {
    expect(splitRelations(body)).toEqual({ narrative, links });
  });
}

it("extends the final list with a bare reference", () => {
  const body = withRelations("Text\n- [@supports A](a.md)\n\n", [{ role: "references", target: "b.md", label: "B" }]);
  expect(body).toBe("Text\n- [@supports A](a.md)\n- [B](b.md)\n");
});

it("refuses a role in prose but leaves code examples intact", () => {
  const link = "[@supports A](a.md)";
  expect(() => withRelations("See " + link, [])).toThrow(/outside/);
  expect(withRelations("`" + link + "`", [])).toBe("`" + link + "`");
});
