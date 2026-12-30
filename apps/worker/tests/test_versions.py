import numpy as np
from app.main import create_app

from tests.conftest import (
    auth_headers,
    make_settings,
    poll_job,
    upload_payload,
    worker_client,
)


def test_archive_restore_keeps_later_text_and_assets(tmp_path):
    cfg = make_settings(tmp_path, ffmpeg_path="unavailable-for-version-tests")
    with worker_client(create_app(cfg), headers=auth_headers()) as c:
        r = upload_payload(c, auth_headers(), b"my video", extra_init={"extract_audio": False})
        assert poll_job(c, auth_headers(), r["job_id"])["status"] == "COMPLETED"
        url = "/api/spaces/" + r["space_id"]
        first = c.get(url).json()
        job = c.post(url + "/reconstruct", json={"preset": "fast"}).json()["job_id"]
        assert poll_job(c, auth_headers(), job)["status"] == "COMPLETED"
        new = c.get(url).json()
        assert new["model_version"] and new["model_version"] != first["model_version"]
        assert new["assets"]["splat"].startswith("versions/")
        assert c.get(new["urls"]["splat"]).is_success
        c.patch(url, json={"title": "after version two"})
        versions = c.get(url + "/versions").json()["versions"]
        assert len(versions) == 2
        restored = c.post(url + "/versions/" + first["model_version"] + "/restore").json()
        assert restored["title"] == "after version two"
        assert restored["model_version"] == first["model_version"]
        assert restored["revision"] > new["revision"]
        assert first["completed_job_id"] == r["job_id"] != job == new["completed_job_id"]
        proof = c.get(url + "/cache-proof?include_original=true").json()
        assert restored["completed_job_id"] == proof["completed_job_id"] == r["job_id"]
        assert proof["capture_id"] == r["job_id"]
        assert c.get(restored["urls"]["splat"]).is_success
        assert c.get(restored["urls"]["raw_video"]).content == b"my video"


def test_similarity_fit_rejects_unreliable_input():
    from app.engines.registration import fit_trajectory

    x = np.random.default_rng(5).normal(size=(40, 3))
    R = np.array([[0, 0, 1], [0, 1, 0], [-1, 0, 0]])
    y = x @ R.T * 1.7 + [1, 2, 3]
    y[:6] += 20
    scale, rotation, shift = fit_trajectory(x, y)
    np.testing.assert_allclose(scale * x[6:] @ rotation.T + shift, y[6:], atol=1e-8)
    assert fit_trajectory(x, y[::-1]) is None
    assert fit_trajectory(x[:2], y[:2]) is None
    assert fit_trajectory(x * 0, y) is None


def test_sparse_cache_is_bound_to_selected_frames_and_verified(tmp_path):
    from types import SimpleNamespace

    from app.engines import sfm_cache
    from tests.test_spz_and_geometry import write_sparse_fixture

    ctx = SimpleNamespace(settings=make_settings(tmp_path), space_id="space", check_cancelled=lambda: None)
    binary = tmp_path / "colmap"
    binary.write_bytes(b"tool")
    frame = tmp_path / "frame.jpg"
    frame.write_bytes(b"a")
    frames = SimpleNamespace(selected_frames=[frame])
    key = sfm_cache.key_for(ctx, frames, binary)
    src = tmp_path / "sparse"
    write_sparse_fixture(src, 9, 9)
    sfm_cache.save_sparse(ctx, key, src)
    assert sfm_cache.restore_sparse(ctx, key, tmp_path / "reused", 10) == 9
    frame.write_bytes(b"b")
    assert key != sfm_cache.key_for(ctx, frames, binary)
    (sfm_cache.cache_path(ctx, key) / "images.bin").write_bytes(b"damaged")
    assert sfm_cache.restore_sparse(ctx, key, tmp_path / "bad", 10) == 0
