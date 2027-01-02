"""Driving the wheeled base: turn on the spot, go straight or back, turn. The arm is folded meanwhile.

A base pose is (x, y, heading): where the middle of the base is on the floor and which way it faces.
"""
import heapq
import math

import numpy as np

from .cell import CELL, PARKING, RACKS, TABLE, TABLE_MIDDLES, TABLES, WALLS

BASE = CELL["base"]
SAMPLE_PERIOD = 0.05  # time between path points (s)
# Around a table only the base counts, as the folded arm and its book pass above it. Racks are higher.
TABLE_ROOM = math.hypot(BASE["length"], BASE["width"]) / 2 + 0.05
RACK_ROOM = BASE["folded_radius"] + 0.03
ROBOT_ROOM = 2 * BASE["folded_radius"] + 0.03  # between the middles of two robots, whichever way their arms point


class Obstacle:
    """A rectangle on the floor that the middle of the base must stay out of: a thing and `room` around it."""

    def __init__(self, centre, yaw, half, room=0.0):
        c, s = math.cos(yaw), math.sin(yaw)
        self.centre, self.axes, self.half = np.asarray(centre, float), np.array([[c, s], [-s, c]]), np.add(half, room)
        self.room = room

    def corners(self):
        """Points to drive around, just outside."""
        return [self.centre + (self.half + 0.02) * (a, b) @ self.axes for a in (-1, 1) for b in (-1, 1)]

    def blocks(self, a, b):
        """Whether the straight way from a to b leads through."""
        start, end = self.axes @ (np.asarray(a) - self.centre), self.axes @ (np.asarray(b) - self.centre)
        enter, leave = 0.0, 1.0
        for p, d, h in zip(start, end - start, self.half):
            if abs(d) < 1e-9:
                if abs(p) >= h:
                    return False
                continue
            near, far = sorted(((-h - p) / d, (h - p) / d))
            enter, leave = max(enter, near), min(leave, far)
        return enter < leave - 1e-9

    def distances(self, a, b):
        """How far the thing is at points along the straight way from a to b."""
        beyond = np.abs((np.linspace(a, b, 40) - self.centre) @ self.axes.T) - (self.half - self.room)
        return np.linalg.norm(np.maximum(beyond, 0), axis=1)

    def leads_closer(self, a, b):
        """Whether the robot gets closer to the thing on the straight way from a to b."""
        distances = self.distances(a, b)
        return distances.min() < distances[0] - 0.01


class RoundedObstacle(Obstacle):
    """The same with round corners: nowhere more than `room` from the thing."""

    def corners(self):
        reach = (self.room + 0.02) / math.cos(math.pi / 8)
        turns = [math.pi / 8, 3 * math.pi / 8]
        return [self.centre + ((self.half - self.room) + (reach * math.cos(t), reach * math.sin(t))) * (a, b) @ self.axes
                for a in (-1, 1) for b in (-1, 1) for t in turns]

    def blocks(self, a, b):
        return super().blocks(a, b) and self.distances(a, b).min() < self.room


def robot_at(base):
    """What the middle of the base has to stay out of because another robot stands at `base`."""
    return RoundedObstacle(base[:2], 0, (0, 0), ROBOT_ROOM)


def are_close(one, other):
    """Whether two robots cannot be at both of these parking places at once, as their arms might touch."""
    return math.dist(PARKING[one][:2], PARKING[other][:2]) < ROBOT_ROOM


def _obstacles():
    half = [(high - low) / 2 for low, high in (TABLE["x"], TABLE["y"])]
    found = [Obstacle(TABLE_MIDDLES[name], yaw, half, TABLE_ROOM) for name, (_, _, yaw) in TABLES.items()]
    size = CELL["rack"]
    for rack in RACKS:
        centre = rack.origin[:2] + rack.direction[:2] * size["depth"] / 2
        found.append(Obstacle(centre, rack.yaw, (size["depth"] / 2, size["width"] / 2), RACK_ROOM))
    return found + [Obstacle(centre, 0, half, RACK_ROOM) for centre, half in WALLS]


OBSTACLES = _obstacles()


def find_way(start, goal, things=()):
    """The shortest way from start to goal (x, y) as a list of points, or None. Dijkstra over the obstacles' corners.

    `things` are obstacles that are not on the map."""
    obstacles = [*OBSTACLES, *things]
    # If the robot stands a little too close to something, it may still drive away from that.
    beside = [o for o in obstacles if o.blocks(start, np.add(start, 1e-3))]
    clear = lambda i, a, b: not any(o.leads_closer(a, b) if not i and o in beside else o.blocks(a, b) for o in obstacles)
    points = [np.array(start, float), np.array(goal, float), *(c for o in obstacles for c in o.corners())]
    best, previous, queue = {0: 0.0}, {}, [(0.0, 0)]
    while queue:
        cost, i = heapq.heappop(queue)
        if i == 1:
            way = [1]
            while way[-1] in previous:
                way.append(previous[way[-1]])
            return [points[k] for k in reversed(way)]
        if cost > best[i]:
            continue
        for j, point in enumerate(points):
            total = cost + float(np.linalg.norm(point - points[i])) + 0.2  # fewer turns are worth a little way
            if j != i and total < best.get(j, math.inf) and clear(i, points[i], point):
                best[j], previous[j] = total, i
                heapq.heappush(queue, (total, j))
    return None


def ramp(distance, speed, acceleration):
    """Distances covered at each sample of a stop-to-stop move."""
    reached = min(speed, math.sqrt(distance * acceleration))
    rise = reached / acceleration
    total = 2 * rise + (distance - reached * rise) / reached
    t = np.append(np.arange(SAMPLE_PERIOD, total - 1e-3, SAMPLE_PERIOD), total)
    late = total - t
    covered = np.where(t < rise, acceleration * t ** 2 / 2, np.where(
        late < rise, distance - acceleration * late ** 2 / 2, reached * (t - rise / 2)))
    return t, covered


def drive(start, goal, things=()):
    """A timed drive between two base poses, as [{"t", "base"}], or None if there is no way."""
    way = find_way(start[:2], goal[:2], things)
    if way is None:
        return None
    time, (x, y, heading) = 0.0, start
    points = [{"t": 0.0, "base": [float(v) for v in start]}]

    def turn(target):
        nonlocal time, heading
        angle = math.remainder(target - heading, 2 * math.pi)
        if abs(angle) > 1e-4:
            for t, covered in zip(*ramp(abs(angle), BASE["turn_speed"], BASE["turn_acceleration"])):
                points.append({"t": time + t, "base": [x, y, heading + math.copysign(covered, angle)]})
            time, heading = points[-1]["t"], heading + angle

    legs = [(a, b) for a, b in zip(way, way[1:]) if np.linalg.norm(b - a) > 0.003]
    # Each leg is driven forwards or backwards, whichever takes the least turning in all.
    options = [(0.0, [heading])]
    for a, b in legs:
        ahead = math.atan2(*(b - a)[::-1])
        options = [min(((cost + abs(math.remainder(h - past[-1], 2 * math.pi)), [*past, h]) for cost, past in options),
                       key=lambda option: option[0]) for h in (ahead, ahead + math.pi)]
    _, headings = min(options, key=lambda option: option[0] + abs(math.remainder(goal[2] - option[1][-1], 2 * math.pi)))
    for (a, b), toward in zip(legs, headings[1:]):
        length = float(np.linalg.norm(b - a))
        direction = (b - a) / length
        turn(toward)
        for t, covered in zip(*ramp(length, BASE["speed"], BASE["acceleration"])):
            x, y = (a + direction * covered).tolist()
            points.append({"t": time + t, "base": [x, y, heading]})
        time = points[-1]["t"]
    turn(goal[2])
    return [{"t": round(float(p["t"]), 4), "base": [round(float(v), 5) for v in p["base"]]} for p in points]
