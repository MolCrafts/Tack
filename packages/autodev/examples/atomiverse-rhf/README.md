# Independent Atomiverse CPU benchmark

This example exercises a single public method, `cpu::scf::RHF::forces`.
The [AutoDev pipeline](../../../../docs/guide/autodev-pipelines.md) discovers
a gap in source, profiles a standalone client, proposes a change, then
rebuilds, tests and compares the pinned revisions. It uses no timings,
scripts, inputs or expected results from the target's benchmark suite.
The demo uses `["opt"]`. No feature implementation is required.

## 1. Prepare an isolated installation

The tested environment used Linux x86-64, GCC 13.3, CMake 4.5.1, Ninja,
binutils, C++20, OpenMP, a BLAS implementation, stable Rust, Python 3.12,
PySCF 2.15.1 and RDKit 2026.09.2. Build Tack with Node 24 and npm 11 using
`npm ci && npm run build` from the Tack repository. Use a dedicated,
trusted machine or container with an isolated user and a read-only model
provider. Native CMake builds and tests execute code from the two commits.

From this directory, set up an example under `/srv/demo`. Change all paths in
`adapter.json` and `settings.example.json` if you use a different root.
The checkout, evidence directory and evaluator are separate siblings. Do
not put secrets in the evaluator or settings.

```sh
export DEMO=/srv/demo
export EXAMPLE="$PWD"
mkdir -p "$DEMO/evidence" "$DEMO/evaluator"
git clone --branch dev https://github.com/MolCrafts/Atomiverse.git "$DEMO/Atomiverse"
git clone https://github.com/MolCrafts/molpy.git "$DEMO/molpy"
git -C "$DEMO/molpy" checkout --detach 2ba2b2d974d036da8823e13f4a6c9236bfe46f3f
cp adapter.json args.json "$DEMO/"
cp evaluate measure.py probe.cpp references.py "$DEMO/evaluator/"
cp settings.example.json "$DEMO/evaluator/settings.json"
chmod +x "$DEMO/evaluator/evaluate"
python3 -m venv "$DEMO/oracle"
"$DEMO/oracle/bin/python" -m pip install 'pyscf==2.15.1' 'rdkit==2026.9.2'
"$DEMO/oracle/bin/python" "$DEMO/evaluator/references.py" "$DEMO/evaluator/gold"
```

Set `core` in `settings.json` to a CPU in `os.sched_getaffinity(0)`. Point
`RUSTUP_HOME`, `CARGO_HOME` and `PATH` at the installed build toolchain.
The subprocess has a fresh HOME and a minimal environment. Use `jobs` for
compilation concurrency. Pin the recorded molpy revision and verify that
the checkout is clean. Each build uses `cpu-unit-hf` with benchmarks off.
Set optional `deps` to a CMake FetchContent cache with all seven source
directories (see `evaluate`) for disconnected configuration. Set optional
`cargoCache` only to a trusted matching Rust build cache. These dependencies
lie outside the evaluator digest. Freeze them and the compiler separately.
The example assumes the pinned revision's Ninja output format, test target
and static link commands. Other revisions may need a new adapter.

`references.py` makes explicit-H aspirin with ETKDGv3 seed 71591 and MMFF,
and a second, analytically generated water hexamer. PySCF computes a
neutral closed-shell STO-3G energy and negative analytic gradient at
each geometry. Coordinates are in angstrom. Energy and force checks use
Hartree and Hartree/Bohr, including conversion of the public eV and eV/Å
results. The runner requires convergence, matching SCF iteration counts,
all force components, and maximum absolute errors of 1e-7 Ha and 1e-5
Ha/Bohr. For a new search keep the holdout out of prompts, logs sent to
agents and the target checkout. Generate fresh inputs for future blind
evaluations once a workload has been disclosed.

## 2. Run AutoDev locally

Generate the server patch from the reviewed installation. Set a provider
with working credentials and read-only execution controls. Keep server
configuration outside the target checkout.

```sh
cd "$DEMO"
python3 - <<'PY' > autodev.patch.yml
import json
with open("adapter.json") as f:
    print("- id: tack-autodev\n  config:\n    adapters: " + json.dumps([json.load(f)]))
PY
tack web --patch "$DEMO/autodev.patch.yml"
```

In a second terminal, use the same Tack home and the registered checkout.

```sh
cd "$DEMO/Atomiverse"
tack autodev run --no-start --args-file "$DEMO/args.json" --follow
```

The checked-in example keeps delivery local. To enable upstream delivery
on a project you maintain, authenticate Git and `gh`, verify that `origin`
points to the configured repository and that HEAD equals `origin/dev`, and
set `publish` to `true` in the operator's adapter. Regenerate the patch.
Append the [dedicated review service](../../../../docs/guide/superagent.md#review-only-service-for-autodev)
to that patch before starting the server. For the user request, change
`deliver` to `"pr"` and add `"review": "superagent"`. These settings create
a real PR and commit-specific reviews. Leave them off for reproduction.

## 3. Reproduce an existing comparison

To reproduce [Atomiverse PR 49](https://github.com/MolCrafts/Atomiverse/pull/49),
fetch its Git objects, review the code and run a local comparison. This path
does not invoke any model, open a PR or require a running Tack server.
Run the script from the built Tack example, with `EXAMPLE` still pointing
there. Use the frozen gold files for an exact reference replay.

```sh
git -C "$DEMO/Atomiverse" fetch origin refs/pull/49/head
BASE=d27c54e266f347d5f8e2928d6536de68ab19f5ee
HEAD_SHA=4cb29fdf49312ab23c598453e4e36c99065f6f4c
node "$EXAMPLE/replay.mjs" "$DEMO/adapter.json" "$BASE" "$HEAD_SHA" > "$DEMO/comparison.json"
```

The host creates a new Molab execution and runs both builds, their unit
tests, and all interleaved pairs. It checks the JUnit XML and links a
separate client against the built library. Every timing includes process
startup, input, the whole force call and output. OpenMP and BLAS each have
one thread. The parent measures elapsed monotonic time. Profiling uses a
separate SIGPROF run during discovery. The adapter sets CPU affinity for
measurement. Never compare measurements collected under different
configurations or expect identical absolute timings on another host.

## 4. Audit without executing either revision

The following commands assume the measurement and contract JSON files from
the same execution. The published PR evidence digest binds the original
final verification. A new run gets a different digest. The first check
recomputes paired statistics and the acceptance decision, while the second
checks each energy and all Cartesian force components against the gold
files. The helper uses only the Python standard library.

```sh
tack autodev audit "$MEASUREMENT" --contract "$CONTRACT" --sha256 "$SHA256" --head "$HEAD_SHA"
python3 "$EXAMPLE/check_outputs.py" "$DEMO/evaluator/gold" "$MEASUREMENT"
```

One warm-up pair and seven measured pairs per geometry produce 32 client
processes. Compare the median per-pair fractional savings and 95%
bootstrap interval. The time columns are separate medians. A primary
saving below 5%, a primary interval reaching zero, or a confirmed holdout
slowdown above 3% prevents publication. These bounds are local demonstration
settings. They are not general scientific or performance guarantees.
