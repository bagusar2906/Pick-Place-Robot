"""Finds things on the floor that are not on the map, from what the laser scanner in the robot's base sees.

The scanner turns round and measures how far off the nearest thing is in each direction, a little above the floor.
"""
import math

import cv2
import numpy as np

from .cell import CELL, RACKS, TABLE, TABLE_MIDDLES, TABLES, WALLS as ROOM_WALLS, from_table
from .drive import BASE, Obstacle, RoundedObstacle

THING_ROOM = BASE["folded_radius"] + 0.05  # m from the middle of the robot to an unknown thing: it may be as high as the arm
SLACK = 0.15           # m that the racks and the tables may be off the map
GAP = 0.25             # m between points of one thing
PLINTH = 0.02          # m that the plinth of a rack, which the scanner sees, is behind the rack's front
GATES = [0.5] * 15 + [0.25] * 15  # m from a wall up to which a point may belong to it, in each round of fitting
ROBOT_SIZE = 0.5       # m around the middle of another robot, in which the scanner sees that one
ENOUGH = 15            # points on walls that it takes to fit the scan to the map
CELL_SIZE = 0.01       # m, of the grid in which the scan is compared with the map
LEG = 0.04             # m from the edge of a table to the middle of a leg
SURE, CLOSE = 0.5, 0.06    # share of the points on walls, and m they may be off, to believe where the robot is by that
MOST_SLIP = 0.48, 0.28  # m and rad that the robot may be off
# Rounds of the search: how far it goes in m and rad, in how many steps each way (x, y, turn), and m that a point may be off.
SEARCH = [(*MOST_SLIP, (6, 6, 7), 0.1), (0.08, 0.04, (2, 2, 2), 0.06), (0.04, 0.02, (2, 2, 2), 0.04), (0.02, 0.01, (2, 2, 2), 0.03), (0.01, 0.005, (2, 2, 2), 0.03)]


def _footprints():
    """What the map has on the floor: (centre, yaw, half size) of the racks from their plinths on and the walls, and of the tables."""
    size = CELL["rack"]
    depth = size["depth"] - PLINTH
    found = [(rack.origin[:2] + rack.direction[:2] * (PLINTH + depth / 2), rack.yaw, (depth / 2, size["width"] / 2)) for rack in RACKS]
    found += [(np.array(centre), 0.0, half) for centre, half in ROOM_WALLS]
    half = [(high - low) / 2 for low, high in (TABLE["x"], TABLE["y"])]
    return found, [(TABLE_MIDDLES[name], yaw, half) for name, (_, _, yaw) in TABLES.items()]


SOLID_FOOTPRINTS, TABLE_FOOTPRINTS = _footprints()
KNOWN = [Obstacle(centre, yaw, np.add(half, SLACK)) for centre, yaw, half in (*SOLID_FOOTPRINTS, *TABLE_FOOTPRINTS)]


def _walls():
    """The outlines of the racks and the walls as line pieces: starts and ends, n x 2 each."""
    starts, ends = [], []
    for centre, yaw, half in SOLID_FOOTPRINTS:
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


def without_robots(points, robots):
    """The points (n x 2) that are not on one of the other `robots` (base poses). Those tell where they are."""
    points = np.asarray(points, float).reshape(-1, 2)
    for robot in robots:
        points = points[np.linalg.norm(points - robot[:2], axis=1) > ROBOT_SIZE]
    return points


def _distance_field():
    """How far each cell of a grid on the floor is from the nearest rack or table leg, and the corner where the grid starts."""
    starts, ends = WALLS
    (x0, x1), (y0, y1) = TABLE["x"], TABLE["y"]
    corners = [(x, y) for x in (x0 + LEG, x1 - LEG) for y in (y0 + LEG, y1 - LEG)]
    legs = np.vstack([from_table(name, corners) for name in TABLES])
    low, high = np.vstack([starts, legs]).min(axis=0) - 1, np.vstack([starts, legs]).max(axis=0) + 1
    picture = np.full(np.ceil((high - low) / CELL_SIZE).astype(int)[::-1], 255, np.uint8)
    at = lambda point: tuple(int(v) for v in np.round((np.asarray(point) - low) / CELL_SIZE))
    for start, end in zip(starts, ends):
        cv2.line(picture, at(start), at(end), 0)
    for leg in legs:
        cv2.circle(picture, at(leg), round(LEG / 2 / CELL_SIZE), 0)
    return cv2.distanceTransform(picture, cv2.DIST_L2, cv2.DIST_MASK_PRECISE) * CELL_SIZE, low


FIELD, FIELD_START = _distance_field()


def moved(points, before, after):
    """Points (n x 2) seen from the base pose `before`, if the robot really is at `after`."""
    c, s = math.cos(after[2] - before[2]), math.sin(after[2] - before[2])
    return (np.asarray(points, float).reshape(-1, 2) - before[:2]) @ np.array([[c, s], [-s, c]]) + after[:2]


def find_base(points, base, robots=()):
    """Where the robot is, by which pose puts most of what it scanned on the racks and the tables of the map. None if that does not tell.

    `base` is where it believes to be, and where the `points` are seen from. It searches around that, ever finer."""
    points = without_robots(points, robots)
    if len(points) < ENOUGH:
        return None
    believed, local = np.array(base, float), points - base[:2]

    def off(poses):
        """How far each point is from a rack, for each pose (k x n)."""
        c, s = np.cos(poses[:, 2:] - believed[2]), np.sin(poses[:, 2:] - believed[2])
        x = ((c * local[:, 0] - s * local[:, 1] + poses[:, :1] - FIELD_START[0]) / CELL_SIZE).round().astype(int)
        y = ((s * local[:, 0] + c * local[:, 1] + poses[:, 1:2] - FIELD_START[1]) / CELL_SIZE).round().astype(int)
        inside = (x >= 0) & (y >= 0) & (x < FIELD.shape[1]) & (y < FIELD.shape[0])
        return np.where(inside, FIELD[y.clip(0, FIELD.shape[0] - 1), x.clip(0, FIELD.shape[1] - 1)], 1.0)

    best = believed
    for reach, turn, steps, blur in SEARCH:
        x, y, angle = (np.linspace(-1, 1, 2 * n + 1) for n in steps)
        poses = best + np.stack(np.meshgrid(x * reach, y * reach, angle * turn, indexing="ij"), axis=-1).reshape(-1, 3)
        # If several fit, it is rather the one close to where the robot believes it is.
        slip = (((poses - believed) / (MOST_SLIP[0], MOST_SLIP[0], MOST_SLIP[1])) ** 2).sum(axis=1)
        best = poses[(np.exp(-(off(poses) / blur) ** 2 / 2).mean(axis=1) - 0.02 * slip).argmax()]
    on_map = off(best[None])[0] < CLOSE
    return best.tolist() if on_map.sum() >= ENOUGH and on_map.mean() > SURE else None


def find_things(points, robots=()):
    """Unknown things among scanned points (in the room) as [{"centre", "yaw", "half"}]: the smallest rectangles around them.

    The other `robots` (base poses) are not unknown."""
    points = without_robots(points, robots)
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
