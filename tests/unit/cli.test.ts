import { describe, expect, it } from "@rstest/core";
import { CommanderError } from "commander";
import { DEFAULT_RUN_PROFILE, DEFAULT_WEB_PROFILE, parseTackArgs } from "../../packages/tack/src/cli.js";

describe("parseTackArgs", () => {
  it("resolves bare invocation to help, and the version flag and command to version", () => {
    expect(parseTackArgs([])).toEqual({ mode: "help" });
    expect(parseTackArgs(["-V"])).toEqual({ mode: "version" });
    expect(parseTackArgs(["version"])).toEqual({ mode: "version" });
  });

  it("parses run with Tack flags first and forwards the rest verbatim", () => {
    expect(parseTackArgs(["run", "--profile", "x", "--patch", "a.yml", "--patch", "b.yml", "--json", "hi", "-"])).toEqual({
      mode: "run",
      profile: "x",
      patches: ["a.yml", "b.yml"],
      args: ["--json", "hi", "-"],
    });
  });

  it("hands --json and --session-id back to the local app", () => {
    expect(parseTackArgs(["run", "--session-id", "abc", "--json", "hi"])).toEqual({
      mode: "run", profile: DEFAULT_RUN_PROFILE, patches: [], args: ["--json", "--session-id", "abc", "hi"],
    });
  });

  it("defaults the run profile and forwards --help to the app", () => {
    expect(parseTackArgs(["run", "--help"])).toEqual({ mode: "run", profile: DEFAULT_RUN_PROFILE, patches: [], args: ["--help"] });
  });

  it("stops parsing Tack flags at the first app token", () => {
    // `--profile` after an app token belongs to the app, not Tack.
    expect(parseTackArgs(["run", "hello", "--profile", "x"])).toEqual({
      mode: "run",
      profile: DEFAULT_RUN_PROFILE,
      patches: [],
      args: ["hello", "--profile", "x"],
    });
  });

  it("parses doctor options", () => {
    expect(parseTackArgs(["doctor"])).toEqual({ mode: "doctor", profile: DEFAULT_RUN_PROFILE, dumpConfig: false, tools: false });
    expect(parseTackArgs(["doctor", "--dump-config", "--profile", "supervise"])).toEqual({ mode: "doctor", profile: "supervise", dumpConfig: true, tools: false });
    expect(parseTackArgs(["doctor", "--tools"])).toEqual({ mode: "doctor", profile: DEFAULT_RUN_PROFILE, dumpConfig: false, tools: true });
  });

  it("forwards web app arguments and defaults the web profile", () => {
    expect(parseTackArgs(["web", "--port", "0", "--no-open"])).toEqual({
      mode: "web",
      profile: DEFAULT_WEB_PROFILE,
      patches: [],
      args: ["--port", "0", "--no-open"],
    });
    expect(parseTackArgs(["web", "--help"])).toEqual({ mode: "web", profile: DEFAULT_WEB_PROFILE, patches: [], args: ["--help"] });
  });

  it("rejects an unknown command and a repeated profile", () => {
    expect(() => parseTackArgs(["frobnicate"])).toThrow(CommanderError);
    expect(() => parseTackArgs(["run", "--profile", "a", "--profile", "b"])).toThrow(CommanderError);
  });
});

describe("parseTackArgs plugin", () => {
  // add, remove, enable and disable share one parser; add stands for them.
  it("parses the package actions and list, on the default profile or another", () => {
    expect(parseTackArgs(["plugin", "add", "a", "./b.tgz"])).toEqual({ mode: "plugin", action: "add", profile: DEFAULT_RUN_PROFILE, names: ["a", "./b.tgz"] });
    expect(parseTackArgs(["plugin", "add", "a", "--profile", "supervise"])).toEqual({ mode: "plugin", action: "add", profile: "supervise", names: ["a"] });
    expect(parseTackArgs(["plugin", "list"])).toEqual({ mode: "plugin", action: "list", profile: DEFAULT_RUN_PROFILE, names: [] });
    expect(parseTackArgs(["plugin", "list", "--profile", "supervise"])).toEqual({ mode: "plugin", action: "list", profile: "supervise", names: [] });
  });

  it("requires a package for a package action", () => {
    expect(() => parseTackArgs(["plugin", "add"])).toThrow(CommanderError);
  });
});

describe("parseTackArgs models", () => {
  it("parses model commands", () => {
    expect(parseTackArgs(["model"])).toEqual({ mode: "model", action: "show" });
    expect(parseTackArgs(["model", "list", "--provider", "anthropic"])).toEqual({ mode: "model", action: "list", provider: "anthropic" });
    expect(parseTackArgs(["model", "use", "openrouter/meta/llama", "--profile", "supervise"])).toEqual({
      mode: "model",
      action: "use",
      selection: "openrouter/meta/llama",
      profile: "supervise",
    });
  });

  it("parses provider routes, built-in and custom", () => {
    expect(parseTackArgs(["provider", "add", "anthropic", "--api-key-env", "ANTHROPIC_API_KEY"])).toEqual({
      mode: "provider",
      action: "add",
      id: "anthropic",
      route: { apiKeyEnv: "ANTHROPIC_API_KEY" },
    });
    expect(
      parseTackArgs(["provider", "add", "gw", "--api", "openai-completions", "--base-url", "https://x/v1", "--model", "m1", "--model", "m2"]),
    ).toEqual({
      mode: "provider",
      action: "add",
      id: "gw",
      route: { api: "openai-completions", baseURL: "https://x/v1", models: [{ id: "m1" }, { id: "m2" }] },
    });
  });

  it("rejects an incomplete or unknown custom endpoint", () => {
    expect(() => parseTackArgs(["provider", "add", "gw", "--base-url", "https://x/v1"])).toThrow(CommanderError);
    expect(() => parseTackArgs(["provider", "add", "gw", "--api", "grpc", "--base-url", "u", "--model", "m"])).toThrow(CommanderError);
  });

  it("parses auth and run --model", () => {
    expect(parseTackArgs(["auth", "set", "OPENAI_API_KEY"])).toEqual({ mode: "auth", action: "set", ref: "OPENAI_API_KEY" });
    expect(parseTackArgs(["auth"])).toEqual({ mode: "auth", action: "status", refs: [] });
    expect(parseTackArgs(["run", "--model", "openai/gpt-5", "hi"])).toEqual({
      mode: "run",
      profile: DEFAULT_RUN_PROFILE,
      patches: [],
      args: ["hi"],
      model: "openai/gpt-5",
    });
  });
});
