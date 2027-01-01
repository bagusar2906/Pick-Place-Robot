"""The robot's surroundings: table, racks and books. Sizes come from cell.json, which the page reads too.

Metres, z up from the floor. The robot stands at the origin, the table is ahead of it (+x), the racks are
to its left (+y), its right and behind it. A book stands upright. Its yaw is the direction from its spine
to its opening edge, so the robot, which grips it by the spine, points the gripper that way.
In a book's own frame x is that direction, z points to its top edge and the front cover faces -y.
Books may also lie flat, on the table or on top of each other.
"""
import json
import math
from dataclasses import dataclass
from pathlib import Path

import numpy as np

CELL = json.loads((Path(__file__).parent.parent / "static" / "assets" / "cell.json").read_text())
LENGTH, THICKNESS, HEIGHT, GRIP = (CELL["book"][key] for key in ("length", "thickness", "height", "grip"))
TABLE, RACK = CELL["table"], CELL["rack"]


@dataclass(frozen=True)
class Place:
    """Where a book is, or is to go."""
    position: tuple  # the book's centre
    yaw: float
    rack: str | None = None  # the name of the rack it is in
    flat: str | None = None  # "front" or "back", the cover that is up, if it lies flat

    def pose(self):
        """The book's frame in the world, 4 x 4."""
        x, up = np.array([math.cos(self.yaw), math.sin(self.yaw), 0]), np.array([0, 0, 1.0])
        y = {"front": -up, "back": up, None: np.cross(up, x)}[self.flat]
        t = np.eye(4)
        t[:3, :3] = np.column_stack([x, y, np.cross(x, y)])
        t[:3, 3] = self.position
        return t


class Box:
    """A box turned about the vertical, or several sharing one frame."""

    def __init__(self, origin, yaw, low, high):
        c, s = math.cos(yaw), math.sin(yaw)
        self.axes = np.array([[c, s, 0], [-s, c, 0], [0, 0, 1]])
        self.origin = np.asarray(origin, float)[:, None]
        self.low, self.high = np.atleast_2d(low)[:, :, None], np.atleast_2d(high)[:, :, None]

    def hit_by(self, points, margin=0.0):
        """Whether any of the points (3 x n) is inside."""
        local = self.axes @ (points - self.origin)
        return bool(((local > self.low - margin) & (local < self.high + margin)).all(axis=1).any())


def book_box(place):
    """The space a book takes up. Under one that lies flat there can only be more books, so that counts as well."""
    if place.flat:
        half = np.array([LENGTH, HEIGHT, THICKNESS]) / 2
        return Box(place.position, place.yaw, (*-half[:2], TABLE["top"] - place.position[2]), half)
    half = np.array([LENGTH, THICKNESS, HEIGHT]) / 2
    return Box(place.position, place.yaw, -half, half)


def pile_below(place):
    """What a flat book lies on, as a list of boxes."""
    if not place.flat or place.position[2] - THICKNESS / 2 < TABLE["top"] + 0.01:
        return []
    half = np.array([LENGTH, HEIGHT]) / 2
    return [Box(place.position, place.yaw, (*-half, TABLE["top"] - place.position[2]), (*half, -THICKNESS / 2))]


TABLE_BOX = Box((0, 0, 0), 0, (TABLE["x"][0], TABLE["y"][0], 0), (TABLE["x"][1], TABLE["y"][1], TABLE["top"]))


class Rack:
    """In a rack's own frame x leads into it and is 0 at its front, and y runs to the left as the robot sees it."""

    def __init__(self, name, angle):
        self.name, self.yaw = name, math.radians(angle)
        self.direction = np.array([math.cos(self.yaw), math.sin(self.yaw), 0])
        origin = self.direction * RACK["front"]
        half, depth, post, top = RACK["width"] / 2, RACK["depth"], RACK["post"], RACK["shelves"][-1]
        boxes = [((0, -half, z - RACK["thickness"]), (depth, half, z)) for z in RACK["shelves"]]
        boxes += [((x, y, 0), (x + post, y + post, top)) for x in (0, depth - post) for y in (-half, half - post)]
        self.steel = Box(origin, self.yaw, *zip(*boxes))
        # Everything the rack takes up, with books on its top shelf.
        self.block = Box(origin, self.yaw, (0, -half, 0), (depth, half, top + HEIGHT + 0.01))

        left = np.array([-self.direction[1], self.direction[0], 0])
        self.slots = [
            Place(tuple(origin + self.direction * (RACK["inset"] + LENGTH / 2) + left * y + [0, 0, z + HEIGHT / 2]), self.yaw, name)
            for z in RACK["shelves"] for y in RACK["columns"]]


RACKS = [Rack(**side) for side in RACK["sides"]]
SLOTS = [slot for rack in RACKS for slot in rack.slots]  # the page numbers them in the same order
SPOTS = [Place((CELL["spots"]["radius"] * math.cos(a), CELL["spots"]["radius"] * math.sin(a), TABLE["top"] + HEIGHT / 2), a)
         for a in np.radians(CELL["spots"]["angles"]).tolist()]  # free places on the table
