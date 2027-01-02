import base64

import pytest
from aiohttp import web

from server import foreman
from server.app import EYES, ROOM, create_app
from server.foreman import Gemini

PICTURES = [{"shows": "main table from above", "reads": "Chess (neither stands nor lies flat); Atlas (lies flat)", "data": base64.b64encode(b"\xff\xd8one").decode()}]
BOOKS = [{"id": 1, "title": "Atlas", "color": "red", "where": "main table"}, {"id": 2, "title": "Chess", "color": "blue", "where": "main table"}]
PROBLEM = {"task": "Take Chess, BOOK-002, id 2, to a rack.", "trouble": "BOOK-002 is neither standing nor lying flat.", "tried": [], "books": BOOKS, "facts": [], "pictures": PICTURES}


@pytest.fixture
async def page(aiohttp_client, aiohttp_server, monkeypatch):
    """A client for a server whose Gemini is a stand-in that makes the call client.call and records what it was asked."""
    monkeypatch.setattr(foreman, "RETRY", ())

    async def answer(request):
        client.asked.append(await request.json())
        client.uses = list(client.app[ROOM].ai.uses.values())
        name, values = client.call
        return web.json_response({"steps": [{"type": "function_call", "id": "c", "name": name, "arguments": values}] if name else []})

    stand_in = web.Application(client_max_size=10 ** 7)
    stand_in.router.add_post("/", answer)
    app = create_app()
    app[EYES] = Gemini("secret", address=str((await aiohttp_server(stand_in)).make_url("/")))
    client = await aiohttp_client(app)
    client.asked = []

    async def ask(name=None, values=None, **more):
        client.call = name, values
        response = await client.post("/api/problem", json=PROBLEM | more)
        return response.status, await response.json()
    client.ask = ask
    return client


async def test_chooses_a_step(page):
    status, step = await page.ask("set_aside", {"book": 1, "wrong": " Chess leans on Atlas. ", "picture": 1, "box": [100, 200, 300, 400]}, tried=["Tried again. It failed."])
    evidence, = step.pop("evidence")
    assert status == 200 and step == {"do": "set_aside", "book": 1, "wrong": "Chess leans on Atlas.", "by": "Gemini"}
    assert evidence["marks"] == [{"shows": "Chess leans on Atlas.", "box": [0.2, 0.1, 0.4, 0.3]}]
    assert await (await page.get(f"/api/question/pictures/{evidence['picture']}")).read() == b"\xff\xd8one"
    first, *_, last = page.asked[0]["input"][0]["content"]
    assert "1 | Atlas | red | main table" in first["text"] and "neither standing" in last["text"] and "Tried again." in last["text"]
    assert page.uses == [{"who": "Gemini", "what": "Looking at what went wrong", "isHere": False}] and not page.app[ROOM].ai.uses


async def test_other_steps(page):
    assert (await page.ask("look_at", {"place": "far left", "wrong": "x"}))[1] == {"do": "look_at", "place": "far left", "wrong": "x", "by": "Gemini", "evidence": []}
    assert (await page.ask("ask_person", {"please": "Take it away.", "help": "dance", "wrong": "x"}))[1]["help"] == "other"
    for name in ("search_tables", "try_again", "give_up"):
        assert (await page.ask(name, {"wrong": "x", "picture": 7}))[1]["do"] == name


async def test_refuses_steps_that_make_no_sense(page):
    for name, values in ((None, None), ("dance", {"wrong": "x"}), ("try_again", {}), ("try_again", "x"), ("set_aside", {"book": 99, "wrong": "x"}), ("set_aside", {"book": True, "wrong": "x"}),
                         ("look_at", {"place": "kitchen", "wrong": "x"}), ("ask_person", {"wrong": "x"})):
        status, reply = await page.ask(name, values)
        assert status == 422 and reply["error"], name
    assert not page.app[ROOM].ai.uses


async def test_refuses_nonsense(page):
    for bad in ({"task": ""}, {"trouble": 1}, {"tried": None}, {"tried": [1]}, {"tried": ["x"] * 20}, {"books": None}, {"pictures": [1]}):
        assert (await page.ask(**bad))[0] == 400, bad
    assert not page.asked


async def test_says_who_can_do_it(page, aiohttp_client):
    assert await (await page.get("/api/problem")).json() == {"by": "Gemini"}
    other = await aiohttp_client(create_app())
    assert await (await other.get("/api/problem")).json() == {"by": None}
    assert (await other.post("/api/problem", json=PROBLEM)).status == 422
