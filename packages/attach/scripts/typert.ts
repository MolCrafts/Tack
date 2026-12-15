/**
 * Generate this package's Typert contracts: `lib/typert.host.js`, which DSH's
 * typert loader registers so the Gateway can serve `attach.*`, and
 * `lib/typert.remote-client.js` for browser and plugin callers.
 *
 * The generator analyzes a `packages/` workspace, so the Remote class, its
 * contract and the installed protocol declarations are staged under
 * `.typert/` with one symbol identity for the decorators. `--check` fails
 * when the committed build would differ.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { WorkspaceTypertGenerator } from "@deepseek-ai/dsh-typert-generator";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { name: string; peerDependencies: Record<string, string>; exports: Record<string, unknown> };
const manifestExports = manifest.exports;
const stage = join(root, ".typert");
const protocolManifestPath = fileURLToPath(import.meta.resolve("@deepseek-ai/dsh-typert-protocol/package.json"));
const protocolManifest = JSON.parse(readFileSync(protocolManifestPath, "utf8")) as { name: string; version: string; types: string };
if (protocolManifest.version !== manifest.peerDependencies["@deepseek-ai/dsh-typert-protocol"]) throw new Error("Typert must match the pinned DSH version");

const compilerOptions = {
  target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", strict: true,
  skipLibCheck: true, types: ["node"], lib: ["ES2022", "DOM", "ESNext.Disposable"],
};
const json = (path: string, value: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
};

rmSync(stage, { recursive: true, force: true });
const protocol = join(stage, "packages", "typert-protocol");
cpSync(dirname(resolve(dirname(protocolManifestPath), protocolManifest.types)), join(protocol, "src"), { recursive: true });
json(join(protocol, "package.json"), { name: protocolManifest.name, version: protocolManifest.version, private: true, type: "module" });
json(join(protocol, "tsconfig.json"), {
  compilerOptions: { ...compilerOptions, composite: true, declaration: true, emitDeclarationOnly: true, outDir: "lib/types" },
  include: ["src"],
});
const pkg = join(stage, "packages", "attach");
json(join(pkg, "package.json"), {
  name: manifest.name, version: "0.0.0", private: true, type: "module", files: ["lib/typert.host.js", "lib/typert.host.d.ts", "lib/typert.remote-client.js", "lib/typert.remote-client.d.ts"],
  exports: {
    // "./remote" is reserved by the generator for the client artifact; any other subpath is analyzed.
    "./attach-remote": { types: "./lib/types/remote.d.ts", default: "./lib/remote.js" },
    "./contract": { types: "./lib/types/contract.d.ts", default: "./lib/contract.js" },
    "./typert": manifestExports["./typert"],
    "./remote": manifestExports["./remote"],
  },
});
json(join(pkg, "tsconfig.json"), {
  compilerOptions: {
    ...compilerOptions, composite: true, declaration: true, emitDeclarationOnly: true,
    rootDir: "src", outDir: "lib/types", allowImportingTsExtensions: true,
    paths: { "@deepseek-ai/dsh-typert-protocol": ["../typert-protocol/src/index.d.ts"] },
  },
  include: ["src"],
});
for (const file of ["remote.ts", "contract.ts"]) cpSync(join(root, "src", file), join(pkg, "src", file));
json(join(stage, "tsconfig.host.json"), {
  compilerOptions: { ...compilerOptions, noEmit: true, allowImportingTsExtensions: true,
    paths: { "@deepseek-ai/dsh-typert-protocol": ["packages/typert-protocol/src/index.d.ts"] } },
  files: [], references: [{ path: "packages/attach" }, { path: "packages/typert-protocol" }],
});

const artifact = new WorkspaceTypertGenerator(stage).generate([manifest.name], ["host"])
  .find((value) => value.package === manifest.name && value.face === "host");
if (!artifact?.remote) throw new Error("The Typert generator produced no host and client contracts");
const output: Record<string, string> = {
  "typert.host.js": artifact.js, "typert.host.d.ts": artifact.dts,
  "typert.remote-client.js": artifact.remote.js, "typert.remote-client.d.ts": artifact.remote.dts,
};
for (const [name, source] of Object.entries(output)) {
  const target = join(root, "lib", name);
  if (process.argv.includes("--check")) {
    if (!existsSync(target) || readFileSync(target, "utf8") !== source) throw new Error(`Stale Typert contract: lib/${name}`);
  } else {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, source);
  }
}
rmSync(stage, { recursive: true, force: true });
console.log("OK: attach Typert host and client contracts");
