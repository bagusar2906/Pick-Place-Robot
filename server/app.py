"""Web server: serves the page, runs the room, plans motions, and runs the messaging demo.

    python -m server.app [--host 127.0.0.1] [--port 8080] [--browser path]
"""
import argparse
import asyncio
import contextlib
import itertools
import json
import logging
import math
import random
from dataclasses import replace
from pathlib import Path
from urllib.parse import urlsplit

import numpy as np
from aiohttp import WSMsgType, web
from aiohttp.web_fileresponse import CONTENT_TYPES

from .ask import RACK_NAMES, NotUnderstood, ask, check, claude, describe, understand
from .cell import SLOTS, SPOTS, TABLES, THICKNESS, THICKNESSES, TRAY_SLOTS, Place
from .floor import find_base, find_things, moved
from .foreman import Ollama, TooSlow, foreman, lead, read_talk
from .kinematics import ROBOT_FILE, Robot, rotation, translation
from .planner import Planner, PlanningError
from .question import MODEL as QUESTION_MODEL, Evidence, answer_question, read_question
from .room import Room
from .solver import read_problem, solve
from .spines import MODEL, SpineReader
from .sort import NoRoom, Tray, share_moves
from .vision import Vision

STATIC = ROBOT_FILE.parents[2]
POSE_TIMEOUT = 2.0
MOST_SEEN = 1000  # points from the scanner
MOST_ROBOTS = 4
log = logging.getLogger("server")

# Windows can map these to text/plain in its registry, and browsers then refuse to run them.
for extension, mime in {".js": "text/javascript", ".mjs": "text/javascript", ".glb": "model/gltf-binary"}.items():
    CONTENT_TYPES.add_type(mime, extension)

VISION = web.AppKey("vision", Vision)
ROBOT = web.AppKey("robot", Robot)
CLAUDE = web.AppKey("claude", object)
FOREMAN = web.AppKey("foreman", object)
SOCKETS = web.AppKey("sockets", dict)
IDS = web.AppKey("ids", itertools.count)
ROOM = web.AppKey("room", Room)
EVIDENCE = web.AppKey("evidence", Evidence)
EYES = web.AppKey("eyes", object)
STATE = web.AppKey("state", dict)
STATE_FILE = web.AppKey("state_file", object)
STATE_PARTS = {"room", "page"}


def error(status, message):
    return web.json_response({"error": message}, status=status)


def numbers(value, count, name):
    if (not isinstance(value, list) or len(value) != count
            or any(isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) for v in value)):
        raise ValueError(f"{name} must be a list of {count} finite numbers")
    return [float(v) for v in value]


async def read_json(request):
    # Requiring the JSON content type stops other web sites from posting here through the user's browser.
    if request.content_type != "application/json":
        raise ValueError("send JSON with Content-Type: application/json")
    body = await request.json()
    if not isinstance(body, dict):
        raise ValueError("the body must be a JSON object")
    return body


# --- pick and place -------------------------------------------------------------------

def read_thickness(value):
    """The "thickness" of a book. Without it, the book counts as one of the thickest."""
    thickness, = numbers([value.get("thickness", THICKNESS)], 1, "thickness")
    if not min(THICKNESSES) <= thickness <= THICKNESS:
        raise ValueError(f"thickness must be from {min(THICKNESSES)} to {THICKNESS}")
    return thickness


def read_place(value, name):
    """A Place from {"slot": n} (in a rack), {"tray": n}, {"spot": n} or {"position", "yaw", "flat"} (on a table).

    All may have the "thickness" of the book, else it counts as one of the thickest."""
    if not isinstance(value, dict):
        raise ValueError(f"{name} must be an object")
    thickness = read_thickness(value)
    for key, places in (("slot", SLOTS), ("tray", TRAY_SLOTS), ("spot", SPOTS)):
        if key in value:
            if type(value[key]) is not int or not 0 <= value[key] < len(places):
                raise ValueError(f"{key} must be a whole number from 0 to {len(places) - 1}")
            return replace(places[value[key]], thickness=thickness)
    yaw, = numbers([value.get("yaw", 0)], 1, "yaw")
    flat = value.get("flat")
    if flat not in ((None, "front", "back", "any") if name == "put" else (None, "front", "back")):
        raise ValueError('flat must be "front", "back" or null, and may be "any" in put')
    return Place(tuple(numbers(value.get("position"), 3, f"{name} position")), yaw, flat=flat, thickness=thickness)


async def plan(request):
    """Plans one of: moving a book from "take" to "put", putting down a held book ("hold", "put", or from wherever the arm is "grasp", "put"),
    driving to a base pose ("drive") around what the scanner has "seen" on the floor and the other "robots", looking along the shelves of a rack ("scan"), looking over a table ("look"), or without any of those folding the arm."""
    try:
        body = await read_json(request)
        joints = numbers(body.get("joints"), 6, "joints")
        base = numbers(body.get("base", [0, 0, 0]), 3, "base")
        hold = body.get("hold")
        if hold is not None and (type(hold) is not int or hold not in (0, 1)):
            raise ValueError("hold must be what an earlier plan returned")
        grasp = numbers(body["grasp"], 16, "grasp") if "grasp" in body else None
        thickness = read_thickness(body)
        goal = numbers(body["drive"], 3, "drive") if "drive" in body else None
        seen = body.get("seen", [])
        if not isinstance(seen, list) or len(seen) > MOST_SEEN:
            raise ValueError(f"seen must be a list of at most {MOST_SEEN} points")
        seen = [numbers(point, 2, "each point seen") for point in seen]
        robots = body.get("robots", [])
        if not isinstance(robots, list) or len(robots) > MOST_ROBOTS:
            raise ValueError(f"robots must be a list of at most {MOST_ROBOTS} base poses")
        robots = [numbers(robot, 3, "each of the robots") for robot in robots]
        rack = body.get("scan")
        if rack is not None and rack not in RACK_NAMES:
            raise ValueError(f"scan must be one of {', '.join(RACK_NAMES)}")
        over = body.get("look")
        if over is not None and over not in TABLES:
            raise ValueError(f"look must be one of {', '.join(TABLES)}")
        moving = goal is None and rack is None and over is None and ("take" in body or "put" in body or hold is not None)
        put = read_place(body.get("put"), "put") if moving else None
        take = read_place(body.get("take"), "take") if moving and hold is None and grasp is None else None
        leaning = read_place(body["leaning"], "leaning") if take and "leaning" in body else None
        others = body.get("others", [])
        if not isinstance(others, list) or len(others) > 2 * len(SLOTS):
            raise ValueError(f"others must be a list of at most {2 * len(SLOTS)} places")
        others = [read_place(other, "each of the others") for other in others]
    except ValueError as e:
        return error(400, str(e))

    if goal and body.get("locate") is True and (found := find_base(seen, base, robots)):
        seen, base = moved(seen, base, found), found
    things = find_things(seen, robots) if goal else []

    def work():
        planner = Planner(request.app[ROBOT], others, base)
        if goal:
            return planner.drive_to(joints, goal, things, robots), put, None
        if rack:
            return planner.scan(joints, rack), put, None
        if over:
            return planner.look_over(joints, over), put, None
        if grasp:
            return *planner.put_away(joints, np.reshape(grasp, (4, 4), "F"), put, thickness), None
        if take:
            return planner.move_book(joints, take, put, leaning)
        return (planner.place_book(joints, hold, put) if put else planner.go_home(joints)), put, None

    try:
        stages, put, holding = await asyncio.to_thread(work)
    except PlanningError as e:
        log.info("No plan: %s", e)
        return web.json_response({"error": str(e), "target": e.target, "things": things}, status=422)
    log.info("Planned %s", ", ".join(f"{s['name']} {s['points'][-1]['t']:.1f}s" for s in stages))
    return web.json_response({"stages": stages, "flat": put and put.flat, "hold": holding, "things": things, "base": list(base)})


async def detect(request):
    """Finds the tags in an image from the camera named in ?view=, sent as the request body.

    The view "base" sees the racks and the tables, and also tells where the robot is, if possible as seen from the one named in ?at=. For the
    view "wrist" the query may have the arm's "joints" and the "base" pose, separated by commas. Then the answer tells in which slots the
    books are or, with the name of a table in ?at=, where on that table. With ?expect=, the number of a standing book, its position and its yaw, it also
    tells whether that one is there if its tag cannot be read."""
    if request.content_type not in ("image/jpeg", "image/png"):
        return error(400, "send a JPEG or PNG image")
    try:
        image, view = await request.read(), request.query.get("view", "wrist")
        if view == "base":
            found, location = await asyncio.to_thread(request.app[VISION].find_base, image, request.query.get("at"))
            return web.json_response({"detections": found, "location": location})
        if view == "wrist" and "joints" in request.query:
            joints, base = (numbers([float(v) for v in request.query.get(key, "").split(",")], count, key) for key, count in (("joints", 6), ("base", 3)))
            tool = translation((*base[:2], 0)) @ rotation((0, 0, 1), base[2]) @ request.app[ROBOT].tcp(np.array(joints))
            if "at" in request.query:
                return web.json_response({"detections": await asyncio.to_thread(request.app[VISION].read_table, image, tool, request.query["at"])})
            expected = None
            if "expect" in request.query:
                number, *position, yaw = numbers([float(v) for v in request.query["expect"].split(",")], 5, "expect")
                expected = int(number), position, yaw
            found, slots, unclear = await asyncio.to_thread(request.app[VISION].read_shelves, image, tool, expected)
            if known := [book["name"] for book in found if "look" in book]:
                request.app[ROOM].ai.flash("Spine reader", f"Knows {', '.join(known[:3])}{' and more' if len(known) > 3 else ''} by the spine, without a tag")
            return web.json_response({"detections": found, "slots": slots, "unclear": unclear})
        found = await asyncio.to_thread(request.app[VISION].detect, image, view)
    except ValueError as e:
        return error(400, str(e))
    return web.json_response({"detections": found})


def read_book(value):
    if (not isinstance(value, dict) or type(value.get("id")) is not int or value.get("place") not in ("table", "tray", *TABLES, *RACK_NAMES)
            or any(not isinstance(value.get(key), str) or not 0 < len(value[key]) <= 60 for key in ("title", "color"))):
        raise ValueError('each of the books must have "id", "title", "color" and "place"')
    return {key: value[key] for key in ("id", "title", "color", "place")}


async def wish(request):
    """Turns a request in plain words into actions, see ask.py. If the answer has a "talk", send that back with the "results" of the actions
    to hear what comes next, until there are no more actions, see foreman.py."""
    try:
        body = await read_json(request)
        text, books = body.get("text"), body.get("books")
        if not isinstance(text, str) or not 0 < len(text.strip()) <= 500:
            raise ValueError("text must have 1 to 500 characters")
        if not isinstance(books, list) or len(books) > 2 * len(SLOTS):
            raise ValueError(f"books must be a list of at most {2 * len(SLOTS)}")
        books, text, leader = [read_book(book) for book in books], text.strip(), request.app[FOREMAN]
        talk = read_talk(body["talk"], body.get("results", [])) if "talk" in body else None
        if talk and not leader:
            return error(422, "Nobody leads the robots any more, so this request ends here. See --ai.")
    except ValueError as e:
        return error(400, str(e))
    ai = request.app[ROOM].ai
    try:
        answer = None
        if not talk:
            with contextlib.suppress(NotUnderstood):
                actions = check(understand(text, books), books)
                answer = {"actions": actions, "reply": describe(actions, books), "by": "rules"}
        if answer is None and leader:
            with ai.using(leader.name, "Deciding what to do next" if talk else "Working out your request", isinstance(leader, Ollama)):
                answer = await lead(leader, text, books, *talk or ())
        elif answer is None:
            with ai.using("Claude", "Working out your request") if request.app[CLAUDE] else contextlib.nullcontext():
                answer = await ask(request.app[CLAUDE], text, books)
    except TooSlow as e:
        return web.json_response({"error": str(e), "slow": leader.name}, status=422)
    except NotUnderstood as e:
        return error(422, str(e))
    log.info("Asked for %s (by %s)", answer["actions"], answer["by"])
    return web.json_response(answer)


async def problem(request):
    """Finds out from pictures why a robot could not do its task, and what to do about it, see solver.py."""
    try:
        task, trouble, tried, books, facts, pictures = read_problem(await read_json(request))
    except ValueError as e:
        return error(400, str(e))
    client = request.app[EYES]
    try:
        with request.app[ROOM].ai.using(client.name, "Looking at what went wrong") if client else contextlib.nullcontext():
            return web.json_response(await solve(client, task, trouble, tried, books, facts, pictures, request.app[EVIDENCE]))
    except NotUnderstood as e:
        return error(422, str(e))


async def solver(request):
    """Who could do that, or null."""
    return web.json_response({"by": request.app[EYES] and request.app[EYES].name})


async def question(request):
    """Answers a question about the room from pictures, or tells where a robot has to look first, see question.py."""
    try:
        text, books, facts, pictures, may_look = read_question(await read_json(request))
    except ValueError as e:
        return error(400, str(e))
    client = request.app[EYES]
    try:
        with request.app[ROOM].ai.using(client.name, f"Looking at {len(pictures)} pictures") if client else contextlib.nullcontext():
            return web.json_response(await answer_question(client, text, books, facts, pictures, may_look, request.app[EVIDENCE]))
    except NotUnderstood as e:
        return error(422, str(e))


async def evidence(request):
    """A picture that an answer named."""
    data = request.app[EVIDENCE].pictures.get(int(request.match_info["number"]))
    return web.Response(body=data, content_type="image/jpeg") if data else error(404, "this picture is not kept any more")


async def sort(request):
    """Plans sorting a rack, or all of them, see sort.py. "books" are all books in the racks
    and on the trays, as they should stand. Those on a tray have the slot null, and so has a move to there. "at" is the rack where
    the robot is, or a list of those for several robots. Then a book on a tray has the number of its "robot", from 0, and so has each move."""
    try:
        body = await read_json(request)
        rack, at, books = body.get("rack"), body.get("at"), body.get("books")
        at = at if isinstance(at, list) else [at]
        if not 0 < len(at) <= MOST_ROBOTS or any(name is not None and name not in RACK_NAMES for name in (rack, *at)):
            raise ValueError(f"rack and at must be one of {', '.join(RACK_NAMES)}")
        if not isinstance(books, list) or any(
                not isinstance(book, dict) or type(book.get("id")) is not int or "slot" not in book
                or book["slot"] is not None and (type(book["slot"]) is not int or not 0 <= book["slot"] < len(SLOTS)) for book in books):
            raise ValueError(f'each of the books must have an "id" and a "slot" from 0 to {len(SLOTS) - 1}, or null')
        if any(type(book.get("robot", 0)) is not int or not 0 <= book.get("robot", 0) < len(at) for book in books):
            raise ValueError(f"robot must be a whole number below {len(at)}")
        books = [(book["id"], Tray(book.get("robot", 0)) if book["slot"] is None else book["slot"]) for book in books]
        slots = [slot for _, slot in books if not isinstance(slot, Tray)]
        if len({book for book, _ in books}) < len(books) or len(set(slots)) < len(slots):
            raise ValueError("no two books may have the same id or slot")
        if any(sum(slot == Tray(robot) for _, slot in books) > len(TRAY_SLOTS) for robot in range(len(at))):
            raise ValueError(f"the tray holds {len(TRAY_SLOTS)} books")
    except ValueError as e:
        return error(400, str(e))
    try:
        moves = share_moves(books, rack, at)
    except NoRoom as e:
        return error(422, str(e))
    return web.json_response({"moves": [
        {"id": book, "slot": None if isinstance(slot, Tray) else slot, "robot": robot} for book, slot, robot in moves]})


# --- what the room and the page look like after a restart or a reload --------------------

def read_state(path):
    """What was saved last, or nothing."""
    if path is None or not path.exists():
        return {}
    try:
        state = json.loads(path.read_text("utf-8"))
        return {name: part for name, part in state.items() if name in STATE_PARTS and isinstance(part, dict)}
    except (OSError, ValueError, AttributeError) as e:
        log.warning("%s cannot be read, so the page starts afresh: %s", path, e)
        return {}


async def state(request):
    return web.json_response(request.app[STATE])


async def save_state(request):
    """Keeps the "room", the "page" or both, as they were sent. What is in there only the page knows. The room comes from the browser
    that runs it, which has the ?key= for that."""
    try:
        body = await read_json(request)
        if not body or not body.keys() <= STATE_PARTS or not all(isinstance(part, dict) for part in body.values()):
            raise ValueError('send "room", "page" or both, each a JSON object')
    except ValueError as e:
        return error(400, str(e))
    if "room" in body and not request.app[ROOM].opens(request):
        return error(403, "only the browser that runs the room may save it")
    request.app[STATE].update(body)
    if path := request.app[STATE_FILE]:
        try:
            # Another file first, so that there is always a whole one.
            draft = path.with_name(path.name + ".new")
            draft.write_text(json.dumps(request.app[STATE]), "utf-8")
            draft.replace(path)
        except OSError as e:
            log.warning("The state of the page was not written to %s: %s", path, e)
    return web.json_response({})


# --- messaging demo -------------------------------------------------------------------
# page -> server   {"type": "pose", "position", "rotation"}            the cube reports where it is
#                  {"type": "next_position", "position"}               the cube asks where to go
#                  {"type": "object_pose", "id", "found", "pose"}      reply to get_object_pose
# server -> page   {"type": "color", "rgb"}
#                  {"type": "destination", "position"}
#                  {"type": "get_object_pose", "id", "name"}

async def messages(request):
    origin = request.headers.get("Origin")
    if origin and urlsplit(origin).netloc != request.host:
        return error(403, "cross-origin connections are not allowed")
    ws = web.WebSocketResponse(heartbeat=20, max_msg_size=64 * 1024)
    await ws.prepare(request)
    pending = {}  # request id -> future, for questions this page still has to answer
    sockets = request.app[SOCKETS]
    sockets[ws] = pending
    try:
        async for message in ws:
            if message.type != WSMsgType.TEXT:
                continue
            try:
                data = json.loads(message.data)
                kind = data["type"]
                if kind == "pose":
                    log.info("Cube rotation: %s", numbers(data["rotation"], 4, "rotation"))
                elif kind == "next_position":
                    _, _, z = numbers(data["position"], 3, "position")
                    await ws.send_json({"type": "destination",
                                        "position": [random.uniform(-4, 4), random.uniform(-4, 4), z]})
                elif kind == "object_pose":
                    future = pending.get(data["id"])
                    if future and not future.done():
                        future.set_result(data)
                else:
                    raise ValueError(f"unknown message type {kind!r}")
            except (ValueError, KeyError, TypeError) as e:
                await ws.send_json({"type": "error", "message": f"Bad message: {e}"})
    finally:
        del sockets[ws]
        for future in pending.values():
            future.cancel()
    return ws


async def color(request):
    """Recolour the cube on every connected page. Without "rgb" the colour is random."""
    try:
        body = await read_json(request)
        rgb = body.get("rgb") or [random.randint(0, 255) for _ in range(3)]
        rgb = [int(v) for v in numbers(rgb, 3, "rgb")]
        if not all(0 <= v <= 255 for v in rgb):
            raise ValueError("rgb values must be between 0 and 255")
    except ValueError as e:
        return error(400, str(e))
    sockets = list(request.app[SOCKETS])
    await asyncio.gather(*(ws.send_json({"type": "color", "rgb": rgb}) for ws in sockets), return_exceptions=True)
    return web.json_response({"rgb": rgb, "pages": len(sockets)})


async def object_pose(request):
    """Ask the most recently opened page where one of its objects is."""
    sockets = request.app[SOCKETS]
    if not sockets:
        return error(503, "no page is connected")
    ws, pending = list(sockets.items())[-1]
    request_id = next(request.app[IDS])
    pending[request_id] = asyncio.get_running_loop().create_future()
    try:
        await ws.send_json({"type": "get_object_pose", "id": request_id, "name": request.match_info["name"]})
        reply = await asyncio.wait_for(pending[request_id], POSE_TIMEOUT)
    except (TimeoutError, asyncio.CancelledError, ConnectionError):
        return error(504, "the page did not answer")
    finally:
        pending.pop(request_id, None)
    if not reply.get("found"):
        return error(404, "the page has no object with that name")
    return web.json_response(reply.get("pose"))


# --- app ------------------------------------------------------------------------------

def page(name):
    async def handler(_):
        return web.FileResponse(STATIC / name)
    return handler


@web.middleware
async def no_stale_files(request, handler):
    response = await handler(request)
    response.headers.setdefault("Cache-Control", "no-cache")  # revalidate, so edits show up on reload
    return response


def create_app(state_file=None, run_room=None, ai="none", model=None, question_model=None):
    """The state of the room and the page is kept in `state_file`, or without one only as long as the server runs.
    With `run_room`, the browser (or None to look for one), host and port, the server also runs the room.
    `ai` is who helps with requests that the rules do not understand: "gemini", "openai", "ollama", "claude",
    "none", or "auto" for the first of Gemini, OpenAI and Claude with credentials. `model` is for the first three. Questions about
    the room go to Gemini if it has a key and `ai` allows it, to the `question_model`."""
    app = web.Application(middlewares=[no_stale_files], client_max_size=8 * 1024 * 1024)
    app[ROBOT] = Planner().robot
    app[VISION] = Vision(SpineReader() if MODEL.exists() else None)
    app[FOREMAN] = foreman(ai, model)
    app[EYES] = foreman("gemini", question_model or QUESTION_MODEL) if ai in ("auto", "gemini") else None
    app[CLAUDE] = claude() if ai == "claude" or ai == "auto" and not app[FOREMAN] else None
    if ai != "none":
        log.info("Requests that the rules do not understand go to %s", app[FOREMAN].name if app[FOREMAN] else "Claude, if it has a sign-in" if app[CLAUDE] else "nobody")
    app[SOCKETS] = {}
    app[STATE_FILE] = state_file
    app[STATE] = read_state(state_file)
    app[IDS] = itertools.count(1)
    room = app[ROOM] = Room()
    app[EVIDENCE] = Evidence()
    helper = app[FOREMAN] or app[CLAUDE]
    room.ai.helper = helper and {"name": getattr(helper, "name", "Claude"), "isHere": isinstance(helper, Ollama)}
    room.ai.eyes = app[EYES] and app[EYES].name
    app.on_shutdown.append(room.close)
    if run_room:
        async def running(_):
            task = asyncio.create_task(room.run(*run_room))
            yield
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task
        app.cleanup_ctx.append(running)
    app.add_routes([
        web.get("/", page("index.html")),
        web.get("/messaging", page("messaging.html")),
        web.get("/room", page("room.html")),
        web.get("/live", room.connect),
        web.post("/api/plan", plan),
        web.post("/api/detect", detect),
        web.post("/api/ask", wish),
        web.post("/api/question", question),
        web.post("/api/problem", problem),
        web.get("/api/problem", solver),
        web.get(r"/api/question/pictures/{number:\d{1,9}}", evidence),
        web.post("/api/sort", sort),
        web.get("/api/state", state),
        web.post("/api/state", save_state),
        web.post("/api/color", color),
        web.get("/api/objects/{name}/pose", object_pose),
        web.get("/ws", messages),
        web.static("/static", STATIC),
    ])
    return app


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8080)
    parser.add_argument("--state", type=Path, default=STATIC.parent / "state.json", help="where to keep what the room and the page look like")
    parser.add_argument("--browser", help="the Chrome, Edge or Chromium that runs the room, without a window")
    parser.add_argument("--ai", choices=("auto", "gemini", "openai", "ollama", "claude", "none"), default="auto",
                        help="who helps with requests that the rules do not understand. auto: Gemini with GEMINI_API_KEY, else OpenAI with OPENAI_API_KEY, else Claude")
    parser.add_argument("--model", help="the model of Gemini, OpenAI or Ollama")
    parser.add_argument("--question-model", help="the model of Gemini that answers questions about the room")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s: %(message)s")
    logging.getLogger("aiohttp.access").setLevel(logging.WARNING)
    web.run_app(create_app(args.state, (args.browser, args.host, args.port), args.ai, args.model, args.question_model), host=args.host, port=args.port)


if __name__ == "__main__":
    main()
