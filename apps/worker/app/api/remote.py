"""Authenticated remote status and direct-localhost host controls."""

from fastapi import APIRouter, Depends, Request

from app.pairing import require_direct_localhost, require_pairing_access
from app.schemas import RemoteAccessStatus, RemoteSettingsPatch

router = APIRouter(prefix="/api/remote", tags=["remote"])
local_only = [Depends(require_direct_localhost)]


@router.get("/status", dependencies=[Depends(require_pairing_access)])
def status(request: Request) -> RemoteAccessStatus:
    return request.app.state.remote_access.status()


@router.post("/tunnel/start", dependencies=local_only)
def start_tunnel(request: Request) -> RemoteAccessStatus:
    manager = request.app.state.remote_access
    manager.tunnel.start()
    return manager.status()


@router.post("/tunnel/stop", dependencies=local_only)
def stop_tunnel(request: Request) -> RemoteAccessStatus:
    manager = request.app.state.remote_access
    manager.tunnel.stop()
    return manager.status()


@router.post("/cloudflared/install", dependencies=local_only)
def install_cloudflared(request: Request) -> RemoteAccessStatus:
    manager = request.app.state.remote_access
    manager.tunnel.install_cloudflared()
    return manager.status()


@router.patch("/settings", dependencies=local_only)
def update_settings(request: Request, body: RemoteSettingsPatch) -> RemoteAccessStatus:
    return request.app.state.remote_access.update_settings(body.model_dump(exclude_unset=True))
