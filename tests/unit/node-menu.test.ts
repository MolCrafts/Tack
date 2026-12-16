import { expect, it } from "@rstest/core";
import { quote, reference } from "../../packages/research/client/reference.ts";
import { menuKey, menuOffset } from "../../scripts/plugin-viewers/menu.ts";

it("quotes a document by name and relative path with a trailing newline", () => {
  const doc = { kind: "doc", name: "h-locality", id: "knowledges/h-locality.md" } as const;
  expect(reference(doc)).toBe("knowledges/h-locality.md");
  expect(quote(doc)).toBe("> [h-locality](knowledges/h-locality.md)\n");
});

it("quotes a run by display name and experiment-scoped molab reference", () => {
  const run = { kind: "run", name: "Transport run", latest: { experiment: "peo", run: "r1" } } as const;
  expect(reference(run)).toBe("molab:experiment/peo/run/r1");
  expect(quote(run)).toBe("> [Transport run](molab:experiment/peo/run/r1)\n");
});

it("moves and wraps menu focus, leaving Enter to the focused button", () => {
  expect(menuKey("ArrowDown", 0, 3)).toBe(1);
  expect(menuKey("ArrowDown", 2, 3)).toBe(0);
  expect(menuKey("ArrowUp", 0, 3)).toBe(2);
  expect(menuKey("ArrowUp", 2, 3)).toBe(1);
  expect(menuKey("Enter", 0, 3)).toBeUndefined();
});

it("closes on Escape or Tab from any item", () => {
  expect(menuKey("Escape", 2, 3)).toBe("close");
  expect(menuKey("Tab", 1, 3)).toBe("close");
});

it("flips at the right and bottom edges and clamps when neither side fits", () => {
  expect(menuOffset(100, 202, 1440)).toBe(100);
  expect(menuOffset(1439, 202, 1440)).toBe(1237);
  expect(menuOffset(899, 106, 900)).toBe(793);
  expect(menuOffset(165, 202, 300)).toBe(0);
  expect(menuOffset(45, 106, 90)).toBe(0);
  expect(menuOffset(950, 106, 900)).toBe(794);
});
