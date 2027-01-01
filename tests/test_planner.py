import math

import numpy as np
import pytest

from server.cell import CELL, HEIGHT, RACKS, SLOTS, SPOTS, TABLE, TABLE_BOX, THICKNESS, Place, book_box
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
    left, right, back = (rack.slots[0].position for rack in RACKS)
    assert left[1] > 0.6 and right[1] < -0.6 and back[0] < -0.6


def check(planner, stages, others=(), take=None, put=None, book=FINGERS[0].book):
    """Stages join up, keep within the joints' limits, and hit nothing, also not the moved book before and after."""
    robot = planner.robot
    aware = Planner(robot, others)
    aware.clearance = 0.004  # what is left of the gap between the steps the planner checks
    for a, b in zip(stages, stages[1:]):
        assert np.allclose(a["points"][-1]["q"], b["points"][0]["q"], atol=1e-5)
    carried = None
    for stage in stages:
        t = np.array([p["t"] for p in stage["points"]])
        q = np.array([p["q"] for p in stage["points"]])
        assert np.all(np.diff(t) > 0)
        assert np.all(np.abs(np.diff(q, axis=0) / np.diff(t)[:, None]) <= robot.max_velocity * 1.01)
        reaching = stage["name"] not in ("approach", "carry", "home")
        place = {"approach": take, "reach": take, "retreat": put, "home": put}.get(stage["name"])
        aware.touched = place and book_box(place)
        aware.books = [*map(book_box, others), *([aware.touched] if place and not reaching else [])]
        assert all(aware.is_free(x, carried, reaching) for x in q), stage["name"]
        carried = {None: carried}.get(stage["gripper"], book if stage["gripper"] in ("close", "suck") else None)


@pytest.mark.parametrize("index", range(len(SLOTS)))
def test_every_slot_both_ways(planner, index):
    slot, spot = SLOTS[index], SPOTS[index % 5]
    others = [other for other in SPOTS if other is not spot]
    aware = Planner(planner.robot, others)
    there, _ = aware.move_book(HOME, spot, slot)
    assert [s["name"] for s in there] == ["approach", "reach", "lift", "carry", "insert", "retreat", "home"]
    assert [s["gripper"] for s in there] == [None, "close", None, None, "open", None, None]
    check(planner, there, others, spot, slot)
    back, _ = aware.move_book(HOME, slot, spot)
    assert [s["name"] for s in back][4] == "lower"
    check(planner, back, others, slot, spot)


def test_the_book_stays_upright_and_lands_in_its_place(planner):
    take, put = Place(MIDDLE, 0.3), SLOTS[33]
    stages = {s["name"]: planner.robot.tcp(s["points"][-1]["q"]) for s in planner.move_book(HOME, take, put)[0]}
    gripped = np.linalg.inv(stages["reach"])
    book = stages["insert"] @ gripped @ level_pose(take.position, take.yaw)
    assert np.allclose(book, level_pose(np.add(put.position, (0, 0, 0.001)), put.yaw), atol=1e-4)


def test_racks_are_solid_except_while_reaching(planner):
    slot = RACKS[0].slots[9]
    inside = planner.robot.solve_ik(level_pose(np.subtract(slot.position, (0, 0.045, 0)), slot.yaw), HOME)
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
    for name in ("insert", "lift"):
        stages, _ = planner.move_book(HOME, Place(MIDDLE, 0), SLOTS[10])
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
