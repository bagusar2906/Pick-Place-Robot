import json
import os

import pytest
from aiohttp import web

from server.app import CLAUDE, create_app
from server.ask import NotUnderstood, ask, check, claude, describe, understand

TITLES = ["Atlas", "Chess", "Physics", "Birds", "Law", "Atlas II", "Chess II", "Physics II", "Birds II", "Chess III"]
COLORS = ["red", "blue", "dark red", "green", "red"]
PLACES = ["table", "left", "right", "back left", "table", "left", "right", "back left", "left", "right"]
BOOKS = [{"id": i + 1, "title": t, "color": COLORS[i % 5], "place": p} for i, (t, p) in enumerate(zip(TITLES, PLACES))]


def move(to, *books):
    return {"do": "move", "books": list(books), "to": to}


@pytest.mark.parametrize("text, actions", [
    ("bring me the chess book", [move("table", 2)]),
    ("Could you please get me Chess II?", [move("table", 7)]),
    ("I'd like the chess book, volume 3.", [move("table", 10)]),
    ("fetch chess 3", [move("table", 10)]),
    ("put the physics books in the left rack", [move("left", 3, 8)]),
    ("bring me all the chess books", [move("table", 2, 7, 10)]),
    ("bring the chess and physics books", [move("table", 2, 3)]),
    ("put the bird book back", [move("racks", 4)]),
    ("take the atlas to the back left rack", [move("back left", 1)]),
    ("put law in the far left bookcase", [move("far left", 5)]),
    ("sort the far right rack by colour", [{"do": "sort", "to": "far right", "by": "color"}]),
    ("go to the far back right rack", [{"do": "drive", "to": "far back right"}]),
    ("put chess 2 in the far back left rack", [move("far back left", 7)]),
    ("go to the far left rack", [{"do": "drive", "to": "far left"}]),
    ("put law in the back left bookcase", [move("back left", 5)]),
    ("bring me book 7", [move("table", 7)]),
    ("get BOOK-008", [move("table", 8)]),
    ("clear the table", [move("racks", 1, 5)]),
    ("put everything away", [move("racks", 1, 5)]),
    ("tidy up please", [move("racks", 1, 5)]),
    ("put all books on the table in the right rack", [move("right", 1, 5)]),
    ("bring me a dark red book", [move("table", 3)]),
    ("bring me the red books", [move("table", 6, 10)]),
    ("bring me two books from the right rack", [move("table", 3, 7)]),
    ("move all books from the left rack to the back left rack", [move("back left", 2, 6, 9)]),
    ("bring me the chess book and put the atlas away", [move("table", 2), move("racks", 1)]),
    ("bring me chess, then put it in the back left rack", [move("table", 2), move("back left", 2)]),
    ("put law away, then clear the table", [move("racks", 5), move("racks", 1)]),
    ("go to the left rack", [{"do": "drive", "to": "left"}]),
    ("sort the left rack", [{"do": "sort", "to": "left", "by": "title"}]),
    ("please sort all the books in the back left bookcase by colour", [{"do": "sort", "to": "back left", "by": "color"}]),
    ("sort the shelves alphabetically, then bring me chess", [{"do": "sort", "to": "racks", "by": "title"}, move("table", 2)]),
    ("take stock", [{"do": "check", "to": "racks"}]),
    ("please do a stocktaking of the left rack", [{"do": "check", "to": "left"}]),
    ("check the back left shelf and bring me chess", [{"do": "check", "to": "back left"}, move("table", 2)]),
    ("count the books in all the racks", [{"do": "check", "to": "racks"}]),
    ("drive back to the table", [{"do": "drive", "to": "table"}]),
])
def test_plain_requests(text, actions):
    assert check(understand(text, BOOKS), BOOKS) == actions


@pytest.mark.parametrize("text, message", [
    ("bring me something for a rainy day", "rainy"), ("bring me the chess book but not the second", "but not"),
    ("bring me book 99", "no book 99"), ("bring me chess 4", "no volume 4"), ("the chess book", "Where"), ("please", "What"),
    ("bring me eight books from the right rack", "only 3"), ("sing a song", "Where"), ("bring me", "Which"),
    ("sort the left rack by weight", "weight"),
])
def test_says_what_is_not_understood(text, message):
    with pytest.raises(NotUnderstood, match=message):
        understand(text, BOOKS)


def test_knows_books_on_the_tray():
    books = [book | ({"place": "tray"} if book["id"] == 2 else {}) for book in BOOKS]
    assert understand("bring me chess", books) == [move("table", 2)]
    assert understand("put everything away", books) == [move("racks", 1, 2, 5)]


def test_checks_actions():
    many = [{"id": n, "title": "Law", "color": "red", "place": "left"} for n in range(30)]
    for actions in ([move("table", *range(21))], [move("side table", *range(12))], [move("side table rack", 1)], [move("attic", 1)], [move("left")], [move("left", 99)], [{"do": "drive", "to": "racks"}]):
        with pytest.raises(NotUnderstood):
            check(actions, many)


def test_describes_actions():
    assert describe([move("table", 2, 3, 4), {"do": "drive", "to": "left"}], BOOKS) == \
        "Taking Chess, Physics and Birds to the table, then driving to the left rack."


@pytest.fixture
async def page(aiohttp_client, aiohttp_server):
    """A client for a server whose Claude is a stand-in that answers with page.answer and records page.asked."""
    anthropic = pytest.importorskip("anthropic")

    async def messages(request):
        client.asked.append((dict(request.headers), await request.json()))
        if isinstance(client.answer, int):
            return web.json_response({"type": "error", "error": {"type": "x", "message": "no"}}, status=client.answer)
        text = client.answer if isinstance(client.answer, str) else json.dumps(client.answer)
        return web.json_response({
            "id": "msg_1", "type": "message", "role": "assistant", "model": "claude-opus-5-6", "stop_reason": client.stop, "stop_sequence": None,
            "content": [{"type": "text", "text": text}], "usage": {"input_tokens": 1, "output_tokens": 1}})

    stand_in = web.Application()
    stand_in.router.add_post("/v1/messages", messages)
    server = await aiohttp_server(stand_in)
    app = create_app()
    app[CLAUDE] = anthropic.AsyncAnthropic(api_key="test", base_url=str(server.make_url("")).rstrip("/"), max_retries=0)
    client = await aiohttp_client(app)
    client.asked, client.stop = [], "end_turn"
    return client


async def test_claude_is_not_asked_about_plain_requests(page):
    reply = await (await page.post("/api/ask", json={"text": "bring me chess", "books": BOOKS})).json()
    assert reply == {"actions": [move("table", 2)], "reply": "Taking Chess to the table.", "by": "rules"} and not page.asked


async def test_claude_reads_other_requests(page):
    page.answer = {"actions": [move("table", 4), {"do": "drive", "books": [], "to": "left"}], "reply": "Birds are cheerful."}
    for action in page.answer["actions"]:
        action["by"] = None
    reply = await (await page.post("/api/ask", json={"text": "something cheerful for a rainy day", "books": BOOKS})).json()
    assert reply == {"actions": [move("table", 4), {"do": "drive", "to": "left"}], "reply": "Birds are cheerful.", "by": "claude"}
    (headers, body), = page.asked
    assert body["model"] == "claude-opus-5-6" and body["fallbacks"] == "default" and "server-side-fallback" in headers["anthropic-beta"]
    assert body["output_config"]["effort"] == "low" and body["output_config"]["format"]["type"] == "json_schema"
    assert "4 | Birds | green | back left" in body["messages"][0]["content"]


@pytest.mark.parametrize("answer, stop, message", [
    ({"actions": [], "reply": "I cannot sing."}, "end_turn", None), ({"actions": [move("table", 99) | {"by": None}], "reply": "x"}, "end_turn", "can do"),
    ('{"actions": [', "max_tokens", "no sense"), ({"actions": [], "reply": ""}, "refusal", "did not answer"),
    (401, "", "did not accept"), (429, "", "busy"), (500, "", "error 500"),
])
async def test_when_claude_cannot_help(page, answer, stop, message):
    page.answer, page.stop = answer, stop
    response = await page.post("/api/ask", json={"text": "sing a song", "books": BOOKS})
    reply = await response.json()
    if message:
        assert response.status == 422 and message in reply["error"]
    else:
        assert response.status == 200 and reply["actions"] == [] and reply["reply"] == "I cannot sing."


@pytest.mark.parametrize("broken", [False, True])
async def test_without_credentials(monkeypatch, tmp_path, broken):
    pytest.importorskip("anthropic")
    for name in list(os.environ):
        if name.startswith("ANTHROPIC_"):
            monkeypatch.delenv(name)
    for name in ("HOME", "USERPROFILE", "APPDATA", "XDG_CONFIG_HOME"):
        monkeypatch.setenv(name, str(tmp_path))
    if broken:
        monkeypatch.setenv("ANTHROPIC_CONFIG_DIR", str(tmp_path / "nowhere"))
    client = claude()
    assert (client is None) == broken
    with pytest.raises(NotUnderstood, match="song"):
        await ask(client, "bring me a song", BOOKS)


@pytest.mark.parametrize("body", [
    {}, {"text": "", "books": []}, {"text": "x" * 501, "books": []}, {"text": "x", "books": 3}, {"text": "x", "books": [{"id": 1}]},
    {"text": "x", "books": [BOOKS[0] | {"place": "attic"}]},
])
async def test_rejects_bad_input(page, body):
    assert (await page.post("/api/ask", json=body)).status == 400

@pytest.mark.parametrize("text", ["put the atlas in the back rack", "go to the far back rack"])
def test_asks_which_back_rack(text):
    with pytest.raises(NotUnderstood, match="Which one.*far back right"):
        understand(text, BOOKS)


@pytest.mark.parametrize("text, actions", [
    ("bring chess to the side table", [move("side table", 2)]), ("put book 5 on the main table", [move("main table", 5)]),
    ("clear the side table", [move("racks", 5)]), ("clear the table", [move("racks", 1, 5)]), ("clear both tables", [move("racks", 1, 5)]),
    ("put the books from the main table in the left rack", [move("left", 1)]), ("drive to the side table", [{"do": "drive", "to": "side table"}]),
    ("move all books from the main table to the side table", [move("side table", 1)]), ("bring me two red books", [move("table", 6, 10)]),
])
def test_two_tables(text, actions):
    books = [book | {"place": {1: "main table", 5: "side table"}.get(book["id"], book["place"])} for book in BOOKS]
    assert check(understand(text, books), books) == actions


def test_describes_tables():
    assert describe([move("side table", 2)], BOOKS) == "Taking Chess to the side table."
