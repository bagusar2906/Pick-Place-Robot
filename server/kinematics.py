"""Forward and inverse kinematics of the UR5e with its gripper, read from robot.json."""
import json
import math
from pathlib import Path

import numpy as np

ROBOT_FILE = Path(__file__).parent.parent / "static" / "assets" / "ur5e" / "robot.json"
# Link lengths (m) in the usual notation for this arm.
D1, A2, A3, D4, D5, D6 = 0.163, -0.425, -0.392, 0.134, 0.1, 0.1
TWISTS = (math.pi / 2, 0, 0, math.pi / 2, -math.pi / 2, 0)


def rotation(axis, angle):
    """4x4 rotation about a unit axis."""
    x, y, z = axis
    k = np.array([[0, -z, y], [z, 0, -x], [-y, x, 0]], float)
    t = np.eye(4)
    t[:3, :3] += math.sin(angle) * k + (1 - math.cos(angle)) * k @ k
    return t


def translation(xyz):
    t = np.eye(4)
    t[:3, 3] = xyz
    return t


def level_pose(position, yaw, roll=0.0):
    """Gripper level, pointing in the direction `yaw`, with its fingers side by side. `roll` may be 0 or pi."""
    return translation(position) @ rotation((0, 0, 1), yaw) @ rotation((1, 0, 0), roll)


def surface_points(corners, spacing):
    """Points (3 x n) spread over a convex hull, from its corners (3 x n).

    The lines between all pairs of corners include every edge and criss-cross the faces.
    """
    a, b = np.triu_indices(corners.shape[1], 1)
    lengths = np.linalg.norm(corners[:, a] - corners[:, b], axis=0)
    points = [corners]
    for steps in range(1, int(lengths.max() / spacing) + 2):
        pairs = (lengths > (steps - 1) * spacing) & (lengths <= steps * spacing)
        for f in np.linspace(0, 1, steps + 1)[1:-1]:
            points.append(corners[:, a[pairs]] * (1 - f) + corners[:, b[pairs]] * f)
    points = np.hstack(points)
    _, kept = np.unique(np.round(points / spacing).astype(int), axis=1, return_index=True)  # one per small cell
    return points[:, kept]


def dh(theta, a, d, twist):
    c, s, ct, st = math.cos(theta), math.sin(theta), math.cos(twist), math.sin(twist)
    return np.array([[c, -s * ct, s * st, a * c], [s, c * ct, -c * st, a * s], [0, st, ct, d], [0, 0, 0, 1]])


def dh_flange(q):
    t = np.eye(4)
    for theta, a, d, twist in zip(q, (0, A2, A3, 0, 0, 0), (D1, 0, 0, D4, D5, D6), TWISTS):
        t = t @ dh(theta, a, d, twist)
    return t


class Robot:
    """`base` is the height of the arm's foot above the floor, `grip` the gripper angle for collisions (rad)."""

    def __init__(self, base=0.0, grip=0.0, spacing=0.02, path=ROBOT_FILE):
        data = json.loads(Path(path).read_text())
        links = {link["name"]: link for link in data["links"]}
        arm = [link for link in data["links"] if "lower" in link.get("joint", {})]
        assert len(arm) == 6
        self.lower, self.upper, self.max_velocity, self.max_acceleration = (
            np.array([link["joint"][key] for link in arm])
            for key in ("lower", "upper", "max_velocity", "max_acceleration"))
        self._joints = [(np.array(link["matrix"]), link["joint"]["axis"]) for link in arm]
        self._joints[0] = (translation((0, 0, base)) @ np.array(links["base"]["matrix"]) @ self._joints[0][0], self._joints[0][1])

        index = {link["name"]: i for i, link in enumerate(arm)}

        def frame_of(link):
            """(moving link index, constant transform from it) for a link, with the gripper at `grip`."""
            if link["name"] in index:
                return index[link["name"]], np.eye(4)
            i, t = frame_of(links[link["parent"]])
            t = t @ np.array(link["matrix"])
            if joint := link.get("joint"):
                pivot = np.array(joint["pivot"], float)
                t = t @ translation(pivot) @ rotation(joint["axis"], joint["gripper"] * grip) @ translation(-pivot)
            return i, t

        # Points spread over the convex hull of every link that can hit something, by moving link.
        self.surfaces = [[] for _ in arm]
        for link in data["links"]:
            if link["name"] == "base":
                continue
            i, t = frame_of(link)
            self.surfaces[i].append(t[:3, :3] @ surface_points(np.transpose(link["hull"]), spacing) + t[:3, 3:])
        self.surfaces = [np.hstack(points) for points in self.surfaces]

        self.tool = frame_of(links[data["tcp"]["link"]])[1] @ np.array(data["tcp"]["matrix"])
        # The closed form below uses its own base and flange frames. Both differ from ours by a constant.
        zero = self.tcp(np.zeros(6))
        foot = translation((0, 0, base)) @ np.array(links["base"]["matrix"]) @ rotation((0, 0, 1), math.pi)
        self._to_foot = np.linalg.inv(foot)
        self._to_flange = np.linalg.inv(self._to_foot @ zero) @ dh_flange(np.zeros(6))

    def link_frames(self, q):
        frames, t = [], np.eye(4)
        for (offset, axis), angle in zip(self._joints, q):
            t = t @ offset @ rotation(axis, angle)
            frames.append(t)
        return frames

    def tcp(self, q):
        return self.link_frames(q)[-1] @ self.tool

    def within_limits(self, q, tolerance=1e-6):
        return bool(np.all(q >= self.lower - tolerance) and np.all(q <= self.upper + tolerance))

    def solve_ik(self, target, near):
        """Every set of joint angles (up to 8) that puts the tool at `target`.

        Each angle is given as the turn closest to `near` that is within the limits.
        """
        t = self._to_foot @ target @ self._to_flange
        found = []
        wrist = t[:3, 3] - D6 * t[:3, 2]
        reach = math.hypot(wrist[0], wrist[1])
        if reach < D4:
            return found
        for side in (1, -1):
            q1 = math.atan2(wrist[1], wrist[0]) + side * math.acos(D4 / reach) + math.pi / 2
            s1, c1 = math.sin(q1), math.cos(q1)
            cos5 = (t[0, 3] * s1 - t[1, 3] * c1 - D4) / D6
            if abs(cos5) > 1 + 1e-9:
                continue
            for flip in (1, -1):
                q5 = flip * math.acos(max(-1.0, min(1.0, cos5)))
                s5 = math.sin(q5)
                # With the wrist straight, joints 4 and 6 do the same. Leave joint 6 where it is.
                q6 = near[5] if abs(s5) < 1e-6 else math.atan2(
                    (-t[0, 1] * s1 + t[1, 1] * c1) / s5, (t[0, 0] * s1 - t[1, 0] * c1) / s5)
                last = dh(q5, 0, D5, TWISTS[4]) @ dh(q6, 0, D6, 0)
                t14 = np.linalg.inv(dh(q1, 0, D1, TWISTS[0])) @ t @ np.linalg.inv(last)
                # Joints 2 to 4 move in a plane.
                x, y = t14[0, 3], t14[1, 3]
                cos3 = (x * x + y * y - A2 * A2 - A3 * A3) / (2 * A2 * A3)
                if abs(cos3) > 1:
                    continue
                for bend in (1, -1):
                    q3 = bend * math.acos(cos3)
                    q2 = math.atan2(y, x) - math.atan2(A3 * math.sin(q3), A2 + A3 * math.cos(q3))
                    q4 = math.atan2(t14[1, 0], t14[0, 0]) - q2 - q3
                    q = np.array([q1, q2, q3, q4, q5, q6])
                    q += 2 * np.pi * np.round((near - q) / (2 * np.pi))
                    q -= 2 * np.pi * (q > self.upper)
                    q += 2 * np.pi * (q < self.lower)
                    if self.within_limits(q):
                        found.append(q)
        return found
