"""Prepare inputs and independent scientific references before AutoDev can edit."""
import json
import math
import os
from pathlib import Path
import sys

for name in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS"):
    os.environ[name] = "1"

import numpy as np
import pyscf
from pyscf import gto, scf
import rdkit
from rdkit import Chem
from rdkit.Chem import AllChem


def aspirin():
    m = Chem.AddHs(Chem.MolFromSmiles("CC(=O)Oc1ccccc1C(=O)O"))
    params = AllChem.ETKDGv3()
    params.randomSeed = 71591
    if AllChem.EmbedMolecule(m, params) or AllChem.MMFFOptimizeMolecule(m, maxIters=1000):
        raise RuntimeError("independent geometry generation failed")
    return [[a.GetAtomicNum(), *m.GetConformer().GetAtomPosition(a.GetIdx())] for a in m.GetAtoms()]


def hexamer():
    # A non-planar hydrogen-bonded ring, generated independently in angstrom.
    atoms = []
    for i in range(6):
        a = 2 * math.pi * i / 6
        center = 3.0 * np.array([math.cos(a), math.sin(a), 0.0])
        angle = a + 2 * math.pi / 3
        v = np.array([math.cos(angle), math.sin(angle), 0.0])
        w = np.array([0, 0, (-1)**i])
        t = math.radians(104.52)
        atoms.extend([[8, *center], [1, *(center + 0.9572*v)],
                      [1, *(center + 0.9572*(math.cos(t)*v + math.sin(t)*w))]])
    return atoms


def oracle(atoms):
    m = gto.M(atom=[(z, xyz) for z, *xyz in atoms], unit="Angstrom", spin=0,
              charge=0, basis="sto-3g", verbose=0)
    mf = scf.RHF(m)
    mf.conv_tol = 1e-12
    mf.conv_tol_grad = 1e-9
    mf.max_cycle = 200
    e = mf.kernel()
    if not mf.converged:
        raise RuntimeError("PySCF failed to converge")
    forces = -mf.nuc_grad_method().kernel()
    return dict(energyHa=e, forcesHaBohr=forces.ravel().tolist())


def main(out):
    out.mkdir(exist_ok=True)
    for name, atoms in [("aspirin", aspirin()), ("ring", hexamer())]:
        text = str(len(atoms)) + "\n" + "".join(" ".join(map(str, row)) + "\n" for row in atoms)
        (out / (name + ".in")).write_text(text)
        ref = dict(pyscf=pyscf.__version__, rdkit=rdkit.__version__, **oracle(atoms))
        (out / (name + ".json")).write_text(json.dumps(ref, allow_nan=False, indent=2) + "\n")
        print(name, ref["energyHa"], flush=True)


if __name__ == "__main__":
    main(Path(sys.argv[1]))
