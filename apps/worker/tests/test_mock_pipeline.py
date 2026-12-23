"""AC-02: End-to-end MockEngine upload -> reconstruction -> pins -> attachments -> reconstruct."""

from __future__ import annotations

import io
import shutil
import subprocess
from pathlib import Path

import pytest
from PIL import Image

from app.main import create_app
from tests.conftest import auth_headers, make_settings, poll_job, upload_payload, worker_client


def _make_sample_jpeg_bytes() -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (64, 64), (217, 119, 6)).save(buf, format="JPEG")
    return buf.getvalue()


def test_mock_pipeline_end_to_end_and_reconstruct(tmp_path: Path) -> None:
    """AC-02: Upload -> poll -> vault files -> static Range -> pins -> attachment -> reconstruct."""
    cfg = make_settings(tmp_path, seed_demo_scene=False)
    headers = auth_headers()
    raw_video_bytes = b"KEEPSPACE_MOCK_VIDEO_STREAM_" * 400  # ~11.2 KiB

    with worker_client(create_app(cfg)) as client:
        complete_json = upload_payload(
            client,
            headers,
            raw_video_bytes,
            chunk_size=2048,
            title="Dorm 402 Final Night",
            extra_init={
                "captured_at": "2026-12-23T14:30:00+08:00",
                "location": {"name": "East Dorm 402", "lat": 31.2304, "lng": 121.4737},
            },
        )
        job_id = complete_json["job_id"]
        space_id = complete_json["space_id"]
        assert complete_json["status"] == "QUEUED"

        final_job = poll_job(client, headers, job_id)
        assert final_job["status"] == "COMPLETED"
        assert final_job["progress"] == 100.0
        assert final_job["error_code"] is None
        assert len(final_job["log_tail"]) > 0

        # Verify vault folder contents on disk
        space_dir = cfg.resolved_vault_dir / space_id
        assert (space_dir / "manifest.json").is_file()
        assert (space_dir / "scene.ply").is_file()
        assert (space_dir / "cover.jpg").is_file()
        assert (space_dir / "raw" / "capture.mp4").read_bytes() == raw_video_bytes
        assert (space_dir / "job.log").is_file()

        # Verify GET /api/spaces/{id}
        detail_res = client.get(f"/api/spaces/{space_id}", headers=headers)
        assert detail_res.status_code == 200
        detail = detail_res.json()
        assert detail["id"] == space_id
        assert detail["title"] == "Dorm 402 Final Night"
        assert detail["has_raw_video"] is True
        assert detail["reconstruction"]["engine"] == "mock"
        assert detail["reconstruction"]["splat_count"] == 9750
        assert detail["urls"]["splat"] == f"/vault/{space_id}/scene.ply"
        assert detail["urls"]["cover"] == f"/vault/{space_id}/cover.jpg"

        # Verify static /vault/* fetch + HTTP Range support + path traversal block
        splat_res = client.get(detail["urls"]["splat"])
        assert splat_res.status_code == 200
        assert splat_res.headers["content-type"] == "application/octet-stream"

        range_res = client.get(detail["urls"]["splat"], headers={"Range": "bytes=0-31"})
        assert range_res.status_code == 206
        assert len(range_res.content) == 32
        assert "content-range" in range_res.headers

        trav_res = client.get(f"/vault/{space_id}/..%2f..%2fetc%2fpasswd")
        assert trav_res.status_code == 422
        assert trav_res.json()["error"]["code"] == "ERR_INVALID_PAYLOAD"

        # Upload attachment photo
        jpg_bytes = _make_sample_jpeg_bytes()
        att_res = client.post(
            f"/api/spaces/{space_id}/attachments",
            files={"file": ("desk.jpg", jpg_bytes, "image/jpeg")},
            headers=headers,
        )
        assert att_res.status_code == 201
        att = att_res.json()
        assert att["path"].startswith("attachments/att_")
        assert att["content_type"] == "image/jpeg"
        assert client.get(att["url"]).content == jpg_bytes

        # Reject invalid attachment extension
        bad_att = client.post(
            f"/api/spaces/{space_id}/attachments",
            files={"file": ("malware.exe", b"MZ...", "application/octet-stream")},
            headers=headers,
        )
        assert bad_att.status_code == 422
        assert bad_att.json()["error"]["code"] == "ERR_INVALID_PAYLOAD"

        # PATCH /pins
        pins_payload = {
            "pins": [
                {
                    "id": "pin_01",
                    "position": [-0.45, 0.85, -1.05],
                    "title": "Thesis Desk",
                    "note": "Stayed up all night here.",
                    "photos": [att["path"]],
                    "created_at": "2026-12-23T15:00:00+08:00",
                }
            ]
        }
        pins_res = client.patch(f"/api/spaces/{space_id}/pins", json=pins_payload, headers=headers)
        assert pins_res.status_code == 200
        assert len(pins_res.json()["pins"]) == 1

        # PATCH /spaces/{id}
        upd_res = client.patch(
            f"/api/spaces/{space_id}",
            json={
                "title": "Dorm 402 Before Graduation",
                "initial_camera": {
                    "position": [1.5, 1.5, 2.5],
                    "target": [0.0, 0.8, 0.0],
                    "up": [0.0, 1.0, 0.0],
                    "fov": 52,
                },
            },
            headers=headers,
        )
        assert upd_res.status_code == 200
        assert upd_res.json()["title"] == "Dorm 402 Before Graduation"
        assert upd_res.json()["initial_camera"]["fov"] == 52

        # POST /reconstruct must preserve pins/title/camera/attachments and create scene.ply.bak
        rec_res = client.post(
            f"/api/spaces/{space_id}/reconstruct",
            json={"engine": "mock", "preset": "high", "target_frames": 120},
            headers=headers,
        )
        assert rec_res.status_code == 200
        rec_job = poll_job(client, headers, rec_res.json()["job_id"])
        assert rec_job["status"] == "COMPLETED"

        assert (space_dir / "scene.ply.bak").is_file()
        assert (space_dir / att["path"]).is_file()

        after = client.get(f"/api/spaces/{space_id}", headers=headers).json()
        assert after["title"] == "Dorm 402 Before Graduation"
        assert after["initial_camera"]["fov"] == 52
        assert len(after["pins"]) == 1
        assert after["pins"][0]["title"] == "Thesis Desk"
        assert after["reconstruction"]["preset"] == "high"
        assert after["reconstruction"]["frames_used"] == 120


def test_reconstruct_without_raw_video_returns_err_no_raw_video(tmp_path: Path) -> None:
    cfg = make_settings(tmp_path, seed_demo_scene=True)
    with worker_client(create_app(cfg)) as client:
        res = client.post("/api/spaces/demo_scene/reconstruct", json={}, headers=auth_headers())
        assert res.status_code == 400
        assert res.json()["error"]["code"] == "ERR_NO_RAW_VIDEO"


def test_mock_pipeline_real_ffmpeg_video_extracts_cover_and_audio(tmp_path: Path) -> None:
    """When given a real MP4 stream, MockEngine extracts real cover.jpg and Range-able ambient.m4a."""
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        pytest.skip("ffmpeg not installed")

    mp4_path = tmp_path / "sample.mp4"
    res = subprocess.run(
        [
            ffmpeg,
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc=duration=2:size=320x240:rate=15",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=2",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-shortest",
            str(mp4_path),
        ],
        capture_output=True,
        text=True,
        timeout=20,
        check=False,
    )
    assert res.returncode == 0, res.stderr

    cfg = make_settings(tmp_path, seed_demo_scene=False)
    headers = auth_headers()
    with worker_client(create_app(cfg)) as client:
        comp = upload_payload(
            client,
            headers,
            mp4_path.read_bytes(),
            chunk_size=8192,
            title="Real FFmpeg Capture",
            duration_sec=15.0,
        )
        job = poll_job(client, headers, comp["job_id"])
        assert job["status"] == "COMPLETED"

        detail = client.get(f"/api/spaces/{comp['space_id']}", headers=headers).json()
        assert detail["urls"]["cover"] is not None
        assert detail["urls"]["ambient_audio"] is not None

        audio_range = client.get(detail["urls"]["ambient_audio"], headers={"Range": "bytes=0-127"})
        assert audio_range.status_code == 206
        assert audio_range.headers["content-type"] == "audio/mp4"
        assert len(audio_range.content) == 128

