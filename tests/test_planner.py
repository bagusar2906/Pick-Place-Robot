import numpy as np
import pytest

from server.kinematics import Robot, grasp_pose
from server.planner import APPROACH, TABLE_TOP, Planner, PlanningError

CUBE = (-0.157, -0.216, 0.6438)
PLACE = (-0.187, 0.216, 0.6438)
HOME = [0.0] * 6


@pytest.fixture(scope="module")
def planner():
    return Planner()


def test_forward_kinematics_matches_the_drawing():
    # At zero the forearm is horizontal: 0.0415 + 0.18 + 0.0164 + 0.0073 + 0.0708 m ahead of the base axis.
    position = Robot().tcp(np.zeros(6))[:3, 3]
    assert position[0] == pytest.approx(0.316, abs=1e-3)


def test_inverse_kinematics_round_trip():
    robot, rng, solved = Robot(), np.random.default_rng(1), 0
    for _ in range(20):
        q = rng.uniform(robot.lower, robot.upper)
        found = robot.solve_ik(robot.tcp(q), q + rng.normal(0, 0.1, 6))
        if found is not None:
            solved += 1
            assert np.allclose(robot.tcp(found), robot.tcp(q), atol=1e-3)
    assert solved >= 17


def test_original_scene(planner):
    stages = planner.pick_and_place(HOME, CUBE, 0, PLACE, 0)
    assert [s["name"] for s in stages] == ["pre_grasp", "grasp", "pick_up", "place"]
    assert [s["gripper"] for s in stages] == [None, "close", None, "open"]
    assert stages[0]["points"][0]["q"] == HOME
    for a, b in zip(stages, stages[1:]):
        assert np.allclose(a["points"][-1]["q"], b["points"][0]["q"])

    end = lambda i: planner.robot.tcp(stages[i]["points"][-1]["q"])
    assert np.allclose(end(1)[:3, 3], CUBE, atol=1e-3)
    assert np.allclose(end(3)[:3, 3], np.add(PLACE, (0, 0, APPROACH)), atol=1e-3)
    assert end(1)[2, 0] == pytest.approx(-1, abs=1e-3)  # pointing down


def test_descent_does_not_drift_sideways(planner):
    grasp = planner.pick_and_place(HOME, CUBE, 0.3, PLACE, 0)[1]
    for point in grasp["points"]:
        assert np.allclose(planner.robot.tcp(point["q"])[:2, 3], CUBE[:2], atol=1e-3)


@pytest.mark.parametrize("gentle", [False, True])
def test_trajectories_respect_limits_and_obstacles(planner, gentle):
    robot = planner.robot
    for stage in planner.pick_and_place(HOME, CUBE, 0.7, PLACE, 0, gentle):
        t = np.array([p["t"] for p in stage["points"]])
        q = np.array([p["q"] for p in stage["points"]])
        assert np.all(np.diff(t) > 0)
        velocity = np.diff(q, axis=0) / np.diff(t)[:, None]
        assert np.all(np.abs(velocity) <= robot.max_velocity * 1.01)
        assert all(planner.is_free(x) for x in q)


def test_gentle_lowers_the_cube_before_letting_go(planner):
    stages = planner.pick_and_place(HOME, CUBE, 0, PLACE, 0, gentle=True)
    assert [s["name"] for s in stages][-2:] == ["lower", "retreat"]
    release = next(s for s in stages if s["gripper"] == "open")
    assert np.allclose(planner.robot.tcp(release["points"][-1]["q"])[:3, 3], PLACE, atol=1e-3)


def test_detours_around_obstacles(planner):
    # Two random poses that are fine themselves, with something in the way of the direct move.
    robot, rng = planner.robot, np.random.default_rng(3)
    while True:
        a, b = rng.uniform(robot.lower, robot.upper, (2, 6))
        if planner.is_free(a) and planner.is_free(b) and not planner.edge_is_free(a, b):
            break
    path = planner.joint_path(a, b)
    assert len(path) > 2
    assert np.allclose(path[0], a) and np.allclose(path[-1], b)
    assert all(planner.edge_is_free(p, q) for p, q in zip(path, path[1:]))


@pytest.mark.parametrize("cube, message", [
    ((1.0, 0, 0.6438), "cube is out"), ((0.02, 0, 0.6438), "cube is out"), ((-0.3, 0, 0.6438), "directly behind")])
def test_unreachable_cube(planner, cube, message):
    with pytest.raises(PlanningError, match=message):
        planner.pick_and_place(HOME, cube, 0, PLACE, 0)


def test_start_inside_the_table(planner):
    folded = [0.0, -1.9, -0.5, 0.0, 0.0, 0.0]
    lowest = min((planner.robot.link_frames(folded)[i][:3, :3] @ h + planner.robot.link_frames(folded)[i][:3, 3:])[2].min()
                 for i, h in planner.robot.hulls)
    assert lowest < TABLE_TOP
    with pytest.raises(PlanningError, match="touching"):
        planner.pick_and_place(folded, CUBE, 0, PLACE, 0)


def test_avoids_the_other_cubes(planner):
    others = [(-0.157 + 0.05, -0.216), (-0.187, 0.216 - 0.07)]
    stages = planner.pick_and_place(HOME, CUBE, 0, PLACE, 0, True, others, return_home=True)
    assert stages[-1]["name"] == "home" and np.allclose(stages[-1]["points"][-1]["q"], HOME)
    aware = Planner(planner.robot, others)
    for stage in stages:
        carrying = stage["name"] in ("pick_up", "place")
        assert all(aware.is_free(np.array(p["q"]), carrying and p["t"] > 0.5) for p in stage["points"])


def test_crowded_cube(planner):
    ring = [(CUBE[0] + 0.03 * np.cos(a), CUBE[1] + 0.03 * np.sin(a)) for a in np.arange(0, 6.2, np.pi / 4)]
    with pytest.raises(PlanningError, match="too close to the cube"):
        planner.pick_and_place(HOME, CUBE, 0, PLACE, 0, obstacles=ring)


def test_occupied_placement(planner):
    with pytest.raises(PlanningError, match="too close to the placement"):
        planner.pick_and_place(HOME, CUBE, 0, PLACE, 0, obstacles=[PLACE[:2]])
