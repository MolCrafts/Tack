set -eu
python3 -I - <<'PY'
from pathlib import Path
numbers = [int(v) for f in Path('inputs').glob('*.txt') for v in f.read_text().splitlines()]
expected = {'total.txt': sum(numbers), 'count.txt': len(numbers)}
files = list(Path('outputs').iterdir())
ok = len(files) == 2 and all(p.name in expected and p.is_file() and not p.is_symlink() and p.stat().st_size < 64 and p.read_bytes() == f'{expected[p.name]}\n'.encode() for p in files)
Path('/logs/verifier/reward.txt').write_text(str(int(ok)))
PY
