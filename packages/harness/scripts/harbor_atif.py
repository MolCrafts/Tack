"""Convert a harness record directory to ATIF with Harbor's own converter, then validate it.

Run with a Python that has Harbor installed (`harbor` package):
    python -I harbor_atif.py <codex|claude-code> <record-dir> <out.json> [model]
Prints one JSON line: {"valid": bool, "errors": [...], "steps": n, "out": path}.
The record directory is Harbor's agent logs directory (transcripts under `sessions/`).
"""
import json
import sys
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


def main():
    harness, record, out = sys.argv[1:4]
    model = sys.argv[4] if len(sys.argv) > 4 and sys.argv[4] else None
    logs_dir = Path(record)
    trajectory = converter(harness, logs_dir, model).convert_trajectory(logs_dir)
    if trajectory is None:
        print(json.dumps({"valid": False, "errors": ["no transcript found under sessions/"], "steps": 0, "out": None}))
        return 1
    data = trajectory.to_json_dict() if hasattr(trajectory, "to_json_dict") else json.loads(trajectory.model_dump_json(exclude_none=True))
    Path(out).parent.mkdir(parents=True, exist_ok=True)
    Path(out).write_text(json.dumps(data, indent=2, ensure_ascii=False))
    validator = TrajectoryValidator()
    valid = validator.validate(Path(out), validate_images=False)
    print(json.dumps({"valid": bool(valid), "errors": validator.get_errors(), "steps": len(data.get("steps", [])), "out": out}))
    return 0 if valid else 1


if __name__ == "__main__":
    sys.exit(main())
