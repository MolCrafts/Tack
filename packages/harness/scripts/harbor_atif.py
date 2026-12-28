"""Convert a harness record directory to ATIF with Harbor's own converter, then validate it.

Run with a Python that has Harbor installed (`harbor` package):
    python -I harbor_atif.py <codex|claude-code> <record-dir> <out.json> [model]
Prints one JSON line: {"valid": bool, "errors": [...], "steps": n, "out": path}.
The record directory is Harbor's agent logs directory (transcripts under `sessions/`), with the
session's own facts in `session.json` when Tack kept it. Harbor converts the newest Codex rollout
it finds, which is a subagent's when the session had one, so it is shown a temporary copy of the
directory that holds the session's own rollout only.
"""
import json
import re
import shutil
import sys
import tempfile
from pathlib import Path

from harbor.utils.trajectory_validator import TrajectoryValidator


def converter(harness, logs_dir, model):
    if harness == "codex":
        from harbor.agents.installed.codex import Codex as Agent
    elif harness == "claude-code":
        from harbor.agents.installed.claude_code import ClaudeCode as Agent
    else:
        raise SystemExit(f"unknown harness {harness}")
    return Agent(logs_dir=logs_dir, model_name=model)


def session_id_of(record):
    """The session `session.json` names; None for a record without one (a compute job's logs)."""
    info = record / "session.json"
    return json.loads(info.read_text()).get("session_id") if info.exists() else None


def is_subagent(rollout):
    with rollout.open(encoding="utf-8") as handle:
        return re.search(r'"parent_thread_id":\s*"[^"]+"', handle.readline()) is not None


def own_rollout(record, session_id):
    """The rollout of the session itself, among those of its subagents."""
    rollouts = sorted((record / "sessions").rglob("rollout-*.jsonl"), key=lambda path: path.name)
    if session_id is not None:
        named = [path for path in rollouts if path.name.endswith(f"-{session_id}.jsonl")]
        return named[-1] if named else None
    roots = [path for path in rollouts if not is_subagent(path)]
    return roots[-1] if roots else None


def convert(harness, record, model, session_id):
    if harness != "codex":
        return converter(harness, record, model).convert_trajectory(record)
    rollout = own_rollout(record, session_id)
    if rollout is None:
        return None
    with tempfile.TemporaryDirectory(prefix="tack-atif-") as staged:
        logs_dir = Path(staged)
        for entry in record.iterdir():
            if entry.name != "sessions":
                (logs_dir / entry.name).symlink_to(entry.resolve())
        target = logs_dir / rollout.relative_to(record)
        target.parent.mkdir(parents=True)
        shutil.copyfile(rollout, target)
        return converter(harness, logs_dir, model).convert_trajectory(logs_dir)


def failure(error):
    print(json.dumps({"valid": False, "errors": [error], "steps": 0, "out": None}))
    return 1


def main():
    harness, record, out = sys.argv[1:4]
    model = sys.argv[4] if len(sys.argv) > 4 and sys.argv[4] else None
    record = Path(record)
    session_id = session_id_of(record)
    trajectory = convert(harness, record, model, session_id)
    if trajectory is None:
        named = f" of session {session_id}" if session_id is not None else ""
        return failure(f"no transcript{named} found under sessions/")
    data = trajectory.to_json_dict() if hasattr(trajectory, "to_json_dict") else json.loads(trajectory.model_dump_json(exclude_none=True))
    if session_id is not None and data.get("session_id") != session_id:
        return failure(f"converted session {data.get('session_id')}, not {session_id}")
    Path(out).parent.mkdir(parents=True, exist_ok=True)
    Path(out).write_text(json.dumps(data, indent=2, ensure_ascii=False))
    validator = TrajectoryValidator()
    valid = validator.validate(Path(out), validate_images=False)
    print(json.dumps({"valid": bool(valid), "errors": validator.get_errors(), "steps": len(data.get("steps", [])), "out": out}))
    return 0 if valid else 1


if __name__ == "__main__":
    sys.exit(main())
