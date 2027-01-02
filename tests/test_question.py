import base64

import pytest
from aiohttp import web

from server import foreman
from server.app import EYES, ROOM, create_app
from server.foreman import Gemini
from server.question import MOST_KEPT, MOST_PICTURES, Evidence

PICTURES = [{"shows": "gripper camera of robot 1", "reads": "Chess (shelf 1, place 5)", "data": base64.b64encode(b"\xff\xd8one").decode()}, {"shows": "side table, look 1 of 1", "data": base64.b64encode(b"\xff\xd8two").decode()}]
QUESTION = {"text": "What is on the side table?", "books": [{"id": 2, "title": "Chess", "color": "blue", "where": "left rack, shelf 1, place 5"}],
            "facts": ["Robot 1: at the side table."], "pictures": PICTURES, "may_look": True}


def calls(name, **values):
    return {"type": "function_call", "id": "c1", "name": name, "arguments": values}


@pytest.fixture
async def page(aiohttp_client, aiohttp_server, monkeypatch):
    """A client for a server whose Gemini is a stand-in that answers with page.steps and records what it was asked, and what the pages were told meanwhile."""
    monkeypatch.setattr(foreman, "RETRY", ())

    async def answer(request):
        client.asked.append(await request.json())
        client.uses = list(client.app[ROOM].ai.uses.values())
        return web.json_response({"steps": client.steps}) if client.steps is not None else web.Response(status=500)

    stand_in = web.Application(client_max_size=10 ** 7)
    stand_in.router.add_post("/", answer)
    app = create_app()
    app[EYES] = Gemini("secret", address=str((await aiohttp_server(stand_in)).make_url("/")))
    client = await aiohttp_client(app)
    client.asked, client.steps = [], []

    async def ask(**more):
        response = await client.post("/api/question", json=QUESTION | more)
        return response.status, await response.json()
    client.ask = ask
    return client


async def test_answers_with_evidence(page):
    page.steps = [{"type": "thought", "signature": "x"}, calls("answer", text=" The chess book. ", evidence=[
        {"picture": 2, "box": [100, 200, 300, 400], "shows": "Chess"}, {"picture": 1, "box": [0, 0, 0, 0]}, {"picture": 2, "box": [0, 0, 500, 1000]}, {"picture": 3}, "nonsense"])]
    status, reply = await page.ask()
    assert status == 200 and reply["answer"] == "The chess book." and reply["by"] == "Gemini"
    first, second = reply["evidence"]
    assert first["marks"] == [{"shows": "Chess", "box": [0.2, 0.1, 0.4, 0.3]}, {"shows": "", "box": [0, 0, 1, 0.5]}] and first["taken"] == PICTURES[1]["shows"]
    assert second["marks"] == [{"shows": "", "box": None}]
    picture = await page.get(f"/api/question/pictures/{first['picture']}")
    assert picture.content_type == "image/jpeg" and await picture.read() == b"\xff\xd8two"
    assert (await page.get("/api/question/pictures/99")).status == 404

    body, = page.asked
    parts = body["input"][0]["content"]
    assert [part["data"] for part in parts if part["type"] == "image"] == [picture["data"] for picture in PICTURES]
    assert "Chess (shelf 1, place 5)" in parts[1]["text"] and "read" not in parts[3]["text"]
    assert "2 | Chess | blue | left rack" in parts[0]["text"] and body["store"] is False and {tool["name"] for tool in body["tools"]} == {"look_at", "answer"}
    assert page.uses == [{"who": "Gemini", "what": "Looking at 2 pictures", "isHere": False}] and not page.app[ROOM].ai.uses


async def test_wants_a_look(page):
    page.steps = [calls("look_at", place="side table")]
    assert await page.ask() == (200, {"look": "side table"})
    page.steps = [calls("look_at", place="kitchen")]
    assert (await page.ask())[0] == 422
    page.steps = [calls("look_at", place="side table")]
    assert (await page.ask(may_look=False))[0] == 422  # there is no such function any more
    assert [tool["name"] for tool in page.asked[-1]["tools"]] == ["answer"]


async def test_plain_words_are_an_answer_too(page):
    page.steps = [{"type": "model_output", "content": [{"type": "text", "text": "I cannot see that."}]}]
    assert (await page.ask())[1] == {"answer": "I cannot see that.", "evidence": [], "by": "Gemini"}


async def test_trouble(page):
    for steps in (None, [], [calls("answer", text=3)]):
        page.steps = steps
        status, reply = await page.ask()
        assert status == 422 and reply["error"] and not page.app[ROOM].ai.uses


async def test_needs_gemini(aiohttp_client, monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "secret")
    for ai, eyes in (("none", None), ("openai", None), ("ollama", None), ("gemini", "Gemini")):
        app = create_app(ai=ai)
        assert app[ROOM].ai.eyes == eyes
    response = await (await aiohttp_client(create_app())).post("/api/question", json=QUESTION)
    assert response.status == 422 and "need Gemini" in (await response.json())["error"]


async def test_refuses_nonsense(page):
    for bad in ({"text": " "}, {"text": 1}, {"books": [{"id": 1}]}, {"facts": [1]}, {"pictures": None}, {"pictures": PICTURES[:1] * (MOST_PICTURES + 1)},
                {"pictures": [{"shows": "x", "data": "?"}]}, {"pictures": [{"shows": "x"}]}, {"pictures": [PICTURES[0] | {"reads": 1}]}, {"pictures": [{"shows": "x", "data": "aGk="}]}):
        assert (await page.ask(**bad))[0] == 400, bad
    assert not page.asked


def test_keeps_only_the_last_pictures():
    evidence = Evidence()
    numbers = [evidence.keep(b"") for _ in range(MOST_KEPT + 3)]
    assert list(evidence.pictures) == numbers[3:]
