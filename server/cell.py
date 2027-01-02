"""The robot's surroundings: tables, racks and books. Sizes come from cell.json, which the page reads too.

Metres, z up from the floor. At the main table the robot parks at the origin and has the table ahead (+x). Other tables are
the same as seen from where the robot parks at them. That is the frame in which cell.json gives the size of a table.
The racks stand elsewhere in the room, each with a parking place in front of it. A book stands upright. Its yaw is the direction from its spine
to its opening edge, so the robot, which grips it by the spine, points the gripper that way.
In a book's own frame x is that direction, z points to its top edge and the front cover faces -y.
Books may also lie flat, on the table or on top of each other.
"""
import json
import math
from dataclasses import dataclass, replace
from pathlib import Path

import numpy as np

CELL = json.loads((Path(__file__).parent.parent / "static" / "assets" / "cell.json").read_text())
LENGTH, HEIGHT, GRIP = (CELL["book"][key] for key in ("length", "height", "grip"))
THICKNESSES = CELL["book"]["thicknesses"]  # of books 1, 2, ... and then from the start again
THICKNESS = max(THICKNESSES)
TABLE, RACK = CELL["table"], CELL["rack"]


def thickness_of(number):
    """The thickness of book `number`."""
    return THICKNESSES[(number - 1) % len(THICKNESSES)]


def tag_size(thickness):
    """The side of the tag on the spine and the top edge: as large as fits with its white border."""
    return (thickness - 0.0025) * 0.8


@dataclass(frozen=True)
class Place:
    """Where a book is, or is to go."""
    position: tuple  # the book's centre
    yaw: float
    rack: str | None = None  # the name of the rack it is in
    flat: str | None = None  # "front" or "back", the cover that is up, if it lies flat
    thickness: float = THICKNESS
    tray: bool = False  # on the robot's own tray. Then position and yaw are in the robot's frame

    def pose(self):
        """The book's frame in the world, 4 x 4."""
        x, up = np.array([math.cos(self.yaw), math.sin(self.yaw), 0]), np.array([0, 0, 1.0])
        y = {"front": -up, "back": up, None: np.cross(up, x)}[self.flat]
        t = np.eye(4)
        t[:3, :3] = np.column_stack([x, y, np.cross(x, y)])
        t[:3, 3] = self.position
        return t

    def seen_from(self, base):
        """The same place in the frame of a robot whose base is at (x, y, heading)."""
        if self.tray:
            return self
        return replace(self, position=tuple(to_base(base) @ np.subtract(self.position, (*base[:2], 0))), yaw=self.yaw - base[2])


def to_base(base):
    """Rotation from the room's axes to those of a base at (x, y, heading)."""
    c, s = math.cos(base[2]), math.sin(base[2])
    return np.array([[c, s, 0], [-s, c, 0], [0, 0, 1]])


class Box:
    """A box turned about the vertical, or several sharing one frame."""

    def __init__(self, origin, yaw, low, high):
        c, s = math.cos(yaw), math.sin(yaw)
        self.yaw = yaw
        self.axes = np.array([[c, s, 0], [-s, c, 0], [0, 0, 1]])
        self.origin = np.asarray(origin, float)[:, None]
        self.low, self.high = np.atleast_2d(low)[:, :, None], np.atleast_2d(high)[:, :, None]

    def seen_from(self, base):
        """The same box in the frame of a robot whose base is at (x, y, heading)."""
        box = Box(to_base(base) @ (self.origin[:, 0] - (*base[:2], 0)), self.yaw - base[2], 0, 0)
        box.low, box.high = self.low, self.high
        return box

    def bounds(self):
        """The lowest and highest x, y and z of any corner, one after the other."""
        corners = np.vstack([np.where(pick, self.high[:, :, 0], self.low[:, :, 0]) for pick in np.ndindex(2, 2, 2)])
        placed = corners @ self.axes + self.origin[:, 0]
        return np.concatenate([placed.min(axis=0), placed.max(axis=0)])

    def hit_by(self, points, margin=0.0):
        """Whether any of the points (3 x n) is inside."""
        local = self.axes @ (points - self.origin)
        return bool(((local > self.low - margin) & (local < self.high + margin)).all(axis=1).any())


def book_box(place):
    """The space a book takes up. Under one that lies flat there can only be more books, so that counts as well."""
    if place.flat:
        half = np.array([LENGTH, HEIGHT, place.thickness]) / 2
        return Box(place.position, place.yaw, (*-half[:2], TABLE["top"] - place.position[2]), half)
    half = np.array([LENGTH, place.thickness, HEIGHT]) / 2
    return Box(place.position, place.yaw, -half, half)


def pile_below(place):
    """What a flat book lies on, as a list of boxes."""
    if not place.flat or place.position[2] - place.thickness / 2 < TABLE["top"] + 0.01:
        return []
    half = np.array([LENGTH, HEIGHT]) / 2
    return [Box(place.position, place.yaw, (*-half, TABLE["top"] - place.position[2]), (*half, -place.thickness / 2))]


def _tray():
    """Places for standing books on the tray behind the arm, and the boxes it is made of, both in the robot's frame."""
    tray = CELL["tray"]
    top, (back, front), half, post = tray["top"], tray["x"], tray["half_width"], tray["post"]
    slots = [Place((x, 0, top + HEIGHT / 2), math.radians(tray["angle"]), tray=True) for x in tray["slots"]]
    boxes = [((back, -half, top - tray["thickness"]), (front, half, top)),
             ((post[0] - post[1], -post[1], CELL["base"]["top"]), (post[0] + post[1], post[1], top))]
    boxes += [(((a + b) / 2 - 0.001, -half, top), ((a + b) / 2 + 0.001, half, top + tray["divider"]))
              for a, b in zip(tray["slots"], tray["slots"][1:])]
    return slots, Box((0, 0, 0), 0, *zip(*boxes))


TRAY_SLOTS, TRAY_BOX = _tray()
TABLES = {table["name"]: (*map(float, table["parking"]), math.radians(table["angle"])) for table in CELL["tables"]}  # where the robot parks
MAIN_TABLE = next(iter(TABLES))
READING_TABLES = [table["name"] for table in CELL["tables"] if table.get("reading")]  # people read there. Nothing goes there unless somebody names it
TABLE_BOXES = {name: Box((x, y, 0), yaw, (TABLE["x"][0], TABLE["y"][0], 0), (TABLE["x"][1], TABLE["y"][1], TABLE["top"]))
               for name, (x, y, yaw) in TABLES.items()}


def from_table(name, points):
    """Points (n x 2) in the frame of a table, in the room."""
    x, y, yaw = TABLES[name]
    return np.asarray(points, float) @ to_base((x, y, yaw))[:2, :2] + (x, y)


TABLE_MIDDLES = {name: from_table(name, [(sum(TABLE["x"]) / 2, sum(TABLE["y"]) / 2)])[0] for name in TABLES}


def _walls():
    """What the walls take up on the floor: (centre, half size) of each. They run along x or y."""
    found = []
    for x0, y0, x1, y1 in CELL["walls"]["lines"]:
        half = CELL["walls"]["thickness"] / 2
        found.append((((x0 + x1) / 2, (y0 + y1) / 2), (abs(x1 - x0) / 2 + half, abs(y1 - y0) / 2 + half)))
    return found


WALLS = _walls()


def table_at(position):
    """The name of the table closest to a position."""
    return min(TABLES, key=lambda name: math.dist(TABLE_MIDDLES[name], position[:2]))


class Rack:
    """In a rack's own frame x leads into it and is 0 at its front, and y runs to the left as the robot sees it.

    `position` is the middle of its front, on the floor.
    """

    def __init__(self, name, angle, position):
        self.name, self.yaw = name, math.radians(angle)
        self.direction = np.array([math.cos(self.yaw), math.sin(self.yaw), 0])
        origin = self.origin = np.array([*position, 0.0])
        self.parking = (*(origin - self.direction * RACK["parking"])[:2].tolist(), self.yaw)
        half, depth, side, top = RACK["width"] / 2, RACK["depth"], RACK["side"], RACK["shelves"][-1]
        boxes = [((0, -half, z - RACK["thickness"]), (depth, half, z)) for z in RACK["shelves"]]
        boxes += [((0, y, 0), (depth, y + side, top)) for y in (-half, half - side)]
        boxes += [((depth - RACK["back"], -half, 0), (depth, half, top)),
                  ((0.02, -half, 0), (0.04, half, RACK["shelves"][0]))]  # the back and the plinth
        # The plates with the tags, which stick out at the sides.
        mark = CELL["landmarks"]
        low, high = (mark["height"] + end * mark["face"] / 2 for end in (-1, 1))
        boxes += [((-0.004, y - mark["face"] / 2, low), (0, y + mark["face"] / 2, high)) for y in (-mark["rack"], mark["rack"])]
        self.boards = Box(origin, self.yaw, *zip(*boxes))
        # Everything the rack takes up, with books on its top shelf.
        self.block = Box(origin, self.yaw, (0, -half, 0), (depth, half, top + HEIGHT + 0.01))

        left = np.array([-self.direction[1], self.direction[0], 0])
        self.slots = [
            Place(tuple(origin + self.direction * (RACK["inset"] + LENGTH / 2) + left * y + [0, 0, z + HEIGHT / 2]), self.yaw, name)
            for z in RACK["shelves"] for y in RACK["columns"]]


RACKS = [Rack(**side) for side in RACK["sides"]]
PARKING = TABLES | {rack.name: rack.parking for rack in RACKS}  # base poses


def parking_for(place):
    """The name of the parking place from which the robot reaches a place in the room."""
    return place.rack or table_at(place.position)


def _landmarks():
    """Corners (4 x 3, clockwise from the top left) of the tags by which the robot finds the tables and the racks."""
    mark = CELL["landmarks"]
    first, *more = [(name, np.array([*from_table(name, [(TABLE["x"][0], 0)])[0], 0]), TABLES[name][2], mark["table"]) for name in TABLES]
    # The main table has the first tags, then come the racks, then the other tables.
    sides = [first, *((rack.name, rack.origin, rack.yaw, mark["rack"]) for rack in RACKS), *more]
    found = {}
    for i, (name, origin, yaw, offset) in enumerate(sides):
        ahead, left = np.array([math.cos(yaw), math.sin(yaw), 0]), np.array([-math.sin(yaw), math.cos(yaw), 0])
        up, half = np.array([0, 0, 1.0]), mark["tag"] / 2
        found[name] = {}
        for k, side in enumerate((1, -1)):  # the left one first
            centre = origin - 0.004 * ahead + side * offset * left + mark["height"] * up
            found[name][mark["first_tag"] + 2 * i + k] = np.array(
                [centre + half * (a * left + b * up) for a, b in ((1, 1), (-1, 1), (-1, -1), (1, -1))])
    return found


LANDMARKS = _landmarks()  # place -> tag -> corners, where the map has them
SLOTS = [slot for rack in RACKS for slot in rack.slots]  # the page numbers them in the same order
SPOTS = [Place((CELL["spots"]["radius"] * math.cos(a), CELL["spots"]["radius"] * math.sin(a), TABLE["top"] + HEIGHT / 2), a)
         for a in np.radians(CELL["spots"]["angles"]).tolist()]  # free places on the main table
