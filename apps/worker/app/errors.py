"""Standardized KeepSpace API error envelope and FastAPI exception handlers."""

from __future__ import annotations

import logging
from typing import Any

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

logger = logging.getLogger("keepspace.errors")


class KeepSpaceError(Exception):
    """Domain error mapped directly to the frozen KeepSpace JSON error envelope."""

    def __init__(
        self,
        code: str,
        message: str,
        status_code: int = 400,
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code
        self.details = details or {}


def error_envelope(
    code: str,
    message: str,
    details: dict[str, Any] | None = None,
) -> dict[str, Any]:
    return {
        "error": {
            "code": code,
            "message": message,
            "details": details if details is not None else {},
        }
    }


def _http_status_to_code(status_code: int) -> str:
    mapping = {
        401: "ERR_UNAUTHORIZED",
        403: "ERR_UNAUTHORIZED",
        404: "ERR_NOT_FOUND",
        422: "ERR_INVALID_PAYLOAD",
        507: "ERR_INSUFFICIENT_DISK",
    }
    return mapping.get(status_code, "ERR_INVALID_PAYLOAD" if status_code < 500 else "ERR_INTERNAL")


def register_exception_handlers(app: FastAPI) -> None:
    """Attach global exception handlers so ALL errors obey CONTRACTS.md Section 2.1."""

    @app.exception_handler(KeepSpaceError)
    async def handle_keepspace_error(_request: Request, exc: KeepSpaceError) -> JSONResponse:
        return JSONResponse(
            status_code=exc.status_code,
            content=error_envelope(exc.code, exc.message, exc.details),
        )

    @app.exception_handler(RequestValidationError)
    async def handle_validation_error(_request: Request, exc: RequestValidationError) -> JSONResponse:
        sanitized_errors: list[dict[str, Any]] = []
        for err in exc.errors():
            sanitized_errors.append(
                {
                    "loc": list(err.get("loc", ())),
                    "msg": str(err.get("msg", "")),
                    "type": str(err.get("type", "")),
                }
            )
        return JSONResponse(
            status_code=422,
            content=error_envelope(
                code="ERR_INVALID_PAYLOAD",
                message="Request payload validation failed",
                details={"errors": sanitized_errors},
            ),
        )

    @app.exception_handler(StarletteHTTPException)
    async def handle_http_exception(_request: Request, exc: StarletteHTTPException) -> JSONResponse:
        code = _http_status_to_code(exc.status_code)
        detail = exc.detail if isinstance(exc.detail, str) else str(exc.detail)
        return JSONResponse(
            status_code=exc.status_code,
            content=error_envelope(code=code, message=detail, details={}),
        )

    @app.exception_handler(Exception)
    async def handle_unexpected_error(_request: Request, exc: Exception) -> JSONResponse:
        logger.exception("Unhandled worker exception: %s", exc)
        return JSONResponse(
            status_code=500,
            content=error_envelope(
                code="ERR_INTERNAL",
                message="Internal server error",
                details={},
            ),
        )
