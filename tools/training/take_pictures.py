"""Takes the pictures from which the spine reader learns: what the camera on the gripper sees of the racks, drawn by the page's own simulation.

    python -m tools.training.take_pictures [--rounds 45] [--folder training]

In each round the books stand in another order, in another light. The robot looks along the racks as for Take stock, and at single books as
when it fetches them, each time from a place that is a little off. The folder gets the pictures, and in views.json what is in them:
where the robot was and thinks it was, and which book is in which slot. books.json has the titles. Next comes train.py.
"""
import argparse
import asyncio
import json
import random
import subprocess
import tempfile
from dataclasses import replace
from pathlib import Path

import numpy as np
from aiohttp import web

from server.app import create_app
from server.cell import RACKS, THICKNESSES, book_box
from server.planner import HOME, Planner, finger_holds
from server.room import OPTIONS, find_browser, remove

HERE = Path(__file__).parent
OFF = 0.02, 0.02, 0.025        # m, m and radians that the robot is not where it parks
MISTAKEN = 0.004, 0.004, 0.006  # what it does not know of that, for a standard deviation
CLOSE = 45                     # single books to look at in each round


def views_of_a_rack():
    """The arm's joints for a look at each shelf, and at each place in a rack just before the gripper reaches for a book there."""
    planner = Planner(base=RACKS[0].parking)
    shelves = [stage["points"][-1]["q"] for stage in planner.scan(HOME, RACKS[0].name) if stage["name"] == "look"]
    close = []
    for slot in RACKS[0].slots:
        take = replace(slot, thickness=random.choice(THICKNESSES)).seen_from(planner.base)
        taking = planner.with_books([], book_box(take))
        for hold in finger_holds(take.thickness):
            into = next((into for into, _ in taking._ways(take, np.array(HOME), hold, True)), None)
            if into:
                close.append(into[0].tolist())
    return shelves, close


def rounds(count, shelves, close):
    """The views of each round."""
    for number in range(count):
        views = []
        wanted = [(rack, q, "shelf") for rack in RACKS for q in shelves] + [(random.choice(RACKS), random.choice(close), "close") for _ in range(CLOSE)]
        for i, (rack, q, kind) in enumerate(wanted):
            base = [float(v + random.uniform(-off, off)) for v, off in zip(rack.parking, OFF)]
            belief = [float(v + random.gauss(0, off)) for v, off in zip(base, MISTAKEN)]
            views.append({"name": f"{number:03d}-{i:03d}", "base": base, "belief": belief, "q": [float(v) for v in q], "kind": kind, "round": number})
        yield views


async def take(count, folder):
    shelves, close = await asyncio.to_thread(views_of_a_rack)
    print(f"Looking from {len(shelves)} places at shelves and from {len(close)} at single books")
    folder.mkdir(parents=True, exist_ok=True)
    jobs, known, done = rounds(count, shelves, close), {}, asyncio.get_running_loop().create_future()
    app = create_app()

    async def job(request):
        views = next(jobs, None)
        for view in views or ():
            known[view["name"]] = view
        if views:
            print(f"Round {views[0]['round'] + 1} of {count}", flush=True)
        return web.json_response({"views": views})

    async def picture(request):
        name = request.query["name"]
        known[name]["places"] = json.loads(request.query["places"])
        (folder / f"{name}.jpg").write_bytes(await request.read())
        return web.Response()

    async def books(request):
        (folder / "books.json").write_bytes(await request.read())
        return web.Response()

    async def finish(request):
        done.set_result(await request.text())
        return web.Response()

    app.router.add_get("/training/job", job)
    app.router.add_post("/training/picture", picture)
    app.router.add_post("/training/books", books)
    app.router.add_post("/training/done", finish)
    app.router.add_static("/training", HERE)
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    port = site._server.sockets[0].getsockname()[1]
    profile = tempfile.mkdtemp(prefix="pick-place-training-")
    browser = subprocess.Popen([find_browser(), *OPTIONS, f"--user-data-dir={profile}", f"http://127.0.0.1:{port}/training/pictures.html"],
                               stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        trouble = await asyncio.wait_for(done, 60 + 60 * count)
        if trouble:
            raise SystemExit(f"The page failed: {trouble}")
    finally:
        browser.terminate()
        browser.wait()
        await runner.cleanup()
        remove(profile)
    (folder / "views.json").write_text(json.dumps([view for view in known.values() if "places" in view]))
    print(f"{len(known)} pictures in {folder}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--rounds", type=int, default=45)
    parser.add_argument("--folder", type=Path, default=Path("training"))
    args = parser.parse_args()
    asyncio.run(take(args.rounds, args.folder))
