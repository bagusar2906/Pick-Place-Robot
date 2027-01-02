import asyncio
import json

import pytest
from aiohttp import web

from server import foreman
from server.app import FOREMAN, create_app
from server.foreman import MOST_ROUNDS, Gemini, Ollama, OpenAI

BOOKS = [{"id": 1, "title": "Atlas", "color": "red", "place": "main table"}, {"id": 2, "title": "Chess", "color": "blue", "place": "left"},
         {"id": 3, "title": "Law", "color": "red", "place": "side table"}]
WISH = "tidy up, but keep the red books on the side table"


def says(text):
    return {"type": "model_output", "content": [{"type": "text", "text": text}]}


def calls(name, number="c1", **values):
    return {"type": "function_call", "id": number, "name": name, "arguments": values}


@pytest.fixture
async def page(aiohttp_client, aiohttp_server, monkeypatch):
    """A client for a server whose Gemini is a stand-in that gives page.answers, one after the other, and records page.asked."""
    monkeypatch.setattr(foreman, "RETRY", (0, 0))

    async def answer(request):
        client.asked.append((dict(request.headers), await request.json()))
        found = client.answers.pop(0) if len(client.answers) > 1 else client.answers[0]
        if isinstance(found, float):
            await asyncio.sleep(found)
            found = []
        if isinstance(found, tuple):
            return web.json_response({"error": {"message": found[1]}}, status=found[0])
        if isinstance(found, str):
            return web.Response(text=found)
        return web.json_response(found if isinstance(found, dict) else {"status": "completed", "steps": found})

    stand_in = web.Application()
    stand_in.router.add_post("/", answer)
    address = str((await aiohttp_server(stand_in)).make_url("/"))
    app = create_app()
    app[FOREMAN] = Gemini("secret", address=address)
    client = await aiohttp_client(app)
    client.asked, client.address = [], address

    async def ask(**more):
        response = await client.post("/api/ask", json={"text": WISH, "books": BOOKS, **more})
        return response.status, await response.json()
    client.ask = ask
    return client


async def test_plain_requests_do_not_go_out(page):
    status, reply = await page.ask(text="bring me chess")
    assert status == 200 and reply["by"] == "rules" and "talk" not in reply and not page.asked


async def test_goes_on_with_what_happened(page):
    thought = {"type": "thought", "signature": "abc"}
    page.answers = [[thought, says("Red ones go to the side table."), calls("move_books", books=[1.0], to="side table"), calls("drive", "c2", to="left")],
                    [says("The atlas could not be moved.")]]
    status, first = await page.ask()
    assert status == 200 and first["by"] == "gemini" and first["reply"] == "Red ones go to the side table."
    assert first["actions"] == [{"do": "move", "books": [1], "to": "side table", "call": "c1"}, {"do": "drive", "to": "left", "call": "c2"}]
    (headers, body), = page.asked
    assert headers["x-goog-api-key"] == "secret" and body["store"] is False and "1 | Atlas | red | main table" in body["input"][0]["content"]

    status, last = await page.ask(talk=first["talk"], results=[{"call": "c1", "said": "It is out of reach.", "failed": True}])
    assert status == 200 and last["actions"] == [] and last["reply"] == "The atlas could not be moved."
    sent = page.asked[1][1]["input"]
    assert sent[1] == thought  # as it came, or Gemini refuses it
    assert [(step["call_id"], step.get("is_error")) for step in sent[-2:]] == [("c1", True), ("c2", True)]
    assert "out of reach" in sent[-2]["result"][0]["text"] and "1 | Atlas" in sent[-2]["result"][0]["text"] and "not done" in sent[-1]["result"][0]["text"]


@pytest.mark.parametrize("call, message", [
    (calls("move_books", books=[99], to="left"), "99"), (calls("move_books", books=[1], to="attic"), "can do"), (calls("move_books", books="1", to="left"), "list of ids"),
    (calls("move_books", to="left"), "list of ids"), (calls("open_door", to="left"), "can do"), (calls("drive"), "no such place"), (calls("sort_racks", to="main table", by="title"), "can do"),
])
async def test_wrong_calls_go_back_and_never_to_the_robots(page, call, message):
    page.answers = [[call], [says("It cannot be done.")]]
    status, reply = await page.ask()
    assert status == 200 and reply["actions"] == [] and len(page.asked) == 2
    result = page.asked[1][1]["input"][-1]
    assert result["is_error"] and message in result["result"][0]["text"]


async def test_lists_books_at_once(page):
    page.answers = [[calls("list_books", place="table")], [calls("take_stock", to="side table")]]
    _, reply = await page.ask()
    listing = page.asked[1][1]["input"][-1]["result"][0]["text"]
    assert "Atlas" in listing and "Law" in listing and "Chess" not in listing
    assert reply["actions"] == [{"do": "check", "to": "side table", "call": "c1"}] and reply["reply"] == "Taking stock of the side table."


async def test_ends_at_some_point(page):
    page.answers = [[calls("list_books")]]
    status, reply = await page.ask()
    assert status == 422 and "not done" in reply["error"] and len(page.asked) == MOST_ROUNDS


@pytest.mark.parametrize("answer, message, tries", [
    ((429, "Quota, per minute"), "limit", 3), ((429, "GenerateRequestsPerDay"), "limit", 1), ((400, "API key not valid"), "did not accept", 1), ((403, "no"), "did not accept", 1),
    ((503, "overloaded"), "busy", 3), ((404, "no model"), "error 404", 1), ("hello", "no sense", 1), ({"steps": 3}, "no sense", 1), ([], "did not answer", 1),
])
async def test_when_gemini_cannot_help(page, answer, message, tries):
    page.answers = [answer]
    status, reply = await page.ask()
    assert status == 422 and message in reply["error"] and "secret" not in reply["error"] and len(page.asked) == tries


async def test_says_that_it_is_slow(page, monkeypatch, caplog):
    monkeypatch.setattr(foreman, "TIMEOUT", 0.2)
    page.answers = [0.6]
    status, reply = await page.ask()
    assert status == 422 and "too long" in reply["error"] and reply["slow"] == "Gemini" and "did not answer within" in caplog.text


async def test_tries_again(page):
    page.answers = [(503, "overloaded"), [says("Nothing to do.")]]
    assert (await page.ask())[1]["reply"] == "Nothing to do."


@pytest.mark.parametrize("more", [
    {"talk": 3}, {"talk": {"steps": [], "rounds": 1}}, {"talk": {"steps": [3], "rounds": 1}}, {"talk": {"steps": [says("x")]}},
    {"talk": {"steps": [says("x")], "rounds": 1}, "results": [{"call": "c1"}]},
])
async def test_rejects_bad_talk(page, more):
    assert (await page.ask(**more))[0] == 400


async def test_ollama(page):
    page.app[FOREMAN] = Ollama(address=page.address)
    page.answers = [{"message": {"role": "assistant", "content": "To the side table.", "tool_calls": [{"function": {"name": "move_books", "arguments": {"books": [1], "to": "side table"}}}]}},
                    {"message": {"role": "assistant", "content": "All tidy."}}]
    _, first = await page.ask()
    (action,) = first["actions"]
    assert first["by"] == "ollama" and action["books"] == [1]
    _, last = await page.ask(talk=first["talk"], results=[{"call": action["call"], "said": "Done. Moved 1 book."}])
    assert last["reply"] == "All tidy." and not last["actions"]
    messages = page.asked[1][1]["messages"]
    assert [message["role"] for message in messages] == ["system", "user", "assistant", "tool"]
    assert messages[2]["tool_calls"][0]["function"]["name"] == "move_books" and messages[3]["content"].startswith("Done. Moved 1 book.")
    page.answers = [(404, "model not found")]
    assert "ollama pull" in (await page.ask())[1]["error"]


@pytest.fixture
def openai(page, monkeypatch):
    lead = foreman.lead
    monkeypatch.setattr("server.app.lead", lambda client, *more: lead(OpenAI("secret", address=page.address), *more))
    return page


async def test_openai(openai):
    thought = {"id": "rs_1", "type": "reasoning", "summary": [], "encrypted_content": "abc"}
    message = {"id": "msg_1", "type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "To the side table.", "annotations": []}]}
    call = {"id": "fc_1", "call_id": "call_1", "type": "function_call", "name": "move_books", "arguments": '{"books": [1], "to": "side table"}'}
    openai.answers = [{"status": "completed", "output": [thought, message, call]},
                      {"status": "completed", "output": [message | {"content": [{"type": "output_text", "text": "All tidy."}]}]}]
    _, first = await openai.ask()
    assert first["by"] == "openai" and first["reply"] == "To the side table."
    assert first["actions"] == [{"do": "move", "books": [1], "to": "side table", "call": "call_1"}]
    _, last = await openai.ask(talk=first["talk"], results=[{"call": "call_1", "said": "Done. Moved 1 book."}])
    assert last["reply"] == "All tidy." and not last["actions"]
    headers, body = openai.asked[1]
    assert headers["Authorization"] == "Bearer secret" and body["store"] is False and body["tools"][0]["name"] == "move_books"
    assert body["input"][1:4] == [thought, message, call]  # as they came
    assert body["input"][4]["type"] == "function_call_output" and body["input"][4]["call_id"] == "call_1" and "Moved 1 book" in body["input"][4]["output"]

    status, reply = await openai.ask(talk=first["talk"] | {"by": "Gemini"})
    assert status == 422 and "Gemini began" in reply["error"]


@pytest.mark.parametrize("answer, message, tries", [
    ((401, "Incorrect API key provided"), "did not accept", 1), ((429, "insufficient_quota"), "no credit", 1), ((429, "rate_limit_exceeded"), "busy", 3),
    ((503, "server_is_overloaded"), "busy", 3), ((404, "model_not_found"), "error 404", 1), ({"status": "incomplete", "output": []}, "no sense", 1),
    ({"output": [{"type": "function_call", "call_id": "c", "name": "drive", "arguments": "{"}]}, "no sense", 1),
])
async def test_when_openai_cannot_help(openai, answer, message, tries):
    openai.answers = [answer]
    status, reply = await openai.ask()
    assert status == 422 and message in reply["error"] and len(openai.asked) == tries


async def test_chooses_who_leads(monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "k")
    monkeypatch.setenv("OPENAI_API_KEY", "k")
    assert isinstance(foreman.foreman("openai"), OpenAI)
    assert isinstance(foreman.foreman("auto"), Gemini) and isinstance(foreman.foreman("ollama", "x"), Ollama) and foreman.foreman("claude") is None
    monkeypatch.delenv("GEMINI_API_KEY")
    assert isinstance(foreman.foreman("auto"), OpenAI)
    monkeypatch.delenv("OPENAI_API_KEY")
    assert foreman.foreman("auto") is None and create_app(ai="gemini")[FOREMAN] is None
