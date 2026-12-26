import threading

import pytest
from app.main import create_app
from app.services import job_runner

from tests.conftest import (
    auth_headers,
    make_settings,
    poll_job,
    upload_payload,
    worker_client,
)


@pytest.mark.parametrize("stop", ["cancel", "shutdown", "failure"])
def test_capture_survives_stop_db_loss_and_retry(tmp_path, monkeypatch, stop):
    cfg = make_settings(tmp_path, ffmpeg_path="unavailable-for-lifecycle-tests")
    app = create_app(cfg)
    engine = job_runner.get_engine("mock")
    ready = threading.Event()

    def interrupt(ctx):
        ready.set()
        if stop == "failure":
            raise OSError("no space")
        assert ctx._cancel_event.wait(5)
        ctx.check_cancelled()

    with monkeypatch.context() as patch:
        patch.setattr(engine, "run", interrupt)
        patch.setattr(job_runner, "get_engine", lambda _: engine)
        with worker_client(app, headers=auth_headers()) as client:
            ack = upload_payload(client, auth_headers(), b"only original")
            assert ready.wait(5)
            if stop == "cancel":
                assert client.delete("/api/jobs/" + ack["job_id"]).is_success
            elif stop == "shutdown":
                app.state.job_runner.cancel_active_for_shutdown()
            job = poll_job(client, auth_headers(), ack["job_id"])
            assert job["status"] == ("CANCELLED" if stop == "cancel" else "FAILED")
            assert ack["archived"] is True
    cfg.db_path.unlink()
    with worker_client(create_app(cfg), headers=auth_headers()) as client:
        entries = client.get("/api/captures").json()["captures"]
        assert len(entries) == 1 and entries[0]["capture_id"] == ack["job_id"]
        retry = client.post("/api/captures/" + ack["job_id"] + "/retry").json()
        assert poll_job(client, auth_headers(), retry["job_id"])["status"] == "COMPLETED"
        assert (cfg.resolved_vault_dir / ack["space_id"] / "raw/capture.mp4").read_bytes() == b"only original"


@pytest.mark.parametrize("shared", ["data_dir", "vault_dir"])
def test_second_worker_never_sweeps_first(tmp_path, shared):
    cfg = make_settings(tmp_path)
    other = make_settings(tmp_path / "second", **{shared: getattr(cfg, shared)})
    with worker_client(create_app(cfg)):
        live = cfg.resolved_data_dir / "jobs/live"
        live.mkdir(parents=True)
        with pytest.raises(RuntimeError, match="already in use"):
            with worker_client(create_app(other)):
                pass
        assert live.exists()
    with worker_client(create_app(other)):
        pass


def test_published_before_db_commit_and_missing_scratch(tmp_path, monkeypatch):
    cfg = make_settings(tmp_path, ffmpeg_path="unavailable-for-lifecycle-tests")
    app = create_app(cfg)
    with worker_client(app, headers=auth_headers()) as c:
        receipt = upload_payload(c, auth_headers(), b"camera")
        job = receipt["job_id"]
        assert poll_job(c, auth_headers(), job)["status"] == "COMPLETED"
    import sqlite3

    conn = sqlite3.connect(cfg.db_path)
    try:
        conn.execute("UPDATE jobs SET status='EXPORTING' WHERE job_id=?", (job,))
        conn.commit()
    finally:
        conn.close()
    with worker_client(create_app(cfg), headers=auth_headers()) as c:
        assert c.get("/api/jobs/" + job).json()["status"] == "COMPLETED"

        def no_directory(*a, **kw):
            raise OSError("disk full")

        monkeypatch.setattr(job_runner, "JobContext", no_directory)
        failed = upload_payload(c, auth_headers(), b"next original")
        assert poll_job(c, auth_headers(), failed["job_id"])["error_code"] == "ERR_STORAGE"
        assert c.get("/api/captures").json()["captures"][0]["capture_id"] == failed["job_id"]


def test_external_port_preference_and_cloud_opt_in(tmp_path):
    cfg = make_settings(
        tmp_path,
        advertised_host="nas.local",
        advertised_port=9200,
        colab_enabled=True,
        reconstruction_engine="gsplat",
    )
    with worker_client(create_app(cfg), headers=auth_headers()) as c:
        node = c.get("/api/pairing/info").json()
        assert node["base_url"] == "http://nas.local:9200"
        assert node["presets"]["gsplat"]["high"]["iterations"] == 18000
        assert c.post("/api/uploads/init", json={"filename": "v.mp4", "total_size": 2}).status_code == 409


def test_crossfade_retains_audible_loop_boundary(tmp_path):
    import array
    import math
    import shutil
    import subprocess

    from app.media import build_ambient_audio_cmd

    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        pytest.skip("FFmpeg not installed")
    source, output = tmp_path / "wave.wav", tmp_path / "loop.m4a"
    subprocess.run(
        [
            ffmpeg,
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=233:sample_rate=48000:duration=4",
            str(source),
        ],
        check=True,
    )
    subprocess.run(build_ambient_audio_cmd(ffmpeg, source, output, duration=4), check=True)
    samples = array.array(
        "h",
        subprocess.check_output(
            [ffmpeg, "-v", "error", "-i", str(output), "-ac", "1", "-ar", "48000", "-f", "s16le", "-"]
        ),
    )
    rms = lambda buf: math.sqrt(sum(x * x for x in buf) / len(buf))
    assert 2.95 < len(samples) / 48000 < 3.05
    assert min(rms(samples[:4800]), rms(samples[-4800:])) > 0.5 * rms(samples)


def test_pre_upgrade_untracked_original_is_recoverable(tmp_path):
    cfg = make_settings(tmp_path, ffmpeg_path="unavailable-for-lifecycle-tests")
    capture = "job_0123456789ab"
    old = cfg.resolved_data_dir / "recordings" / capture / "input.mov"
    old.parent.mkdir(parents=True)
    old.write_bytes(b"previous release")
    with worker_client(create_app(cfg), headers=auth_headers()) as client:
        assert client.get("/api/captures").json()["captures"][0]["capture_id"] == capture
        assert old.read_bytes() == b"previous release"
        result = client.post("/api/captures/" + capture + "/retry", json={"engine": "mock"}).json()
        assert poll_job(client, auth_headers(), result["job_id"])["status"] == "COMPLETED"
        assert (
            cfg.resolved_vault_dir / result["space_id"] / "raw/capture.mov"
        ).read_bytes() == b"previous release"
        assert not old.exists()
