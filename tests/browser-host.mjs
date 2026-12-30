// Shared Playwright host and geometry assertions. Run npm run test:browser.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { chromium } from "playwright";
import { startFakeMolab } from "./fake-molab.ts";
// Everything the tests put in the temporary directory is in one place, gone when they are.
const scratch = mkdtempSync(join(tmpdir(), "browser-tests-"));
process.env.TMPDIR = scratch;
process.on("exit", () => rmSync(scratch, { recursive: true, force: true }));

export async function browserTests(profile, run) {
  const output = process.env.TACK_SCREENSHOTS;
  if (output) mkdirSync(output, { recursive: true });
  for (const [colorScheme, width, height] of [
    ["light", 1440, 900],
    ["dark", 2560, 1291],
  ]) {
    // `node tests/plugin-browser.mjs dark` runs one of them, so that both can run at once.
    if (process.argv[2] !== undefined && process.argv[2] !== colorScheme) continue;
    const home = mkdtempSync(join(tmpdir(), "tack-browser-"));
    let fake, browser, server;
    // Everything started here is stopped below, also when a later start fails.
    try {
      mkdirSync(join(home, "work"));
      fake = await startFakeMolab(home);
      browser = await chromium.launch();
      server = spawn(
        process.execPath,
        [
          "packages/tack/lib/bin.js",
          "web",
          "--profile",
          profile,
          "--patch",
          "tests/browser-home.patch.yml",
          ...(profile === "web" ? ["--patch", "tests/browser.patch.yml"] : []),
          "--port",
          "0",
          "--no-open",
        ],
        {
          env: {
            ...process.env,
            HOME: join(home, "work"),
            TACK_HOME: join(home, "host"),
            TACK_TEST_DOCUMENTS: join(home, "documents"),
            MOLAB_URL: fake.url,
          },
          stdio: ["ignore", "pipe", "inherit"],
        },
      );
      const url = await new Promise((resolve, reject) => {
        server.once("exit", (code) => reject(new Error("Web host exited " + code)));
        server.stdout.on("data", (data) => {
          const match = String(data).match(/https?:\/\/\S+/);
          if (match) resolve(match[0]);
        });
      });
      const errors = [];
      const warnings = [];
      const context = await browser.newContext({ reducedMotion: "reduce" });
      const page = await context.newPage();
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ colorScheme });
      page.setDefaultTimeout(10000);
      page.on("console", (message) => {
        if (message.text().includes("slot entry crashed")) errors.push(message.text());
        if (["warning", "error"].includes(message.type())) warnings.push(message.text());
      });
      page.on("pageerror", (e) => {
        errors.push(e.message);
        console.error(e);
      });
      const button = (name) => page.getByRole("button", { name, exact: true });
      const node = (name) => page.locator(".tv-node").and(button(name));
      const capture = async (name) => {
        if (output) await page.screenshot({ path: join(output, name + "-" + colorScheme + ".png") });
      };
      await run.seed?.(fake);
      await page.goto(url);
      await button("Continue").click();
      // The page opens on a new session in the default workspace, or says why it cannot. The host's first
      // session loads its lock library through a Node report, which can take many seconds on a machine
      // that is slow to describe its processors.
      const opened = page.locator(".tack-new");
      const failed = page.getByText(/Unable to create default workspace|New session failed/).first();
      await opened
        .or(failed)
        .first()
        .waitFor({ timeout: 60000 })
        .catch(async (error) => {
          const shown = await page.locator("body").innerText();
          throw new Error(["No new session opened. The page shows:", shown.slice(0, 2000), "Its console:", ...warnings].join("\n"), { cause: error });
        });
      if (await failed.isVisible()) throw new Error("No new session opened: " + (await failed.innerText()));
      // The notice that "Continue" closes takes its time on a slow machine; until it is gone the page behind it takes no input.
      await page.locator("#root[inert]").waitFor({ state: "detached" });
      const pane = page.locator(".tv[data-full]:visible");
      /** The graph is laid out again after its pane changed size, and moves there: measured before that, a check says nothing. */
      const settled = () =>
        pane.evaluate(async (root) => {
          const boxes = () => JSON.stringify([root, ...root.querySelectorAll(".tv-stage, .tv-node")].map((el) => el.getBoundingClientRect()));
          const until = performance.now() + 5000;
          for (let last = boxes(), same = 0; same < 6 && performance.now() < until; ) {
            await new Promise((next) => requestAnimationFrame(next));
            const now = boxes();
            same = now === last ? same + 1 : 0;
            last = now;
          }
        });
      async function geometry(label, expectedWidth) {
        await settled();
        const issues = await pane.evaluate(
          (root, { expectedWidth, colorScheme }) => {
            const failures = [];
            const inspect = (condition, message) => {
              if (!condition) failures.push(message);
            };
            const nodes = [...root.querySelectorAll(".tv-node")];
            if (expectedWidth) inspect(root.clientWidth === expectedWidth, "pane width " + root.clientWidth);
            inspect(
              root.scrollWidth <= root.clientWidth,
              "horizontal overflow " +
                [root.clientWidth, root.scrollWidth, ...Array.from(root.children, (e) => e.className + e.scrollWidth)],
            );
            // A scrolling parent hides what sticks out of the pane.
            for (const rail of root.querySelectorAll(".mc-rail"))
              inspect(
                rail.getBoundingClientRect().right <= root.getBoundingClientRect().right + 1,
                "rail wider than its pane " + rail.offsetWidth,
              );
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
              if (n.dataset.lane === "true") inspect(box.width <= 1280, "lane too wide");
              if (n.dataset.progress) {
                const lum = (rgb) =>
                  rgb.match(/[0-9]+/g).reduce((sum, c, j) => {
                    const x = Number(c) / 255;
                    return sum + [0.2126, 0.7152, 0.0722][j] * (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4);
                  }, 0) + 0.05;
                const text = lum(getComputedStyle(n.querySelector(".tv-state")).color);
                const colors = getComputedStyle(n).backgroundImage.match(/rgb\([^)]+\)/g);
                inspect(
                  colors?.length >= 2 && colors.every((c) => Math.max(text, lum(c)) / Math.min(text, lum(c)) >= 4.5),
                  "contrast " + n.dataset.progress,
                );
              }
              if (n.dataset.lane === "false") {
                const legend = root.querySelector(".tv-legend")?.getBoundingClientRect();
                const stage = root.querySelector(".tv-stage").getBoundingClientRect();
                if (legend) inspect(Math.max(stage.top, box.top) >= legend.bottom, "legend overlaps " + n.title);
              }
              if (!n.dataset.progress && n.dataset.placeholder !== "true")
                inspect(getComputedStyle(n).backgroundColor === rgb(paper), "paper token");
              for (const other of nodes.slice(i + 1)) {
                const b = other.getBoundingClientRect();
                inspect(
                  box.right <= b.left || box.left >= b.right || box.bottom <= b.top || box.top >= b.bottom,
                  "overlap " + n.title + " / " + other.title,
                );
              }
              if (n.dataset.lane !== "true" && n.dataset.level === "overview") {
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
            for (const path of root.querySelectorAll(".tv-world > svg path")) {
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

      await run({ page, pane, button, node, capture, geometry, fake, width, height, colorScheme });
      await page.close();
      assert.deepEqual(errors, []);
    } finally {
      server?.kill();
      if (server && server.exitCode === null && !server.signalCode) await once(server, "exit");
      await browser?.close();
      await fake?.close();
      rmSync(home, { recursive: true, force: true });
    }
  }
}
