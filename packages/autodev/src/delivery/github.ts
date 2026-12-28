import type { Measurement } from "../benchmark/study.js";
import type { Manifest, Policy } from "../benchmark/gates.js";
import type { Patch, Repository } from "../core/repository.js";
import { command, readRemote } from "../core/process.js";

export interface Pull {
  repo: string;
  number: number;
  url: string;
  headSha: string;
  branch: string;
}
export interface Publication {
  base: string;
  head: string;
  patches: Patch[];
  measured: Measurement;
  manifest: Manifest;
  policy: Policy;
  runId: string;
  response?: string;
  compatibility?: string;
}
export interface Delivery {
  publish(data: Publication, prior?: Pull): Promise<Pull>;
}
const pct = (n: number) => (n * 100).toFixed(2) + "%";
export const prose = (s: string) =>
  s
    .replace(/[@#\p{Cc}]/gu, " ")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 1800);

export function pullBody(data: Publication): string {
  const { base, head, patches, measured, manifest, policy } = data;
  const { verdict, evidence } = measured;
  const env = manifest.environment;
  const timing = verdict.comparisons.length > 0;
  if (!verdict.ok || verdict.head !== head) throw new Error("Cannot publish an unverified revision");
  const rows = [
    "## Change",
    "",
    ...patches.map((p) => prose(p.mechanism)),
    "",
    "## Correctness and compatibility",
    "",
    ...(data.compatibility ? [prose(data.compatibility), ""] : []),
    "The independent reference was " + manifest.oracle + ".",
    "",
    ...verdict.tests.map((t) => `- ${t.name} passed ${t.passed} tests with no failures or skips.`),
    ...manifest.cases.map(
      (c) => `- ${c.id} (${c.role}) used maximum absolute tolerances ${JSON.stringify(c.tolerances)}.`,
    ),
  ];
  if (timing) {
    rows.push(
      "",
      "## End-to-end wall time",
      "",
      `Compared ${verdict.baseline} with ${head} in fresh processes. One warm-up pair per case preceded ${policy.pairs} alternating AB/BA pairs. The change is the median of paired time savings (1 − candidate/base), with a 95% percentile interval from 10,000 resamples of pairs. Columns in ms show separate medians.`,
      "",
      "| Input | Baseline ms | Candidate ms | Saving | 95% interval |",
      "| --- | ---: | ---: | ---: | ---: |",
    );
    for (const row of verdict.comparisons) {
      rows.push(
        `| ${row.caseId} (${row.role}) | ${row.beforeMs.toFixed(2)} | ${row.afterMs.toFixed(2)} | ${pct(row.reduction)} | ${row.ci95.map(pct).join(" to ")} |`,
      );
    }
    rows.push(
      "",
      ...verdict.comparisons.map(
        (row) => "- " + row.caseId + " maximum errors across both binaries were " + JSON.stringify(row.maxErrors) + ".",
      ),
    );
  }
  rows.push(
    "",
    "## Reproduction",
    "",
    `${env.hardware}, ${env.compiler}, ${env.flags}, ${env.threads}.`,
    manifest.reproduction ??
      "Use the independently installed " + manifest.workload + " adapter with the settings above.",
    "",
    "PR base " + base + ". Verified head " + head + ".",
    "",
    "Evidence SHA-256 `" + evidence.sha256 + "`.",
    "",
    "Workload contract SHA-256 `" + verdict.contract + "`.",
  );
  if (verdict.rawTimes) {
    rows.push(
      "",
      "<details><summary>Raw paired observations in milliseconds, excluding warm-ups</summary>",
      "",
      "Each pair lists baseline then candidate. The order of execution alternated.",
      "",
    );
    for (const [key, pairs] of Object.entries(verdict.rawTimes)) {
      rows.push("- " + key + " " + pairs.map(([a, b]) => "(" + a!.toFixed(3) + ", " + b!.toFixed(3) + ")").join(", "));
    }
    rows.push("", "</details>");
  }
  if (data.response) rows.push("", "## Review follow-up", "", prose(data.response));
  rows.push(
    "",
    "## AI assistance",
    "",
    "Tack AutoDev used a coding model to inspect the source and propose the change. An external evaluator built the pinned revisions and checked the results. The measurements apply to the inputs and host described above.",
  );
  return rows.join("\n");
}

export class GitHub implements Delivery {
  constructor(private repo: Repository) {}
  private async api(method: string, path: string, payload?: Record<string, string>) {
    const fetch = () =>
      command(
        "gh",
        [
          "api",
          "--hostname",
          "github.com",
          "--method",
          method,
          "repos/" + this.repo.config.target + path,
          ...(payload ? ["--input", "-"] : []),
        ],
        {
          cwd: this.repo.config.checkout,
          signal: this.repo.signal,
          input: payload ? JSON.stringify(payload) : undefined,
        },
      );
    return JSON.parse(await (method === "GET" ? readRemote(fetch, this.repo.signal) : fetch()));
  }
  async publish(data: Publication, prior?: Pull): Promise<Pull> {
    const { target, branch: base, publish } = this.repo.config;
    const branch = "autodev/" + data.runId;
    if (!publish || (prior && (prior.repo !== target || prior.branch !== branch)))
      throw new Error("Unexpected PR target");
    const title = prose(data.patches[0]!.title).slice(0, 110);
    const body = pullBody(data);
    await this.repo.checkBranch(data.base);
    if (prior) {
      const current = await this.api("GET", "/pulls/" + prior.number);
      if (
        current.head.sha !== prior.headSha ||
        current.head.ref !== branch ||
        current.state !== "open" ||
        current.base.ref !== base
      )
        throw new Error("Stale PR. Review the new head first.");
      await this.repo.git(["merge-base", "--is-ancestor", prior.headSha, data.head]);
    }
    const ref = "refs/heads/" + branch;
    const remoteHead = async () =>
      (await readRemote(() => this.repo.git(["ls-remote", "origin", ref]), this.repo.signal)).trim().split(/\s/)[0];
    const remote = await remoteHead();
    if (remote !== (prior?.headSha ?? "")) throw new Error("Remote branch changed before delivery");
    try {
      await this.repo.git(["push", "origin", data.head + ":" + ref]);
    } catch (error) {
      if ((await remoteHead()) !== data.head) throw error;
    }
    let pr;
    try {
      pr = prior
        ? await this.api("PATCH", "/pulls/" + prior.number, { body })
        : await this.api("POST", "/pulls", { title, body, head: branch, base });
    } catch (error) {
      // A lost response may still have created the PR. Reconcile by its
      // unique branch and evidence, without repeating a write.
      const owner = target.split("/")[0]!;
      const matches = await this.api("GET", "/pulls?state=open&head=" + encodeURIComponent(owner + ":" + branch));
      if (matches.length !== 1 || matches[0].body !== body) throw error;
      pr = matches[0];
    }
    if (
      !pr.body?.includes(data.measured.evidence.sha256) ||
      pr.head.sha !== data.head ||
      pr.head.ref !== branch ||
      pr.base.ref !== base ||
      pr.state !== "open" ||
      (prior && prior.number !== pr.number)
    ) {
      throw new Error("GitHub did not confirm the verified PR head");
    }
    return { repo: target, number: pr.number, url: pr.html_url, headSha: pr.head.sha, branch };
  }
}
