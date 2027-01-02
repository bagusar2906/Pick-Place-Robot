import asyncio
import math

import cv2
import numpy as np
import pytest

from server.app import ROOM, create_app

ON_TABLE = {"position": [0.76, 0, 0.705], "yaw": 0.1}
PLAN = {"joints": [0.762, -1.102, -1.481, 2.583, -0.809, 0], "take": ON_TABLE, "put": {"slot": 10}}


@pytest.fixture
async def client(aiohttp_client):
    return await aiohttp_client(create_app())


async def test_pages_and_script_types(client):
    for path in ("/", "/messaging", "/room"):
        assert (await client.get(path)).status == 200
    for path in ("js/main.js", "vendor/rapier/rapier.mjs"):
        response = await client.get(f"/static/{path}")
        assert response.status == 200 and response.content_type == "text/javascript"


async def test_keeps_the_state_of_the_page(aiohttp_client, tmp_path):
    file = tmp_path / "state.json"
    client = await aiohttp_client(create_app(file))
    assert await (await client.get("/api/state")).json() == {}
    for part in ({"room": {"books": [1]}}, {"page": {"folded": []}}, {"room": {"books": [2]}}):
        assert (await client.post("/api/state", json=part, params={"key": client.app[ROOM].key})).status == 200
    kept = {"room": {"books": [2]}, "page": {"folded": []}}
    assert await (await client.get("/api/state")).json() == kept
    after_restart = await aiohttp_client(create_app(file))
    assert await (await after_restart.get("/api/state")).json() == kept
    for bad in ({}, {"other": {}}, {"room": 3}, {"room": {}, "other": {}}):
        assert (await client.post("/api/state", json=bad)).status == 400
    assert (await client.post("/api/state", data='{"room": {}}')).status == 400
    for key in ({}, {"key": "guess"}):  # a page that does not run the room
        assert (await client.post("/api/state", json={"room": {}}, params=key)).status == 403
    assert await (await client.get("/api/state")).json() == kept


@pytest.mark.parametrize("text", ["", "{", "[]", '{"room": 3}'])
async def test_starts_afresh_if_the_state_is_damaged(aiohttp_client, tmp_path, text):
    file = tmp_path / "state.json"
    file.write_text(text)
    client = await aiohttp_client(create_app(file))
    assert await (await client.get("/api/state")).json() == {}


async def test_plan(client):
    reply = await (await client.post("/api/plan", json=PLAN)).json()
    assert [s["name"] for s in reply["stages"]] == ["approach", "reach", "lift", "fold"] and reply["hold"] in (0, 1)
    response = await client.post("/api/plan", json={
        "joints": PLAN["joints"], "base": [-0.69, 1.61, 1.58], "hold": reply["hold"], "put": PLAN["put"], "others": [ON_TABLE, {"slot": 11}]})
    assert [s["name"] for s in (await response.json())["stages"]] == ["carry", "insert", "retreat", "home"]


async def test_plan_home(client):
    response = await client.post("/api/plan", json={"joints": [0.5, -1.102, -1.481, 2.583, -0.809, 0]})
    assert [s["name"] for s in (await response.json())["stages"]] == ["home"]


async def test_plan_drive_around_things(client):
    box = [[-1.6 + 0.05 * i, 0.9] for i in range(5)]
    body = {"joints": PLAN["joints"], "base": [-0.7, 1.62, 1.57], "drive": [-1.52, 0, 3.14]}
    plain = await (await client.post("/api/plan", json=body)).json()
    reply = await (await client.post("/api/plan", json=body | {"seen": box})).json()
    assert plain["things"] == [] and len(reply["things"]) == 1
    assert reply["stages"][0]["points"][-1]["t"] > plain["stages"][0]["points"][-1]["t"]
    response = await client.post("/api/plan", json=body | {"seen": [[-1.52, 0], [-1.5, 0]]})
    assert response.status == 422 and (await response.json())["target"] == "floor"


async def test_plan_drive_around_the_other_robot(client):
    body = {"joints": PLAN["joints"], "base": [-0.7, 1.62, 1.57], "drive": [-0.7, -1.02, -1.57], "robots": [[0, 0, 0]]}
    # It sees that robot too, which is nothing new.
    side = [[-0.25, 0.05 * i] for i in range(-4, 5)]
    reply = await (await client.post("/api/plan", json=body | {"seen": side})).json()
    assert reply["things"] == []
    assert min(math.hypot(*p["base"][:2]) for p in reply["stages"][0]["points"]) > 1.16
    response = await client.post("/api/plan", json=body | {"robots": [[-0.7, -0.9, 0]]})
    assert response.status == 422 and (await response.json())["target"] == "floor"
    for bad in (3, [[0, 0]], [[0, 0, 0]] * 5):
        assert (await client.post("/api/plan", json=body | {"robots": bad})).status == 400


async def test_plan_drive_corrects_where_the_robot_is(client):
    from test_floor import scan
    real, believed = [-3.3, 1.5, 3.1], [-3.2, 1.62, 3.0]
    seen = scan(real, error=[b - a for a, b in zip(real, believed)])
    body = {"joints": PLAN["joints"], "base": believed, "drive": [-4.92, 0.5, 3.14], "seen": seen}
    assert (await (await client.post("/api/plan", json=body)).json())["base"] == believed
    reply = await (await client.post("/api/plan", json=body | {"locate": True})).json()
    assert reply["base"] == pytest.approx(real, abs=0.03) and reply["stages"][0]["points"][0]["base"] == pytest.approx(reply["base"], abs=1e-4)


async def test_sort_for_two_robots(client):
    books = [{"id": i + 1, "slot": (i * 37) % 240} for i in range(237)] + [{"id": 238, "slot": None, "robot": 1}]
    moves = (await (await client.post("/api/sort", json={"books": books, "at": ["left", None]})).json())["moves"]
    assert {move["robot"] for move in moves} == {0, 1}
    for bad in ({"at": ["left"]}, {"at": []}, {"at": ["attic", None]}):
        assert (await client.post("/api/sort", json={"books": books} | bad)).status == 400


async def test_plan_drive(client):
    response = await client.post("/api/plan", json={"joints": PLAN["joints"], "base": [-1, 0, 2], "drive": [-0.7, 1.62, 1.57]})
    (stage,) = (await response.json())["stages"]
    assert stage["name"] == "drive" and stage["points"][-1]["base"][:2] == pytest.approx([-0.7, 1.62], abs=0.003)


async def test_base_view_without_tags(client):
    picture = cv2.imencode(".png", np.full((540, 960), 128, np.uint8))[1].tobytes()
    response = await client.post("/api/detect?view=base", data=picture, headers={"Content-Type": "image/png"})
    assert await response.json() == {"detections": [], "location": None}


@pytest.mark.parametrize("change, status", [
    ({"joints": [0] * 5}, 400), ({"joints": None}, 400), ({"take": None}, 400), ({"take": {"position": ["a", 0, 0]}}, 400),
    ({"take": {"position": [float("nan"), 0, 0]}}, 400), ({"take": {"position": [1, 0, 0], "yaw": "x"}}, 400),
    ({"others": [[1]]}, 400), ({"others": 3}, 400), ({"base": [0, 0]}, 400), ({"drive": [0, 0]}, 400), ({"drive": [0, 0, 0], "seen": 3}, 400), ({"drive": [0, 0, 0], "seen": [[1]]}, 400), ({"drive": None}, 400), ({"hold": 2}, 400), ({"scan": "attic"}, 400), ({"scan": "left"}, 422), ({"hold": True}, 400),
    ({"base": [-3.12, 0.5, 3.14]}, 422), ({"put": {"slot": 240}}, 400), ({"put": {"slot": "1"}}, 400),
    ({"put": {"spot": -1}}, 400), ({"put": {"spot": 1, "thickness": 0.06}}, 400), ({"take": ON_TABLE | {"flat": "any"}}, 400), ({"take": {"position": [3, 0, 0.705]}}, 422),
])
async def test_bad_plans(client, change, status):
    response = await client.post("/api/plan", json=PLAN | change)
    assert response.status == status
    assert (await response.json())["error"]


async def test_failed_plan_names_the_target(client):
    far = {"position": [3, 0, 0.705]}
    for name in ("take", "put"):
        response = await client.post("/api/plan", json=PLAN | {name: far})
        assert (await response.json())["target"] == name


async def test_detect_rejects_an_unknown_view(client):
    response = await client.post("/api/detect?view=attic", data=b"x", headers={"Content-Type": "image/jpeg"})
    assert response.status == 400


async def test_malformed_requests(client):
    headers = {"Content-Type": "application/json"}
    assert (await client.post("/api/plan", data="{", headers=headers)).status == 400
    assert (await client.post("/api/plan", data="[]", headers=headers)).status == 400
    assert (await client.post("/api/plan", data="{}", headers={"Content-Type": "text/plain"})).status == 400


async def test_color_reaches_every_page(client):
    a, b = await client.ws_connect("/ws"), await client.ws_connect("/ws")
    response = await client.post("/api/color", json={"rgb": [1, 2, 3]})
    assert (await response.json())["pages"] == 2
    for ws in (a, b):
        assert await ws.receive_json(timeout=2) == {"type": "color", "rgb": [1, 2, 3]}
    assert (await client.post("/api/color", json={"rgb": [1, 2, 300]})).status == 400


async def test_next_position(client):
    ws = await client.ws_connect("/ws")
    await ws.send_json({"type": "next_position", "position": [0, 0, 0.5]})
    x, y, z = (await ws.receive_json(timeout=2))["position"]
    assert abs(x) <= 4 and abs(y) <= 4 and z == 0.5


async def test_bad_message_keeps_the_connection(client):
    ws = await client.ws_connect("/ws")
    for text in ("nope", "[]", '{"type": "what"}', '{"type": "pose", "rotation": 1}'):
        await ws.send_str(text)
        assert (await ws.receive_json(timeout=2))["type"] == "error"


async def test_object_pose(client):
    assert (await client.get("/api/objects/Cube/pose")).status == 503
    ws = await client.ws_connect("/ws")

    async def ask(name, **reply):
        call = asyncio.ensure_future(client.get(f"/api/objects/{name}/pose"))
        question = await ws.receive_json(timeout=2)
        assert question["name"] == name
        await ws.send_json({"type": "object_pose", "id": question["id"], **reply})
        return await call

    pose = {"position": [1, 2, 3], "rotation": [0, 0, 0, 1]}
    response = await ask("Cube", found=True, pose=pose)
    assert await response.json() == pose
    assert (await ask("Ghost", found=False)).status == 404


async def test_other_sites_cannot_connect(client):
    response = await client.get("/ws", headers={"Origin": "http://evil.example"})
    assert response.status == 403


async def test_detect(client):
    blank = cv2.imencode(".jpg", np.zeros((720, 960), np.uint8))[1].tobytes()
    response = await client.post("/api/detect", data=blank, headers={"Content-Type": "image/jpeg"})
    assert response.status == 200 and await response.json() == {"detections": []}
    for data, content_type in ((b"nope", "image/jpeg"), (blank, "text/plain")):
        response = await client.post("/api/detect", data=data, headers={"Content-Type": content_type})
        assert response.status == 400


async def test_scan(client):
    stages = (await (await client.post("/api/plan", json={"joints": PLAN["joints"], "base": [-0.7, 1.62, 1.5708], "scan": "left"})).json())["stages"]
    assert [s["name"] for s in stages] == ["look"] * 5 + ["home"]
    picture = cv2.imencode(".png", np.full((720, 960), 128, np.uint8))[1].tobytes()
    query = {"view": "wrist", "joints": ",".join(map(str, stages[0]["points"][-1]["q"])), "base": "-0.7,1.62,1.5708"}
    response = await client.post("/api/detect", params=query, data=picture, headers={"Content-Type": "image/png"})
    # Grey everywhere is neither a book nor an empty place.
    assert await response.json() == {"detections": [], "slots": [], "unclear": list(range(24, 30))}
    expecting = query | {"expect": "7,-0.7,2.4,1,1.5708"}
    assert (await client.post("/api/detect", params=expecting, data=picture, headers={"Content-Type": "image/png"})).status == 200
    for bad in ({"expect": "7"}, {"expect": "7,0,0,nan,0"}, {"base": "1,2"}, {"joints": "a"}, {"joints": "1,2,3,4,5,nan"}):
        assert (await client.post("/api/detect", params=query | bad, data=picture, headers={"Content-Type": "image/png"})).status == 400


async def test_look_over_a_table(client):
    plan = {"joints": PLAN["joints"], "base": [0, 0, 0], "look": "main table"}
    stages = (await (await client.post("/api/plan", json=plan)).json())["stages"]
    assert [s["name"] for s in stages] == ["survey"] * 2
    assert (await client.post("/api/plan", json=plan | {"look": "left"})).status == 400
    picture = cv2.imencode(".png", np.full((720, 960), 128, np.uint8))[1].tobytes()
    query = {"view": "wrist", "joints": ",".join(map(str, stages[0]["points"][-1]["q"])), "base": "0,0,0"}
    for at, status in (("main table", 200), ("left", 400), ("", 400)):
        response = await client.post("/api/detect", params=query | {"at": at}, data=picture, headers={"Content-Type": "image/png"})
        assert response.status == status and (status != 200 or await response.json() == {"detections": []})


async def test_sort(client):
    async def post(**body):
        response = await client.post("/api/sort", json=body)
        return response.status, await response.json()

    books = [{"id": 1, "slot": 0}, {"id": 2, "slot": 1}]  # slot 0 is the right one
    status, reply = await post(books=books, rack="left")
    assert status == 200 and {move["id"] for move in reply["moves"]} <= {1, 2} and reply["moves"]
    assert (await post(books=[]))[1] == {"moves": []}
    full = [{"id": i, "slot": i - 1} for i in range(1, 241)]
    assert await post(books=full, at="far left") == (200, {"moves": (await post(books=full))[1]["moves"]})
    assert (await post(books=[{"id": 1, "slot": None}], rack="back left"))[1]["moves"] == [{"id": 1, "slot": 89, "robot": 0}]
    assert (await post(books=[{"id": i, "slot": i} for i in range(18, 30)] + [{"id": i, "slot": i} for i in range(18)] + [{"id": 99, "slot": None}], rack="left"))[0] == 422
    for bad in ({}, {"books": [{"id": 1}]}, {"books": [{"id": 1, "slot": 240}]}, {"books": [books[0], books[0]]}, {"books": [{"id": i, "slot": None} for i in range(5)]}, {"books": books, "at": "table"}, {"books": books, "rack": "attic"}):
        assert (await post(**bad))[0] == 400
