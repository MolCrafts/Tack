import { workflowFixture } from "./workflow-fixture.ts";
// Exercise public DSH slots with intercepted plugin APIs. Run npm run test:browser.
import assert from "node:assert/strict";
import { browserTests } from "./browser-host.mjs";
import { pace } from "../packages/autodev/lib/pace.js";
import { autodevBoard } from "./autodev-board.ts";
import { superagentSnapshot } from "./superagent-fakes.ts";
import { DatabaseSync } from "node:sqlite";
import { Footage, footageRequest } from "@tack/footage";
import { SESSION, swarmOf } from "./footage-fixture.ts";
const filmed = Date.now();
const footage = swarmOf(400, 64, filmed, new Footage(new DatabaseSync(":memory:"), undefined, () => filmed));
await browserTests("web", async ({ page, pane, button, node, capture, geometry, width, height }) => {
  const board = autodevBoard(),
    snapshot = superagentSnapshot();
  board.runs[0].pace = pace([board.runs[0]]);
  const jobs = [
    {
      id: "job-012",
      label: "Transport simulation",
      state: "running",
      rawState: "RUNNING",
      cluster: "cluster-a",
      plugin: "research",
      submittedAt: new Date(Date.now() - 460000).toISOString(),
      projectRoot: "simulation",
      ref: { native_id: "32430", run_id: "transport" },
      spec: { resources: { nodes: 2, cpus_per_task: 8, memory_bytes: 16 * 2 ** 30, time_limit_seconds: 3600 } },
    },
  ];
  const batches = [
    {
      name: "materials",
      dir: "materials",
      running: true,
      items: [
        {
          id: "oxide",
          status: "running",
          turns: 4,
          delivery: "sent",
          signal: "working",
          task: "Evaluate the stability of the candidate.",
          note: "Collecting evidence",
          lastTurn: { at: new Date().toISOString(), status: "completed", answer: "The calculation converged." },
        },
      ],
    },
  ];
  const journal = {
    ...workflowFixture(),
    docs: [{ file: "report.md", cls: "Report", body: "# Evidence", links: [] }],
    assets: [{ id: "bundle", title: "Result package", execution: "e01", task: "sample" }],
  };
  let off = false;
  const actions = [];
  await page.route(/\/api\/(superagent|tack\/(compute|taskforge|autodev))(\?|$)/, (route) => {
    const req = route.request(),
      url = new URL(req.url());
    if (req.method() === "POST") {
      const body = req.postDataJSON();
      actions.push(body);
      if (body.action === "pause" || body.action === "resume") snapshot.paused = body.action === "pause";
      return route.fulfill({ json: { text: "Simulation started." } });
    }
    // The shell's poll: only the sessions that wait for a person.
    if (url.searchParams.has("waiting") && !off)
      return route.fulfill({
        json: {
          sessions: url.pathname.endsWith("superagent")
            ? snapshot.tasks.flatMap((t) => (t.stage === "waiting" && t.waitingOn === "human" && t.sessionId) || [])
            : batches.flatMap((b) => b.items.flatMap((i) => (i.status === "needs-user" && i.dshSessionId) || [])),
        },
      });
    if (url.pathname.endsWith("superagent")) return route.fulfill(off ? { status: 404, json: {} } : { json: snapshot });
    if (url.pathname.endsWith("autodev")) {
      if (url.searchParams.has("session")) {
        const waiting = snapshot.tasks.find((task) => task.waitingOn === "human");
        if (waiting) waiting.sessionId = url.searchParams.get("session");
      }
      if (url.searchParams.has("run")) assert.equal(url.searchParams.get("run"), board.runs[0].id);
      return route.fulfill({ json: url.searchParams.has("run") ? { run: board.runs[0] } : board });
    }
    if (url.pathname.endsWith("compute")) return route.fulfill({ json: { jobs } });
    if (!url.searchParams.has("session") && !url.searchParams.has("journal")) return route.fulfill({ json: { batches } });
    return route.fulfill({
      json: url.searchParams.has("journal")
        ? { journal }
        : {
            items: batches.flatMap((b) => b.items.map((item) => ({ batch: b.name, dir: b.dir, running: b.running, item }))),
          },
    });
  });
  const close = async () => {
    await page.keyboard.press("Escape");
    await pane.locator("aside").waitFor({ state: "detached" });
  };
  const check = async (name) => {
    await page.mouse.move(0, 0);
    await capture(name);
    for (const field of await pane.locator(".tv-form :is(input,select,textarea)").all()) {
      const properties = () =>
        field.evaluate((el) => {
          const css = getComputedStyle(el);
          return [
            el.labels[0]?.innerText.trim(),
            css.borderTopWidth,
            css.borderBottomWidth,
            css.boxShadow,
            el.tagName,
            css.appearance,
            css.borderRadius,
          ];
        });
      await field.blur();
      const [label, top, bottom, , tag, appearance, radius] = await properties();
      assert.ok(label);
      assert.equal(top, "1px");
      assert.equal(bottom, "1px");
      assert.equal(radius, "8px");
      if (tag === "SELECT") assert.equal(appearance, "none");
      await field.focus();
      const focused = await properties();
      assert.equal(focused[2], "1px");
      assert.equal(focused[3], "none");
    }
    await geometry(name);
  };
  const sizes = async (name, item) => {
    for (const w of [1200, 640]) {
      await page.setViewportSize({ width: w + 1, height: 900 });
      await page.waitForFunction(
        (w) => [...document.querySelectorAll(".tv[data-full]")].some((el) => el.clientWidth === w),
        w,
      );
      await geometry(name + " " + w, w);
      await node(item).click();
      await pane.locator("aside").waitFor();
      await geometry(name + " inspector " + w, w);
      await close();
    }
    await page.setViewportSize({ width, height });
  };
  assert.equal(await page.locator(".tack-presets button").count(), 3);
  assert.equal((await page.locator(".tack-compose").boundingBox()).width, 680);
  await page.getByLabel("Agent preset", { exact: true }).waitFor();
  const chips = await page.locator(".tack-choices select").evaluateAll((els) => els.map((el) => el.clientWidth));
  assert.equal(chips.length, 2);
  assert.ok(chips.every((w) => w > 24));
  await capture("01-new-session");
  const search = page.getByLabel("Search sessions");
  await search.fill("no matching session");
  assert.equal(await page.locator(".tack-session").count(), 0);
  await search.clear();
  await button("Collapse sidebar").click();
  await button("Open sidebar").click();
  await button("Open right sidebar").click();
  await page.getByRole("menuitem", { name: /Autodev/ }).waitFor();
  await page.getByText("Autodev", { exact: true }).last().click();
  await node("ccsd").waitFor();
  await check("07-autodev");
  const headers = await page.locator(".tack-header").evaluateAll((els) =>
    els.map((e) => {
      const b = e.getBoundingClientRect();
      return [b.top, b.height];
    }),
  );
  assert.equal(headers.length, 2);
  assert.ok(
    headers.every(([top, h]) => Math.abs(top) <= 1 && Math.abs(h - 44) <= 1),
    JSON.stringify(headers),
  );
  const bar = await pane.locator(":scope > .tv-head").boundingBox();
  assert.equal(bar.height, 44);
  // DSH owns the strip between the window edge and the plugin's ContextBar.
  if (Math.abs(bar.y - 44) > 1) {
    assert.equal(bar.y, 38);
    console.warn("DSH GAP pane strip measures " + bar.y + " px, expected 44 ± 1");
  }
  const rows = await page
    .locator(".tack-session")
    .evaluateAll((els) =>
      els.map((el) => el.clientHeight === 32 && el.scrollHeight <= 32 && el.scrollWidth <= el.clientWidth),
    );
  assert.ok(rows.length && rows.every(Boolean));
  console.log("PASS", width, "sidebar, chat and context headers, session rows and search");
  assert.equal(await pane.locator(".tv-node .tv-trail,.tv-columns").count(), 0);
  for (let i = 0; i < 3; i++) await button("Zoom out").click();
  await geometry("compact lanes");
  assert.equal(await pane.locator(".tv-node .tv-trail").count(), 0);
  await button("Zoom to fit").click();
  await button("Fullscreen").click();
  await button("Exit fullscreen").waitFor();
  // How fast it goes, and what waits for what.
  const figures = pane.locator(".ap");
  await figures.getByText("2 of 8", { exact: true }).waitFor();
  await figures.getByText(/^3 in \d/).waitFor();
  await figures.getByRole("img", { name: /^Items merged/ }).hover();
  await figures.getByText(/ merged$/).waitFor();
  await figures.getByRole("button", { name: /A file another item is changing/ }).click();
  await pane.locator("aside").getByText("src/scf/rhf.cpp").waitFor();
  await check("08-pace");
  await close();
  await node("grid-integrals").click();
  await pane.getByText("Below target").waitFor();
  await check("08-item");
  const dock = await pane.locator(".tack-chat").boundingBox();
  assert.equal(dock.width, 600);
  const last = await pane.locator(".tv-node").last().boundingBox();
  assert.ok(last.y + last.height <= dock.y, JSON.stringify({ last, dock }));
  await close();
  await page.setViewportSize({ width: 1201, height: 650 });
  const stage = pane.locator(".tv-stage");
  await stage.hover();
  await page.mouse.wheel(0, 1000);
  await page.waitForFunction(() => {
    const chat = document.querySelector(".tack-chat").getBoundingClientRect();
    const nodes = [...document.querySelectorAll(".tv-node")].map((el) => el.getBoundingClientRect().bottom);
    return nodes.length > 0 && Math.max(...nodes) <= chat.top;
  });
  await button("Zoom to fit").click();
  await sizes("autodev", "ccsd");
  for (const [name, file] of [
    ["Run logs", "autodev-logs"],
    ["Optimize", "autodev-phase"],
    ["Start a run", "autodev-start"],
  ]) {
    await button(name).click();
    await pane.locator("aside").waitFor();
    await check(file);
    await close();
  }
  const pipeline = ["Discovery", "Research", "Baseline", "Profile", "Opt", "Verify", "Delivery", "Review", "Summary"];
  const example = {
    ...board.runs[0],
    saved: { provider: "codex", args: { pipeline: ["opt"] } },
    status: "completed",
    endedAt: new Date().toISOString(),
    phase: "Summary",
    phases: pipeline.map((title) => ({ title })),
    progress: {
      wave: 0, items: [], calls: [],
      phases: pipeline.map((phase) => ({ phase, wave: 0, status: "completed", current: 1, total: 1, unit: "steps" })),
    },
    value: {
      status: "reviewed", pipeline: ["opt"], base: "b".repeat(40), head: "c".repeat(40),
      gap: { title: "Reduce time spent on matrix evaluation" },
      attempts: [{ title: "Reuse workspace", stage: "opt-1", accepted: true, head: "c".repeat(40) }],
      pull: { repo: "team/example", number: 1, url: "https://github.com/team/example/pull/1" },
      reviews: [{
        reviewId: "72", author: "tack-bot[bot]", headSha: "c".repeat(40), verdict: "clean",
        summary: "The implementation preserves the verified outputs.", findings: [],
        url: "https://github.com/team/example/pull/1#pullrequestreview-72",
      }],
      measured: { verdict: {
        baseline: "b".repeat(40),
        tests: [{ name: "unit", passed: 17, failed: 0, skipped: 0 }],
        comparisons: [{ caseId: "matrix", role: "primary", beforeMs: 250, afterMs: 220, pairs: 9, reduction: 0.12,
          ci95: [0.08,0.14], maxErrors: { value: 1e-12 } }],
      } },
      evidence: { ref: "molab:asset/fixture", sha256: "a".repeat(64) },
    },
  };
  board.runs = [example];
  await pane.getByText("End-to-end wall time", { exact: true }).waitFor();
  await pane.getByText("12.00%", { exact: true }).waitFor();
  await pane.getByRole("link", { name: "tack-bot[bot] · cccccccccccc · clean", exact: true }).waitFor();
  await check("autodev-series");
  await button("Exit fullscreen").click();
  await pane.getByText("Molab evidence", { exact: true }).waitFor();
  await check("autodev-series-sidebar");
  board.runs = [];
  await pane.getByText("No Autodev run in this session yet.").waitFor();
  await page.locator('.tack-session i[data-tone="warning"]').waitFor();
  await check("autodev-empty");
  await button("New tab").click();
  const add = page.getByRole("menuitem", { name: /Superagent/ });
  await add.hover();
  await capture("02-add-view");
  await add.click();
  const ci = snapshot.tasks[0].title;
  await node(ci).waitFor();
  const labels = await page.locator(".tack-tab:visible").evaluateAll((tabs) =>
    tabs.map((tab) => {
      const range = document.createRange();
      range.selectNodeContents(tab.lastChild);
      const text = range.getBoundingClientRect();
      for (let el = tab; el; el = el.parentElement) {
        if (el.clientWidth && getComputedStyle(el).overflowX !== "visible") {
          const clip = el.getBoundingClientRect();
          if (text.left < clip.left - 1 || text.right > clip.right + 1) return "clipped " + tab.textContent;
        }
      }
      const hit = document.elementFromPoint(text.right - 1, text.top + text.height / 2);
      return tab.contains(hit) || hit?.contains(tab) ? tab.textContent : "covered " + tab.textContent;
    }),
  );
  assert.deepEqual(labels, ["Autodev", "Superagent"]);
  console.log("PASS", width, "tab names fit and clear the close control");
  await button("Fullscreen").click();
  await button("Exit fullscreen").waitFor();
  assert.match(await node(ci).innerText(), /×3/);
  await check("09-superagent");
  assert.equal(await pane.locator(".tv-node .tv-trail").count(), 0);
  await sizes("superagent", ci);
  await button("Exit fullscreen").click();
  await node(ci).click();
  await pane.getByText("Summary", { exact: true }).waitFor();
  await check("10-task");
  await close();
  await node(ci).click();
  await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("api/superagent") && r.request().method() === "POST"),
    button("Cancel task").click(),
  ]);
  assert.equal(actions.at(-1).action, "cancel");
  await close();
  await node(snapshot.tasks.find((t) => t.stage === "blocked").title).click();
  await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("api/superagent") && r.request().method() === "POST"),
    button("Run again").click(),
  ]);
  assert.equal(actions.at(-1).action, "retry");
  await close();
  await node("3 more done today").click();
  await node("Build question 62").waitFor();
  await node(snapshot.tasks[1].title).click();
  await pane.getByText(/Checking the new matrix/).waitFor();
  await check("superagent-review");
  await close();
  await button("Pause").click();
  await button("Resume").click();
  await button("Pause").waitFor();
  await button("Ask on an issue").click();
  await pane.getByLabel("Issue / PR #").fill("91");
  await pane.getByLabel("What to do").fill("Check the tests");
  await check("superagent-ask");
  await button("Queue task").click();
  await pane.locator("aside").waitFor({ state: "detached" });
  assert.deepEqual(actions.at(-1), {
    action: "enqueue",
    repo: "lab/solver",
    number: 91,
    instruction: "Check the tests",
    driver: "codex",
  });
  snapshot.health.pollFailures = 2;
  snapshot.health.pollError = "Polling failed";
  snapshot.effects.failed.push({ kind: "post", taskKey: "lab/solver#91", error: "Could not post" });
  await pane.getByRole("alert").waitFor();
  await button("Details").click();
  await pane.getByText(/Could not post/).waitFor();
  delete snapshot.health.pollError;
  snapshot.effects.failed = [];
  snapshot.tasks = [];
  await pane.getByText("No recent tasks.").waitFor();
  await check("superagent-empty");
  off = true;
  await pane.getByText("Superagent is switched off.").waitFor();
  await check("superagent-off");
  await pane.locator("summary").click();
  await pane.getByText(/tack web --patch/).waitFor();

  for (const [name, list, title] of [
    ["Compute", jobs, jobs[0].label],
    ["Taskforge", batches, "sample"],
  ]) {
    await button("New tab").click();
    await page.getByRole("menuitem", { name: new RegExp(name) }).click();
    await node(title).waitFor();
    await check(name.toLowerCase());
    await button("Fullscreen").click();
    await button("Exit fullscreen").waitFor();
    await sizes(name, title);
    if (name === "Taskforge") {
      const frame = pane.locator(".tv-loop");
      await frame.getByText("iteration 7 of ≤ 50").waitFor();
      // Compare all boxes in one frame, even when the viewport has just changed.
      const bounds = await frame.evaluate((loop) => {
        const box = loop.getBoundingClientRect();
        return ["sample", "converged"].map((id) => {
          const b = loop.parentElement.querySelector('[data-id="' + id + '"]').getBoundingClientRect();
          return [b.left - box.left, b.top - box.top, box.right - b.right, box.bottom - b.bottom];
        });
      });
      assert.ok(
        bounds.flat().every((margin) => margin > 0),
        JSON.stringify(bounds),
      );
      assert.equal(await pane.locator("path[data-back=converged]").count(), 1);
      assert.equal(await pane.locator(".tv-world > svg path:not([marker-end])").count(), 0);
      assert.equal(await pane.locator(".tv-sheet").count(), 2);
      await check("flowgram-running");
      await frame.locator("button").click();
      await pane.getByText("Iterations", { exact: true }).waitFor();
      assert.equal(await pane.locator("aside tbody tr").count(), 7);
      await check("flowgram-history");
      await close();
      for (const [mode, label] of [
        ["finished", "7 iterations"],
        ["forced", "stopped at max 50"],
        ["running", "iteration 7 of ≤ 50"],
      ]) {
        Object.assign(journal, workflowFixture(mode));
        await button("Refresh").click();
        await frame.getByText(label).waitFor();
        assert.equal(await frame.locator(".tv-ticks i").count(), mode === "forced" ? 30 : 7);
        if (mode !== "running") await check("flowgram-" + mode);
      }
    }
    await node(title).click();
    await pane.locator("aside").waitFor();
    if (name === "Taskforge") {
      const inspector = pane.locator("aside");
      assert.equal(await inspector.getByText("Controller", { exact: true }).count(), 1);
      await inspector.getByRole("cell", { name: "executor" }).waitFor();
      await inspector.getByRole("cell", { name: "resources.cores" }).waitFor();
      assert.equal(await inspector.getByRole("checkbox").count(), 0);
      await inspector.getByLabel("Decision id (optional)").fill("decision-1");
    }
    await check(name.toLowerCase() + "-details");
    if (name === "Compute") {
      await button("Output").click();
      await pane.getByText("Simulation started.").waitFor();
    }
    await close();
    if (name === "Taskforge") {
      await pane.getByRole("tab", { name: "Knowledge", exact: true }).click();
      await node("report.md").waitFor();
      await pane.getByRole("tab", { name: "Assets", exact: true }).click();
      await node("Result package").waitFor();
    }
    list.length = 0;
    await button("Refresh").click();
    await pane.locator(".tv-empty").waitFor();
    await check(name.toLowerCase() + "-empty");
    await button("Exit fullscreen").click();
  }

  let recorded = SESSION;
  await page.route(/\/api\/tack\/footage(\?|$)/, async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.has("session")) url.searchParams.set("session", recorded);
    const answer = footageRequest(footage, new Request(url), () => ["lab", "compute"], filmed);
    return route.fulfill({ status: answer.status, json: await answer.json() });
  });
  await button("New tab").click();
  await page.getByRole("menuitem", { name: /Footage/ }).click();
  const heading = pane.locator("h2");
  await heading.getByText(/^Merge holds everyone up/).waitFor();
  await check("footage-swarm-sidebar");
  await button("Fullscreen").click();
  await button("Exit fullscreen").waitFor();
  await pane.getByText("57 busy now of 64 places", { exact: true }).waitFor();
  await check("footage-swarm");
  // Point at the outermost dot that waits: its card names it, and its whole story is one click away.
  const [x, y] = await pane.locator('.fg-dots[data-tone="waiting"]').evaluate((path) => {
    const [, left, top] = path.getAttribute("d").match(/M(\S+) (\S+)h0$/).map(Number);
    const box = path.ownerSVGElement.getBoundingClientRect();
    return [box.left + left, box.top + top];
  });
  await page.mouse.move(x, y);
  const story = pane.locator(".fg-card");
  await story.getByText(/^waiting /).waitFor();
  const item = await story.locator("b").innerText();
  await capture("footage-card");
  await story.getByRole("button", { name: "See everything it called" }).click();
  await heading.getByText(new RegExp("^" + item + ": .* waiting for merge$")).waitFor();
  assert.equal(await pane.locator('[data-row="caller"]').count(), 3);
  assert.ok((await pane.locator('[data-row="lane"] rect').count()) > 20);
  await check("footage-one");
  await pane.getByRole("tab", { name: "Calls", exact: true }).click();
  await heading.getByText(/^13,\d+ calls, \d+ failed\. 1 plugin was never used$/).waitFor();
  await pane.locator('[data-track="tool:lab"]').getByText("nobody called it").waitFor();
  await check("footage-calls");
  recorded = "another";
  await pane.getByRole("tab", { name: "Swarm", exact: true }).click();
  await button("Refresh").click();
  await pane.locator(".tv-empty").getByText("No agent has run here yet").waitFor();
  await check("footage-empty");
});
