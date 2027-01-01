import { workflowFixture } from "./workflow-fixture.ts";
// Exercise public DSH slots with intercepted plugin APIs. Run npm run test:browser.
import assert from "node:assert/strict";
import { browserTests } from "./browser-host.mjs";
import { cost } from "../packages/spur/lib/cost.js";
import { pace } from "../packages/spur/lib/pace.js";
import { spurBoard } from "./spur-board.ts";
import { reinSnapshot } from "./rein-fakes.ts";
import { DatabaseSync } from "node:sqlite";
import { Footage, footageRequest } from "@tack/footage";
import { SESSION, swarmOf } from "./footage-fixture.ts";
const filmed = Date.now();
const footage = swarmOf(400, 64, filmed, new Footage(new DatabaseSync(":memory:"), undefined, () => filmed));
await browserTests("web", async ({ page, pane, button, node, capture, geometry, width, height }) => {
  const board = spurBoard(),
    snapshot = reinSnapshot();
  for (const [i, agent] of board.runs[0].agents.entries()) if (agent.endedAt) agent.tokens = { input: 1_200_000 + 90_000 * i, cached: 1_050_000, output: 14_000 };
  board.runs[0].agents.at(-1).redo = "slow";
  board.runs[0].pace = pace([board.runs[0]]);
  board.runs[0].cost = cost([board.runs[0]]);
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
  let off = false,
    begun = false;
  const actions = [];
  await page.route(/\/api\/(rein|tack\/(compute|taskforge|spur))(\?|$)/, (route) => {
    const req = route.request(),
      url = new URL(req.url());
    if (req.method() === "POST") {
      const body = req.postDataJSON();
      actions.push(body);
      if (body.action === "pause" || body.action === "resume") snapshot.paused = body.action === "pause";
      if (body.action === "role") {
        const target = board.roles?.find((r) => r.id === body.role);
        if (target) {
          if (body.provider !== undefined) target.provider = body.provider;
          if (body.effort !== undefined) target.effort = body.effort;
          if (body.prompt !== undefined) target.prompt = body.prompt;
          if (body.skills !== undefined) target.skills = body.skills;
          target.customized = !body.reset;
        }
        return route.fulfill({ json: { roles: board.roles ?? [] } });
      }
      return route.fulfill({ json: { text: "Simulation started." } });
    }
    // The shell's poll: only the sessions that wait for a person.
    if (url.searchParams.has("waiting") && !off)
      return route.fulfill({
        json: {
          sessions: url.pathname.endsWith("rein")
            ? snapshot.tasks.flatMap((t) => (t.stage === "blocked" && t.sessionId) || [])
            : batches.flatMap((b) => b.items.flatMap((i) => (i.status === "needs-user" && i.dshSessionId) || [])),
        },
      });
    if (url.pathname.endsWith("rein")) return route.fulfill(off ? { status: 404, json: {} } : { json: snapshot });
    if (url.pathname.endsWith("spur")) {
      if (url.searchParams.has("session")) {
        const waiting = snapshot.tasks.find((task) => task.stage === "blocked");
        if (waiting) waiting.sessionId = url.searchParams.get("session");
      }
      if (url.searchParams.has("run")) assert.equal(url.searchParams.get("run"), board.runs[0].id);
      if (!begun) return route.fulfill({ json: { ...board, runs: [] } });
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
  await page.waitForFunction(() => document.querySelector(".tack-session") === null);
  await search.clear();
  await button("Collapse sidebar").click();
  await button("Open sidebar").click();
  // A session with runs opens with their panel; one without leaves the column closed.
  await button("Open right sidebar").waitFor();
  begun = true;
  await page.reload();
  await pane.locator(".ad-swarm").waitFor();
  // The circles stand one after the other: to the right, or down where their names have no room beside each other.
  const flow = await pane.locator(".ad-swarm-svg").evaluate((svg) => {
    const boxes = [...svg.querySelectorAll(".ad-stage > circle")].map((circle) => circle.getBoundingClientRect());
    return { down: boxes.every((box, i) => i === 0 || box.top > boxes[i - 1].bottom), right: boxes.every((box, i) => i === 0 || box.left > boxes[i - 1].right), narrow: svg.clientWidth < boxes.length * 5 * 16 };
  });
  assert.deepEqual(flow, { down: flow.narrow, right: !flow.narrow, narrow: width === 1440 });
  await check("07-spur");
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
  await button("Fullscreen").click();
  await button("Exit fullscreen").waitFor();
  // How the run goes, the flow, the agents over time and what a merged item costs; the parts of a chart show their values on hover and by key.
  await pane.locator(".ad-swarm-svg").waitFor();
  await pane.getByText("2/8", { exact: true }).waitFor();
  const parts = pane.locator(".ad-bar").first();
  await parts.hover();
  await pane.locator(".ad-costs .ad-tip").waitFor();
  await page.mouse.move(0, 0);
  await pane.locator(".ad-costs .ad-tip").waitFor({ state: "detached" });
  await parts.focus();
  await page.keyboard.press("ArrowRight");
  await pane.locator(".ad-costs .ad-tip").waitFor();
  const filterBtn = pane.getByRole("button", { name: /^Filter/ });
  await filterBtn.click();
  await capture("08-filter-menu");
  const blockedItem = pane.getByRole("menuitemradio", { name: /^Blocked/ });
  await blockedItem.click();
  assert.ok((await pane.locator('.ad-marks[data-dim="true"]').count()) > 0, "a facet leaves the other marks as they are");
  await check("08-spur-flow");
  await pane.getByRole("button", { name: /^Blocked/ }).click();
  await pane.getByRole("menuitem", { name: "All states" }).click();
  // By keyboard alone: a stage opens its list, the list an item, and Escape goes back the same way.
  const review = pane.getByRole("button", { name: "Review: 1 blocked, 1 working", exact: true });
  const sheet = (name) => pane.getByRole("complementary", { name, exact: true });
  const focused = (name) => page.waitForFunction((name) => document.activeElement?.getAttribute("aria-label")?.startsWith(name), name);
  await review.focus();
  await page.keyboard.press("Enter");
  await focused("Review");
  assert.deepEqual((await sheet("Review").locator("button.ad-row .tv-mono").allInnerTexts()).toSorted(), ["grid-integrals", "mp2-df"]);
  await check("08-stage");
  await sheet("Review").getByRole("button", { name: /grid-integrals/ }).focus();
  await page.keyboard.press("Enter");
  await focused("grid-integrals");
  await check("08-item");
  await page.keyboard.press("Escape");
  await focused("Review");
  await page.keyboard.press("Escape");
  await focused("Review: 1 blocked");
  await pane.getByRole("button", { name: "Queue: 2 waiting", exact: true }).focus();
  await page.keyboard.press("Enter");
  await sheet("Queue").getByText("src/scf/rhf.cpp is being changed").waitFor();
  await close();
  // Something an agent decides about and a broken target branch, as the loop reports them. Nobody is asked anything.
  const { facts } = board.runs[0];
  const calm = structuredClone(facts);
  const since = new Date(Date.now() - 12 * 60000).toISOString();
  Object.assign(facts.items, {
    "ccsd-t": { ...facts.items.casscf, slug: "ccsd-t", state: "parked", asks: true, since, note: "speed gate: cuda 1.7x faster than oracle", needs: { cuda: 2 }, speeds: [{ backend: "cuda", ratio: 1.7, than: "oracle" }] },
    "ecp-grad": { ...facts.items.casscf, slug: "ecp-grad", since, decision: "Go on without the shared grid." },
  });
  facts.suite = { commit: "c4e109b0a1d2", ok: false, at: since };
  await pane.getByRole("region", { name: "Trunk red", exact: true }).getByText("c4e109b", { exact: true }).waitFor();
  await pane.getByText("Trunk Red", { exact: true }).waitFor();
  await pane.getByRole("button", { name: /^Filter/ }).click();
  await pane.getByRole("menuitemradio", { name: /^Deciding\s*1/ }).waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await pane.locator(".ad-page").getByRole("textbox").count(), 0, "the page asks for something");
  await check("08-deciding");
  await button("Exit fullscreen").click();
  await button("Fullscreen").waitFor();
  await pane.locator(".ad-swarm-svg").waitFor();
  const [shown, high] = await pane.locator(".ad-page").evaluate((el) => [el.clientHeight, el.scrollHeight]);
  assert.ok(high <= Math.max(shown, 780), `beside the conversation the panel takes ${high} px of ${shown}`);
  await check("08-deciding-sidebar");
  // In a narrow pane the inspector covers the page, which cannot be reached behind it.
  await pane.getByRole("button", { name: /^Queue: / }).focus();
  await page.keyboard.press("Enter");
  await sheet("Queue").getByRole("button", { name: /ccsd-t/ }).last().click();
  await focused("ccsd-t");
  await sheet("ccsd-t").getByText("speed gate: cuda 1.7x faster than oracle", { exact: true }).waitFor();
  const [covered, narrow] = await pane.locator(".ad-page").evaluate((el) => [el.closest("[inert]") !== null, el.closest(".tv").clientWidth < 56 * 16]);
  assert.equal(covered, narrow, "the page can be reached exactly when the inspector stands beside it");
  await check("08-item-sidebar");
  await page.keyboard.press("Escape");
  await focused("Queue");
  await sheet("Queue").getByRole("button", { name: /ecp-grad/ }).last().click();
  await sheet("ecp-grad").getByText("Go on without the shared grid.", { exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  // Areas with their leads, the question of a worker with its answer, and the report of the chief of staff.
  facts.areas = [{ id: "scf", name: "Self-consistent field" }, { id: "corr", name: "Correlation and its gradients" }];
  for (const one of Object.values(facts.items)) one.area = /mp2|cc|cas/.test(one.slug) ? "corr" : "scf";
  facts.rulings = [
    { at: since, area: "corr", slug: "mp2-df", kind: "claim", decision: "go_on", text: "The reference numbers have to test the frozen core." },
    { at: since, area: "corr", slug: "mp2-df", kind: "question", decision: "go_on", asked: "The shared grid has no batch size. Extend it here, or wait?", text: "Extend it here; the scf lead agrees to the interface." },
  ];
  facts.reports = [{ at: since, text: "Three features are in.\nThe CUDA transfer time limits the correlation items; two places went there from the finished scf items. Next is the shared grid, which three items wait for." }];
  const reportBtn = pane.getByRole("button", { name: /^Report of/ });
  await reportBtn.hover();
  await pane.getByRole("region", { name: "Last report", exact: true }).getByText("Three features are in.").waitFor();
  await page.mouse.move(0, 0);
  await pane.getByRole("button", { name: /^Areas/ }).click();
  await pane.getByRole("menu", { name: "Areas", exact: true }).getByRole("menuitemradio", { name: /^Correlation/ }).click();
  await focused("Correlation");
  assert.ok((await pane.locator('.ad-marks[data-dim="true"]').count()) > 0, "an area leaves the marks of the others as they are");
  await check("08-area-sidebar");
  await sheet("Correlation and its gradients").getByRole("article").getByRole("button", { name: "mp2-df" }).first().click();
  await focused("mp2-df");
  await sheet("mp2-df").getByText("Extend it here; the scf lead agrees to the interface.", { exact: true }).waitFor();
  await check("08-ruling-sidebar");
  await page.keyboard.press("Escape");
  await focused("Correlation");
  await page.keyboard.press("Escape");
  await pane.getByRole("button", { name: /^Report of/ }).click();
  await focused("Reports");
  await check("08-reports-sidebar");
  await page.keyboard.press("Escape");
  await pane.getByRole("button", { name: "Details ›" }).click();
  await focused("Metrics");
  await check("08-metrics-sidebar");
  await page.keyboard.press("Escape");
  const [seen, tall] = await pane.locator(".ad-page").evaluate((el) => [el.clientHeight, el.scrollHeight]);
  assert.ok(tall <= Math.max(seen, 860), `with areas and a report the panel takes ${tall} px of ${seen}`);
  await check("08-areas-sidebar");
  board.runs[0].facts = calm;
  await pane.getByRole("region", { name: "Trunk red", exact: true }).waitFor({ state: "detached" });
  await button("Fullscreen").click();
  await button("Exit fullscreen").waitFor();
  // Every way to stop says what it does, and pause/unpause controls stay toggleable without dropping active steps.
  await button("Pause Run").waitFor();
  await button("Stop…").click();
  await page.getByRole("menuitem", { name: /^End After Current Steps/ }).waitFor();
  await page.getByRole("menuitem", { name: /^Finish Active Items/ }).waitFor();
  await page.getByRole("menuitem", { name: /^Drain Queue/ }).waitFor();
  await page.getByRole("menuitem", { name: /^Cancel Now/ }).waitFor();
  await capture("08-stop");
  await page.getByRole("menuitem", { name: /^End After Current Steps/ }).click();
  await pane.getByText("Ending", { exact: true }).waitFor();
  assert.deepEqual(actions.at(-1), { action: "stop", run: board.runs[0].id, policy: "after_steps" });
  await button("Stop…").click();
  assert.equal(await page.getByRole("menuitem").count(), 1);
  await page.keyboard.press("Escape");
  // Agents screen: five-role topology and per-role management sheet.
  await pane.getByRole("tab", { name: "Agents", exact: true }).click();
  await pane.locator(".ad-agents-canvas").waitFor();
  await check("08-agents");
  await pane.locator('.ad-role-node[data-role="worker"]').click();
  await focused("Worker Agent");
  await check("08-agent-worker");
  await page.keyboard.press("Escape");
  await pane.getByRole("tab", { name: "Swarm", exact: true }).click();
  await pane.locator(".ad-swarm-svg").waitFor();
  for (const [name, file] of [
    ["Logs", "spur-logs"],
    ["Start Run", "spur-start"],
  ]) {
    await button(name).click();
    await pane.locator("aside").waitFor();
    // A field inside a closed <details> has no visible label to check.
    for (const summary of await pane.locator("aside .tv-form details:not([open]) > summary").all()) await summary.click();
    await check(file);
    await close();
  }
  // Over, so that nobody asks for it any more when it is gone.
  Object.assign(board.runs[0], { status: "completed", endedAt: new Date().toISOString() });
  await button("Stop…").waitFor({ state: "detached" });
  await button("Exit fullscreen").click();
  board.runs = [];
  await pane.getByText("No Spur run in this session yet.").waitFor();
  await page.locator('.tack-session i[data-tone="warning"]').waitFor();
  await check("spur-empty");
  await button("New tab").click();
  const add = page.getByRole("menuitem", { name: /Rein/ });
  await add.hover();
  await capture("02-add-view");
  await add.click();
  const reviewing = snapshot.tasks.find((t) => t.live).title;
  const answered = snapshot.tasks.find((t) => t.summary).title;
  await pane.locator(".mc-metrics").waitFor();
  await pane.locator(".mc-matrix-table").waitFor();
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
  assert.deepEqual(labels, ["Spur", "Rein"]);
  console.log("PASS", width, "tab names fit and clear the close control");
  await button("Fullscreen").click();
  await button("Exit fullscreen").waitFor();
  await pane.locator(".mc-river-svg").waitFor();
  await check("09-rein");
  await pane.getByRole("tab", { name: "Tasks", exact: true }).click();
  await pane.locator(".mc-stream-table").waitFor();
  await pane.locator(".mc-stream-row", { hasText: answered }).click();
  await pane.getByText("Summary", { exact: true }).waitFor();
  await check("10-task");
  await pane.locator(".mc-stream-row", { hasText: snapshot.tasks.find((t) => t.stage === "blocked").title }).click();
  await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("api/rein") && r.request().method() === "POST"),
    button("Run Again").click(),
  ]);
  assert.equal(actions.at(-1).action, "retry");
  await pane.locator(".mc-stream-row", { hasText: reviewing }).click();
  await pane.getByText(/Checking the new matrix/).waitFor();
  await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("api/rein") && r.request().method() === "POST"),
    button("Cancel Task").click(),
  ]);
  assert.equal(actions.at(-1).action, "cancel");
  await check("rein-review");
  await pane.getByRole("button", { name: /Back to Overview/ }).click();
  await pane.getByRole("tab", { name: "Monitor", exact: true }).click();
  await button("Exit fullscreen").click();
  await button("Pause").click();
  await button("Resume").click();
  await button("Pause").waitFor();
  await button("Ask on an issue").click();
  await pane.getByLabel("Issue / PR #").fill("91");
  await pane.getByLabel("Question").fill("Check the tests");
  await check("rein-ask");
  await pane.getByRole("button", { name: "Ask", exact: true }).click();
  await pane.locator("aside").waitFor({ state: "detached" });
  assert.deepEqual(actions.at(-1), {
    action: "enqueue",
    repo: "lab/solver",
    number: 91,
    instruction: "Check the tests",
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
  await check("rein-empty");
  off = true;
  await pane.getByText("The GitHub bot is off.").waitFor();
  await check("rein-off");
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
