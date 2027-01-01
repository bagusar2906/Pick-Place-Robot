import math

import numpy as np
import pytest

from server.cell import CELL, HEIGHT, PARKING, RACKS, SLOTS, SPOTS, TABLE, TABLE_BOX, THICKNESS, Place, book_box
from server.drive import BASE, OBSTACLES, drive, find_way
from server.kinematics import Robot, level_pose
from server.planner import CUPS, FINGERS, HOME, Planner, PlanningError

MIDDLE = (0.76, 0, TABLE["top"] + HEIGHT / 2)


@pytest.fixture(scope="module")
def planner():
    return Planner()


def test_inverse_kinematics_finds_every_pose_again():
    robot, rng = Robot(0.6), np.random.default_rng(1)
    for _ in range(200):
        q = rng.uniform(-3, 3, 6)
        solutions = robot.solve_ik(robot.tcp(q), q)
        assert min(np.abs(s - q).max() for s in solutions) < 1e-5
        for s in solutions:
            assert np.allclose(robot.tcp(s), robot.tcp(q), atol=1e-6) and robot.within_limits(s)


def test_out_of_reach_has_no_solution():
    assert Robot().solve_ik(level_pose((2, 0, 0.5), 0), HOME) == []


def test_places():
    assert len(SLOTS) == 60 and len(SPOTS) == 5
    for rack in RACKS:
        for slot in rack.slots:
            assert not rack.steel.hit_by(np.transpose([slot.position]))
            assert rack.block.hit_by(np.transpose([slot.position]))
        # The rack is straight ahead of its parking place, and out of reach from the table.
        slot = rack.slots[1].seen_from(rack.parking)
        assert slot.position[0] > 0.68 and abs(slot.position[1]) < 0.1 and slot.yaw == pytest.approx(0)
        assert math.hypot(*rack.slots[0].position[:2]) > 1.5


def check(planner, stages, others=(), take=None, put=None, book=FINGERS[0].book):
    """Stages join up, keep within the joints' limits, and hit nothing, also not the moved book before and after."""
    robot = planner.robot
    base = planner.base
    joints = None
    carried = None
    for stage in stages:
        points = stage["points"]
        t = np.array([p["t"] for p in points])
        q = np.array([p["q"] for p in points])
        assert np.all(np.diff(t) > 0)
        assert np.all(np.abs(np.diff(q, axis=0) / np.diff(t)[:, None]) <= robot.max_velocity * 1.01)
        assert joints is None or np.allclose(q[0], joints, atol=1e-5)
        joints = q[-1]
        reaching = stage["name"] not in ("approach", "fold", "drive", "carry", "home")
        place = {"approach": take, "reach": take, "retreat": put, "home": put}.get(stage["name"])
        if stage["name"] == "drive":
            assert np.allclose(points[0]["base"], base, atol=1e-4)
        for point in points[::4] if stage["name"] == "drive" else points:
            if stage["name"] == "drive" or point is points[0]:
                base = point.get("base", base)
                aware = Planner(robot, [*others, *([place] if place and not reaching else [])], base)
                aware.clearance = 0.004  # what is left of the gap between the steps the planner checks
                aware.touched = place and book_box(place.seen_from(base))
            assert aware.is_free(np.array(point["q"]), carried, reaching), stage["name"]
        base = points[-1].get("base", base)
        carried = {None: carried}.get(stage["gripper"], book if stage["gripper"] in ("close", "suck") else None)


def room_pose(planner, base, q):
    """The tool in the room's frame, with the base parked at `base`."""
    return level_pose((*base[:2], 0), base[2]) @ planner.robot.tcp(q)


@pytest.mark.parametrize("index", range(len(SLOTS)))
def test_every_slot_both_ways(planner, index):
    slot, spot = SLOTS[index], SPOTS[index % 5]
    others = [other for other in SPOTS if other is not spot]
    aware = Planner(planner.robot, others)
    there, _ = aware.move_book(HOME, spot, slot)
    assert [s["name"] for s in there] == ["approach", "reach", "lift", "fold", "drive", "carry", "insert", "retreat", "home"]
    assert [s["gripper"] for s in there] == [None, "close", None, None, None, None, "open", None, None]
    check(planner, there, others, spot, slot)
    parked = aware.at(PARKING[slot.rack])
    back, _ = parked.move_book(HOME, slot, spot)
    assert [s["name"] for s in back][6] == "lower"
    check(parked, back, others, slot, spot)


def test_the_book_stays_upright_and_lands_in_its_place(planner):
    take, put = Place(MIDDLE, 0.3), SLOTS[33]
    stages = {s["name"]: s["points"][-1]["q"] for s in planner.move_book(HOME, take, put)[0]}
    gripped = np.linalg.inv(planner.robot.tcp(stages["reach"]))
    book = room_pose(planner, PARKING[put.rack], stages["insert"]) @ gripped @ level_pose(take.position, take.yaw)
    assert np.allclose(book, level_pose(np.add(put.position, (0, 0, 0.001)), put.yaw), atol=1e-4)


def test_racks_are_solid_except_while_reaching(planner):
    slot = RACKS[0].slots[9].seen_from(RACKS[0].parking)
    planner = planner.at(RACKS[0].parking)
    inside = planner.robot.solve_ik(level_pose(np.subtract(slot.position, (0.045, 0, 0)), slot.yaw), HOME)
    assert any(planner.is_free(q, reaching=True) for q in inside)
    assert not any(planner.is_free(q) for q in inside)


def test_detours_around_things(planner):
    rng = np.random.default_rng(3)
    while True:
        a, b = rng.uniform(-2, 2, (2, 6))
        if planner.is_free(a) and planner.is_free(b) and not planner.edge_is_free(a, b):
            break
    path = planner.joint_path(a, b)
    assert len(path) > 2 and np.allclose(path[0], a) and np.allclose(path[-1], b)
    assert all(planner.edge_is_free(p, q) for p, q in zip(path, path[1:]))


@pytest.mark.parametrize("take, message", [
    (Place((3, 0, 0.705), 0), "cannot reach the book"),
    (Place(MIDDLE, math.pi), "not from the spine side")])
def test_unreachable_book(planner, take, message):
    with pytest.raises(PlanningError, match=message) as e:
        planner.move_book(HOME, take, SLOTS[10])
    assert e.value.target == "take"


def test_crowded_book(planner):
    beside = Place((0.76, 0.05, MIDDLE[2]), 0)
    with pytest.raises(PlanningError, match="too close to the book"):
        Planner(planner.robot, [beside]).move_book(HOME, Place(MIDDLE, 0), SLOTS[10])


def test_occupied_place(planner):
    with pytest.raises(PlanningError, match="too close to the place") as e:
        Planner(planner.robot, [SLOTS[10]]).move_book(HOME, Place(MIDDLE, 0), SLOTS[10])
    assert e.value.target == "put"


def test_goes_home_from_between_the_shelves(planner):
    stages, _ = planner.move_book(HOME, Place(MIDDLE, 0), SLOTS[10])
    for name, planner in (("insert", planner.at(PARKING[SLOTS[10].rack])), ("lift", planner)):
        stopped = next(s for s in stages if s["name"] == name)["points"][-1]["q"]
        (home,) = planner.go_home(stopped)
        assert np.allclose(home["points"][-1]["q"], HOME)


def test_goes_home_with_the_cup_on_a_book(planner):
    stages, _ = planner.move_book(HOME, piled(2), SPOTS[2])
    stopped = next(s for s in stages if s["gripper"] == "suck")["points"][-1]["q"]
    Planner(planner.robot, [piled(2)]).go_home(stopped)


def test_start_inside_the_table(planner):
    inside = [q for q in planner.robot.solve_ik(level_pose((0.7, 0, 0.5), 0), HOME)]
    with pytest.raises(PlanningError, match="too close to something"):
        planner.go_home(inside[0])


def test_boxes_turn_with_their_book():
    box = book_box(Place((1, 1, 0.5), math.pi / 2))
    assert box.hit_by(np.array([[1], [1.07], [0.5]])) and not box.hit_by(np.array([[1.07], [1], [0.5]]))
    assert TABLE_BOX.hit_by(np.array([[0.8], [0], [0.5]])) and CELL["table"]["top"] == 0.6


def piled(level, flat="front", angle=-29, yaw=None):
    a = math.radians(angle)
    return Place((0.72 * math.cos(a), 0.72 * math.sin(a), TABLE["top"] + (level - 0.5) * THICKNESS), a if yaw is None else yaw, flat=flat)


def held_pose(planner, stages, take):
    """Where the book is when the gripper lets go."""
    tools = {s["gripper"]: planner.robot.tcp(s["points"][-1]["q"]) for s in stages if s["gripper"]}
    return tools["release"] @ np.linalg.inv(tools["suck"]) @ take.pose()


@pytest.mark.parametrize("angle", [-29, 29])
@pytest.mark.parametrize("flat", ["front", "back"])
@pytest.mark.parametrize("level", [1, 2, 3, 4, 5])
def test_piles_both_ways(planner, level, flat, angle):
    lying, standing = piled(level, flat, angle), SPOTS[2]
    other = [piled(2, "front", -angle)]
    aware = Planner(planner.robot, other)
    for take, put, name in ((lying, standing, "stand"), (standing, lying, "lay")):
        stages, _ = aware.move_book(HOME, take, put)
        assert [s["name"] for s in stages][4] == name
        assert np.allclose(held_pose(planner, stages, take), put.pose() + [[0] * 4, [0] * 4, [0, 0, 0, 0.001], [0] * 4], atol=1e-4)
        suck = planner.robot.tcp(next(s for s in stages if s["gripper"] == "suck")["points"][-1]["q"])
        hold = min(CUPS[flat], key=lambda h: np.abs(take.pose() @ h.tool - suck).max())
        check(planner, stages, other, take, put, hold.book)


def test_lays_either_cover_up(planner):
    _, put = planner.move_book(HOME, SPOTS[2], piled(2, "any"))
    assert put.flat in ("front", "back")


def test_flat_books_do_not_go_straight_into_a_rack(planner):
    with pytest.raises(PlanningError, match="has to stand"):
        planner.move_book(HOME, piled(1), SLOTS[10])


def test_pose_of_a_flat_book():
    for flat, top in (("front", 1), ("back", -1)):
        pose = Place((0, 0, 0), 0, flat=flat).pose()
        assert np.allclose(pose[:3, 2], (0, top, 0)) and np.linalg.det(pose) == pytest.approx(1)


def test_drives_between_all_parking_places():
    for a in PARKING.values():
        for b in PARKING.values():
            points = drive(a, b)
            assert points[0]["base"] == pytest.approx(a, abs=1e-4) and points[-1]["base"][:2] == pytest.approx(b[:2], abs=1e-4)
            assert math.remainder(points[-1]["base"][2] - b[2], 2 * math.pi) == pytest.approx(0, abs=1e-4)
            for p, q in zip(points, points[1:]):
                (x0, y0, h0), (x1, y1, h1), dt = p["base"], q["base"], q["t"] - p["t"]
                assert math.hypot(x1 - x0, y1 - y0) <= BASE["speed"] * dt * 1.02 + 1e-4
                assert abs(h1 - h0) <= BASE["turn_speed"] * dt * 1.02 + 1e-4
                # Wheels cannot move it sideways.
                assert abs((y1 - y0) * math.cos(h1) - (x1 - x0) * math.sin(h1)) < 1e-4


def test_drives_around_the_table():
    way = find_way((0, 0), (2.2, 0))
    assert len(way) > 2
    assert not any(o.blocks(a, b) for a, b in zip(way, way[1:]) for o in OBSTACLES)
    assert find_way((0, 0), (0.78, 0)) is None


def test_the_folded_arm_stays_within_its_radius(planner):
    robot = planner.robot
    frames = robot.link_frames(HOME)
    tool = frames[-1] @ robot.tool
    points = [f[:3, :3] @ p + f[:3, 3:] for f, p in zip(frames, robot.surfaces)]
    points += [tool[:3, :3] @ hold.book + tool[:3, 3:] for hold in FINGERS]
    assert max(np.hypot(p[0], p[1]).max() for p in points) <= BASE["folded_radius"] + 0.005


def test_comes_back_to_the_table_from_anywhere(planner):
    stages = planner.at((-1.0, 0.6, 2.0)).go_home(HOME + 0.1, "table")
    assert [s["name"] for s in stages] == ["fold", "drive"]
    assert stages[-1]["points"][-1]["base"] == pytest.approx([0, 0, 0], abs=1e-4)
    assert [s["name"] for s in planner.go_home(HOME, "table")] == ["home"]


def test_fetches_a_book_from_another_rack(planner):
    """The robot is at one rack and the book in another."""
    planner = planner.at(PARKING["left"])
    take, put = SLOTS[30], SLOTS[50]
    stages, _ = planner.move_book(HOME, take, put)
    assert [s["name"] for s in stages][:3] == ["drive", "approach", "reach"]
    check(planner, stages, [], take, put)
