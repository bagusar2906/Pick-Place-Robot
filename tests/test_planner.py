import math
from dataclasses import replace

import cv2
import numpy as np
import pytest

from server.cell import Box, CELL, HEIGHT, PARKING, RACKS, SLOTS, SPOTS, TABLE, TABLES, TABLE_BOXES, THICKNESS, TRAY_BOX, TRAY_SLOTS, Place, book_box, from_table, parking_for, thickness_of
from server.drive import BASE, OBSTACLES, ROBOT_ROOM, are_close, drive, find_way, robot_at
from server.kinematics import Robot, level_pose, rotation, translation
from server.planner import HOME, Planner, PlanningError, cup_holds, finger_holds
from server.vision import VIEWS, Vision

MIDDLE = (0.76, 0, TABLE["top"] + HEIGHT / 2)

BLANK = cv2.imencode(".png", np.zeros((VIEWS["wrist"]["height"], VIEWS["wrist"]["width"]), np.uint8))[1].tobytes()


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
    assert len(SLOTS) == 240 and len(SPOTS) == 5
    for rack in RACKS:
        for slot in rack.slots:
            assert not rack.boards.hit_by(np.transpose([slot.position]))
            assert rack.block.hit_by(np.transpose([slot.position]))
        # The rack is straight ahead of its parking place, and out of reach from the table.
        slot = rack.slots[2].seen_from(rack.parking)
        assert slot.position[0] > 0.68 and abs(slot.position[1]) < 0.1 and slot.yaw == pytest.approx(0)
        assert math.hypot(*rack.slots[0].position[:2]) > 1.5


def check(planner, stages, others=(), take=None, put=None, book=finger_holds()[0].book, holding=False):
    """Stages join up, keep within the joints' limits, and hit nothing, also not the moved book before and after."""
    robot = planner.robot
    joints = None
    carried = book if holding else None
    for stage in stages:
        points = stage["points"]
        t = np.array([p["t"] for p in points])
        q = np.array([p["q"] for p in points])
        assert np.all(np.diff(t) > 0)
        assert np.all(np.abs(np.diff(q, axis=0) / np.diff(t)[:, None]) <= robot.max_velocity * 1.01)
        assert joints is None or np.allclose(q[0], joints, atol=1e-5)
        joints = q[-1]
        reaching = stage["name"] not in ("approach", "fold", "carry", "home", "look", "survey")
        place = {"approach": take, "reach": take, "retreat": put, "home": put}.get(stage["name"])
        aware = Planner(robot, [*others, *([place] if place and not reaching else [])], planner.base)
        aware.clearance = 0.004  # what is left of the gap between the steps the planner checks
        aware.touched = place and book_box(place.seen_from(planner.base))
        assert all(aware.is_free(x, carried, reaching) for x in q), stage["name"]
        carried = {None: carried}.get(stage["gripper"], book if stage["gripper"] in ("close", "suck") else None)


def room_pose(planner, base, q):
    """The tool in the room's frame, with the base parked at `base`."""
    return level_pose((*base[:2], 0), base[2]) @ planner.robot.tcp(q)


def carry_over(planner, take, put, others=(), off=(0, 0, 0)):
    """Moves a book between parking places, checking everything. `off` is how badly the robot parks at the second."""
    first, last = (PARKING[parking_for(place)] for place in (take, put))
    here = Planner(planner.robot, others, first)
    picking, _, hold = here.move_book(HOME, take, put)
    assert [(s["name"], s["gripper"]) for s in picking] == [("approach", None), ("reach", "close"), ("lift", None), ("fold", None)]
    check(here, picking, others, take, put, finger_holds(take.thickness)[hold].book)
    there = Planner(planner.robot, others, tuple(np.add(last, off)))
    placing = there.place_book(HOME, hold, put)
    assert [s["name"] for s in placing] == ["carry", "insert" if put.rack else "lower", "retreat", "home"]
    assert [s["gripper"] for s in placing] == [None, "open", None, None]
    check(there, placing, others, take, put, finger_holds(take.thickness)[hold].book, holding=True)
    return here, picking, there, placing


@pytest.mark.parametrize("index", range(len(SLOTS)))
def test_every_slot_both_ways(planner, index):
    spot = index % 5
    # Every other place is taken, by books of all sizes. So is the tray.
    others = [replace(place, thickness=thickness_of(i + 1)) for i, place in enumerate([*SPOTS, *SLOTS, *TRAY_SLOTS]) if i not in (spot, 5 + index)]
    slot, spot = (replace(place, thickness=thickness_of(index + 1)) for place in (SLOTS[index], SPOTS[spot]))
    off = np.random.default_rng(index).uniform(-1, 1, 3) * (0.03, 0.03, 0.045)
    carry_over(planner, spot, slot, others, off)
    carry_over(planner, slot, spot, others, off)


def stage_name(stages, point):
    return next(stage["name"] for stage in stages if point in stage["points"])


def onto_tray_and_back(planner, place, on_tray, others, base):
    """Loads a book and unloads it again, checking everything."""
    here = Planner(planner.robot, others, base)
    for take, put, last in ((place, on_tray, "lower"), (on_tray, place, "insert" if place.rack else "lower")):
        stages, _, hold = here.move_book(HOME, take, put)
        assert hold is None and [s["name"] for s in stages] == ["approach", "reach", "lift", "carry", last, "retreat", "home"]
        grip = np.linalg.inv(here.robot.tcp(stages[1]["points"][-1]["q"])) @ take.seen_from(base).pose()
        assert np.allclose(here.robot.tcp(stages[4]["points"][-1]["q"]) @ grip, translation((0, 0, 0.001)) @ put.seen_from(base).pose(), atol=1e-4)
        book = next(h.book for h in finger_holds(take.thickness) if np.allclose(np.linalg.inv(h.tool), grip, atol=1e-4))
        check(here, stages, others, take, put, book)
        # The elbow may get below the tray. Checked apart from the planner's own rules, with the whole arm but the shoulder.
        for point in (point for stage in stages for point in stage["points"]):
            frames = here.robot.link_frames(np.array(point["q"]))
            arm = np.hstack([f[:3, :3] @ p + f[:3, 3:] for f, p in list(zip(frames, here.robot.surfaces))[1:]])
            assert not TRAY_BOX.hit_by(arm), stage_name(stages, point)


@pytest.mark.parametrize("index", range(len(SLOTS) + len(SPOTS)))
def test_every_place_to_the_tray_and_back(planner, index):
    places = [replace(place, thickness=thickness_of(i + 1)) for i, place in enumerate([*SLOTS, *SPOTS])]
    place, on_tray = places[index], index % len(TRAY_SLOTS)
    others = [other for other in places if other is not place]
    others += [replace(other, thickness=thickness_of(i + 1)) for i, other in enumerate(TRAY_SLOTS) if i != on_tray]
    off = np.random.default_rng(index).uniform(-1, 1, 3) * (0.03, 0.03, 0.045)
    base = tuple(np.add(PARKING[parking_for(place)], off))
    onto_tray_and_back(planner, place, replace(TRAY_SLOTS[on_tray], thickness=place.thickness), others, base)


def test_tray_rules(planner):
    """The tray goes where the robot goes, and fits under the folded arm with its book."""
    assert all(place.seen_from((3, 2, 1)) == place for place in TRAY_SLOTS)
    full = Planner(planner.robot, TRAY_SLOTS)
    assert full.is_free(HOME) and all(full.is_free(HOME, hold.book) for hold in finger_holds())
    corners = [math.hypot(x, CELL["tray"]["half_width"]) for x in CELL["tray"]["x"]]
    assert max(corners) < BASE["folded_radius"] and CELL["tray"]["top"] - CELL["tray"]["thickness"] > TABLE["top"]
    with pytest.raises(PlanningError, match="not parked"):
        planner.move_book(HOME, TRAY_SLOTS[0], SLOTS[0])
    with pytest.raises(PlanningError, match="has to stand"):
        planner.move_book(HOME, Place((0.72, 0, TABLE["top"] + 0.02), 0, flat="front"), TRAY_SLOTS[0])


def test_the_book_stays_upright_and_lands_in_its_place(planner):
    """Also if the robot parks badly, as long as it knows."""
    take, put = Place(MIDDLE, 0.3), SLOTS[33]
    here, picking, there, placing = carry_over(planner, take, put, off=(0.02, -0.03, 0.04))
    gripped = np.linalg.inv(room_pose(planner, here.base, picking[1]["points"][-1]["q"]))
    book = room_pose(planner, there.base, placing[1]["points"][-1]["q"]) @ gripped @ level_pose(take.position, take.yaw)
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


def test_looks_for_no_way_to_an_occupied_place(planner, monkeypatch):
    # That takes long, and the robot stands still meanwhile.
    monkeypatch.setattr(Planner, "joint_path", lambda *args: pytest.fail("It looked for a way."))
    with pytest.raises(PlanningError, match="too close to the place"):
        Planner(planner.robot, [SLOTS[10]]).move_book(HOME, Place(MIDDLE, 0), SLOTS[10])


def test_goes_home_from_between_the_shelves(planner):
    here, picking, there, placing = carry_over(planner, Place(MIDDLE, 0), SLOTS[10])
    for name, planner, stages in (("insert", there, placing), ("lift", here, picking)):
        stopped = next(s for s in stages if s["name"] == name)["points"][-1]["q"]
        (home,) = planner.go_home(stopped)
        assert np.allclose(home["points"][-1]["q"], HOME)


def test_goes_home_with_the_cup_on_a_book(planner):
    stages, _, _ = planner.move_book(HOME, piled(2), SPOTS[2])
    stopped = next(s for s in stages if s["gripper"] == "suck")["points"][-1]["q"]
    Planner(planner.robot, [piled(2)]).go_home(stopped)


def test_start_inside_the_table(planner):
    inside = [q for q in planner.robot.solve_ik(level_pose((0.7, 0, 0.5), 0), HOME)]
    with pytest.raises(PlanningError, match="too close to something"):
        planner.go_home(inside[0])


def test_boxes_turn_with_their_book():
    box = book_box(Place((1, 1, 0.5), math.pi / 2))
    assert box.hit_by(np.array([[1], [1.07], [0.5]])) and not box.hit_by(np.array([[1.07], [1], [0.5]]))
    assert TABLE_BOXES["main table"].hit_by(np.array([[0.8], [0], [0.5]])) and TABLE_BOXES["side table"].hit_by(np.array([[0.9], [2.7], [0.5]]))
    assert not TABLE_BOXES["side table"].hit_by(np.array([[0.9], [2.2], [0.5]])) and CELL["table"]["top"] == 0.6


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
        stages, _, hold = aware.move_book(HOME, take, put)
        assert hold is None
        assert [s["name"] for s in stages][4] == name
        assert np.allclose(held_pose(planner, stages, take), put.pose() + [[0] * 4, [0] * 4, [0, 0, 0, 0.001], [0] * 4], atol=1e-4)
        suck = planner.robot.tcp(next(s for s in stages if s["gripper"] == "suck")["points"][-1]["q"])
        hold = min(cup_holds(flat, take.thickness), key=lambda h: np.abs(take.pose() @ h.tool - suck).max())
        check(planner, stages, other, take, put, hold.book)


def stops(stages, step=4):
    """Joint angles at which the robot might be interrupted while it holds the book."""
    names = [s["name"] for s in stages]
    held = stages[names.index("reach") + 1:names.index("retreat") if "retreat" in names else None]
    return [p["q"] for s in held for p in (*s["points"][::step], s["points"][-1])]


@pytest.mark.parametrize("take, put", [(SPOTS[2], TRAY_SLOTS[1]), (TRAY_SLOTS[1], SPOTS[2])])
def test_puts_a_book_away_wherever_it_was_interrupted(planner, take, put):
    beside = [replace(SPOTS[0], thickness=0.03), TRAY_SLOTS[3]]
    aware = Planner(planner.robot, beside)
    stages, _, _ = aware.move_book(HOME, take, put)
    close = planner.robot.tcp(next(s for s in stages if s["gripper"] == "close")["points"][-1]["q"])
    hold = min(finger_holds(), key=lambda h: np.abs(take.pose() @ h.tool - close).max())
    for q in stops(stages):
        away, _ = aware.put_away(q, np.linalg.inv(hold.tool), TRAY_SLOTS[0])
        assert np.allclose(away[0]["points"][0]["q"], q, atol=1e-5)
        check(planner, away, beside, put=TRAY_SLOTS[0], book=hold.book, holding=True)


def test_puts_a_book_away_from_between_others_in_a_rack(planner):
    index = 2 * 6 + 2
    others = [slot for i, slot in enumerate(SLOTS[:30]) if i != index]
    there = Planner(planner.robot, others, PARKING["left"])
    stages, _, _ = there.move_book(HOME, SLOTS[index], TRAY_SLOTS[0])
    close = next(s for s in stages if s["gripper"] == "close")["points"][-1]["q"]
    hold = min(finger_holds(), key=lambda h: np.abs(SLOTS[index].seen_from(PARKING["left"]).pose() @ h.tool - planner.robot.tcp(close)).max())
    for q in stops(stages):
        away, _ = there.put_away(q, np.linalg.inv(hold.tool), TRAY_SLOTS[1])
        assert [s["name"] for s in away if s["name"] != "lift"] == ["carry", "lower", "retreat", "home"]
        folded, _ = there.put_away(q, np.linalg.inv(hold.tool))
        assert np.allclose(folded[-1]["points"][-1]["q"], HOME)


@pytest.mark.parametrize("flat", ["front", "back"])
def test_puts_a_book_away_from_the_cup(planner, flat):
    below = piled(1, flat)
    lying = piled(2, flat)
    aware = Planner(planner.robot, [below])
    stages, _, _ = aware.move_book(HOME, lying, SPOTS[2])
    suck = planner.robot.tcp(next(s for s in stages if s["gripper"] == "suck")["points"][-1]["q"])
    hold = min(cup_holds(flat), key=lambda h: np.abs(lying.pose() @ h.tool - suck).max())
    for q in stops(stages, 8):
        away, put = aware.put_away(q, np.linalg.inv(hold.tool), SPOTS[3])
        assert [s["name"] for s in away if s["name"] != "lift"] == ["carry", "stand", "retreat", "home"] and put.flat is None
    away, put = aware.put_away(q, np.linalg.inv(hold.tool), piled(1, "any", 29))
    assert away[-3]["name"] == "lay" and put.flat == flat
    with pytest.raises(PlanningError, match="has to stand") as e:
        aware.put_away(q, np.linalg.inv(hold.tool), TRAY_SLOTS[0])
    assert e.value.target == "put"
    with pytest.raises(PlanningError, match="held in a way"):
        aware.put_away(q, np.linalg.inv(finger_holds()[0].tool @ rotation((0, 0, 1), 1.5)), SPOTS[3])


@pytest.mark.parametrize("flat", ["front", "back"])
def test_piles_of_thin_books(planner, flat):
    lying = replace(piled(1, flat), position=(0.63, -0.35, TABLE["top"] + 0.077 + 0.015), thickness=0.03)
    standing = replace(SPOTS[2], thickness=0.03)
    for take, put in ((lying, standing), (standing, replace(lying, thickness=THICKNESS))):  # put has the size of the book
        stages, target, _ = planner.move_book(HOME, take, put)
        assert target.thickness == 0.03
        assert np.allclose(held_pose(planner, stages, take)[:3, 3], np.add(put.position, (0, 0, 0.001)), atol=1e-4)


def test_lays_either_cover_up(planner):
    _, put, _ = planner.move_book(HOME, SPOTS[2], piled(2, "any"))
    assert put.flat in ("front", "back")


def test_flat_books_do_not_go_straight_into_a_rack(planner):
    with pytest.raises(PlanningError, match="has to stand"):
        planner.move_book(HOME, piled(1), SLOTS[10])


def test_pose_of_a_flat_book():
    for flat, top in (("front", 1), ("back", -1)):
        pose = Place((0, 0, 0), 0, flat=flat).pose()
        assert np.allclose(pose[:3, 2], (0, top, 0)) and np.linalg.det(pose) == pytest.approx(1)


def check_drive(points, start, goal):
    assert points[0]["base"] == pytest.approx(start, abs=1e-4) and points[-1]["base"][:2] == pytest.approx(goal[:2], abs=0.003)
    assert math.remainder(points[-1]["base"][2] - goal[2], 2 * math.pi) == pytest.approx(0, abs=1e-4)
    for p, q in zip(points, points[1:]):
        (x0, y0, h0), (x1, y1, h1), dt = p["base"], q["base"], q["t"] - p["t"]
        assert math.hypot(x1 - x0, y1 - y0) <= BASE["speed"] * dt * 1.02 + 1e-4
        assert abs(h1 - h0) <= BASE["turn_speed"] * dt * 1.02 + 1e-4
        # Wheels cannot move it sideways.
        assert abs((y1 - y0) * math.cos(h1) - (x1 - x0) * math.sin(h1)) < 1e-4


def test_drives_between_all_parking_places(planner):
    for a in PARKING.values():
        for b in PARKING.values():
            points = drive(a, b)
            check_drive(points, a, b)
            for point in points[::5]:
                there = planner.at(point["base"])
                assert all(there.is_free(HOME, book) for book in (None, *(hold.book for hold in finger_holds())))


def test_backs_out_instead_of_turning_around():
    points = drive(PARKING["left"], (-0.7, 1.02, math.pi / 2))
    assert all(p["base"][2] == pytest.approx(math.pi / 2, abs=1e-4) for p in points)
    check_drive(points, PARKING["left"], (-0.7, 1.02, math.pi / 2))


def test_drives_away_from_something_too_close():
    x, y, heading = PARKING["left"]
    assert drive((x + 0.1, y + 0.12, heading), (x, 1.0, heading)) is not None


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
    points += [tool[:3, :3] @ hold.book + tool[:3, 3:] for hold in finger_holds()]
    assert max(np.hypot(p[0], p[1]).max() for p in points) <= BASE["folded_radius"] + 0.005


def test_folds_the_arm_before_driving(planner):
    planner = planner.at((-1.0, 0.6, 2.0))
    stages = planner.drive_to(HOME + 0.1, (0, 0, 0))
    assert [s["name"] for s in stages] == ["fold", "drive"]
    assert stages[-1]["points"][-1]["base"][:2] == pytest.approx([0, 0], abs=0.003)
    with pytest.raises(PlanningError, match="no way"):
        planner.drive_to(HOME, (0.78, 0, 0))


def test_takes_books_only_where_it_is_parked(planner):
    with pytest.raises(PlanningError, match="not parked") as e:
        planner.move_book(HOME, SLOTS[30], SPOTS[0])
    assert e.value.target == "take"


def test_carries_a_book_from_one_rack_to_another(planner):
    carry_over(planner, SLOTS[45], SLOTS[75])


@pytest.mark.parametrize("name", [rack.name for rack in RACKS])
def test_looks_at_every_shelf(planner, name):
    """From the middle of the parking place and from its edges."""
    for off in ((0, 0, 0), (0.03, -0.03, 0.045), (-0.03, 0.03, -0.045)):
        base = tuple(np.add(PARKING[name], off))
        here = Planner(planner.robot, SLOTS, base)
        stages = here.scan(HOME, name)
        assert [s["name"] for s in stages] == ["look"] * 5 + ["home"]
        check(here, stages, SLOTS)
        seen = []
        for stage in stages[:-1]:
            tool = room_pose(planner, base, stage["points"][-1]["q"])
            _, slots, _ = Vision().read_shelves(BLANK, tool)
            in_rack = [i for i in slots if SLOTS[i].rack == name]
            assert len(in_rack) >= 6
            seen += in_rack
        assert {i for i, slot in enumerate(SLOTS) if slot.rack == name} == set(seen)
    with pytest.raises(PlanningError, match="not parked"):
        planner.scan(HOME, name)


@pytest.mark.parametrize("name", TABLES)
def test_looks_over_a_table(planner, name):
    """From the folded arm, and again from where the arm ends."""
    here = Planner(planner.robot, (), PARKING[name])
    (x0, x1), (y0, y1) = CELL["table"]["x"], CELL["table"]["y"]
    # Nothing on the table may be hit, whatever is there.
    full = Box((*TABLES[name][:2], 0), TABLES[name][2], (x0, y0, 0), (x1, y1, TABLE["top"] + max(HEIGHT, CELL["piles"]["height"])))
    start = HOME
    for _ in range(2):
        stages = here.look_over(start, name)
        assert [stage["name"] for stage in stages] == ["survey"] * 2
        check(here, stages)
        aware = here.with_books([full.seen_from(here.base)])
        aware.clearance = 0.004
        assert all(aware.is_free(np.array(point["q"])) for stage in stages for point in stage["points"])
        start = np.array(stages[-1]["points"][-1]["q"])
    with pytest.raises(PlanningError, match="not parked"):
        Planner(planner.robot, (), PARKING["left"]).look_over(HOME, name)


def test_robots_have_room_for_each_other():
    """Whoever stands at a parking place or waits leaves the way free to all places that are not right beside it."""
    waiting = [(x, y, math.radians(angle)) for x, y, angle in CELL["waiting"]]
    for there in [*PARKING, *waiting]:
        other = PARKING.get(there, there) if isinstance(there, str) else there
        free = [pose for name, pose in PARKING.items() if not isinstance(there, str) or not are_close(name, there)]
        for start in free:
            for goal in [*free, *(pose for pose in waiting if pose != other)]:
                way = drive(start, goal, [robot_at(other)])
                assert way and min(math.dist(p["base"][:2], other[:2]) for p in way) > ROBOT_ROOM - 0.01


def test_quick_check_for_books_misses_nothing():
    """Passing over books that are far from the arm gives the same answer as looking at every one."""
    planner = Planner(None, [replace(slot, thickness=thickness_of(i + 1)) for i, slot in enumerate(SLOTS)], PARKING["left"])
    rng, hits = np.random.default_rng(0), 0
    for _ in range(300):
        frames = planner.robot.link_frames(HOME + rng.uniform(-1.5, 1.5, 6))
        parts = [frame[:3, :3] @ surface + frame[:3, 3:] for frame, surface in zip(frames, planner.robot.surfaces)]
        for margin in (0.01, -0.0005):
            hit = any(box.hit_by(np.hstack(parts), margin) for box in planner.books)
            assert planner.hits_book(parts, margin) == hit
            hits += hit
    assert 10 < hits < 590


def on_side_table(place):
    """The place on the side table that is the same to the robot there as `place` is at the main table."""
    return replace(place, position=(*from_table("side table", [place.position[:2]])[0], place.position[2]), yaw=place.yaw + TABLES["side table"][2])


@pytest.mark.parametrize("index", range(0, len(SLOTS), 20))
def test_side_table_to_the_racks_and_back(planner, index):
    spots = [on_side_table(spot) for spot in SPOTS]
    spot, slot = spots[index // 20 % len(spots)], SLOTS[index]
    others = [*SPOTS, *(other for other in spots if other is not spot), *(other for other in SLOTS if other is not slot)]
    carry_over(planner, spot, slot, others)
    carry_over(planner, slot, spot, others)


def test_from_one_table_to_the_other(planner):
    carry_over(planner, SPOTS[2], on_side_table(SPOTS[1]))


def test_piles_on_the_side_table(planner):
    there = Planner(planner.robot, [on_side_table(SPOTS[4])], PARKING["side table"])
    lying, standing = on_side_table(piled(2)), on_side_table(SPOTS[2])
    assert [s["name"] for s in there.move_book(HOME, lying, standing)[0]][-3:] == ["stand", "retreat", "home"]
    assert [s["name"] for s in there.move_book(HOME, standing, lying)[0]][-3:] == ["lay", "retreat", "home"]
    with pytest.raises(PlanningError, match="not parked"):
        planner.move_book(HOME, lying, standing)


def test_side_table_to_the_tray_and_back(planner):
    onto_tray_and_back(planner, on_side_table(SPOTS[3]), TRAY_SLOTS[1], [], PARKING["side table"])


@pytest.mark.parametrize("way", [1, -1])
def test_takes_a_book_from_under_the_edge_of_another(planner, way):
    top, thickness = TABLE["top"], 0.04
    x, y, yaw = 0.72 * math.cos(0.5), 0.72 * math.sin(0.5), 0.5
    take = Place((x, y, top + thickness / 2), yaw, flat="front", thickness=thickness)
    put = Place((0.76, 0, MIDDLE[2]), 0, thickness=thickness)
    leaning = Place((x + 0.11 * way * math.cos(yaw), y + 0.11 * way * math.sin(yaw), top + thickness * 1.5), yaw, flat="back", thickness=thickness)
    with pytest.raises(PlanningError, match="too close"):
        Planner(planner.robot, [leaning]).move_book(HOME, take, put)
    stages, _, _ = planner.move_book(HOME, take, put, leaning)
    assert [stage["name"] for stage in stages][:3] == ["approach", "reach", "lift"]
    # The arm itself never touches the other book, nor where that one drops.
    box, fallen = book_box(leaning), book_box(replace(leaning, position=(*leaning.position[:2], top + thickness / 2)))
    for stage in stages:
        for point in stage["points"]:
            frames = planner.robot.link_frames(np.array(point["q"]))
            arm = np.hstack([frame[:3, :3] @ points + frame[:3, 3:] for frame, points in zip(frames, planner.robot.surfaces)])
            assert not fallen.hit_by(arm) and (stage["name"] not in ("approach", "reach", "lift") or not box.hit_by(arm))
    with pytest.raises(PlanningError):
        planner.move_book(HOME, replace(take, flat=None, position=MIDDLE), put, leaning)


def test_gets_out_from_between_books_on_a_table():
    """A robot stood still like this, with the gripper beside one book and another one where backing out ends."""
    books = [
        Place((0.83953, 5e-05, 0.705), -0.01989, flat=None, thickness=0.03),
        Place((0.62945, 0.34882, 0.6185), 0.50995, flat='back', thickness=0.037),
        Place((0.50924, -0.27734, 0.705), 2.44794, flat=None, thickness=0.04),
        Place((0.6733822867442679, 0.0946377086528445, 0.705), 0.13962634015954636, flat=None, thickness=0.034),
    ]
    joints = np.array([3.311838, -0.911524, 1.755493, 5.439216, 1.605456, -1.570796])
    planner = Planner(obstacles=books, base=[-0.01155, -0.00159, 0.00404])
    assert not planner.is_free(joints)
    path = planner._start(joints)
    assert len(path) > 1 and planner.is_free(path[-1])
