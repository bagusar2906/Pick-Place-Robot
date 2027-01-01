import asyncio

import cv2
import numpy as np
import pytest

from server.app import create_app

PLAN = {"joints": [0] * 6, "pick": [-0.157, -0.216, 0.6438], "place": [-0.187, 0.216, 0.6438]}


@pytest.fixture
async def client(aiohttp_client):
    return await aiohttp_client(create_app())


async def test_pages_and_script_types(client):
    for path in ("/", "/messaging"):
        assert (await client.get(path)).status == 200
    for path in ("js/main.js", "vendor/rapier/rapier.mjs"):
        response = await client.get(f"/static/{path}")
        assert response.status == 200 and response.content_type == "text/javascript"


async def test_plan(client):
    response = await client.post("/api/plan", json=PLAN)
    assert response.status == 200
    assert len((await response.json())["stages"]) == 4


@pytest.mark.parametrize("change, status", [
    ({"joints": [0] * 5}, 400), ({"joints": None}, 400), ({"pick": ["a", 0, 0]}, 400),
    ({"pick": [float("nan"), 0, 0]}, 400), ({"pick_yaw": "x"}, 400), ({"obstacles": [[1]]}, 400), ({"pick": [2, 0, 0.6438]}, 422),
])
async def test_bad_plans(client, change, status):
    response = await client.post("/api/plan", json=PLAN | change)
    assert response.status == status
    assert (await response.json())["error"]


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
    blank = cv2.imencode(".jpg", np.zeros((960, 1280), np.uint8))[1].tobytes()
    response = await client.post("/api/detect", data=blank, headers={"Content-Type": "image/jpeg"})
    assert response.status == 200 and await response.json() == {"detections": []}
    for data, content_type in ((b"nope", "image/jpeg"), (blank, "text/plain")):
        response = await client.post("/api/detect", data=data, headers={"Content-Type": content_type})
        assert response.status == 400
