"""Pick-and-place motion planning. Replaces MoveIt and the mover.py ROS node.

A plan is a list of stages. Each stage is a timed joint trajectory plus what the
gripper does once the stage has finished.
"""
import math

import numpy as np

from .kinematics import Robot, grasp_pose

TABLE_TOP = 0.63
APPROACH = 0.05         # how far above the cube or the placement the gripper hovers (m)
RETREAT = 0.05
CUBE_HALF = 0.0138
CUBE_RADIUS = CUBE_HALF * math.sqrt(2)  # upright cylinder around a cube, whichever way it is turned
CLEARANCE = 0.002       # smallest allowed gap to the table (m)
BASE_RADIUS = 0.10      # keep-out cylinder around the base and the shoulder
BASE_TOP = TABLE_TOP + 0.23
SAMPLE_PERIOD = 0.05    # time between trajectory points (s)


class PlanningError(Exception):
    """No motion exists, or none was found. The message is shown to the user."""


class Planner:
    def __init__(self, robot=None, obstacles=()):
        self.robot = robot or Robot()
        self.obstacles = [(float(x), float(y)) for x, y in obstacles]  # cubes standing on the table

    # --- validity -----------------------------------------------------------------

    def is_free(self, q, carrying=False):
        if not self.robot.within_limits(q):
            return False
        frames = self.robot.link_frames(q)
        for i, hull in self.robot.hulls:
            points = frames[i][:3, :3] @ hull + frames[i][:3, 3:]
            if points[2].min() < TABLE_TOP + CLEARANCE:
                return False
            if i >= 3 and np.any((points[2] < BASE_TOP) & (np.hypot(points[0], points[1]) < BASE_RADIUS)):
                return False
            low = points[:2, points[2] < TABLE_TOP + 2 * CUBE_HALF + CLEARANCE]
            for x, y in self.obstacles if low.size else ():
                if np.hypot(low[0] - x, low[1] - y).min() < CUBE_RADIUS + CLEARANCE:
                    return False
        if carrying:
            tcp = self.robot.tcp(q)
            drop = CUBE_HALF * np.abs(tcp[2, :3]).sum()
            if tcp[2, 3] - drop < TABLE_TOP + CLEARANCE:
                return False
            if tcp[2, 3] - drop < TABLE_TOP + 2 * CUBE_HALF + CLEARANCE and any(
                    math.hypot(tcp[0, 3] - x, tcp[1, 3] - y) < 2 * CUBE_RADIUS for x, y in self.obstacles):
                return False
        return True

    def edge_is_free(self, a, b, carrying=False):
        steps = max(1, math.ceil(np.abs(b - a).max() / 0.04))
        return all(self.is_free(a + (b - a) * k / steps, carrying) for k in range(1, steps + 1))

    # --- paths --------------------------------------------------------------------

    def joint_path(self, start, goal, carrying=False, max_samples=1500):
        """Collision-free path: a straight joint move if possible, else RRT-Connect."""
        if self.edge_is_free(start, goal, carrying):
            return [start, goal]
        rng = np.random.default_rng(0)
        trees = [([start], [-1]), ([goal], [-1])]

        def extend(tree, target, greedy):
            nodes, parents = tree
            i = int(np.argmin(np.linalg.norm(np.array(nodes) - target, axis=1)))
            while True:
                delta = target - nodes[i]
                distance = np.linalg.norm(delta)
                new = target if distance <= 0.3 else nodes[i] + delta * 0.3 / distance
                if not self.edge_is_free(nodes[i], new, carrying):
                    return None
                nodes.append(new)
                parents.append(i)
                i = len(nodes) - 1
                if distance <= 0.3:
                    return i
                if not greedy:
                    return None

        def trace(tree, i):
            nodes, parents = tree
            path = []
            while i != -1:
                path.append(nodes[i])
                i = parents[i]
            return path

        for k in range(max_samples):
            a, b = trees if k % 2 == 0 else trees[::-1]
            before = len(a[0])
            extend(a, rng.uniform(self.robot.lower, self.robot.upper), greedy=False)
            if len(a[0]) == before:
                continue
            joined = extend(b, a[0][-1], greedy=True)
            if joined is not None:
                path = trace(a, len(a[0]) - 1)[::-1] + trace(b, joined)[1:]
                if a is trees[1]:
                    path.reverse()
                return self._shortcut(path, carrying, rng)
        raise PlanningError("No collision-free path to the target was found.")

    def _shortcut(self, path, carrying, rng):
        for _ in range(60):
            if len(path) < 3:
                break
            i, j = sorted(rng.choice(len(path), 2, replace=False))
            if j - i > 1 and self.edge_is_free(path[i], path[j], carrying):
                path = path[: i + 1] + path[j:]
        return path

    def straight_path(self, start, yaw, from_position, to_position):
        """Move the grip point along a straight line, or return None if it cannot."""
        path = [start]
        for f in np.linspace(0, 1, 11)[1:]:
            position = np.asarray(from_position) * (1 - f) + np.asarray(to_position) * f
            q = self.robot.solve_ik(grasp_pose(position, yaw), path[-1], iterations=25)
            if q is None or np.abs(q - path[-1]).max() > 0.3 or not self.is_free(q):
                return None
            path.append(q)
        return path

    # --- timing -------------------------------------------------------------------

    def time_path(self, path):
        """Fastest stop-to-stop timing within the joint limits, sampled at a fixed period."""
        points = [np.asarray(path[0], float)]
        for q in path[1:]:
            if np.linalg.norm(q - points[-1]) > 1e-9:
                points.append(np.asarray(q, float))
        if len(points) == 1:
            return [{"t": 0.0, "q": points[0].tolist()}]

        # Subdivide, so the speed can change within a segment. s is joint-space path length.
        knots, corners = [points[0]], {0}
        previous = None
        for a, b in zip(points, points[1:]):
            direction = (b - a) / np.linalg.norm(b - a)
            if previous is not None and direction @ previous < 0.95:
                corners.add(len(knots) - 1)  # too sharp to round at speed: stop there
            previous = direction
            n = max(2, math.ceil(np.linalg.norm(b - a) / 0.01))
            knots.extend(a + (b - a) * k / n for k in range(1, n + 1))
        corners.add(len(knots) - 1)
        knots = np.array(knots)
        deltas = np.diff(knots, axis=0)
        lengths = np.linalg.norm(deltas, axis=1)
        slopes = np.maximum(np.abs(deltas) / lengths[:, None], 1e-9)
        speed_limit = (self.robot.max_velocity / slopes).min(axis=1)
        acceleration = (self.robot.max_acceleration / slopes).min(axis=1)

        speed = np.full(len(knots), np.inf)
        speed[:-1] = speed_limit
        speed[1:] = np.minimum(speed[1:], speed_limit)
        speed[list(corners)] = 0
        for i in range(len(lengths)):
            speed[i + 1] = min(speed[i + 1], math.sqrt(speed[i] ** 2 + 2 * acceleration[i] * lengths[i]))
        for i in reversed(range(len(lengths))):
            speed[i] = min(speed[i], math.sqrt(speed[i + 1] ** 2 + 2 * acceleration[i] * lengths[i]))
        times = np.concatenate([[0], np.cumsum(2 * lengths / (speed[:-1] + speed[1:]))])

        samples = np.append(np.arange(0, times[-1], SAMPLE_PERIOD), times[-1])
        columns = [np.interp(samples, times, knots[:, j]) for j in range(6)]
        return [{"t": round(float(t), 4), "q": [round(float(v), 6) for v in q]}
                for t, q in zip(samples, np.transpose(columns))]

    # --- pick and place -----------------------------------------------------------

    def _approaches(self, start, position, yaw, height):
        """Ways to hover over `position` and then reach straight down, closest to `start` first.

        The cube and the placement look the same every 90 degrees, so all four yaws count.
        """
        hover = np.asarray(position) + [0, 0, height]
        rng = np.random.default_rng(0)
        facing = math.atan2(position[1], position[0])
        seeds = [start]
        for _ in range(12):
            seed = rng.uniform(self.robot.lower, self.robot.upper)
            seed[0] = facing + rng.uniform(-0.3, 0.3)
            seeds.append(seed)
        found = []
        for quarter in range(4):
            turned = yaw + quarter * math.pi / 2
            for seed in seeds:
                q = self.robot.solve_ik(grasp_pose(hover, turned), seed)
                if q is None or not self.is_free(q):
                    continue
                if all(np.abs(q - other).max() > 1e-2 for other, _ in found):
                    found.append((q, turned))
        found.sort(key=lambda item: np.abs(item[0] - start).max())
        for q, turned in found:
            down = self.straight_path(q, turned, hover, position)
            if down is not None:
                yield q, down

    def _reach(self, start, position, yaw, height, carrying, what):
        reachable = False
        for hover, down in self._approaches(start, position, yaw, height):
            reachable = True
            try:
                return self.joint_path(start, hover, carrying), down
            except PlanningError:
                continue
        if reachable:
            raise PlanningError(f"The arm can reach the {what}, but found no collision-free way there.")
        if self.obstacles and next(Planner(self.robot)._approaches(start, position, yaw, height), None):
            raise PlanningError(f"Another cube is too close to the {what} for the gripper to fit.")
        if abs(math.atan2(position[1], position[0])) > self.robot.upper[0]:
            raise PlanningError(f"The {what} is directly behind the robot, where its base cannot turn to.")
        raise PlanningError(f"The {what} is out of the arm's reach.")

    def pick_and_place(self, joints, pick, pick_yaw, place, place_yaw, gentle=False,
                       obstacles=(), return_home=False):
        """Plans every stage. `obstacles` are the (x, y) positions of the other cubes."""
        if obstacles:
            return Planner(self.robot, obstacles).pick_and_place(
                joints, pick, pick_yaw, place, place_yaw, gentle, return_home=return_home)
        start = np.asarray(joints, float)
        if not self.robot.within_limits(start, 1e-3):
            raise PlanningError("The arm's starting joint angles are outside its limits.")
        start = np.clip(start, self.robot.lower, self.robot.upper)
        if not self.is_free(start):
            raise PlanningError("The arm is touching the table, a cube or its own base. Move it clear first.")

        to_cube, down = self._reach(start, pick, pick_yaw, APPROACH, False, "cube")
        # Hovering high enough that the cube clears the table on the way.
        to_place, lower = self._reach(down[0], place, place_yaw, RETREAT, True, "placement")

        stages = [
            ("pre_grasp", to_cube, None),
            ("grasp", down, "close"),
            ("pick_up", down[::-1], None),
            ("place", to_place, None if gentle else "open"),
        ]
        if gentle:
            stages += [("lower", lower, "open"), ("retreat", lower[::-1], None)]
        if return_home:
            # The cube just placed is in the way now, too.
            after = Planner(self.robot, [*self.obstacles, place[:2]])
            stages.append(("home", after.joint_path(stages[-1][1][-1], np.zeros(6)), None))
        return [{"name": name, "points": self.time_path(path), "gripper": gripper}
                for name, path, gripper in stages]
