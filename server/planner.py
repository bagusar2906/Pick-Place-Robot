"""Motion planning for moving a book from one place to another, in a rack, on the table or on a pile.

The robot drives to a parking place and then only the arm moves. Places are given in the room; for the arm
they are turned into the frame of the parked robot. Where that is comes from the tags, see vision.py.

A plan is a list of stages. Each stage is a timed joint trajectory plus what the
gripper does once the stage has finished.
"""
import copy
import math
from dataclasses import dataclass, replace
from functools import lru_cache

import numpy as np

from .cell import CELL, GRIP, LENGTH, HEIGHT, MAIN_TABLE, PARKING, TABLE, RACKS, TABLES, TABLE_BOXES, THICKNESS, TRAY_BOX, Box, book_box, parking_for, pile_below, table_at, to_base
from .drive import drive, robot_at
from .floor import obstacle
from .kinematics import Robot, rotation, translation
from .vision import VIEWS, Camera

HOME = np.array(CELL["robot"]["home"], float)
BACK_OFF = 0.10         # the open fingers start and end this far in front of a book (m)
CUP_BACK_OFF = 0.05     # the same for the suction cup
LIFT = 0.008            # height above the shelf at which a book goes in and out
TABLE_LIFT = 0.06       # the same for the table
FRONT_GAP = 0.03        # gap between a carried book and the rack before it goes in
DROP = 0.001            # the gripper lets go this far above the shelf or the table
CLEARANCE = 0.01        # gap kept to things on the way. Moves are checked in steps, so a few mm may be lost in between
TIGHT = 0.003           # smallest allowed gap while reaching for a place
FLOOR = 0.02
ODD_GRASP = 0.2         # by which a book may be held differently from usual, as the norm of the difference of the frames
ARM_RADIUS = 0.055      # of the upper arm and the forearm, for collisions with the arm itself
FOOT = (0.10, CELL["robot"]["height"] + 0.25)  # radius and top of the space the foot and shoulder take up
CHASSIS = Box((0, 0, 0), 0, (-CELL["base"]["length"] / 2, -CELL["base"]["width"] / 2, 0),
              (CELL["base"]["length"] / 2, CELL["base"]["width"] / 2, CELL["base"]["top"]))
NEARBY = 1.8            # things further from the base than this cannot be hit
LOOK_FROM = (0.45, 0.42, 0.48)     # m from a rack at which the gripper's camera sees a whole shelf
LOOK_HEIGHTS = (0, 0.1, -0.1, 0.2, -0.2, 0.3, 0.4)  # m, of the camera above the tags on the spines
# From where the gripper's camera looks at a table, at what, and how far it is turned about that line (degrees,
# 0 has the far edge at the top). The open fingers
# hide the lower corners of its picture. These two were searched for so that the rest of both pictures shows the whole table.
TABLE_LOOKS = [((0.336, -0.161, 1.476), (0.569, -0.177, 0.75), 79), ((0.396, 0.218, 1.458), (0.658, 0.31, 0.75), -4)]
SAMPLE_PERIOD = 0.05    # time between trajectory points (s)


def spread(low, high, spacing=0.03):
    """Points (3 x n) spread over a box."""
    axes = [np.linspace(a, b, math.ceil((b - a) / spacing) + 1) for a, b in zip(low, high)]
    return np.stack(np.meshgrid(*axes)).reshape(3, -1)


@dataclass(frozen=True, eq=False)
class Hold:
    """A way to hold a book."""
    tool: np.ndarray  # the gripper's tool frame in the book's frame. x points out of the gripper
    back: np.ndarray  # from the hold to where the empty gripper comes from, in the tool frame
    actions: tuple    # what the gripper does to take the book and to let go
    thickness: float  # of the book

    @property
    def book(self):
        """Points of the book in the tool frame."""
        half = np.array([LENGTH, self.thickness, HEIGHT]) / 2
        to_tool = np.linalg.inv(self.tool)
        return to_tool[:3, :3] @ spread(-half, half) + to_tool[:3, 3:]


@lru_cache
def cup_holds(cover, thickness=THICKNESS):
    """Ways to hold a book by the middle of the cover that is up with the suction cup, which points along the tool's -z."""
    side = {"front": -1, "back": 1}[cover]
    holds = []
    for along in (1, -1):
        x, z = np.array([along, 0, 0]), np.array([0, side, 0])
        t = np.eye(4)
        t[:3, :3] = np.column_stack([x, np.cross(z, x), z])
        t[:3, 3] = z * thickness / 2 - t[:3, :3] @ [CUP["x"], 0, CUP["z"]]
        holds.append(Hold(t, np.array([0, 0, CUP_BACK_OFF]), ("suck", "release"), thickness))
    return holds


WRIST_CAMERA = Camera(VIEWS["wrist"])  # in the tool frame
CUP = CELL["suction"]
# What else is on the gripper: the camera and the suction cup.
ATTACHED = np.hstack([
    spread(np.subtract(VIEWS["wrist"]["position"], 0.02), np.add(VIEWS["wrist"]["position"], 0.02)),
    spread((CUP["x"] - CUP["radius"], -CUP["radius"], CUP["z"]), (CUP["x"] + CUP["radius"], CUP["radius"], -0.03), 0.015)])


@lru_cache
def finger_holds(thickness=THICKNESS):
    """Ways to hold a book by the spine with the fingers: with the gripper either way up."""
    return [Hold(translation((GRIP - LENGTH / 2, 0, 0)) @ rotation((1, 0, 0), roll), np.array([-BACK_OFF, 0, 0]), ("close", "open"), thickness)
            for roll in (0.0, math.pi)]


def hold_like(grasp, thickness=THICKNESS):
    """The way to hold a book that is closest to `grasp`, the book's frame in the tool frame (4 x 4)."""
    holds = [*finger_holds(thickness), *cup_holds("front", thickness), *cup_holds("back", thickness)]
    hold = min(holds, key=lambda hold: np.linalg.norm(np.linalg.inv(hold.tool) - grasp))
    if np.linalg.norm(np.linalg.inv(hold.tool) - grasp) > ODD_GRASP:
        raise PlanningError("The book is held in a way that the robot cannot put it down from.")
    return hold


class PlanningError(Exception):
    """No motion exists, or none was found. The message is shown to the user.

    `target` is "take" or "put" if the trouble is with reaching that place, and "floor" if something stands in the way.
    """

    def __init__(self, message, target=None):
        super().__init__(message)
        self.target = target


def bounds_of(boxes):
    """n x 6: the lowest and highest x, y and z of each box."""
    return np.array([box.bounds() for box in boxes]).reshape(-1, 6)


def parked(base, parking):
    """Whether a base is at a parking place, as well as a robot can park."""
    return math.dist(base[:2], parking[:2]) < 0.05 and abs(math.remainder(base[2] - parking[2], 2 * math.pi)) < 0.1


class Planner:
    """Plans for a robot whose base is at `base` (x, y, heading).

    `obstacles` are the places of the books that stay where they are.
    """

    clearance = CLEARANCE
    leaning = None  # box of a book that rests on the one to take. That one may touch it, the arm may not
    touched = None  # the book the empty gripper takes or has just let go: it may touch it but not run into it

    def __init__(self, robot=None, obstacles=(), base=PARKING[MAIN_TABLE]):
        self.robot = robot or Robot(CELL["robot"]["height"], CELL["gripper"]["open"])
        self.base, self.obstacles = base, obstacles
        near = lambda position: math.dist(position[:2], base[:2]) < NEARBY
        self.table = TABLE_BOXES[table_at(base)].seen_from(base)  # it never stands between two
        racks = [rack for rack in RACKS if near(rack.origin)]
        self.boards = [rack.boards.seen_from(base) for rack in racks]
        self.blocks = [rack.block.seen_from(base) for rack in racks]
        self.books = [book_box(place.seen_from(base)) for place in obstacles if place.tray or near(place.position)]

    def at(self, base):
        """The same robot and books with the base somewhere else."""
        return Planner(self.robot, self.obstacles, base)

    def with_books(self, boxes, touched=None):
        """A copy that also stays clear of `boxes`."""
        planner = copy.copy(self)
        planner.books, planner.touched = [*self.books, *boxes], touched
        return planner

    # --- validity -----------------------------------------------------------------

    @property
    def books(self):
        """Boxes of the books in the way. Set the whole list to change it."""
        return self._books

    @books.setter
    def books(self, boxes):
        self._books, self.bounds = tuple(boxes), bounds_of(boxes)

    def hits_book(self, parts, margin):
        """Whether any point of the parts (3 x n each) is inside a book. Only books whose surroundings a part gets to are looked at closely."""
        for points in parts:
            low, high = points.min(axis=1) - margin, points.max(axis=1) + margin
            near = ((self.bounds[:, :3] <= high) & (self.bounds[:, 3:] >= low)).all(axis=1)
            if any(self.books[i].hit_by(points, margin) for i in np.flatnonzero(near)):
                return True
        return False

    def is_free(self, q, carried=None, reaching=False):
        """Whether nothing collides. `reaching` allows going between the shelves, and smaller gaps.

        `carried` are points of the book in the gripper, in the tool frame.
        """
        if not self.robot.within_limits(q):
            return False
        frames = self.robot.link_frames(q)
        tcp = frames[-1] @ self.robot.tool
        parts = [frame[:3, :3] @ points + frame[:3, 3:] for frame, points in zip(frames, self.robot.surfaces)]
        parts[5] = np.hstack([parts[5], tcp[:3, :3] @ ATTACHED + tcp[:3, 3:]])
        hands = parts[5]
        if carried is not None:
            book = tcp[:3, :3] @ carried + tcp[:3, 3:]
            parts[5] = np.hstack([hands, book])

        # The robot itself. The wrist, gripper and book must stay off the rest, the forearm off the foot.
        hand = np.hstack(parts[3:])
        shoulder, elbow, wrist = frames[1], frames[2], frames[3][:3, 3]
        side = shoulder[:3, 1:2]  # the upper arm's tube runs beside the joints, the forearm's too
        if near_line(hand, shoulder[:3, 3:], elbow[:3, 3:] + side * 0.131, ARM_RADIUS + self.clearance):
            return False
        if near_line(parts[5], elbow[:3, 3:], (elbow[:3, 3:] + 3 * wrist[:, None]) / 4, ARM_RADIUS + self.clearance):
            return False
        outer = np.hstack([parts[2], hand])
        if np.any((outer[2] < FOOT[1]) & (np.hypot(outer[0], outer[1]) < FOOT[0])) or CHASSIS.hit_by(outer, self.clearance):
            return False

        # A carried book starts and ends on the surface, so close to it only the arm counts.
        margin = TIGHT if reaching else self.clearance
        if reaching and carried is not None:
            parts[5] = hands
            if any(box.hit_by(book, -0.0005) for box in (self.table, TRAY_BOX, *self.boards)) or self.hits_book([book], -0.0005):
                return False
        points = np.hstack(parts[1:])
        if carried is None and reaching and self.touched and self.touched.hit_by(points, -0.0005):
            return False
        if points[2].min() < FLOOR or self.table.hit_by(points, margin):
            return False
        if any(box.hit_by(points, margin) for box in (self.boards if reaching else self.blocks)):
            return False
        if self.leaning and self.leaning.hit_by(np.hstack([*parts[1:5], hands]), margin):
            return False
        return not TRAY_BOX.hit_by(points, margin) and not self.hits_book(parts[1:], margin)

    def edge_is_free(self, a, b, carried=None):
        """Checks the joint move from a to b, without a itself: coarsely first, as most collisions are large."""
        steps = max(1, math.ceil(np.abs(b - a).max() / 0.025))
        order = sorted(range(1, steps + 1), key=lambda k: (k % 8 != 0 and k != steps, k))
        return all(self.is_free(a + (b - a) * k / steps, carried) for k in order)

    # --- paths --------------------------------------------------------------------

    def joint_path(self, start, goal, carried=None, max_samples=400):
        """Collision-free path: a straight joint move if possible, else RRT-Connect."""
        if self.edge_is_free(start, goal, carried):
            return [start, goal]
        # Moves by way of a tucked-in arm are short to find and look natural.
        for via in ((start[0], *HOME[1:]), (goal[0], *HOME[1:])):
            tucked = [np.array(via, float), np.array((goal[0], *HOME[1:]), float)]
            path = [start, *tucked, goal]
            if self.is_free(tucked[0], carried) and all(
                    self.edge_is_free(a, b, carried) for a, b in zip(path, path[1:])):
                return self._shortcut(path, carried, np.random.default_rng(0))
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
                if not self.edge_is_free(nodes[i], new, carried):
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
                return self._shortcut(path, carried, rng)
        raise PlanningError("No collision-free path to the target was found.")

    def _shortcut(self, path, carried, rng):
        for _ in range(60):
            if len(path) < 3:
                break
            i, j = sorted(rng.choice(len(path), 2, replace=False))
            if j - i > 1 and self.edge_is_free(path[i], path[j], carried):
                path = path[: i + 1] + path[j:]
        return path

    def straight_path(self, start, poses, carried):
        """Move the gripper in straight lines through `poses`, or return None if it cannot."""
        path = [start]
        for a, b in zip(poses, poses[1:]):
            steps = max(2, math.ceil(np.linalg.norm(b[:3, 3] - a[:3, 3]) / 0.01))
            for k in range(1, steps + 1):
                target = b.copy()
                target[:3, 3] = a[:3, 3] + (b[:3, 3] - a[:3, 3]) * k / steps
                q = min(self.robot.solve_ik(target, path[-1]), key=lambda q: np.abs(q - path[-1]).max(), default=None)
                if q is None or np.abs(q - path[-1]).max() > 0.3 or not self.is_free(q, carried, reaching=True):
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

    def _ways(self, place, start, hold, taking):
        """Ways to take a book from `place` or put one there, as (path in, path out), closest to `start` first."""
        tool = place.pose() @ hold.tool
        up, back = np.array([0, 0, 1]), tool[:3, :3] @ hold.back
        pose = lambda offset: translation(offset) @ tool
        empty = [pose(back), pose(0 * up)]
        if place.rack:
            out = LENGTH + CELL["rack"]["inset"] + FRONT_GAP
            loaded = [pose(LIFT * up - out * tool[:3, 0]), pose(LIFT * up), pose(DROP * up)]
        else:
            loaded = [pose(TABLE_LIFT * up), pose(DROP * up)]
        if taking:
            into, away = empty, [empty[-1], *loaded[-2::-1]]
        else:
            into, away = loaded, [loaded[-1], pose(DROP * up + back)]
        before, after = (None, hold.book) if taking else (hold.book, None)
        solutions = self.robot.solve_ik(into[0], start)
        for q in sorted(solutions, key=lambda q: np.abs(q - start).max()):
            if not self.is_free(q, before, reaching=True):
                continue
            path = self.straight_path(q, into, before)
            leave = path and self.straight_path(path[-1], away, after)
            if leave:
                yield path, leave

    def _touches(self, q, book):
        """Whether the empty gripper is at `book`."""
        frame = self.robot.link_frames(q)[-1]
        points = np.hstack([self.robot.surfaces[5], self.robot.tool[:3, :3] @ ATTACHED + self.robot.tool[:3, 3:]])
        return book.hit_by(frame[:3, :3] @ points + frame[:3, 3:], TIGHT)

    def _start(self, joints):
        """A path from `joints` to where the arm can move freely: it may have been stopped between two shelves."""
        start = np.asarray(joints, float)
        if not self.robot.within_limits(start, 1e-3):
            raise PlanningError("The arm's starting joint angles are outside its limits.")
        start = np.clip(start, self.robot.lower, self.robot.upper)
        if self.is_free(start):
            return [start]
        # Back out the way the fingers or the cup went in. A book they still touch may be ignored for that.
        here = self.robot.tcp(start)
        backing = copy.copy(self)
        backing.books = [book for book in self.books if not self._touches(start, book)]
        ways = [here @ translation(offset) for offset in ((-0.05, 0, 0), (0, 0, 0.06), (-0.1, 0, 0), (-0.2, 0, 0), (-0.3, 0, 0))]
        # Between books on a table the only way out may be straight up.
        ways += [translation((0, 0, up)) @ here for up in (0.05, 0.1, 0.2)]
        for way in ways if backing.is_free(start, reaching=True) else ():
            path = backing.straight_path(start, [here, way], None)
            if path and self.is_free(path[-1]):
                return path
        raise PlanningError("The arm is too close to something. Move it clear by hand, or reset the scene.")

    def drive_to(self, joints, goal, things=(), robots=()):
        """Plans folding the arm, if it is not, and driving to the base pose `goal`, around the `things` that floor.py found
        and the other `robots`, given by where their bases stand."""
        away = self._start(joints)
        stages = []
        if np.abs(away[0] - HOME).max() > 0.01:
            stages.append(("fold", away[:-1] + self.joint_path(away[-1], HOME), None))
        around = [*(obstacle(thing) for thing in things), *(robot_at(base) for base in robots)]
        points = drive(self.base, goal, around)
        if points is None and around and drive(self.base, goal):
            if any(o.blocks(goal[:2], np.add(goal[:2], 1e-3)) for o in around):
                raise PlanningError("Something stands where the robot has to go.", "floor")
            raise PlanningError("Something is in the way, and there is no way around it.", "floor")
        if points is None:
            raise PlanningError("There is no way for the robot to drive there.")
        return self._timed([*stages, ("drive", points, None)])

    def _timed(self, stages):
        folded = HOME.tolist()
        return [{"name": name, "gripper": gripper, "points": (
            [point | {"q": folded} for point in path] if name == "drive" else self.time_path(path))}
            for name, path, gripper in stages]

    def go_home(self, joints):
        """Plans folding the arm."""
        away = self._start(joints)
        return self._timed([("home", away[:-1] + self.joint_path(away[-1], HOME), None)])

    def scan(self, joints, name):
        """Plans passing the gripper's camera along the shelves of the rack `name`, from the top down, and folding the arm.

        The robot has to be parked there. At the end of each stage "look" the camera sees a whole shelf.
        """
        rack = next(rack for rack in RACKS if rack.name == name)
        if not parked(self.base, rack.parking):
            raise PlanningError("The robot is not parked at that rack.")
        path = self._start(joints)
        stages = []
        for shelf in reversed(CELL["rack"]["shelves"]):
            poses = [pose for distance in LOOK_FROM for height in LOOK_HEIGHTS for pose in self._views(rack, shelf + HEIGHT / 2, distance, height)]
            # The least movement, but rather not at a slant.
            options = sorted(((abs(slant) * 2 + np.abs(q - path[-1]).max(), i, q) for i, (pose, slant) in enumerate(poses)
                              for q in self.robot.solve_ik(pose, path[-1])), key=lambda option: option[:2])
            for q in (q for _, _, q in options if self.is_free(q)):
                try:
                    path = path[:-1] + self.joint_path(path[-1], q)
                    break
                except PlanningError:
                    continue
            else:
                raise PlanningError("The arm cannot bring the camera in front of every shelf.")
            stages.append(("look", path, None))
            path = [q]
        return self._timed([*stages, ("home", self.joint_path(path[-1], HOME), None)])

    def look_over(self, joints, name):
        """Plans two looks with the gripper's camera that show all of the table `name`. The arm ends where it took the second.

        The robot has to be parked there. What is on the table may have changed, so on the way the arm stays above all that could be.
        """
        if not parked(self.base, TABLES[name]):
            raise PlanningError("The robot is not parked at that table.")
        (x0, x1), (y0, y1) = CELL["table"]["x"], CELL["table"]["y"]
        pile = CELL["piles"]["height"]
        careful = self.with_books([Box((*TABLES[name][:2], 0), TABLES[name][2], (x0, y0, 0), (x1, y1, CELL["table"]["top"] + max(HEIGHT, pile) + 0.02)).seen_from(self.base)])
        path = self._start(joints)
        stages = []
        # First the one that the arm is closer to.
        looks = TABLE_LOOKS if self.robot.tcp(path[-1])[1, 3] < 0 else TABLE_LOOKS[::-1]
        for eye, target, turn in looks:
            options = sorted(((np.abs(q - path[-1]).max(), k, q) for raised in (0, 0.03, -0.03)
                              for k, q in enumerate(self.robot.solve_ik(self._pose(np.add(eye, (0, 0, raised)), np.array(target), turn, (1, 0, 0)), path[-1]))),
                             key=lambda option: option[:2])
            for q in (q for _, _, q in options if careful.is_free(q)):
                try:
                    # Where it starts it may be among the books. Those are where it has put them or just seen them.
                    planner = careful if careful.is_free(path[-1]) else self
                    path = path[:-1] + planner.joint_path(path[-1], q)
                    break
                except PlanningError:
                    continue
            else:
                raise PlanningError("The arm cannot bring the camera above the table.")
            stages.append(("survey", path, None))
            path = [q]
        return self._timed(stages)

    def _views(self, rack, height, distance, above):
        """Tool poses from which the camera looks at the middle of a shelf's tags, as (pose, how far it is above them)."""
        target = rack.origin + (0, 0, height)
        eye = target - distance * rack.direction + (0, 0, above)
        eye, target = (to_base(self.base) @ (point - (*self.base[:2], 0)) for point in (eye, target))
        for turn in (0, 180):  # the gripper either way up
            yield self._pose(eye, target, turn), above

    def _pose(self, eye, target, turn, up=(0, 0, 1)):
        """The tool pose at which the camera is at `eye` and looks at `target`, both in the robot's frame,
        with `up` at the top of the picture but for a turn of the camera about that line by `turn` degrees."""
        forward = (target - eye) / np.linalg.norm(target - eye)
        level = np.cross(forward, up)
        level /= np.linalg.norm(level)
        right = level * math.cos(math.radians(turn)) + np.cross(forward, level) * math.sin(math.radians(turn))
        pose = np.eye(4)
        pose[:3, :3] = np.column_stack([right, np.cross(forward, right), forward]) @ WRIST_CAMERA.axes
        pose[:3, 3] = eye - pose[:3, :3] @ WRIST_CAMERA.position
        return pose

    def move_book(self, joints, take, put, leaning=None):
        """Plans every stage of moving a book from Place `take`, where the robot is parked, to Place `put`.

        The fingers move standing books. If the book lies flat at either end, the suction cup holds it by
        the cover that is up there. Returns (stages, put, hold): a `put.flat` of "any" becomes "front" or "back".

        If `put` is at another parking place the stages end with the book in the folded arm, and `hold` is what
        place_book needs to go on from there. Where exactly the robot will stand is only known after the drive,
        so here it is only made sure that the book could be put there from the middle of the parking place.
        `leaning` is the Place of a book that lies crooked, with an edge on the one to take. It slides off as that one is lifted,
        and then lies on the table.
        The tray is always at hand, so to or from there the robot has to be parked at the other place.
        """
        put = replace(put, thickness=take.thickness)
        if not take.flat and not put.flat:
            options = [(finger_holds(take.thickness), put)]
        else:
            if take.rack or put.rack or take.tray or put.tray:
                raise PlanningError("A book has to stand before it can go into a rack or onto the tray.", "take")
            if take.flat and put.flat:
                raise PlanningError("The robot only turns books between lying and standing.", "put")
            covers = [take.flat or put.flat] if (take.flat or put.flat) != "any" else ["front", "back"]
            options = [(cup_holds(cover, take.thickness), replace(put, flat=put.flat and cover)) for cover in covers]
        if not parked(self.base, PARKING[parking_for(put if take.tray else take)]):
            what, target = ("is to go", "put") if take.tray else ("is", "take")
            raise PlanningError(f"The robot is not parked where the book {what}.", target)

        stays = take.tray or put.tray or parking_for(take) == parking_for(put)
        there = self if stays else self.at(PARKING[parking_for(put)])
        away = self._start(joints)
        start = away[-1]
        take = take.seen_from(self.base)
        taken = book_box(take)
        taking = self.with_books(pile_below(take), taken)
        approaching = self.with_books([*pile_below(take), taken])
        if leaning:
            if not take.flat or not leaning.flat or leaning.rack or leaning.tray:
                raise PlanningError("Only on a book that lies on a table another one can lean.", "take")
            leaning = leaning.seen_from(self.base)
            taking.leaning = book_box(leaning)
            approaching = approaching.with_books([taking.leaning])
            self = self.with_books([book_box(replace(leaning, position=(*leaning.position[:2], TABLE["top"] + leaning.thickness / 2)))])
            there = self if stays else there
        # The book must end up the right way up, so it is held the same way at both ends.
        grips = [(hold, target, into, out) for holds, target in options for hold in holds
                 for into, out in taking._ways(take, start, hold, True)]
        if not grips:
            raise taking._trouble(take, start, options[0][0], True)
        below = pile_below(take) if stays else []
        # Whether the book can be put there is quick to tell. To find the way to it is not, so that comes later.
        fitting = [hold for holds, target in options for hold in holds if there._fits(hold, target, below)]
        if not fitting:
            raise there.with_books(below)._trouble(options[0][1].seen_from(there.base), HOME, options[0][0], False)
        grips = [grip for grip in grips if any(grip[0] is hold for hold in fitting)]
        grips.sort(key=lambda grip: np.abs(grip[2][0] - start).max())
        for hold, target, into, out in grips:
            try:
                approach = away[:-1] + approaching.joint_path(start, into[0])
                folding = None if stays else taking.joint_path(out[-1], HOME, hold.book)
                placing = there._place(out[-1] if stays else HOME, hold, target, below)
            except PlanningError:
                continue
            if placing is None:
                continue
            stages = [("approach", approach, None), ("reach", into, hold.actions[0]), ("lift", out, None)]
            stages += placing if stays else [("fold", folding, None)]
            return self._timed(stages), target, None if stays else options[0][0].index(hold)
        raise PlanningError("The arm can reach both places, but found no collision-free way between them.", "put")

    def place_book(self, joints, hold, put):
        """Plans putting down the book in the folded arm, from where the robot now is. `hold` is from move_book."""
        holds = finger_holds(put.thickness)
        placing = self._place(np.asarray(joints, float), holds[hold], put)
        if placing is None:
            raise self._trouble(put.seen_from(self.base), HOME, holds, False)
        return self._timed(placing)

    def put_away(self, joints, grasp, put=None, thickness=THICKNESS):
        """Plans putting down a book that is held like `grasp`, see hold_like, wherever the arm is with it, or without `put` only folding the arm.

        Returns (stages, put): a `put.flat` of "any" becomes the cover that is up then.
        """
        hold = hold_like(grasp, thickness)
        away = self._start_with(joints, hold)
        lift = [("lift", away, None)] if len(away) > 1 else []
        if put is None:
            return self._timed([*lift, ("fold", self.joint_path(away[-1], HOME, hold.book), None)]), None
        if hold.actions[0] == "suck" and (put.rack or put.tray):
            raise PlanningError("A book has to stand before it can go into a rack or onto the tray.", "put")
        if hold.actions[0] != "suck" and put.flat:
            raise PlanningError("The fingers can only put a book down standing.", "put")
        if put.flat:
            # The cup sucks at the cover that is up, and points along the tool's -z.
            put = replace(put, flat="back" if hold.tool[1, 2] > 0 else "front")
        put = replace(put, thickness=thickness)
        placing = self._place(away[-1], hold, put)
        if placing is None:
            raise self._trouble(put.seen_from(self.base), HOME, [hold], False)
        return self._timed([*lift, *placing]), put

    def _start_with(self, joints, hold):
        """Like _start, with a book in the gripper: a path up, and out of the shelf, if it is close to something."""
        start = np.clip(np.asarray(joints, float), self.robot.lower, self.robot.upper)
        if self.is_free(start, hold.book):
            return [start]
        here = self.robot.tcp(start)
        for up in (LIFT, 0.03, TABLE_LIFT, 0.1):
            raised = translation((0, 0, up)) @ here
            for poses in ([here, raised], *([here, raised, raised @ translation((-out, 0, 0))] for out in (0.1, 0.2, 0.25))):
                path = self.straight_path(start, poses, hold.book)
                if path and self.is_free(path[-1], hold.book):
                    return path
        return [start]

    def _fits(self, hold, put, below=()):
        """Whether the arm can put a book it has like this to `put`, wherever it comes from."""
        target = put.seen_from(self.base)
        placing = self.with_books([*below, *pile_below(target)], book_box(target))
        return any(True for _ in placing._ways(target, HOME, hold, False))

    def _place(self, start, hold, put, below=()):
        """Stages from holding a book at `start` to the arm being home again, or None if `put` is out of reach."""
        target = put.seen_from(self.base)
        below = [*below, *pile_below(target)]
        placing = self.with_books(below, book_box(target))
        finished = self.with_books([*below, book_box(target)])  # once the book is there
        trouble = None
        for lower, back in placing._ways(target, start, hold, False):
            try:
                carry = placing.joint_path(start, lower[0], hold.book)
                home = finished.joint_path(back[-1], HOME)
            except PlanningError as e:
                trouble = e
                continue
            name = "insert" if put.rack else "lay" if put.flat else "stand" if hold.actions[0] == "suck" else "lower"
            return [("carry", carry, None), (name, lower, hold.actions[1]), ("retreat", back, None), ("home", home, None)]
        if trouble:
            raise trouble
        return None

    def _trouble(self, place, start, holds, taking):
        """Why there is no way to `place`, as an exception."""
        target, what = ("take", "book") if taking else ("put", "place for the book")
        alone = copy.copy(self)
        alone.books, alone.touched, alone.leaning = [], book_box(place), None
        if (self.books or self.leaning) and any(True for hold in holds for _ in alone._ways(place, start, hold, taking)):
            return PlanningError(f"Another book is too close to the {what} for the gripper to fit.", target)
        side = ", or not from the spine side" if holds[0].actions[0] == "close" else ""
        return PlanningError(f"The arm cannot reach the {what}{side}.", target)


def near_line(points, a, b, radius):
    """Whether any point is within `radius` of the line from a to b (3 x 1 each)."""
    along = b - a
    f = np.clip(((points - a) * along).sum(axis=0) / (along ** 2).sum(), 0, 1)
    return bool((((points - a - along * f) ** 2).sum(axis=0) < radius ** 2).any())
