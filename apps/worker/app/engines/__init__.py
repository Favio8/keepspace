"""Reconstruction engine registry and factory."""

from __future__ import annotations

from app.engines.base import BaseReconstructionEngine
from app.errors import KeepSpaceError


def get_engine(name: str) -> BaseReconstructionEngine:
    normalized = name.strip().lower()
    if normalized == "mock":
        from app.engines.mock_engine import MockEngine

        return MockEngine()
    if normalized == "brush":
        from app.engines.brush_engine import BrushEngine

        return BrushEngine()
    if normalized == "gsplat":
        from app.engines.colab_engine import ColabEngine

        return ColabEngine()
    raise KeepSpaceError(
        code="ERR_INVALID_PAYLOAD",
        message=f"Unsupported reconstruction engine: {name!r}",
        status_code=422,
    )
