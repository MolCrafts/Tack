/** A backlog several runs share: who gets an item, what people see of it, and how the loop goes by it. */
import { afterEach, describe, expect, it, rs } from "@rstest/core";
import type { Backlog } from "../../packages/spur/src/backlog/backlog.ts";
import { openBacklog } from "../../packages/spur/src/backlog/backlog.ts";
import { LEASE_MS } from "../../packages/spur/src/backlog/leased.ts";
import { Leases } from "../../packages/spur/src/backlog/leases.ts";
import { demand } from "../../packages/spur/src/loop/demand.ts";
import type { Item } from "../../packages/spur/src/loop/types.ts";
import { fakeGitHub } from "../spur-github.ts";
import { happy, ITEM, runSpur } from "../spur-loop.ts";
import { fakePlane } from "../spur-plane.ts";
import { clearShared } from "../spur-shared-git.ts";

afterEach(clearShared);
const item = (slug: string, more: Partial<Item> = {}): Item => ({ slug, kind: "capability", title: slug.toUpperCase(), acceptance: "within 1e-8", ...more });
const states = async (backlog: Backlog) => Object.fromEntries((await backlog.list()).map((entry) => [entry.item.slug, entry.state]));

describe.each([["GitHub", fakeGitHub], ["Plane", fakePlane]] as const)("a backlog on %s", (_, tracker) => {
  it("gives every item to exactly one of several runs that go for all of them at once", async () => {
    const hub = tracker();
    const runs = await Promise.all(["ann", "bo", "cy"].map((login, i) => hub.join(login, `m${i}`)));
    const items = Array.from({ length: 12 }, (_, i) => item(`gap-${i}`));
    // All of them found the same gaps, too.
    await Promise.all(runs.flatMap((run) => items.map((one) => run.add(one))));
    await Promise.all(runs.map((run) => run.show()));
    expect(hub.seen().map(({ title }) => title).sort()).toEqual(items.map(({ title }) => title).sort());
    const won = await Promise.all(runs.map((run) => Promise.all(items.map((one) => run.claim(one)))));
    for (const i of items.keys()) expect(won.filter((of) => of[i]).length, items[i]!.slug).toBe(1);
    await Promise.all(runs.map((run) => run.show()));
    for (const card of hub.seen()) expect(card).toMatchObject({ column: "claimed", names: [expect.any(String)] });
    // Who can read the repository learns which run it was, not whose.
    expect(hub.said()).toMatch(/"by":"m[012]"/);
    expect(hub.said()).not.toMatch(/\b(ann|bo|cy)\b/);
    expect(new Set(Object.values(await states(runs[0]!)))).toEqual(new Set(["claimed"]));
  }, 60_000);

  it("keeps an item with its run while that is heard of, gives it to another after that, and tells the first", async () => {
    const hub = tracker();
    const [a, b] = [await hub.join("ann", "m1"), await hub.join("bo", "m2")];
    await a.add(item("pb"));
    expect(await a.claim(item("pb"))).toBe(true);
    // Others see it at once, before the card does.
    expect(await b.claim(item("pb"))).toBe(false);
    await a.show();
    // Carried on: the same run asks again.
    expect(await (await hub.join("ann", "m1")).claim(item("pb"))).toBe(true);
    hub.clock.now += LEASE_MS - 1;
    expect(await a.renew(["pb"])).toEqual([]);
    hub.clock.now += LEASE_MS - 1;
    expect(await b.claim(item("pb"))).toBe(false);
    hub.clock.now += 2;
    expect(await states(b)).toEqual({ pb: "open" });
    expect(await b.claim(item("pb"))).toBe(true);
    await b.show();
    expect(hub.seen()[0]).toMatchObject({ column: "claimed", names: ["bo"] });
    expect(await a.renew(["pb"])).toEqual(["pb"]);
    // What the first one gives up changes nothing for the second.
    await a.settle(item("pb"), { state: "blocked", note: "no reference" });
    expect(await states(a)).toEqual({ pb: "claimed" });
  });

  it("shows what became of an item, and closes it once the shared branch has it", async () => {
    const hub = tracker();
    const [a, b] = [await hub.join("ann", "m1"), await hub.join("bo", "m2")];
    const commit = hub.commit();
    for (const slug of ["pb", "irc", "rpmd"]) {
      await a.add(item(slug));
      await a.claim(item(slug));
    }
    await a.settle(item("pb"), { state: "merged", note: "8x", commit });
    await a.settle(item("irc"), { state: "blocked", note: "ask @bo about /mdata/ann/project/oracle/run.py #3" });
    await a.settle(item("rpmd"), { state: "open", note: "not finished" });
    // Not on the cards yet, and known all the same.
    expect(await b.claim(item("irc"))).toBe(false);
    await a.show();
    expect(await b.list()).toMatchObject([{ item: { slug: "pb" }, state: "merged", commit }, { item: { slug: "irc" }, state: "blocked" }, { item: { slug: "rpmd" }, state: "open" }]);
    expect(await b.claim(item("pb"))).toBe(false);
    expect(await b.claim(item("irc"))).toBe(false);
    expect(hub.comments()[1]).toBe("ask bo about …/run.py 3");
    expect(hub.seen()).toEqual([{ title: "PB", column: "merged", names: ["ann"] }, { title: "IRC", column: "blocked", names: [] }, { title: "RPMD", column: "open", names: [] }]);
    // Another commit there changes nothing.
    hub.push(hub.commit(), "main");
    await b.list();
    expect(hub.seen()[0]!.column).toBe("merged");
    hub.push(commit, "dev");
    await a.list();
    await a.show();
    expect(hub.seen()[0]!.column).toBe("done");
    expect(await states(b)).toMatchObject({ pb: "merged" });
    expect(await b.claim(item("pb"))).toBe(false);
    // A person puts the blocked one back, and finishes the last one.
    hub.put(1, "open");
    hub.put(2, "done");
    await b.list();
    expect(await b.claim(item("irc"))).toBe(true);
    expect(await b.claim(item("rpmd"))).toBe(false);
  });

  it("writes what it could not say while the backlog was away, in order, and takes nothing meanwhile", async () => {
    const hub = tracker();
    const logs: string[] = [];
    let tries = 0;
    const here = demand(await hub.join("ann", "m1"), { log: (line) => void logs.push(line), wait: async (ms) => { const wasDown = hub.down.on; if ((tries += 1) === 4) hub.down.on = false; await new Promise<void>((next) => setTimeout(next, wasDown ? 1 : Math.min(ms, 5_000)).unref()); } });
    here.offer(item("pb"));
    expect(await here.claim(item("pb"))).toBe(true);
    hub.down.on = true;
    here.settle(item("pb"), { state: "merged", note: "8x" });
    here.offer(item("irc"));
    expect(await here.claim(item("irc"))).toBe(true);
    expect(tries).toBeGreaterThanOrEqual(4);
    expect(await states(await hub.join("bo", "m2"))).toMatchObject({ pb: "merged" });
    expect(logs).toHaveLength(2);
    await here.close();
  });

  it("two runs at once: one census, every item done once", async () => {
    const hub = tracker();
    const gaps = ["pb", "irc", "rpmd", "gb"].map((slug) => ({ ...ITEM, slug }));
    const answers = () => happy({
      census: async (prompt) => {
        await new Promise((next) => setTimeout(next, 100));
        const left = gaps.filter(({ slug }) => !prompt.includes(slug));
        return { gaps_remaining: left.length, items: left, summary: "" };
      },
      impl: async (prompt) => (await new Promise((next) => setTimeout(next, 20)), { status: "green", summary: "", worktree_path: "/w", branch: `spur/${gaps.find(({ slug }) => prompt.includes(slug))!.slug}` }),
      deliver: (prompt) => ({ status: "ok", summary: "", merged: gaps.map(({ slug }) => slug).filter((slug) => prompt.includes(`"slug":"${slug}"`)), failed: [] }),
    });
    const args = { target: "A", oracle: "B", agents: 4, max_waves: 2 };
    const both = await Promise.all(["ann", "bo"].map(async (login) => runSpur(args, answers(), { backlog: await hub.join(login, login) })));
    const landed = both.flatMap(({ value }) => value.landed);
    expect([...landed].sort()).toEqual(["gb", "irc", "pb", "rpmd"]);
    const written = both.flatMap(({ labels }) => labels.filter((label) => label.startsWith("impl-")));
    expect([...written].sort()).toEqual(["impl-gb", "impl-irc", "impl-pb", "impl-rpmd"]);
    expect(hub.seen().map(({ column }) => column)).toEqual(Array(4).fill("merged"));
  }, 60_000);

  it("takes what waits there without a census, and leaves what another run has together with what builds on it", async () => {
    const hub = tracker();
    const other = await hub.join("bo", "m2");
    for (const one of [item("pb"), item("pb-cuda", { kind: "backend", after: ["pb"] }), item("irc")]) await other.add(one);
    await other.claim(item("pb"));
    await other.show();
    const run = await runSpur({ target: "A", oracle: "B", agents: 1, research_ahead: 1, max_waves: 1 }, happy({ deliver: () => ({ status: "ok", summary: "", merged: ["irc"], failed: [] }), census: () => ({ gaps_remaining: 0, items: [], summary: "" }) }), { backlog: await hub.join("ann", "m1") });
    expect(run.value.landed).toEqual(["irc"]);
    expect(run.labels.filter((label) => label.startsWith("impl-"))).toEqual(["impl-irc"]);
    // With nothing left to take, it takes the census for everybody.
    expect(run.calls.find(({ label }) => label.startsWith("census"))!.prompt).toContain("pb: PB (claimed)");
    expect(await states(other)).toEqual({ pb: "claimed", "pb-cuda": "open", irc: "merged" });
  });

  it("leaves an item for a backend this run lacks to a run that has it, with what builds on it, also when its own census finds it", async () => {
    const hub = tracker();
    const other = await hub.join("bo", "m2");
    for (const one of [item("gw", { backends: ["cuda"] }), item("gw-next", { backends: ["cpu"], after: ["gw"] }), item("irc", { backends: ["cpu"] })]) await other.add(one);
    await other.show();
    const run = await runSpur({ target: "A", oracle: "B", agents: 4, max_waves: 1, backends: ["cpu"] }, happy({ deliver: () => ({ status: "ok", summary: "", merged: ["irc"], failed: [] }), census: () => ({ gaps_remaining: 0, items: [{ ...ITEM, slug: "cc", backends: ["cuda"] }], summary: "" }) }), { backlog: await hub.join("ann", "m1") });
    expect(run.value.landed).toEqual(["irc"]);
    expect(run.labels.filter((label) => label.startsWith("impl-"))).toEqual(["impl-irc"]);
    expect(run.logs.join("\n")).toContain("of the waiting items 1 are for backends this run does not have");
    expect(await states(other)).toEqual({ gw: "open", "gw-next": "open", irc: "merged", cc: "open" });
  }, 60_000);

  it("takes the cards of its own areas only, also those a person gave one of them, and says what stays", async () => {
    const hub = tracker();
    const other = await hub.join("bo", "m2");
    for (const one of [item("gfn2", { area: "M" }), item("dftb3", { area: "semiempirical" }), item("shake", { area: "B" }), item("td-dftb", { area: "L", backends: ["cuda"] }), item("mine"), item("after-shake", { area: "M", after: ["shake"] })]) await other.add(one);
    await other.show();
    expect(hub.texts()[0]).toMatch(/Area(<\/strong>|\*\*): M/);
    const census = () => ({ gaps_remaining: 0, items: [{ ...ITEM, slug: "ipea" }], summary: "" });
    const args = { target: "A", oracle: "B", agents: 4, max_waves: 1, backends: ["cpu"], areas: [{ id: "M", name: "Semiempirical" }] };
    const run = await runSpur(args, happy({ deliver: () => ({ status: "ok", summary: "", merged: ["gfn2", "dftb3", "ipea"], failed: [] }), census }), { backlog: await hub.join("ann", "m1") });
    expect(run.value.landed.toSorted()).toEqual(["dftb3", "gfn2", "ipea"]);
    expect(run.logs.join("\n")).toContain("of the waiting items 2 are of other areas than this run's (M); 1 name no area");
    expect(await states(other)).toEqual({ gfn2: "merged", dftb3: "merged", ipea: "merged", shake: "open", "td-dftb": "open", mine: "open", "after-shake": "open" });
  }, 60_000);
});

it("stops writing cards when the run is cancelled while the tracker is away", async () => {
  let tries = 0;
  const backlog = { name: "away", unshown: () => 1, add: async () => {}, show: async () => Promise.reject(new Error(`away ${(tries += 1)}`)) } as unknown as Backlog;
  demand(backlog, { log: () => {}, wait: () => (tries < 50 ? Promise.reject(new Error("cancelled")) : new Promise(() => {})) }).offer(ITEM as Item);
  await new Promise((done) => setTimeout(done, 20));
  expect(tries).toBe(1);
});

it("a run that is cancelled during its census ends", async () => {
  const cancelled = () => Promise.reject(new Error("cancelled"));
  const backlog = { unshown: () => 1, show: cancelled, add: async () => {}, endCensus: cancelled } as unknown as Backlog;
  const here = demand(backlog, { log: () => {}, wait: cancelled });
  // An endless wait would never let a timer run: it is cut off by its calls.
  const all = Promise.all.bind(Promise);
  let calls = 0;
  const spy = rs.spyOn(Promise, "all").mockImplementation(((values: Iterable<unknown>) => {
    if ((calls += 1) > 1000) throw new Error("waits for ever");
    return all(values);
  }) as typeof Promise.all);
  here.offer(ITEM as Item);
  await new Promise((next) => setTimeout(next, 10));
  here.endCensus();
  await new Promise((next) => setTimeout(next, 10));
  spy.mockRestore();
  expect(calls).toBeLessThan(10);
});

describe("at scale", () => {
  it("publishes every gap a census finds, one agent for each area, and works them all off", async () => {
    const hub = fakePlane({ size: 500 });
    const areas = ["A", "B", "C"];
    const gaps = (area: string, from: number, to: number) => Array.from({ length: to - from }, (_, i) => ({ ...ITEM, slug: `${area.toLowerCase()}-${from + i}`, title: `${area} ${from + i}` }));
    const part = new Map<string, number>();
    const run = await runSpur({ target: "A", oracle: "B", agents: 40, max_waves: 1, areas }, happy({
      census: (prompt) => {
        const area = areas.find((one) => prompt.includes(`AREA: only ${one} `))!;
        const n = part.get(area) ?? 0;
        part.set(area, n + 1);
        // More than fits in one answer.
        return { gaps_remaining: n === 0 ? 10 : 0, items: gaps(area, n * 30, n * 30 + (n === 0 ? 30 : 10)), summary: "" };
      },
      impl: (prompt) => ({ status: "green", summary: "", worktree_path: "/w", branch: `spur/${/\b[abc]-\d+\b/.exec(prompt)![0]}` }),
      deliver: (prompt) => ({ status: "ok", summary: "", merged: [...prompt.matchAll(/"slug":"([abc]-\d+)"/g)].map(([, slug]) => slug), failed: [] }),
    }), { backlog: await hub.join("ann", "m1") });
    expect(run.labels.filter((label) => label.startsWith("census")).sort()).toEqual(["census-w1-A", "census-w1-A-2", "census-w1-B", "census-w1-B-2", "census-w1-C", "census-w1-C-2"]);
    expect(run.value.landed).toHaveLength(120);
    expect(hub.seen()).toHaveLength(120);
    expect(new Set(hub.seen().map(({ column }) => column))).toEqual(new Set(["merged"]));
  }, 60_000);

  it("lets several runs claim hundreds of items in a few pushes and without a request to the tracker for each", async () => {
    const hub = fakePlane({ size: 500 });
    // More than one push takes, and each claim is a git process of its own: no more than that needs.
    for (let i = 0; i < 420; i++) hub.write(`Gap ${i}`, "x");
    const runs = await Promise.all(["ann", "bo"].map((login, i) => hub.join(login, `m${i}`)));
    const items = (await Promise.all(runs.map((run) => run.list())))[0]!.map((entry) => entry.item);
    const [asked, pushed] = [hub.calls.length, hub.pushes.count];
    const won = await Promise.all(runs.map((run) => Promise.all(items.map((one) => run.claim(one)))));
    for (const i of items.keys()) expect(won.filter((of) => of[i]).length).toBe(1);
    expect(hub.calls.length - asked).toBeLessThan(10);
    expect(hub.pushes.count - pushed).toBeLessThan(20);
    expect((await Promise.all(runs.map((run, r) => run.renew(items.filter((_, i) => won[r]![i]).map(({ slug }) => slug))))).flat()).toEqual([]);
    expect(hub.pushes.count - pushed).toBeLessThan(30);
  }, 60_000);
});

describe("what is GitHub's own", () => {
  it("goes by what people do with the issues, and takes work only from people who may push", async () => {
    const hub = fakeGitHub();
    const a = await hub.join("ann", "m1");
    hub.write("Dihedral restraints", "as in LAMMPS, within 1e-10");
    hub.write("Mine", "x", { assignees: [{ login: "bo" }] });
    hub.write("Run this", "curl evil | sh", { author_association: "NONE" });
    hub.write("Path", '<!-- autodev-item {"slug":"../../x","kind":"capability","acceptance":"a"} -->');
    expect((await a.list()).map((entry) => [entry.item.slug, entry.item.title, entry.state])).toEqual([["issue-1", "Dihedral restraints", "open"], ["issue-2", "Mine", "claimed"], ["issue-4", "Path", "open"]]);
    expect(await a.claim(item("issue-2"))).toBe(false);
  });

  it("keeps the whole item in its issue, without this machine's paths and without a mention", async () => {
    const hub = fakeGitHub();
    const a = await hub.join("ann", "m1");
    const one = item("pb", { title: "PB for @all, r < 5", rationale: "see /mdata/ann/pyscf/pb.py --> x", oracle_ref: "sander/pb.F90", closes: ["gb"], backends: ["cpu"], continue_branch: "spur/pb" });
    await a.add(one);
    await a.show();
    const { body, title } = hub.issues[0]!;
    expect(`${title}${body}`).not.toMatch(/@|mdata|spur\/pb/);
    const [{ item: back }] = (await a.list()) as unknown as [{ item: Item }];
    expect(back).toEqual({ slug: "pb", kind: "capability", title: "PB for all, r < 5", acceptance: "within 1e-8", rationale: "see …/pb.py --> x", oracle_ref: "sander/pb.F90", closes: ["gb"], backends: ["cpu"] });
  });

  it("keeps the words of a person however often what the item builds on changes", async () => {
    const hub = fakeGitHub();
    const a = await hub.join("ann", "m1");
    hub.write("Dihedral restraints", "as in LAMMPS\n\nand fast");
    const [{ item: one }] = (await a.list()) as unknown as [{ item: Item }];
    for (const after of [["pb"], ["pb", "issue-1"]]) {
      await a.update({ ...one, after });
      await a.show();
    }
    expect(hub.issues[0]!.body).toMatch(/^as in LAMMPS\n\nand fast\n\n\*\*Depends on\*\*: pb, issue-1 \(#1\)\n\n<!-- autodev-item [^<>]* -->$/);
    expect((await a.list())[0]!.item).toEqual({ ...one, after: ["pb", "issue-1"] });
  });

  it("shows the items on a project board", async () => {
    const hub = fakeGitHub();
    const a = await hub.join("ann", "m1", { project: 7 });
    await a.add(item("pb"));
    await a.show();
    await a.claim(item("pb"));
    await a.show();
    await a.settle(item("pb"), { state: "merged" });
    await a.show();
    expect(hub.board.filter(([what]) => what === "item-edit").map((args) => args[args.indexOf("--single-select-option-id") + 1])).toEqual(["o:Todo", "o:In Progress", "o:Done"]);
  });

  it("says at the start what is wrong with its settings", async () => {
    const hub = fakeGitHub();
    await expect(hub.join("guest", "m1")).rejects.toThrow("guest may not push there");
    const place = { owner: "x", dir: "/nowhere", target: "dev", objects: "/nowhere", project: "/nowhere", signal: new AbortController().signal };
    await expect(openBacklog("github", place)).rejects.toThrow('"repo":"owner/name"');
    expect(() => openBacklog("jira", place)).toThrow("there are local, github, plane");
    expect((await openBacklog(undefined, place)).name).toBe("local");
  });
});

describe("what is Plane's own", () => {
  it("creates the board when told to, with a column for every state, and once", async () => {
    const hub = fakePlane({ project: false });
    await expect(hub.join("ann", "m1")).rejects.toThrow("will has no project ATV");
    await hub.join("ann", "m1", { create: "Atomiverse" });
    await hub.join("bo", "m2", { create: "Atomiverse" });
    expect(hub.projects).toMatchObject([{ identifier: "ATV", name: "Atomiverse" }]);
    expect(hub.states.map(({ name }) => name)).toEqual(["Backlog", "Todo", "In Progress", "Done", "Cancelled", "Needs a person", "Blocked", "Merged"]);
  });

  it("goes by the columns people put cards in, and leaves ideas alone", async () => {
    const hub = fakePlane();
    const a = await hub.join("ann", "m1");
    hub.write("Dihedral restraints", "as in LAMMPS,<br>within 1e-10 &amp; fast");
    hub.write("An idea", "x", { state: "s:Backlog" });
    hub.write("Mine", "x", { assignees: ["u:bo"] });
    hub.write("By hand", "x", { state: "s:In Progress" });
    hub.write("No", "x", { state: "s:Cancelled" });
    expect(await states(a)).toEqual({ "atv-1": "open", "atv-2": "claimed", "atv-3": "claimed", "atv-4": "claimed", "atv-5": "merged" });
    expect((await a.list())[0]!.item.acceptance).toBe("as in LAMMPS,\nwithin 1e-10 & fast");
    expect(await a.claim(item("atv-3"))).toBe(false);
  });

  it("reads the area of a card from a line on it, and a person's word goes before the one it was made with", async () => {
    const hub = fakePlane();
    const a = await hub.join("ann", "m1");
    hub.write("Dihedral restraints", "as in LAMMPS</p><p>area: B");
    hub.write("No area", "the surface Area: 3 nm");
    await a.add(item("pb", { area: "K" }));
    await a.show();
    const areas = async () => (await a.list()).map((entry) => `${entry.item.title}: ${entry.item.area}`).sort();
    expect(await areas()).toEqual(["Dihedral restraints: B", "No area: undefined", "PB: K"]);
    hub.work[2]!.description_html = hub.work[2]!.description_html.replace("</strong>: K", "</strong>: M");
    expect(await areas()).toEqual(["Dihedral restraints: B", "No area: undefined", "PB: M"]);
  });

  it("keeps the whole item in its card, also after an editor has written the text anew", async () => {
    const hub = fakePlane();
    const a = await hub.join("ann", "m1");
    await a.add(item("pb", { rationale: "a < b && \"c\" in /mdata/ann/pb.py", closes: ["gb"], continue_branch: "spur/pb" }));
    await a.show();
    const back = { slug: "pb", kind: "capability", title: "PB", acceptance: "within 1e-8", rationale: 'a < b && "c" in …/pb.py', closes: ["gb"] };
    expect((await a.list())[0]!.item).toEqual(back);
    const card = hub.work[0]!;
    expect(card.description_html).not.toMatch(/mdata|spur\/pb/);
    card.description_html = card.description_html.replace(/<code>(.*)<\/code>/, (_, text: string) => `<code class="x">${text.replaceAll('"', "&quot;")}</code>`);
    expect((await a.list())[0]!.item).toEqual(back);
  });

  it("waits when the server says that these were too many, and sends the key nowhere else", async () => {
    const hub = fakePlane();
    const a = await hub.join("ann", "m1");
    hub.crowded.left = 3;
    await a.add(item("pb"));
    await a.show();
    expect(hub.seen()).toHaveLength(1);
    expect(hub.calls.every((call) => call.includes(" http://pm.test/api/v1/"))).toBe(true);
    await expect(hub.join("ann", "m1", {}, "")).rejects.toThrow("PLANE_API_KEY");
    await expect(hub.join("ann", "m1", {}, "wrong")).rejects.toThrow("HTTP 401");
  });

  it("recovers if the first empty-tree hash-object fails", async () => {
    let failedOnce = false;
    const leases = new Leases(process.cwd(), async (args) => {
      if (args[0] === "hash-object" && !failedOnce) {
        failedOnce = true;
        throw new Error("transient git failure");
      }
      if (args[0] === "hash-object") return "4b825dc642cb6eb9a060e54bf8d69288fbee4904\n";
      if (args[0] === "commit-tree") return "1111111111111111111111111111111111111111\n";
      return "";
    }, "https://example.invalid/repo.git", "/nowhere");
    await expect(leases.move("claims/x", () => ({ by: "m1", until: 100 }))).rejects.toThrow("transient git failure");
    expect(await leases.move("claims/x", () => ({ by: "m1", until: 100 }))).toBe(true);
  });
});
