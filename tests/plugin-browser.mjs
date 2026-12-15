// Exercise public DSH slots with intercepted plugin APIs. Run npm run test:browser.
import assert from "node:assert/strict";
import { browserTests } from "./browser-host.mjs";
import { autodevBoard } from "./autodev-board.ts";
import { superagentSnapshot } from "./superagent-fakes.ts";
await browserTests("web", async ({ page, pane, button, node, capture, geometry, width, height }) => {
  const board = autodevBoard(),
    snapshot = superagentSnapshot();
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
    execution: "e01",
    task_configs: ["Prepare", "Solve", "Verify"].map((task_id, i) => ({
      task_id,
      task_type: "Controller",
      executor: "local",
      resources: { cores: 4 },
      attempts: 1,
      status: ["completed", "running", "pending"][i],
    })),
    links: [
      { from: "Prepare", to: "Solve", kind: "input" },
      { from: "Solve", to: "Verify", kind: "result" },
    ],
    docs: [{ file: "report.md", cls: "Report", body: "# Evidence", links: [] }],
    assets: [{ id: "bundle", title: "Result package", execution: "e01", task: "Solve" }],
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
      assert.equal(top, tag === "TEXTAREA" ? "1px" : "0px");
      assert.equal(bottom, "1px");
      if (tag === "TEXTAREA") assert.equal(radius, "6px");
      if (tag === "SELECT") assert.equal(appearance, "none");
      await field.focus();
      const focused = await properties();
      assert.equal(focused[2], tag === "TEXTAREA" ? "1px" : "2px");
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
  await page.locator(".tack-new").waitFor();
  await page.getByText(/Unable to create default workspace/).waitFor({ state: "hidden" });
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
  await page.getByText(/Unable to create default workspace/).waitFor({ state: "hidden" });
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
  const headersClear = await pane.locator(".tv-columns .tv-label > span").evaluateAll((labels) => {
    const boxes = labels.map((l) => l.getBoundingClientRect());
    return boxes.every((b, i) => !i || b.left - boxes[i - 1].right >= 11);
  });
  assert.ok(headersClear);
  const shifts = await pane.evaluate((root) => {
    const centers = [...root.querySelector(".tv-node").querySelectorAll(".tv-step")].map((e) => {
      const box = e.getBoundingClientRect();
      return box.x + box.width / 2;
    });
    return [...root.querySelectorAll(".tv-columns .tv-label > span")].map((e, i) => {
      const range = document.createRange();
      range.selectNodeContents(e);
      const box = range.getBoundingClientRect();
      return Math.abs(box.x + box.width / 2 - centers[i]);
    });
  });
  assert.equal(shifts.length, 6);
  assert.ok(
    shifts.every((n) => n < 1),
    JSON.stringify(shifts),
  );
  for (let i = 0; i < 3; i++) await button("Zoom out").click();
  await geometry("compact lanes");
  assert.equal(await pane.locator(".tv-node .tv-trail").count(), 0);
  await button("Zoom to fit").click();
  await button("Fullscreen").click();
  await button("Exit fullscreen").waitFor();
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
  await page.waitForFunction(
    () =>
      document.querySelector('[data-id="next"]').getBoundingClientRect().bottom <=
      document.querySelector(".tack-chat").getBoundingClientRect().top,
  );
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
  await button("Exit fullscreen").click();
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
  await check("09-superagent");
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
    ["Taskforge", batches, "Solve"],
  ]) {
    await button("New tab").click();
    await page.getByRole("menuitem", { name: new RegExp(name) }).click();
    await node(title).waitFor();
    await check(name.toLowerCase());
    await button("Fullscreen").click();
    await button("Exit fullscreen").waitFor();
    await sizes(name, title);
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
      await button("Knowledge").click();
      await node("report.md").waitFor();
      await button("Assets").click();
      await node("Result package").waitFor();
    }
    list.length = 0;
    await button("Refresh").click();
    await pane.locator(".tv-empty").waitFor();
    await check(name.toLowerCase() + "-empty");
    await button("Exit fullscreen").click();
  }
});
