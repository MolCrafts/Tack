"""Independent public-API executable, numerical checks, process timing and profiling."""
from bisect import bisect_right
from collections import Counter
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shlex
import subprocess
import time

HERE = Path(__file__).resolve().parent
# Public API conversion factors for Å, eV and Hartree. The reference is in atomic units.
EV_HA = 27.211386245988
BOHR_PER_ANGSTROM = 1.8897261245650618


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def output(cmd, cwd=None):
    return subprocess.check_output(cmd, cwd=cwd, text=True)


def link(build, binary):
    rows = json.loads((build / "compile_commands.json").read_text())
    opts = shlex.split(next(r["command"] for r in rows if r["file"].endswith("/src/cpu/scf/rhf.cpp")))
    opts = opts[:opts.index("-o")]
    opts = [v for v in opts if not v.startswith("-include")]
    command = output(["ninja", "-t", "commands", "atv_tests"], build).splitlines()[-1]
    libs = shlex.split(command.split(" -o tests/atv_tests ", 1)[1].split(" &&")[0])
    libs = [item for item in libs if "libgtest" not in item]
    subprocess.run([*opts, "-no-pie", str(HERE / "probe.cpp"), "-o", binary, *libs], cwd=build, check=True)


def sample(binary, case, trial, profile=None):
    inp = (case.with_suffix(".in")).read_bytes()
    ref = json.loads(case.with_suffix(".json").read_bytes())
    cmd = [str(binary)] + ([str(profile)] if profile else [])
    env = {"OMP_NUM_THREADS":"1", "OPENBLAS_NUM_THREADS":"1", "MKL_NUM_THREADS":"1", "LANG":"C"}
    start = time.perf_counter_ns()
    result = subprocess.run(cmd, input=inp, capture_output=True, env=env, check=True, timeout=300)
    elapsed = time.perf_counter_ns() - start
    lines = [line.split() for line in result.stdout.decode().splitlines() if line.startswith("RHF ")]
    if len(lines) != 1 or not 1 <= int(lines[0][1]) <= 200:
        raise ValueError("incomplete SCF output")
    _, iterations, energy, ev, *forces = lines[0]
    observed = [float(f) / (EV_HA * BOHR_PER_ANGSTROM) for f in forces]
    if not all(math.isfinite(v) for v in [float(energy), float(ev), *observed]):
        raise ValueError("non-finite output")
    diff = [abs(x - y) for x,y in zip(observed, ref["forcesHaBohr"], strict=True)]
    errors = dict(energyHa=max(abs(float(energy)-ref["energyHa"]),
                               abs(float(ev)/EV_HA-ref["energyHa"])), forceHaBohr=max(diff))
    return dict(**trial, ns=elapsed, errors=errors, iterations=int(iterations),
                energyHa=float(energy), forcesHaBohr=observed)


def hotspots(binary, path):
    symbols = []
    for row in output(["nm", "-nS", "-C", binary]).splitlines():
        fields = row.split(maxsplit=3)
        if len(fields) == 4 and fields[2] in ("t", "T", "w", "W"):
            symbols.append((int(fields[0], 16), int(fields[1], 16), fields[3]))
    symbols.sort()
    addrs = [s[0] for s in symbols]
    counts = Counter()
    for line in path.read_text().splitlines():
        pc = int(line,16)
        i = bisect_right(addrs,pc) - 1
        if i < 0 or pc >= addrs[i]+symbols[i][1]:
            counts["shared library or unmapped"] += 1
        else:
            counts[re.sub(r"\s+", " ", symbols[i][2])[:210]] += 1
    if counts.total() < 50:
        raise ValueError("too few profile samples")
    rows = ["ITIMER_PROF (requested 1 ms period) on the full public RHF::forces call, %d samples" % counts.total()]
    for name, n in counts.most_common(15):
        rows.append(f"{100*n/counts.total():.1f}% ({n} samples) {name}")
    return "\n".join(rows)
