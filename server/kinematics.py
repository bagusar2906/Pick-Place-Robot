"""Forward and inverse kinematics of the Niryo One, read from robot.json."""
import json
from pathlib import Path

import numpy as np

ROBOT_FILE = Path(__file__).parent.parent / "static" / "assets" / "niryo_one" / "robot.json"


def transform(xyz, rpy=(0, 0, 0)):
    (cr, cp, cy), (sr, sp, sy) = np.cos(rpy), np.sin(rpy)
    t = np.eye(4)
    t[:3, :3] = [
        [cy * cp, cy * sp * sr - sy * cr, cy * sp * cr + sy * sr],
        [sy * cp, sy * sp * sr + cy * cr, sy * sp * cr - cy * sr],
        [-sp, cp * sr, cp * cr],
    ]
    t[:3, 3] = xyz
    return t


def grasp_pose(position, yaw):
    """Gripper pointing straight down at `position`, turned by `yaw` about the vertical."""
    return transform(position, (0, np.pi / 2, yaw))


class Robot:
    def __init__(self, path=ROBOT_FILE):
        data = json.loads(Path(path).read_text())
        by_child = {j["child"]: j for j in data["joints"]}
        joints = {j["name"]: j for j in data["joints"]}
        self.arm_joints = data["arm_joints"]
        arm = [joints[name] for name in self.arm_joints]
        self.lower = np.array([j["lower"] for j in arm])
        self.upper = np.array([j["upper"] for j in arm])
        self.max_velocity = np.array([j["max_velocity"] for j in arm])
        self.max_acceleration = np.array([j["max_acceleration"] for j in arm])

        # offsets[i] takes the frame of moving link i-1 (or the world) to joint i. All arm axes are +z.
        assert all(j["axis"] == [0, 0, 1] for j in arm)
        self._offsets = [transform(j["xyz"], j["rpy"]) for j in arm]
        self._offsets[0] = transform(joints["joint_world"]["xyz"]) @ self._offsets[0]

        # Everything after joint 6 is rigid as far as the arm is concerned.
        index = {j["child"]: i for i, j in enumerate(arm)}

        def frame_of(link):
            """(moving link index, constant transform from it) for a link."""
            if link in index:
                return index[link], np.eye(4)
            joint = by_child[link]
            i, t = frame_of(joint["parent"])
            return i, t @ transform(joint["xyz"], joint["rpy"])

        _, tool = frame_of(data["tcp"]["link"])
        self._tcp = tool @ transform(data["tcp"]["xyz"])

        # Convex hull corners of the links that can hit something, grouped by moving link.
        self.hulls = []
        for i in range(2, 6):
            points = [
                frame_of(link)[1][:3, :3] @ np.transpose(entry["hull"]) + frame_of(link)[1][:3, 3:]
                for link, entry in data["links"].items()
                if "hull" in entry and link != "base_link" and frame_of(link)[0] == i
            ]
            self.hulls.append((i, np.hstack(points)))

    def link_frames(self, q):
        frames, t = [], np.eye(4)
        for offset, angle in zip(self._offsets, q):
            c, s = np.cos(angle), np.sin(angle)
            t = t @ offset
            x, y = t[:3, 0].copy(), t[:3, 1].copy()
            t[:3, 0], t[:3, 1] = c * x + s * y, c * y - s * x
            frames.append(t)
        return frames

    def tcp(self, q):
        return self.link_frames(q)[-1] @ self._tcp

    def within_limits(self, q, tolerance=1e-6):
        return bool(np.all(q >= self.lower - tolerance) and np.all(q <= self.upper + tolerance))

    def solve_ik(self, target, seed, iterations=80):
        """Damped least squares from `seed`. Returns joint angles, or None."""
        q = np.clip(seed, self.lower, self.upper)
        for _ in range(iterations):
            frames = self.link_frames(q)
            tcp = frames[-1] @ self._tcp
            position_error = target[:3, 3] - tcp[:3, 3]
            # Sum of cross products of matching axes: zero when the orientations match.
            rotation_error = 0.5 * np.cross(tcp[:3, :3], target[:3, :3], axis=0).sum(axis=1)
            aligned = np.trace(tcp[:3, :3].T @ target[:3, :3]) > 2.9  # rules out the 180 degree false zero
            if aligned and np.linalg.norm(position_error) < 1e-5 and np.linalg.norm(rotation_error) < 1e-4:
                return q
            axes = np.array([f[:3, 2] for f in frames])
            arms = tcp[:3, 3] - np.array([f[:3, 3] for f in frames])
            # Scaling the rotation rows makes 1 rad of error weigh like 0.2 m.
            jacobian = np.hstack([np.cross(axes, arms), 0.2 * axes]).T
            error = np.hstack([position_error, 0.2 * rotation_error])
            step = jacobian.T @ np.linalg.solve(jacobian @ jacobian.T + 1e-6 * np.eye(6), error)
            step *= min(1.0, 0.5 / max(np.abs(step).max(), 1e-9))
            q = np.clip(q + step, self.lower, self.upper)
        return None
