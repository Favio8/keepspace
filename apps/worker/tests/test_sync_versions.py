from app.main import create_app

from tests.conftest import auth_headers, make_settings, worker_client


def test_node_identity_and_concurrent_edits(tmp_path):
    cfg = make_settings(tmp_path, seed_demo_scene=True, ffmpeg_path="unavailable-for-sync-tests")
    with worker_client(create_app(cfg), headers=auth_headers()) as client:
        node = client.get("/api/pairing/info").json()["node_id"]
        url = "/api/spaces/demo_scene"
        first = client.get(url).json()
        old = first["pins"][0]
        rev = first["revision"]

        def apply(before, after, revision):
            return client.patch(
                url + "/pins",
                json={
                    "base_revision": revision,
                    "changes": [{"id": old["id"], "before": before, "after": after}],
                },
            )

        a = apply(old, {**old, "title": "mobile"}, rev).json()
        assert a["revision"] == rev + 1
        assert apply(old, {**old, "title": "web"}, rev).status_code == 409
        b = apply(old, {**old, "title": "web"}, a["revision"]).json()
        assert len(b["pins"]) == 3
        assert {p["title"] for p in b["pins"]} >= {"mobile", "web"}
        c = apply(old, {**old, "title": "web"}, b["revision"]).json()
        assert c["pins"] == b["pins"]
        assert client.patch(url, json={"base_revision": rev, "title": "obsolete"}).status_code == 409
        assert client.patch(url + "/pins", json={"pins": [old, old]}).status_code == 422
        assert (
            client.patch(
                url,
                json={"initial_camera": {"position": [1] * 3, "target": [1] * 3, "up": [0, 0, 0], "fov": 60}},
            ).status_code
            == 422
        )
    cfg.db_path.unlink()
    with worker_client(create_app(cfg), headers=auth_headers()) as client:
        assert client.get("/api/pairing/info").json()["node_id"] == node
        assert client.get(url).json()["pins"] == b["pins"]


def test_offline_pins_from_previous_frame_require_placement(tmp_path):
    cfg = make_settings(tmp_path, seed_demo_scene=True, ffmpeg_path="missing")
    with worker_client(create_app(cfg), headers=auth_headers()) as c:
        url = "/api/spaces/demo_scene"
        before = c.get(url).json()
        pin = {**before["pins"][0], "id": "offline"}

        def change(rev, old, new, frame):
            return c.patch(
                url + "/pins",
                json={
                    "base_revision": rev,
                    "changes": [{"id": "offline", "before": old, "after": new, "source_frame": frame}],
                },
            ).json()

        added = change(before["revision"], None, pin, "earlier")
        assert added["unplaced_pins"]["offline"] == "earlier"
        placed = change(added["revision"], pin, {**pin, "position": [1, 2, 3]}, "legacy")
        assert placed["unplaced_pins"] == {}
