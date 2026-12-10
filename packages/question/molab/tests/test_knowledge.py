"""The question classes go through molab's own write and validation path."""

from __future__ import annotations

import pytest

from molab.knowledge.concepts import _PRODUCTS, class_of
from molab.knowledge.knowledge_item import SourceRef
from molab.knowledge.write import write_knowledge
from molab.workspace import Workspace
from molab_question.knowledge import BlindVerdict, QuestionBrief

SHA = "0" * 64


@pytest.fixture
def project(tmp_path):
    ws = Workspace(str(tmp_path / "lab"), name="Lab")
    ws.materialize()
    return ws.add_project("lj-clusters")


def test_classes_are_registered_through_the_entry_points():
    for name in ("QuestionBrief", "QuestionReview", "BlindVerdict", "ExperienceCard", "ReconstructionDesign"):
        assert name in _PRODUCTS
    assert class_of({"class": "BlindVerdict"}) is BlindVerdict


def test_a_brief_is_written_with_its_fields_and_refuses_unknown_ones(project, tmp_path):
    brief = tmp_path / "lab" / "projects" / "lj-clusters" / "QuestionDesignBrief.md"
    brief.parent.mkdir(parents=True, exist_ok=True)
    brief.write_text("# brief\n")
    fields = {
        "question_id": "q1",
        "question_type": "optimization",
        "skill_bundle": "optimization-teacher",
        "skill_revision": "v9",
        "brief_json_sha256": SHA,
        "brief_md_sha256": SHA,
    }
    doc = write_knowledge(project, name="LJ question brief", created_by="test", text="brief", of=QuestionBrief, sources=[SourceRef.parse(str(brief))], fields=fields)
    assert doc.fields().question_type == "optimization"
    with pytest.raises(ValueError):
        write_knowledge(project, name="LJ question brief two", created_by="test", text="brief", of=QuestionBrief, sources=[SourceRef.parse(str(brief))], fields={**fields, "extra": 1})


def test_a_blind_verdict_refuses_an_out_of_vocabulary_decision(project, tmp_path):
    source = tmp_path / "result.json"
    source.write_text("{}")
    fields = {
        "question_id": "q1",
        "version": 1,
        "round": 1,
        "status": "completed",
        "score": 0.4,
        "decision": "promote",
        "analysis_threshold": 0.6,
        "package_sha256": SHA,
        "task_config_sha256": SHA,
    }
    with pytest.raises(ValueError):
        write_knowledge(project, name="round one", created_by="test", text="round", of=BlindVerdict, sources=[SourceRef.parse(str(source))], fields=fields)
