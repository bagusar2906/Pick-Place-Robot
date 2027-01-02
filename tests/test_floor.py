import math

import numpy as np
import pytest

from server.cell import PARKING, TABLES, from_table
from server.drive import OBSTACLES, drive
from server.floor import SOLID_FOOTPRINTS, THING_ROOM, find_base, find_things, obstacle
from server.planner import HOME, Planner, PlanningError

BOX = ((-1.65, 0.95), 0.4, (0.2, 0.15))


def outline(centre, yaw, half):
    c, s = math.cos(yaw), math.sin(yaw)
    corners = [np.add(centre, (c * a * half[0] - s * b * half[1], s * a * half[0] + c * b * half[1])) for a, b in ((-1, -1), (-1, 1), (1, 1), (1, -1))]
    return list(zip(corners, [*corners[1:], corners[0]]))


def scan(base, things=(), error=(0, 0, 0), noise=0.005):
    """What the scanner sees from `base`, put where a robot that is `error` off believes it is."""
    legs = [(leg, 0, (0.02, 0.02)) for name in TABLES for leg in from_table(name, [(x, y) for x in (0.54, 1.01) for y in (-0.46, 0.46)])]
    walls = [wall for shape in (*SOLID_FOOTPRINTS, *legs, *things) for wall in outline(*shape)]
    rng, points = np.random.default_rng(1), []
    believed = np.add(base, error)
    for angle in np.radians(np.arange(360)):
        d = np.array([math.cos(base[2] + angle), math.sin(base[2] + angle)])
        best = 6.0
        for a, b in walls:
            e, f = b - a, a - base[:2]
            bottom = d[0] * e[1] - d[1] * e[0]
            if abs(bottom) > 1e-9:
                t, u = (f[0] * e[1] - f[1] * e[0]) / bottom, (f[0] * d[1] - f[1] * d[0]) / bottom
                if 0 <= u <= 1 and 0 < t < best:
                    best = t
        if best < 6:
            best += rng.normal(0, noise)
            points.append([believed[0] + best * math.cos(believed[2] + angle), believed[1] + best * math.sin(believed[2] + angle)])
    return points


@pytest.mark.parametrize("place", PARKING)
@pytest.mark.parametrize("error", [(0, 0, 0), (0.05, -0.04, 0.06), (-0.04, 0.05, -0.07)])
def test_knows_the_racks_and_the_table(place, error):
    """Also when the robot is wrong about where it is."""
    assert find_things(scan(PARKING[place], error=error)) == []


@pytest.mark.parametrize("error", [(0, 0, 0), (0.05, -0.04, 0.06)])
def test_finds_a_box(error):
    thing, = find_things(scan((-0.6, 0, 1), [BOX], error))
    assert math.dist(thing["centre"], BOX[0]) < 0.25
    assert 0.1 < max(thing["half"]) < 0.27


def test_finds_several_things():
    boxes = [BOX, ((-1.6, -1.0), 0, (0.2, 0.15))]
    assert len(find_things(scan((-0.6, 0, 1), boxes))) == 2


@pytest.mark.parametrize("side", [(-0.6, 0.76), (-0.5, 0.75), (-0.2, 0.68), (-0.9, 0.62), (-0.6, -0.76)])
def test_does_not_drive_through_what_it_stands_beside(side):
    thing = {"centre": [-0.6, 0], "yaw": 0.3, "half": [0.2, 0.15]}
    start = (*side, 0)
    assert obstacle(thing).blocks(side, np.add(side, 1e-3))
    goal = (-0.6, -1.62 if side[1] > 0 else 1.62, 0)
    way = [p["base"] for p in Planner(base=start).drive_to(HOME, goal, [thing])[-1]["points"]]
    shape = (thing["centre"], thing["yaw"], thing["half"])
    assert min(distance(p[:2], shape) for p in way) > distance(side, shape) - 0.03


def test_nothing_seen():
    assert find_things([]) == [] and find_things([[-1, 0]]) == []


def distance(point, shape):
    return min(np.linalg.norm(np.subtract(point, a + np.clip((np.subtract(point, a) @ (b - a)) / ((b - a) @ (b - a)), 0, 1) * (b - a)))
               for a, b in outline(*shape))


def test_drives_around_a_box():
    start, goal = PARKING["left"], (-1.52, 0, math.pi)
    straight = drive(start, goal)
    assert min(distance(p["base"][:2], BOX) for p in straight) < 0.5
    stage = Planner(base=start).drive_to(HOME, goal, find_things(scan(start, [BOX])))[-1]
    way = [p["base"] for p in stage["points"]]
    assert np.allclose(way[-1][:2], goal[:2], atol=1e-3)
    # The sides that it has not seen yet may come closer. Then it stops and plans again.
    assert min(distance(p[:2], BOX) for p in way) > THING_ROOM - 0.3
    seen = find_things([(a + (b - a) * k / 9).tolist() for a, b in outline(*BOX) for k in range(10)])
    way = [p["base"] for p in Planner(base=start).drive_to(HOME, goal, seen)[-1]["points"]]
    assert min(distance(p[:2], BOX) for p in way) > THING_ROOM - 0.01
    assert not any(o.blocks(a[:2], b[:2]) for o in OBSTACLES for a, b in zip(way[1:], way[2:]))


def test_parks_beside_the_corner_of_a_box():
    """0.7 m away, but less than that along both of its sides."""
    thing = {"centre": [0.67, 0.62], "yaw": 0, "half": [0.17, 0.12]}
    assert math.dist((0, 0), (0.5, 0.5)) > THING_ROOM
    way = [p["base"] for p in Planner(base=(-1, 1, 0)).drive_to(HOME, (0, 0, 0), [thing])[-1]["points"]]
    assert min(distance(p[:2], (thing["centre"], 0, thing["half"])) for p in way) > THING_ROOM - 0.01


def test_no_way():
    planner = Planner(base=(-0.6, 0, 0))
    with pytest.raises(PlanningError, match="stands where") as e:
        planner.drive_to(HOME, PARKING["left"], [{"centre": [-0.6, 1.3], "yaw": 0, "half": [0.2, 0.2]}])
    assert e.value.target == "floor"
    fence = [{"centre": c, "yaw": 0, "half": h} for c, h in (([-1, 1.5], [1.5, 0.01]), ([-1, -1.5], [1.5, 0.01]), ([0.5, 0], [0.01, 1.5]), ([-2.5, 0], [0.01, 1.5]))]
    with pytest.raises(PlanningError, match="no way around") as e:
        Planner(base=(-1, 0, 0)).drive_to(HOME, (3, 3, 0), fence)
    assert e.value.target == "floor"


def test_drives_away_from_a_thing_beside_it():
    thing = {"centre": [-0.6, 0.55], "yaw": 0, "half": [0.1, 0.1]}
    assert obstacle(thing).blocks((-0.6, 0), (-0.6, 0.001))
    assert Planner(base=(-0.6, 0, 0)).drive_to(HOME, (-0.6, -1.02, 0), [thing])


@pytest.mark.parametrize("place", [*PARKING.values(), (-3.3, 1.5, 3), (-4.9, 1.5, 0), (-4.9, -1.5, 2), (-2, 0, 3.1), (-3.3, 2.7, -0.7)])
@pytest.mark.parametrize("things", [[], [BOX, ((-2.4, -1.2), 0.3, (0.17, 0.17))]])
def test_finds_its_place_by_the_racks(place, things):
    """Also with things around that are not on the map."""
    for error in ((0, 0, 0), (0.2, -0.15, 0.08), (-0.1, 0.25, -0.07)):
        base = find_base(scan(place, things, error), np.add(place, error))
        assert base and math.dist(base[:2], place[:2]) < 0.04 and abs(base[2] - place[2]) < 0.02


def test_does_not_guess_its_place():
    assert find_base([], (0, 0, 0)) is None
    circle = [(2 * math.cos(a), 2 * math.sin(a)) for a in np.linspace(0, 6, 90)]
    assert find_base(circle, (0, 0, 0)) is None


def test_drives_around_the_first_row_to_the_second():
    for start in ("main table", "side table", "left", "right", "back left"):
        for goal in ("far back left", "far back right"):
            way = [p["base"] for p in drive(PARKING[start], PARKING[goal])]
            assert max(abs(y) for x, y, _ in way if x < -3.5) > 1.4
            assert not any(o.blocks(a[:2], b[:2]) for o in OBSTACLES for a, b in zip(way, way[1:]))
