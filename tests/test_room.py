import asyncio
import sys

import pytest

from server import activity
from server import room as room_module
from server.app import ROOM, create_app


@pytest.fixture
async def client(aiohttp_client):
    return await aiohttp_client(create_app())


async def open_room(client):
    return await client.ws_connect("/live", params={"key": client.app[ROOM].key})


async def until(ws, kind):
    while (message := await ws.receive_json(timeout=2))["type"] != kind:
        pass
    return message


async def test_passes_on_what_the_room_and_the_pages_say(client):
    pages = [await client.ws_connect("/live") for _ in range(2)]
    for page in pages:
        assert await page.receive_json() == {"type": "host", "up": False, "trouble": ""}
        assert await page.receive_json() == {"type": "ai", "helper": None, "eyes": None, "uses": []}
    await pages[0].send_json({"do": "stop"})  # nobody is there to do it
    host = await open_room(client)
    for page in pages:
        assert (await page.receive_json())["up"]
    await host.send_json({"type": "frame", "robots": []})
    await host.send_bytes(b"\0\1picture")
    for page in pages:
        assert await page.receive_json() == {"type": "frame", "robots": []}
        assert await page.receive_bytes() == b"\0\1picture"
    await pages[1].send_json({"do": "send", "book": 3})
    assert await host.receive_json() == {"do": "send", "book": 3}
    await pages[1].close()
    assert await host.receive_json() == {"do": "left"}
    await host.close()
    assert not (await pages[0].receive_json())["up"]


async def test_bad_commands_do_not_reach_the_room(client):
    host, page = await open_room(client), await client.ws_connect("/live")
    for text in ("{", "[]", "{}", '{"do": 1}'):
        await page.send_str(text)
        assert (await until(page, "error"))["message"]
    await page.send_json({"do": "stop"})
    assert await host.receive_json() == {"do": "stop"}


async def test_only_its_browser_runs_the_room(client):
    assert (await client.get("/live", params={"key": "guess"})).status == 403
    assert (await client.get("/live", headers={"Origin": "http://elsewhere.example"})).status == 403
    first = await open_room(client)
    second = await open_room(client)
    assert (await first.receive(timeout=2)).type.name in ("CLOSE", "CLOSING", "CLOSED")
    page = await client.ws_connect("/live")
    assert (await page.receive_json())["up"]
    await page.send_json({"do": "stop"})
    assert await second.receive_json() == {"do": "stop"}


async def test_drops_a_page_that_does_not_keep_up(client, monkeypatch):
    monkeypatch.setattr(room_module, "MOST_WAITING", 5)
    page = await client.ws_connect("/live")
    await page.receive_json()
    room = client.app[ROOM]
    for _ in range(7):
        room.tell_pages("{}")  # without a chance to send in between
    assert not room.pages


async def test_says_so_without_a_browser(client, monkeypatch):
    monkeypatch.setattr(room_module, "find_browser", lambda: None)
    page = await client.ws_connect("/live")
    await until(page, "ai")
    await client.app[ROOM].run(None, "127.0.0.1", 1)
    assert "--browser" in (await page.receive_json())["trouble"]


async def test_starts_a_browser_again_that_ends(client, monkeypatch, tmp_path):
    monkeypatch.setattr(room_module, "RETRY", (0.01,))
    started, begin = [], room_module.subprocess.Popen

    def popen(command, **options):
        started.append(command)
        return begin([sys.executable, "-c", "pass" if len(started) < 3 else "import time; time.sleep(60)"], **options)
    monkeypatch.setattr(room_module.subprocess, "Popen", popen)
    page = await client.ws_connect("/live")
    await until(page, "ai")
    running = asyncio.create_task(client.app[ROOM].run("browser", "0.0.0.0", client.port))
    for _ in range(2):
        assert "has ended" in (await page.receive_json(timeout=10))["trouble"]
    while len(started) < 3:
        await asyncio.sleep(0.05)
    assert started[0][0] == "browser" and started[0][-1] == f"http://127.0.0.1:{client.port}/room?key={client.app[ROOM].key}"
    running.cancel()
    with pytest.raises(asyncio.CancelledError):
        await running


async def test_tells_the_pages_which_ai_is_at_work(client, monkeypatch):
    monkeypatch.setattr(activity, "FLASH", 0.05)
    page, ai = await client.ws_connect("/live"), client.app[ROOM].ai
    assert (await until(page, "ai"))["uses"] == []
    with ai.using("Gemini", "Looking"):
        assert (await until(page, "ai"))["uses"] == [{"who": "Gemini", "what": "Looking", "isHere": False}]
        late = await client.ws_connect("/live")
        assert len((await until(late, "ai"))["uses"]) == 1
        ai.flash("Spine reader", "one")
        ai.flash("Spine reader", "two")
        await until(page, "ai")
        assert [use["what"] for use in (await until(page, "ai"))["uses"]] == ["Looking", "two"]
        assert [use["what"] for use in (await until(page, "ai"))["uses"]] == ["Looking"]  # it goes away by itself
    assert (await until(page, "ai"))["uses"] == []
