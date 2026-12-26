"""Health and node pairing endpoints."""

from __future__ import annotations

from fastapi import APIRouter, Depends, Request, Response

from app import __version__
from app.pairing import VAULT_COOKIE, PairingManager, require_pairing_access
from app.schemas import HealthResponse, PairingInfoResponse

router = APIRouter(prefix="/api", tags=["health"])


@router.get("/health", response_model=HealthResponse)
async def get_health(request: Request) -> HealthResponse:
    settings = request.app.state.settings
    return HealthResponse(
        node_id=request.app.state.pairing.node_id,
        status="ok",
        version=__version__,
        engine=settings.reconstruction_engine,
        mock_mode=settings.reconstruction_engine == "mock",
    )


@router.get(
    "/pairing/info",
    response_model=PairingInfoResponse,
    dependencies=[Depends(require_pairing_access)],
)
def get_pairing_info(request: Request, response: Response) -> PairingInfoResponse:
    pairing: PairingManager = request.app.state.pairing
    proto = request.headers.get("x-forwarded-proto", "").split(",", 1)[0].strip().lower()
    secure = request.url.scheme == "https" or proto == "https"
    response.headers["Cache-Control"] = "no-store"
    response.set_cookie(
        VAULT_COOKIE, pairing.vault_session, httponly=True, secure=secure, samesite="strict", path="/vault",
    )
    return pairing.build_pairing_info()
