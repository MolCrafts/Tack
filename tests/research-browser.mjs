// After npm run build, run node tests/research-browser.mjs [screenshot directory].
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { chromium } from "playwright";
import { startFakeMolab } from "./fake-molab.ts";
import { seedDocuments, seedRun } from "./research-fixture.mjs";

const output = process.argv[2];
if (output) mkdirSync(output, { recursive: true });
const home = mkdtempSync(join(tmpdir(), "research-"));
mkdirSync(join(home, "work"));
const fake = await startFakeMolab(home);
const browser = await chromium.launch();
const server = spawn(
  process.execPath,
  ["packages/tack/lib/bin.js", "web", "--profile", "research", "--port", "0", "--no-open"],
  {
    env: { ...process.env, HOME: join(home, "work"), TACK_HOME: join(home, "host"), MOLAB_URL: fake.url },
    stdio: ["ignore", "pipe", "inherit"],
  },
);
try {
  const url = await new Promise((resolve, reject) => {
    server.once("exit", (code) => reject(new Error("Web host exited " + code)));
    server.stdout.on("data", (data) => {
      const match = String(data).match(/https?:\/\/\S+/);
      if (match) resolve(match[0]);
    });
  });
  const errors = [];
  const context = await browser.newContext({ reducedMotion: "reduce" });
  for (const [colorScheme, width, height] of [
    ["light", 1440, 900],
    ["dark", 2560, 1291],
  ]) {
    seedDocuments(fake);
    const page = await context.newPage();
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme });
    page.setDefaultTimeout(10000);
    page.on("pageerror", (e) => {
      errors.push(e.message);
      console.error(e);
    });
    const button = (name) => page.getByRole("button", { name, exact: true });
    const node = (name) => page.locator(".tv-node").and(button(name));
    const capture = async (name) => {
      if (output) await page.screenshot({ path: join(output, name + "-" + colorScheme + ".png") });
    };
    await page.goto(colorScheme === "light" ? url : new URL(url).origin);
    if (colorScheme === "light") {
      await button("Continue").click();
      await page.getByText("Choose workspace", { exact: true }).or(page.locator(".tv")).first().waitFor();
      if (await page.getByText("Choose workspace", { exact: true }).isVisible()) {
        await button("Choose workspace").click();
        await button("Open").click();
      }
    }
    await node("goal").waitFor();
    if (await button("Back beside the chat").isVisible()) await button("Back beside the chat").click();
    await page.getByText(/Unable to create default workspace/).waitFor({ state: "hidden" });
    const pane = page.locator(".tv");
    await pane.getByText("Polymer", { exact: true }).waitFor();
    async function geometry(label, expectedWidth) {
      const issues = await pane.evaluate(
        (root, { expectedWidth, colorScheme }) => {
          const failures = [];
          const inspect = (condition, message) => {
            if (!condition) failures.push(message);
          };
          const nodes = [...root.querySelectorAll(".tv-node")];
          if (expectedWidth) inspect(root.clientWidth === expectedWidth, "pane width " + root.clientWidth);
          inspect(root.scrollWidth <= root.clientWidth, "horizontal overflow");
          const paper = getComputedStyle(root).getPropertyValue("--tack-paper").trim();
          const canvas = getComputedStyle(root).getPropertyValue("--tack-canvas").trim();
          const rgb = (hex) =>
            "rgb(" +
            hex
              .slice(1)
              .match(/../g)
              .map((v) => parseInt(v, 16))
              .join(", ") +
            ")";
          inspect(getComputedStyle(root).backgroundColor === rgb(canvas), "canvas token");
          inspect(parseInt(paper.slice(1, 3), 16) < 128 === (colorScheme === "dark"), "theme");
          for (const [i, n] of nodes.entries()) {
            const box = n.getBoundingClientRect();
            inspect(getComputedStyle(n).backgroundColor === rgb(paper), "paper token");
            for (const other of nodes.slice(i + 1)) {
              const b = other.getBoundingClientRect();
              inspect(
                box.right <= b.left || box.left >= b.right || box.bottom <= b.top || box.top >= b.bottom,
                "overlap " + n.title + " / " + other.title,
              );
            }
            if (n.dataset.level === "overview") {
              const title = n.querySelector(".tv-strong");
              inspect(
                (parseFloat(getComputedStyle(title).fontSize) * box.width) / n.offsetWidth >= 12,
                "chip size " + n.title,
              );
            }
          }
          for (const el of root.querySelectorAll(
            ".tv-node,.tv-line,.tv-head,.tv-clip,.tv-meta,.tv-label,.tv-strong,.tv-icon,.tv-tabs button",
          )) {
            const css = getComputedStyle(el);
            inspect(el.scrollHeight <= el.clientHeight + 1, "vertical clipping " + el.className + " " + el.textContent);
            if (el.scrollWidth > el.clientWidth + 1)
              inspect(css.textOverflow === "ellipsis", "missing ellipsis " + el.className + " " + el.textContent);
            if (!el.matches(":focus-visible")) inspect(css.outlineStyle === "none", "focus outline " + el.className);
          }
          const boxes = nodes.map((n) => n.getBoundingClientRect());
          for (const path of root.querySelectorAll(".tv-world path")) {
            const matrix = path.getScreenCTM(),
              length = path.getTotalLength();
            for (let s = 0.5; s < length; s += 0.5) {
              const { x, y } = path.getPointAtLength(s).matrixTransform(matrix);
              if (boxes.some((b) => x > b.left + 0.1 && x < b.right - 0.1 && y > b.top + 0.1 && y < b.bottom - 0.1)) {
                failures.push("edge crosses node " + path.getAttribute("d"));
                break;
              }
            }
          }
          for (const label of root.querySelectorAll(".tv-world text")) {
            const b = label.getBoundingClientRect();
            inspect(
              boxes.every((a) => a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom),
              "overlapping " + label.textContent,
            );
            boxes.push(b);
          }
          if (colorScheme === "dark") {
            for (const sheet of root.querySelectorAll("style")) {
              inspect(!/#([a-f0-9]{3,8})\b|\b(?:rgb|hsl)a?\(/i.test(sheet.textContent), "literal color");
            }
          }
          return failures;
        },
        { expectedWidth, colorScheme },
      );
      assert.deepEqual(issues, [], label + " " + JSON.stringify(issues));
      console.log("PASS", colorScheme, label);
    }
    const zoom = () => page.locator(".tv-zoom output").evaluate((el) => parseInt(el.textContent));
    const overview = async () => {
      await button("Zoom to fit").click();
      while ((await zoom()) >= 60) await button("Zoom out").click();
    };
    await button("Zoom to fit").click();
    while ((await zoom()) < 60) await button("Zoom in").click();
    assert.ok((await pane.locator(".tv-world path").count()) >= 9);
    await geometry("multi-rank edges");
    await overview();
    await page.mouse.move(0, 0);
    assert.equal(await pane.locator(".tv-world path").count(), 0);
    await node("segment-kmc-plan").hover();
    assert.ok((await pane.locator(".tv-world path").count()) > 0);
    await geometry("overview");
    await capture("03-overview");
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
    const oldZoom = await zoom();
    await page.mouse.wheel(0, 100);
    await page.waitForFunction((old) => parseInt(document.querySelector(".tv-zoom output").textContent) < old, oldZoom);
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
    await geometry("document");
    await capture("04-document");
    const composer = page.locator('[contenteditable="true"]').first();
    await composer.fill("Look at ");
    await button("Reference in chat").click();
    assert.match(await composer.innerText(), /Look at[\s\S]*knowledges\/d-transport-conventions.md/);
    await composer.press("ControlOrMeta+a");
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
    assert.doesNotMatch(await pane.locator(".tv-preview").innerText(), /[#*`\[]/);
    await geometry("card");
    await page.mouse.move(0, 0);
    await capture("06-card");
    await button("Filter").click();
    seedRun(fake);
    await button("Refresh").click();
    await node("transport=onsager").waitFor();
    await button("Zoom to fit").click();
    await node("transport=onsager").click();
    await button("Full screen").click();
    await page.locator(".tv-log").getByText(/80000/).waitFor();
    await page.mouse.move(0, 0);
    await geometry("fullscreen run");
    await capture("05-run");
    const running = [...fake.executions.values()].flat().find((a) => a.status === "running");
    running.log += "14:28:00    block 7 of 10\n";
    await button("Refresh").click();
    await pane
      .locator(".tv-log")
      .getByText(/block 7/)
      .waitFor();
    assert.equal((await pane.locator(".tv-log").innerText()).match(/80000/g).length, 1);
    await pane.getByLabel("Attempt").selectOption("e01");
    await pane.locator(".tv-inspector .tv-pill").getByText("failed", { exact: true }).waitFor();
    await pane.getByLabel("Attempt").selectOption("e02");
    for (const tab of ["stdout", "stderr", "assets"]) {
      await button(tab).click();
      await (
        tab === "assets" ? page.getByText("No assets recorded.") : pane.locator(".tv-log").getByText(/80000/)
      ).waitFor();
    }
    await page.keyboard.press("Escape");
    assert.equal(await pane.locator(".tv-map").count(), 0);
    for (const w of [1200, 640]) {
      // The public fullscreen sidebar has a one-pixel divider.
      await page.setViewportSize({ width: w + 1, height: 900 });
      await page.waitForFunction((w) => document.querySelector(".tv")?.clientWidth === w, w);
      await geometry("fit " + w, w);
      await node("transport=onsager").click();
      await geometry("inspector " + w, w);
      await page.keyboard.press("Escape");
    }
    await button("Zoom in").click();
    const moved = await zoom();
    await page.setViewportSize({ width, height });
    await page.waitForFunction((w) => document.querySelector(".tv")?.clientWidth === w, width - 1);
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
    await page.close();
  }
  assert.deepEqual(errors, []);
} finally {
  server.kill();
  if (server.exitCode === null && !server.signalCode) await once(server, "exit");
  await browser.close();
  await fake.close();
  rmSync(home, { recursive: true, force: true });
}
