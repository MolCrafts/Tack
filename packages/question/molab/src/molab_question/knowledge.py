"""Knowledge classes of the question flow.

Each class records one stage product in molab beside the stage file the flow
defines (the file stays the authority; the document links it and carries the
fields people and tools filter on). Fields are validated like any built-in
class: unknown keys and out-of-vocabulary values are refused on write and
reported by ``molab validate``.
"""

from __future__ import annotations

from typing import ClassVar, Literal

from pydantic import BaseModel, ConfigDict, Field

from molab.knowledge.concepts import Finding, Observation, Plan

Sha256 = str


class QuestionBriefFields(BaseModel):
    """Stage02: the finalized design brief of a question."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    question_id: str
    question_type: str
    skill_bundle: str
    skill_revision: str
    brief_json_sha256: Sha256
    brief_md_sha256: Sha256


class QuestionBrief(Plan):
    """What question is being authored, of which type, from which design brief?"""

    FIELDS: ClassVar[type[QuestionBriefFields]] = QuestionBriefFields

    def fields(self) -> QuestionBriefFields:
        return self._fields_of(type(self).FIELDS)


class QuestionReviewFields(BaseModel):
    """A review of a question package, or the whole-question review after blind solving."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    kind: Literal["package", "whole_question", "blind_process", "publication"]
    question_id: str
    version: int = Field(ge=1)
    package_sha256: Sha256
    decision: Literal["accept", "rewrite", "stop", "publish", "reconstruct", "repair"]


class QuestionReview(Observation):
    """What did a review of the actual package conclude, and on which bytes?"""

    FIELDS: ClassVar[type[QuestionReviewFields]] = QuestionReviewFields

    def fields(self) -> QuestionReviewFields:
        return self._fields_of(type(self).FIELDS)


class BlindVerdictFields(BaseModel):
    """Stage04: one blind round's result and the routing decision after it."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    question_id: str
    version: int = Field(ge=1)
    round: int = Field(ge=1)
    status: Literal["completed", "platform_failure"]
    score: float | None = Field(default=None, ge=-1, le=1)
    decision: Literal["continue_blind", "needs_analysis", "blind_resisted", "needs_review"] | None = None
    analysis_threshold: float = Field(ge=0, le=1)
    package_sha256: Sha256
    task_config_sha256: Sha256


class BlindVerdict(Finding):
    """What did a fresh-context blind round score, and where does the question go next?

    A Finding: it must link the grading run (or its registered result) it rests on.
    """

    FIELDS: ClassVar[type[BlindVerdictFields]] = BlindVerdictFields

    def fields(self) -> BlindVerdictFields:
        return self._fields_of(type(self).FIELDS)


class ExperienceCardFields(BaseModel):
    """Stage06: why a blind round was solved, bound to the decision it analyses."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    question_id: str
    version: int = Field(ge=1)
    card_id: str
    decision_sha256: Sha256
    package_sha256: Sha256
    task_config_sha256: Sha256


class ExperienceCard(Finding):
    """What made the blind solver succeed, and which design judgments no longer hold?"""

    FIELDS: ClassVar[type[ExperienceCardFields]] = ExperienceCardFields

    def fields(self) -> ExperienceCardFields:
        return self._fields_of(type(self).FIELDS)


class ReconstructionDesignFields(BaseModel):
    """Stage07: the scientific reconstruction that created the next version."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    question_id: str
    from_version: int = Field(ge=1)
    to_version: int = Field(ge=2)
    card_id: str
    package_sha256: Sha256


class ReconstructionDesign(Plan):
    """What does the rebuilt question ask, and why does it change the solver's work?"""

    FIELDS: ClassVar[type[ReconstructionDesignFields]] = ReconstructionDesignFields

    def fields(self) -> ReconstructionDesignFields:
        return self._fields_of(type(self).FIELDS)


__all__ = [
    "BlindVerdict",
    "ExperienceCard",
    "QuestionBrief",
    "QuestionReview",
    "ReconstructionDesign",
]
