"""The pictures in tests/spines were taken by tools/training, in rounds that the network did not learn from."""
import json
from pathlib import Path

import cv2
import numpy as np
import pytest

from server.cell import LENGTH, SLOTS
from server.kinematics import rotation, translation
from server.planner import Planner
from server.spines import SURE, SpineReader, corners_in, outline
from server.vision import Vision

FOLDER = Path(__file__).parent / "spines"
VIEWS = json.loads((FOLDER / "views.json").read_text())


@pytest.fixture(scope="module")
def vision():
    return Vision(SpineReader())


def taken(view):
    x, y, heading = view["belief"]
    return translation((x, y, 0)) @ rotation((0, 0, 1), heading) @ Planner().robot.tcp(np.array(view["q"]))


def without_tags(vision, view):
    """The picture with a grey patch over every tag of a book."""
    image = cv2.imread(str(FOLDER / f"{view['name']}.jpg"))
    for _, corners in vision._tags(cv2.imencode(".png", image)[1].tobytes(), "wrist"):
        centre = corners.mean(axis=0)
        cv2.fillConvexPoly(image, np.int32(centre + (corners - centre) * 1.25), (120, 120, 120))
    return cv2.imencode(".png", image)[1].tobytes()


@pytest.mark.parametrize("view", [view for view in VIEWS if view["kind"] == "shelf"], ids=lambda view: view["name"])
def test_reads_a_shelf_without_tags(vision, view):
    tool, picture = taken(view), without_tags(vision, view)
    assert not [found for found in Vision().read_shelves(picture, tool)[0] if "slot" in found]
    found, slots, unclear = vision.read_shelves(picture, tool)
    named = {d["slot"]: d["id"] for d in found if "slot" in d}
    assert len(named) >= 3 and all(view["places"].get(str(slot)) == book for slot, book in named.items())
    assert all(d["look"] >= SURE for d in found)
    # What it cannot tell does not count as empty.
    assert all(slot in named or str(slot) not in view["places"] for slot in slots) and not set(slots) & set(unclear)
    assert set(slots) | set(unclear) == set(Vision().read_shelves(picture, tool)[1])


def test_trusts_tags_first(vision):
    view = next(view for view in VIEWS if view["kind"] == "shelf")
    picture, tool = (FOLDER / f"{view['name']}.jpg").read_bytes(), taken(view)
    found = {d["slot"]: d for d in vision.read_shelves(picture, tool)[0] if "slot" in d}
    by_tag = {d["slot"]: d["id"] for d in Vision().read_shelves(picture, tool)[0] if "slot" in d}
    assert by_tag and all(found[slot]["id"] == book and "look" not in found[slot] for slot, book in by_tag.items())


@pytest.mark.parametrize("view", [view for view in VIEWS if view["kind"] == "close"], ids=lambda view: view["name"])
def test_confirms_the_book_in_front_of_the_gripper(vision, view):
    tool, picture = taken(view), without_tags(vision, view)
    at = SLOTS[view["slot"]]
    book = view["places"][str(view["slot"])]
    sees = lambda number: any(d["id"] == number for d in vision.read_shelves(picture, tool, (number, at.position, at.yaw))[0])
    assert sees(book) and not sees(book % 240 + 1)


def test_outline_of_a_title():
    """Of a book at the origin whose spine is towards -x. The title reads downwards, so its left end is the upper one."""
    corners = outline((0, 0, 0), 0)
    assert np.allclose(corners[:, 0], -LENGTH / 2) and corners[0, 2] > corners[1, 2] > 0.022 and corners[0, 1] < corners[3, 1]


def test_sees_nothing_from_behind():
    camera, tool = Vision().cameras["wrist"], taken(VIEWS[0])
    slot = SLOTS[next(iter(map(int, VIEWS[0]["places"])))]
    there = corners_in(camera, tool, slot.position, slot.yaw + np.pi)
    assert there is None
