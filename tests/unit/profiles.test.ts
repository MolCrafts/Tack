import { describe, expect, it } from "@rstest/core";
import { brokenTemplate, reconcileTemplateBundles, RETIRED_BUNDLES } from "../../packages/tack/src/profiles.js";
import { HOST_PLANE, PROFILE_TEMPLATES } from "../../packages/tack/src/runtime/dsh.js";

const template = ["runtime-base", "runtime-app", "@tack/base", "@tack/run"];

describe("reconcileTemplateBundles", () => {
  it("leaves a correct profile alone", () => {
    expect(reconcileTemplateBundles([...template, "user-plugin"], template)).toBeUndefined();
  });

  it("restores missing template bundles in template order", () => {
    expect(reconcileTemplateBundles(["user-plugin", "runtime-app"], template)).toEqual([...template, "user-plugin"]);
  });

  it("drops duplicates", () => {
    expect(reconcileTemplateBundles([...template, "a", "a"], template)).toEqual([...template, "a"]);
  });

  it("drops the bundles Tack no longer ships, also from a profile without a template", () => {
    expect(reconcileTemplateBundles([...template, "@tack/workflows", "a"], template)).toEqual([...template, "a"]);
    expect(reconcileTemplateBundles(["a", "@tack/research-jobs"], [])).toEqual(["a"]);
  });
});

describe("the template bundles", () => {
  const all = new Set(Object.values(PROFILE_TEMPLATES).flat());

  it("each say what they do in a host-plane boot, and nothing else does", () => {
    // A bundle missing here would start its services behind every `tack model` and `tack auth`.
    expect(Object.keys(HOST_PLANE).sort()).toEqual([...all].sort());
    expect(RETIRED_BUNDLES.filter((name) => all.has(name))).toEqual([]);
  });

  it("must all load; a bundle the user added only warns", () => {
    const [name, bundles] = Object.entries(PROFILE_TEMPLATES)[0]!;
    expect(brokenTemplate(name, bundles, [{ packageName: "their-plugin", reason: "too old" }])).toBeUndefined();
    const text = brokenTemplate(name, bundles, [{ packageName: bundles[2]!, reason: "cannot resolve" }, { packageName: "their-plugin", reason: "too old" }]);
    expect(text).toContain(`${bundles[2]}: cannot resolve`);
    expect(text).not.toContain("their-plugin");
  });
});
