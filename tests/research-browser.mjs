// After npm run build, run npm run test:browser. Set TACK_SCREENSHOTS to save PNGs.
import assert from "node:assert/strict";
import { browserTests } from "./browser-host.mjs";
import { seedDocuments, seedRun } from "./research-fixture.mjs";
async function research({ page, pane, button, node, capture, geometry, fake, width, height }) {
  // During workspace creation the agent preset picker is also named Research.
  await page.locator(".tack-presets").getByRole("button", { name: "Research", exact: true }).click();
  await node("goal").waitFor();
  if (await button("Back beside the chat").isVisible()) await button("Back beside the chat").click();
  await pane.getByText("Polymer", { exact: true }).waitFor();
  const zoom = () => page.locator(".tv-zoom output").evaluate((el) => parseInt(el.textContent));
  const overview = async () => {
    await button("Zoom to fit").click();
    while ((await zoom()) >= 60) await button("Zoom out").click();
  };
  await button("Zoom to fit").click();
  while ((await zoom()) < 60) await button("Zoom in").click();
  assert.ok((await pane.locator(".tv-world > svg path").count()) >= 9);
  assert.ok(await pane.locator(".tv-world text").count());
  await geometry("multi-rank edges");
  await capture("research-multi-rank");
  await overview();
  await page.mouse.move(0, 0);
  // At rest every link is a faint line; hovering lights the node's whole lineage.
  const paths = await pane.locator(".tv-world > svg path").count();
  assert.ok(paths >= 9);
  assert.equal(await pane.locator('.tv-world > svg path[stroke-width="1.75"]').count(), 0);
  await capture("03-overview");
  const composer = page.locator('[contenteditable="true"]').first();
  const locality = node("h-locality");
  const menu = pane.getByRole("menu", { name: "h-locality" });
  const rightClick = () => locality.click({ button: "right", position: { x: 65, y: 18 } });
  await rightClick();
  const items = menu.getByRole("menuitem");
  assert.deepEqual(await items.allTextContents(), ["Quote in chat", "Open", "Copy reference"]);
  const focused = (locator) => locator.evaluate((el) => el === document.activeElement);
  assert.ok(await focused(items.first()));
  await page.keyboard.press("ArrowUp");
  assert.ok(await focused(items.last()));
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "detached" });
  assert.ok(await focused(locality));
  await rightClick();
  await page.mouse.click(1, 1);
  await menu.waitFor({ state: "detached" });
  await rightClick();
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await items.last().click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "knowledges/h-locality.md");
  await rightClick();
  await capture("context-menu");
  await items.first().click();
  await menu.waitFor({ state: "detached" });
  await capture("context-quote");
  const quoted = "> [h-locality](knowledges/h-locality.md)\n";
  assert.ok(await focused(composer));
  await page.keyboard.type("why?");
  // Copy reads the editor's plain text. Chromium innerText adds extra spacing between paragraphs.
  async function copyDraft() {
    await composer.press("ControlOrMeta+a");
    await composer.press("ControlOrMeta+c");
    return page.evaluate(() => navigator.clipboard.readText());
  }
  assert.equal(await copyDraft(), quoted + "why?");
  await composer.press("Backspace");
  await page.keyboard.type("BeforeAfter");
  assert.equal(await composer.innerText(), "BeforeAfter");
  await composer.press("End");
  for (let i = 0; i < 5; i++) await composer.press("ArrowLeft");
  await rightClick();
  await items.first().click();
  assert.ok(await focused(composer));
  assert.equal(await copyDraft(), "Before\n" + quoted + "After");
  await composer.press("Backspace");
  await page.mouse.move(0, 0);

  assert.deepEqual(
    await pane
      .locator(".tv-node[data-progress]")
      .evaluateAll((ns) => [...new Set(ns.map((n) => n.dataset.progress))].sort()),
    ["done", "failed", "partial", "you"],
  );
  assert.ok(
    await pane.evaluate((root) =>
      [...root.querySelectorAll("path[data-from]")].every((e) => {
        const box = (id) => [...root.querySelectorAll(".tv-node")].find((n) => n.dataset.id === id).getBoundingClientRect();
        return box(e.dataset.to).right < box(e.dataset.from).left && (e.getAttribute("d") || "").includes("C");
      }),
    ),
  );
  await node("d-transport-conventions").hover();
  assert.deepEqual(await pane.locator('.tv-node[data-faded="false"]').evaluateAll((ns) => ns.map((n) => n.title).sort()), [
    "d-transport-conventions",
    "goal",
    "m-p1-benchmark",
    "m-p5-transport",
    "roadmap",
    "segment-kmc-plan",
  ]);
  assert.equal(await pane.locator('.tv-world > svg path[stroke-width="1.75"]').count(), 7);
  assert.ok(
    await pane.evaluate((root) =>
      [...root.querySelectorAll("path[data-from]")].every((e) => {
        const lit = (id) =>
          [...root.querySelectorAll(".tv-node")].some((n) => n.dataset.id === id && n.dataset.faded === "false");
        return (lit(e.dataset.from) && lit(e.dataset.to)) === (e.getAttribute("stroke-width") === "1.75");
      }),
    ),
  );
  await capture("decision-hover");
  assert.equal(await pane.locator(".tv-world > svg path").count(), paths);
  assert.ok((await pane.locator('.tv-world > svg path[stroke-width="1.75"]').count()) > 0);
  await geometry("overview");
  await page.mouse.move(0, 0);
  const before = await node("goal").boundingBox();
  const stage = await pane.locator(".tv-stage").boundingBox();
  await page.mouse.move(stage.x + 30, stage.y + 30);
  await page.mouse.down();
  await page.mouse.move(stage.x + 50, stage.y + 50);
  await page.mouse.up();
  await page.waitForFunction((x) => document.querySelector(".tv-node").getBoundingClientRect().x === x, before.x + 20);
  const position = await node("goal").boundingBox();
  await page.mouse.move(position.x + position.width / 2, position.y + position.height / 2);
  await page.mouse.click(position.x + position.width / 2, position.y + position.height / 2, { button: "right" });
  const goalMenu = pane.getByRole("menu", { name: "goal" });
  await goalMenu.waitFor();
  const oldZoom = await zoom();
  await page.mouse.wheel(0, 100);
  await page.waitForFunction((old) => parseInt(document.querySelector(".tv-zoom output").textContent) < old, oldZoom);
  await goalMenu.waitFor({ state: "detached" });
  const anchored = await node("goal").boundingBox();
  assert.ok(Math.abs(anchored.x - position.x) < 2 && Math.abs(anchored.y - position.y) < 2);
  await pane.locator(".tv-map").click();
  await overview();
  await node("goal").focus();
  await page.keyboard.press("Tab");
  assert.ok(await node("roadmap").evaluate((el) => el.matches(":focus-visible")));
  await node("d-transport-conventions").click();
  await page.getByText("Options", { exact: true }).waitFor();
  await page.mouse.move(0, 0);
  assert.doesNotMatch(await pane.locator("aside").innerText(), /@|derived_from|References/);
  await geometry("document");
  await capture("04-document");
  await composer.click();
  await page.keyboard.type("Look at this");
  await composer.press("End");
  await button("Reference in chat").click();
  assert.ok(await focused(composer));
  await page.keyboard.type("why?");
  assert.equal(await copyDraft(), "Look at this\n> [d-transport-conventions](knowledges/d-transport-conventions.md)\nwhy?");
  await composer.press("Backspace");
  await page.getByText("KMC model", { exact: true }).click();
  await pane.locator('aside[aria-label="segment-kmc-plan"]').waitFor();
  await page.keyboard.press("Escape");
  await pane.locator("aside").waitFor({ state: "detached" });
  assert.equal(await node("segment-kmc-plan").evaluate((e) => e === document.activeElement), true);
  await page.keyboard.press("Enter");
  await pane.locator("aside").waitFor();
  await page.keyboard.press("Escape");
  await overview();
  await page.mouse.move(0, 0);
  await capture("06-overview");
  assert.equal(await pane.locator(".tv-world").evaluate((el) => getComputedStyle(el).willChange), "auto");
  await button("Filter").click();
  await pane.locator("select").selectOption("Plan");
  await button("Zoom to fit").click();
  await geometry("node");
  await capture("06-node");
  while ((await zoom()) <= 140) await button("Zoom in").click();
  await pane.locator(".tv-chips").waitFor();
  await pane
    .locator(".tv-preview")
    .filter({ hasText: /Read the study and results/ })
    .waitFor();
  assert.doesNotMatch(await pane.locator(".tv-preview").innerText(), /[#*`[]/);
  await geometry("card");
  await page.mouse.move(0, 0);
  await capture("06-card");
  await pane.locator("select").selectOption("Hypothesis");
  await pane
    .locator(".tv-preview")
    .filter({ hasText: /Ion transport/ })
    .first()
    .waitFor();
  await geometry("zoomed hypotheses");
  await capture("research-cards");
  await button("Filter").click();
  seedRun(fake);
  await button("Refresh").click();
  await node("transport=onsager").waitFor();
  await button("Zoom to fit").click();
  assert.equal(
    Number(await node("transport=onsager").getAttribute("data-rank")),
    Number(await node("h-locality").getAttribute("data-rank")) - 1,
  );
  await node("md-datasets-inventory").click();
  const panel = pane.locator("aside");
  await panel.getByText("Local structure predicts ion motion").waitFor();
  await panel.getByText("Derived from", { exact: true }).waitFor();
  await panel.getByText("Supports", { exact: true }).waitFor();
  assert.doesNotMatch(await panel.innerText(), /@|derived_from|References/);
  await page.mouse.move(0, 0);
  await geometry("finding");
  await capture("finding");
  await page.keyboard.press("Escape");
  await node("transport=onsager").click({ button: "right" });
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  const side = page.locator('iframe[name="molab-side"]');
  const wide = page.locator('iframe[name="molab-tab"]');
  const checkFrame = async (frame, compact) => {
    const body = frame.contentFrame();
    await body.getByRole("tab", { name: compact ? "Figures" : "Params" }).waitFor();
    assert.equal(await body.getByRole("navigation", { name: "Workbench" }).count(), 0);
    const box = await frame.boundingBox();
    assert.ok(compact ? box.width === 392 : box.width > 640);
    assert.match(await frame.getAttribute("src"), /^molab\/embed\/projects\/P1\/experiments\/E\d+\/runs\/R\d+/);
  };
  await checkFrame(side, true);
  await side.contentFrame().getByRole("button", { name: "Close" }).click();
  await side.waitFor({state:"detached"});
  await node("transport=onsager").click();
  assert.equal(await side.count(),0);
  await node("transport=onsager").dblclick();
  await checkFrame(side, true);
  await side.contentFrame().getByRole("button", { name: "Expand" }).click();
  await checkFrame(wide, false);
  assert.match(await wide.getAttribute("src"), /[?]tab=logs&attempt=e01$/);
  await capture("05-run");
  await page.locator(".tack-tab").getByText("Research",{exact:true}).first().click();
  await node("transport=onsager").dblclick();
  await checkFrame(wide, false);
  await page.locator(".tack-tab").getByText("Research",{exact:true}).first().click();
  // Verify Fullscreen TriageRail, MolabRunCard, Chat overlay on Canvas, and Index Workbench
  await pane.locator('.tv-plane[data-chat-overlay="true"] > .tack-chat').waitFor();
  await pane.locator(".mc-plugin-tag", { hasText: "Molab" }).waitFor();
  await capture("research-full-graph");
  await pane.getByRole("tab", { name: "Index", exact: true }).click();
  await pane.locator(".mc-metrics").waitFor();
  await pane.locator(".mc-stream-table").waitFor();
  await geometry("research-index");
  await capture("research-index");
  await pane.getByRole("tab", { name: "Graph", exact: true }).click();
  for (const w of [1200, 640]) {
    // The public fullscreen sidebar has a one-pixel divider.
    await page.setViewportSize({ width: w + 1, height: 900 });
    await page.waitForFunction((w) => document.querySelector(".tv[data-full]")?.clientWidth === w, w);
    await button("Zoom to fit").click();
    await geometry("fit " + w, w);
    await node("transport=onsager").click();
    await geometry("selection " + w, w);
    await page.keyboard.press("Escape");
  }
  await button("Zoom in").click();
  const moved = await zoom();
  await page.setViewportSize({ width, height });
  await page.waitForFunction((w) => document.querySelector(".tv[data-full]")?.clientWidth === w, width - 1);
  assert.equal(await zoom(), moved);
  await button("Back beside the chat").click();
  fake.docs.clear();
  fake.executions.clear();
  await button("Refresh").click();
  await page.getByText("No knowledge documents or runs in this project.").waitFor();
  await geometry("empty");
  await capture("empty");
  await page.route("**/api/tack/research?graph=1", (r) =>
    r.fulfill({ status: 502, json: { error: "Molab workspace is unavailable." } }),
  );
  await button("Refresh").click();
  await pane.getByRole("alert").waitFor();
  assert.equal(await pane.locator(".tv-empty,.tv-head .tv-strong").count(), 0);
  await capture("error");
  await button("Details").click();
  await page.getByText("Molab workspace is unavailable.").waitFor();
}
research.seed = seedDocuments;
await browserTests("research", research);
