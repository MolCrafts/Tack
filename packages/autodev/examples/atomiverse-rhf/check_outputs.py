"""Recheck every observed energy and force against the frozen PySCF files.

Run python3 check_outputs.py GOLD_DIR MEASUREMENT_JSON after tack autodev audit.
Only the standard library is needed. This never runs a candidate executable.
"""
import hashlib
import json
import math
from pathlib import Path
import sys


def require(ok, message):
    if not ok:
        raise ValueError(message)


def check(gold, measurement):
    req, data = measurement["input"], measurement["data"]
    require(req["workload"] == "rhf-forces" and data["op"] == "measure", "expected RHF timing evidence")
    require(len(data["samples"]) == len(req["trials"]) > 0, "missing samples")
    summary = {}
    cases = {case["id"]: case for case in req["manifest"]["cases"]}
    require(set(cases) == {"aspirin", "ring"}, "unexpected workload")
    for name, case in cases.items():
        inputs = (gold / (name + ".in")).read_bytes()
        oracle = (gold / (name + ".json")).read_bytes()
        require(hashlib.sha256(inputs).hexdigest() == case["inputHash"], "input digest mismatch")
        require(hashlib.sha256(oracle).hexdigest() == case["oracleHash"], "reference digest mismatch")
        ref = json.loads(oracle)
        size = 3 * int(inputs.splitlines()[0])
        require(len(ref["forcesHaBohr"]) == size, "incomplete reference forces")
        limits = case["tolerances"]
        require(limits == {"energyHa": 1e-7, "forceHaBohr": 1e-5}, "tolerance changed")
        iterations, rows, worst_energy, worst_force = set(), 0, 0.0, 0.0
        for t, r in zip(req["trials"], data["samples"], strict=True):
            require(all(t[k] == r[k] for k in ("caseId", "round", "sha")), "mismatched sample")
            if r["caseId"] != name:
                continue
            rows += 1
            iterations.add(r["iterations"])
            require(type(r["iterations"]) is int and 1 <= r["iterations"] <= 200, "invalid SCF iterations")
            require(len(r["forcesHaBohr"]) == size, "incomplete force output")
            energy = abs(r["energyHa"] - ref["energyHa"])
            forces = [abs(a - b) for a, b in zip(r["forcesHaBohr"], ref["forcesHaBohr"], strict=True)]
            require(all(math.isfinite(v) for v in [energy, *forces]), "non-finite output")
            # The recorded upper bound also includes the eV result converted to Ha.
            require(energy <= r["errors"]["energyHa"] <= limits["energyHa"], "energy mismatch")
            require(max(forces) == r["errors"]["forceHaBohr"] <= limits["forceHaBohr"], "force mismatch")
            worst_energy = max(worst_energy, energy)
            worst_force = max(worst_force, max(forces))
        require(len(iterations) == 1 and rows >= 16, "inconsistent SCF iterations or incomplete schedule")
        summary[name] = dict(samples=rows, iterations=iterations.pop(), componentsPerSample=size,
                             maxEnergyErrorHa=worst_energy, maxForceErrorHaBohr=worst_force)
    return summary


if __name__ == "__main__":
    print(json.dumps(check(Path(sys.argv[1]), json.loads(Path(sys.argv[2]).read_bytes())), indent=2))
