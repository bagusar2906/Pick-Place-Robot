"""Motion planning for moving a book from one place to another, in a rack or on the table.

A plan is a list of stages. Each stage is a timed joint trajectory plus what the
gripper does once the stage has finished.
"""
import math

import numpy as np

from .cell import CELL, GRIP, HEIGHT, LENGTH, RACKS, TABLE_BOX, THICKNESS, book_box
from .kinematics import Robot, level_pose, translation
from .vision import VIEWS

HOME = np.array(CELL["robot"]["home"], float)
BACK_OFF = 0.10         # the empty gripper starts and ends this far in front of a book (m)
LIFT = 0.008            # height above the shelf at which a book goes in and out
TABLE_LIFT = 0.06       # the same for the table
FRONT_GAP = 0.03        # gap between a carried book and the rack before it goes in
DROP = 0.001            # the gripper lets go this far above the shelf or the table
CLEARANCE = 0.01        # gap kept to things on the way. Moves are checked in steps, so a few mm may be lost in between
TIGHT = 0.003           # smallest allowed gap while reaching for a place
FLOOR = 0.02
ARM_RADIUS = 0.055      # of the upper arm and the forearm, for collisions with the arm itself
FOOT = (0.10, CELL["robot"]["height"] + 0.25)  # radius and top of the space the foot and shoulder take up
SAMPLE_PERIOD = 0.05    # time between trajectory points (s)


def spread(low, high, spacing=0.03):
    """Points (3 x n) spread over a box."""
    axes = [np.linspace(a, b, math.ceil((b - a) / spacing) + 1) for a, b in zip(low, high)]
    return np.stack(np.meshgrid(*axes)).reshape(3, -1)


# In the tool frame: x points out of the gripper, z is up when it is level.
BOOK = spread((-GRIP, -THICKNESS / 2, -HEIGHT / 2), (LENGTH - GRIP, THICKNESS / 2, HEIGHT / 2))
CAMERA = spread(np.subtract(VIEWS["wrist"]["position"], 0.02), np.add(VIEWS["wrist"]["position"], 0.02))


class PlanningError(Exception):
    """No motion exists, or none was found. The message is shown to the user.

    `target` is "take" or "put" if the trouble is with reaching that place.
    """

    def __init__(self, message, target=None):
        super().__init__(message)
        self.target = target


class Planner:
    """`obstacles` are the places of the books that stay where they are."""

    clearance = CLEARANCE

    def __init__(self, robot=None, obstacles=()):
        self.robot = robot or Robot(CELL["robot"]["height"], CELL["gripper"]["open"])
        self.books = [book_box(place) for place in obstacles]

    # --- validity -----------------------------------------------------------------

    def is_free(self, q, carrying=False, reaching=False):
        """Whether nothing collides. `reaching` allows going between the shelves, and smaller gaps."""
        if not self.robot.within_limits(q):
            return False
        frames = self.robot.link_frames(q)
        tcp = frames[-1] @ self.robot.tool
        parts = [frame[:3, :3] @ points + frame[:3, 3:] for frame, points in zip(frames, self.robot.surfaces)]
        tool = np.hstack([CAMERA, BOOK]) if carrying else CAMERA
        parts[5] = np.hstack([parts[5], tcp[:3, :3] @ tool + tcp[:3, 3:]])

        # The arm itself. The wrist, gripper and book must stay off the rest, the forearm off the foot.
        hand = np.hstack(parts[3:])
        shoulder, elbow, wrist = frames[1], frames[2], frames[3][:3, 3]
        side = shoulder[:3, 1:2]  # the upper arm's tube runs beside the joints, the forearm's too
        if near_line(hand, shoulder[:3, 3:], elbow[:3, 3:] + side * 0.131, ARM_RADIUS + self.clearance):
            return False
        if near_line(parts[5], elbow[:3, 3:], (elbow[:3, 3:] + 3 * wrist[:, None]) / 4, ARM_RADIUS + self.clearance):
            return False
        outer = np.hstack([parts[2], hand])
        if np.any((outer[2] < FOOT[1]) & (np.hypot(outer[0], outer[1]) < FOOT[0])):
            return False

        # A carried book starts and ends on the surface, so close to it only the arm counts.
        points = np.hstack(parts[1:])
        margin = TIGHT if reaching else self.clearance
        if reaching and carrying:
            points = np.hstack([*parts[1:5], parts[5][:, :-BOOK.shape[1]]])
            if any(box.hit_by(parts[5], -0.0005) for box in (TABLE_BOX, *(rack.steel for rack in RACKS))):
                return False
        if points[2].min() < FLOOR or TABLE_BOX.hit_by(points, margin):
            return False
        if any((rack.steel if reaching else rack.block).hit_by(points, margin) for rack in RACKS):
            return False
        return not any(book.hit_by(np.hstack(parts[2:]), margin) for book in self.books)

    def edge_is_free(self, a, b, carrying=False):
        """Checks the joint move from a to b, without a itself: coarsely first, as most collisions are large."""
        steps = max(1, math.ceil(np.abs(b - a).max() / 0.035))
        order = sorted(range(1, steps + 1), key=lambda k: (k % 8 != 0 and k != steps, k))
        return all(self.is_free(a + (b - a) * k / steps, carrying) for k in order)

    # --- paths --------------------------------------------------------------------

    def joint_path(self, start, goal, carrying=False, max_samples=400):
        """Collision-free path: a straight joint move if possible, else RRT-Connect."""
        if self.edge_is_free(start, goal, carrying):
            return [start, goal]
        # Moves by way of a tucked-in arm are short to find and look natural.
        for via in ((start[0], *HOME[1:]), (goal[0], *HOME[1:])):
            tucked = [np.array(via, float), np.array((goal[0], *HOME[1:]), float)]
            path = [start, *tucked, goal]
            if self.is_free(tucked[0], carrying) and all(
                    self.edge_is_free(a, b, carrying) for a, b in zip(path, path[1:])):
                return self._shortcut(path, carrying, np.random.default_rng(0))
        rng = np.random.default_rng(0)
        low, high = np.minimum(start, goal) - 1.5, np.maximum(start, goal) + 1.5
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
            extend(a, rng.uniform(low, high), greedy=False)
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

    def straight_path(self, start, poses, carrying):
        """Move the gripper in straight lines through `poses`, or return None if it cannot."""
        path = [start]
        for a, b in zip(poses, poses[1:]):
            steps = max(2, math.ceil(np.linalg.norm(b[:3, 3] - a[:3, 3]) / 0.01))
            for k in range(1, steps + 1):
                target = b.copy()
                target[:3, 3] = a[:3, 3] + (b[:3, 3] - a[:3, 3]) * k / steps
                q = min(self.robot.solve_ik(target, path[-1]), key=lambda q: np.abs(q - path[-1]).max(), default=None)
                if q is None or np.abs(q - path[-1]).max() > 0.3 or not self.is_free(q, carrying, reaching=True):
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

        samples = np.append(np.arange(0, times[-1] - 1e-3, SAMPLE_PERIOD), times[-1])
        columns = [np.interp(samples, times, knots[:, j]) for j in range(6)]
        return [{"t": round(float(t), 4), "q": [round(float(v), 6) for v in q]}
                for t, q in zip(samples, np.transpose(columns))]

    # --- moving a book ------------------------------------------------------------

    def _ways(self, place, start, roll, taking):
        """Ways to take a book from `place` or put one there, as (path in, path out), closest to `start` first."""
        inward = np.array([math.cos(place.yaw), math.sin(place.yaw), 0])
        grip = np.asarray(place.position) - (LENGTH / 2 - GRIP) * inward
        up = np.array([0, 0, 1])
        pose = lambda position: level_pose(position, place.yaw, roll)
        empty = [pose(grip - BACK_OFF * inward), pose(grip)]
        if place.rack:
            out = LENGTH + CELL["rack"]["inset"] + FRONT_GAP
            loaded = [pose(grip - out * inward + LIFT * up), pose(grip + LIFT * up), pose(grip + DROP * up)]
        else:
            loaded = [pose(grip + TABLE_LIFT * up), pose(grip + DROP * up)]
        if taking:
            into, away = empty, [empty[-1], *loaded[-2::-1]]
        else:
            into, away = loaded, [loaded[-1], pose(grip + DROP * up - BACK_OFF * inward)]
        solutions = self.robot.solve_ik(into[0], start)
        for q in sorted(solutions, key=lambda q: np.abs(q - start).max()):
            if not self.is_free(q, not taking, reaching=True):
                continue
            path = self.straight_path(q, into, not taking)
            back = path and self.straight_path(path[-1], away, taking)
            if back:
                yield path, back

    def _start(self, joints):
        """A path from `joints` to where the arm can move freely: it may have been stopped between two shelves."""
        start = np.asarray(joints, float)
        if not self.robot.within_limits(start, 1e-3):
            raise PlanningError("The arm's starting joint angles are outside its limits.")
        start = np.clip(start, self.robot.lower, self.robot.upper)
        if self.is_free(start):
            return [start]
        here = self.robot.tcp(start)
        for distance in (0.05, 0.1, 0.2, 0.3) if self.is_free(start, reaching=True) else ():
            path = self.straight_path(start, [here, here @ translation((-distance, 0, 0))], False)
            if path and self.is_free(path[-1]):
                return path
        raise PlanningError("The arm is too close to something. Move it clear by hand, or reset the scene.")

    def go_home(self, joints):
        """Plans the way back to the home position."""
        away = self._start(joints)
        return [{"name": "home", "points": self.time_path(away[:-1] + self.joint_path(away[-1], HOME)), "gripper": None}]

    def move_book(self, joints, take, put, return_home=True):
        """Plans every stage of moving a book from Place `take` to Place `put`."""
        away = self._start(joints)
        start = away[-1]

        # The book must not end up upside down, so the gripper is the same way up at both ends.
        grips = [(roll, into, out) for roll in (0.0, math.pi) for into, out in self._ways(take, start, roll, True)]
        if not grips:
            raise self._trouble(take, start, True)
        grips.sort(key=lambda grip: np.abs(grip[1][0] - start).max())
        standing = Planner(self.robot)
        standing.books = [*self.books, book_box(put)]  # once the book is there
        blocked = "take"
        for roll, into, out in grips:
            try:
                approach = away[:-1] + self.joint_path(start, into[0])
            except PlanningError:
                continue
            for lower, back in self._ways(put, out[-1], roll, False):
                blocked = "way"
                try:
                    carry = self.joint_path(out[-1], lower[0], True)
                    home = standing.joint_path(back[-1], HOME) if return_home else None
                except PlanningError:
                    continue
                stages = [("approach", approach, None), ("reach", into, "close"), ("lift", out, None),
                          ("carry", carry, None), ("insert" if put.rack else "lower", lower, "open"), ("retreat", back, None)]
                if return_home:
                    stages.append(("home", home, None))
                return [{"name": name, "points": self.time_path(path), "gripper": gripper}
                        for name, path, gripper in stages]
            if blocked == "take":
                blocked = "put"
        if blocked == "put":
            raise self._trouble(put, start, False)
        raise PlanningError("The arm can reach both places, but found no collision-free way between them.", "put")

    def _trouble(self, place, start, taking):
        """Why there is no way to `place`, as an exception."""
        target, what = ("take", "book") if taking else ("put", "place for the book")
        alone = Planner(self.robot)
        if self.books and any(True for roll in (0.0, math.pi) for _ in alone._ways(place, start, roll, taking)):
            return PlanningError(f"Another book is too close to the {what} for the gripper to fit.", target)
        return PlanningError(f"The arm cannot reach the {what}, or not from the spine side.", target)


def near_line(points, a, b, radius):
    """Whether any point is within `radius` of the line from a to b (3 x 1 each)."""
    along = b - a
    f = np.clip(((points - a) * along).sum(axis=0) / (along ** 2).sum(), 0, 1)
    return bool((((points - a - along * f) ** 2).sum(axis=0) < radius ** 2).any())
