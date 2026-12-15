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
      if (url.searchParams.has("run")) assert.equal(url.searchParams.get("run"), board.runs[0].id);
      return route.fulfill({ json: url.searchParams.has("run") ? { run: board.runs[0] } : board });
    }
    if (url.pathname.endsWith("compute")) return route.fulfill({ json: { jobs } });
    return route.fulfill({ json: url.searchParams.has("journal") ? { journal } : { batches } });
  });
  const close = async () => {
    await page.keyboard.press("Escape");
    await pane.locator("aside").waitFor({ state: "detached" });
  };
  const check = async (name) => {
    await page.mouse.move(0, 0);
    await capture(name);
    await geometry(name);
  };
  const sizes = async (name, item) => {
    for (const w of [1200, 640]) {
      await page.setViewportSize({ width: w + 1, height: 900 });
      await page.waitForFunction((w) => [...document.querySelectorAll(".tv")].some((el) => el.clientWidth === w), w);
      await geometry(name + " " + w, w);
      await node(item).click();
      await pane.locator("aside").waitFor();
      await geometry(name + " inspector " + w, w);
      await close();
    }
    await page.setViewportSize({ width, height });
  };
  await button("Open right sidebar").click();
  await page.getByText("Autodev", { exact: true }).last().click();
  await node("ccsd").waitFor();
  await page.getByText(/Unable to create default workspace/).waitFor({ state: "hidden" });
  await check("07-autodev");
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
  await close();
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
  await check("autodev-empty");
  await button("New tab").click();
  await page.getByText("Superagent", { exact: true }).last().click();
  const ci = snapshot.tasks[0].title;
  await node(ci).waitFor();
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
  await button("Collapse right sidebar").click();
  for (const [name, list, title] of [
    ["Compute", jobs, jobs[0].label],
    ["Taskforge", batches, "Solve"],
  ]) {
    await button(name).click();
    await node(title).waitFor();
    await check(name.toLowerCase());
    await button("Collapse sidebar").click();
    await button("Open sidebar").waitFor();
    const side = width - (await pane.boundingBox()).width;
    for (const w of [1200, 640]) {
      await page.setViewportSize({ width: side + w, height: 900 });
      await page.waitForFunction((w) => document.querySelector(".tv")?.clientWidth === w, w);
      await geometry(name + " " + w, w);
    }
    await page.setViewportSize({ width, height });
    await button("Open sidebar").click();
    await button("Collapse sidebar").waitFor();
    await node(title).click();
    await pane.locator("aside").waitFor();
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
    await button("Back to conversation").click();
  }
});
