"""Finds things on the floor that are not on the map, from what the laser scanner in the robot's base sees.

The scanner turns round and measures how far off the nearest thing is in each direction, a little above the floor.
"""
import math

import cv2
import numpy as np

from .cell import CELL, RACKS, TABLE
from .drive import BASE, Obstacle, RoundedObstacle

THING_ROOM = BASE["folded_radius"] + 0.05  # m from the middle of the robot to an unknown thing: it may be as high as the arm
SLACK = 0.15           # m that the racks and the table may be off the map
GAP = 0.25             # m between points of one thing
PLINTH = 0.02          # m that the plinth of a rack, which the scanner sees, is behind the rack's front
GATES = [0.5] * 15 + [0.25] * 15  # m from a wall up to which a point may belong to it, in each round of fitting
ENOUGH = 15            # points on walls that it takes to fit the scan to the map


def _footprints():
    """What the map has on the floor: (centre, yaw, half size) of the racks from their plinths on, and of the table."""
    size = CELL["rack"]
    depth = size["depth"] - PLINTH
    found = [(rack.origin[:2] + rack.direction[:2] * (PLINTH + depth / 2), rack.yaw, (depth / 2, size["width"] / 2)) for rack in RACKS]
    (x0, x1), (y0, y1) = TABLE["x"], TABLE["y"]
    return found, ((x0 + x1) / 2, (y0 + y1) / 2), ((x1 - x0) / 2, (y1 - y0) / 2)


RACK_FOOTPRINTS, TABLE_CENTRE, TABLE_HALF = _footprints()
KNOWN = [Obstacle(centre, yaw, np.add(half, SLACK)) for centre, yaw, half in RACK_FOOTPRINTS]
KNOWN.append(Obstacle(TABLE_CENTRE, 0, np.add(TABLE_HALF, SLACK)))


def _walls():
    """The outlines of the racks as line pieces: starts and ends, n x 2 each."""
    starts, ends = [], []
    for centre, yaw, half in RACK_FOOTPRINTS:
        outline = Obstacle(centre, yaw, half)
        corners = [centre + outline.half * (a, b) @ outline.axes for a, b in ((-1, -1), (-1, 1), (1, 1), (1, -1))]
        starts += corners
        ends += [*corners[1:], corners[0]]
    return np.array(starts), np.array(ends)


WALLS = _walls()


def fit_to_map(points):
    """The points (n x 2) moved and turned a little, so that those on racks lie on the racks of the map.

    While the robot drives it counts its wheels' turns, and they slip. A few degrees off and a rack looks like something new.
    """
    starts, ends = WALLS
    along = ends - starts
    for gate in GATES:
        share = np.clip(((points[:, None] - starts) * along).sum(axis=2) / (along ** 2).sum(axis=1), 0, 1)
        nearest = starts + share[:, :, None] * along
        distances = np.linalg.norm(points[:, None] - nearest, axis=2)
        best = distances.argmin(axis=1)
        on_wall = distances.min(axis=1) < gate
        if on_wall.sum() < ENOUGH:
            break
        here, there = points[on_wall], nearest[np.flatnonzero(on_wall), best[on_wall]]
        a, b = here - here.mean(axis=0), there - there.mean(axis=0)
        angle = math.atan2((a[:, 0] * b[:, 1] - a[:, 1] * b[:, 0]).sum(), (a * b).sum())
        turn = np.array([[math.cos(angle), -math.sin(angle)], [math.sin(angle), math.cos(angle)]])
        points = (points - here.mean(axis=0)) @ turn.T + there.mean(axis=0)
    return points


def find_things(points):
    """Unknown things among scanned points (in the room) as [{"centre", "yaw", "half"}]: the smallest rectangles around them."""
    points = np.asarray(points, float).reshape(-1, 2)
    if not len(points):
        return []
    points = fit_to_map(points)
    unknown = [point for point in points if not any((np.abs(o.axes @ (point - o.centre)) < o.half).all() for o in KNOWN)]
    groups = []
    for point in unknown:
        close = [group for group in groups if min(math.dist(point, other) for other in group) < GAP]
        groups = [group for group in groups if not any(group is other for other in close)]
        groups.append([point, *(other for group in close for other in group)])
    things = []
    for group in groups:
        if len(group) < 2:
            continue  # a stray measurement
        centre, size, degrees = cv2.minAreaRect(np.array(group, np.float32))
        things.append({"centre": [round(v, 3) for v in centre], "yaw": round(math.radians(degrees), 4), "half": [round(v / 2, 3) for v in size]})
    return things


def obstacle(thing):
    """What the middle of the robot has to stay out of because of a thing."""
    return RoundedObstacle(thing["centre"], thing["yaw"], thing["half"], THING_ROOM)
