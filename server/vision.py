"""Finds the ArUco tags on the books in the camera images.

Every book has the same tag on its top edge and its spine, and others on its covers, so that from above
one can be seen whether the book stands or lies. The camera on the gripper reads the spine, to tell which
book is in front of the gripper, and it looks down on a table to find the books there. Where it is follows
from the arm's joints, and the height of a standing book is known, so each tag corner is found by following its
pixel's ray down to that height. The size of a cover's tag tells how high it is, and so what the book lies on.
This needs no depth and has no mirror ambiguity.

A spine whose tag cannot be read is known by its look, see spines.py.

The camera on the base looks for the two tags on each rack and table. From where they appear in the
picture follows where the robot is. That is relative to the rack it sees: if the rack is not quite where the
map has it, the result is the place on the map from which things would look the same.
"""
import copy
import json
import math
from pathlib import Path

import cv2
import numpy as np

from .cell import CELL, HEIGHT, LANDMARKS, LENGTH, RACK, SLOTS, TABLE, TABLES, from_table, tag_size, thickness_of, to_base
from .spines import LIKELY, SURE, corners_in

SETTINGS = json.loads((Path(__file__).parent.parent / "static" / "assets" / "camera.json").read_text())
# The covers' tags are 60 mm wide. The camera sees them 0.2 mm smaller, which would make a pile seem 4 mm lower.
VIEWS, COVER_TAG_SIZE = SETTINGS["views"], SETTINGS["cover_tag_size"]
DICTIONARY = cv2.aruco.getPredefinedDictionary(cv2.aruco.DICT_4X4_1000)
MOST_BOOKS = CELL["book"]["most"]
COVERS = {1: "front", 2: "back"}  # by tag // MOST_BOOKS, see tools/make_tags.py
SIZE_TOLERANCE = 0.08  # a tag that looks this much too big or small is not on a book standing on the table
FIRST_LANDMARK = CELL["landmarks"]["first_tag"]
MAX_PIXEL_ERROR = 2.0
# From a picture's grey values to light. In the picture itself white looks wider than it is where it blurs into black.
_V = np.arange(256) / 255
TO_LIGHT = np.round(255 * np.where(_V <= 0.04045, _V / 12.92, ((_V + 0.055) / 1.055) ** 2.4)).astype(np.uint8)
SHADOW_SHIFT = 0.8       # pixels between a corner in the picture and by light, from which a shadow is to blame
REFINING = cv2.TERM_CRITERIA_COUNT + cv2.TERM_CRITERIA_EPS, 30, 0.01
HEIGHT_TOLERANCE = 0.01  # m, for the height of a cover. The thinnest book is 0.03
MOST_EDGE_SKEW = 1.2     # the same for the small tag on a top edge. The one on the spine looks more skewed than that
MOST_SKEW = 1.05         # longest to shortest side of a cover's tag. More means that the book is tilted


READING_DISTANCE = 0.8   # m, up to which the camera on the gripper can read every spine
TAG_ROOM = 0.025         # m around the middle of a spine that have to be in the picture to read its tag
HALF_PITCH = min(np.diff(RACK["columns"])) / 2
SPINE_DIRECTIONS = np.array([(math.cos(slot.yaw), math.sin(slot.yaw), 0) for slot in SLOTS])
SPINES = np.array([slot.position for slot in SLOTS]) - SPINE_DIRECTIONS * LENGTH / 2


class Camera:
    def __init__(self, data):
        self.size = data["width"], data["height"]
        self.position = np.array(data["position"], float)
        forward = np.array(data["target"], float) - self.position
        forward /= np.linalg.norm(forward)
        right = np.cross(forward, data["up"])
        right /= np.linalg.norm(right)
        self.axes = np.array([right, np.cross(forward, right), forward])  # image right, image down, forward
        self.focal = self.size[1] / 2 / math.tan(math.radians(data["vertical_fov_degrees"]) / 2)
        self.centre = np.array([self.size[0] - 1, self.size[1] - 1]) / 2  # OpenCV counts from pixel centres

    def carried(self, pose):
        """The same camera on something at `pose` (4 x 4)."""
        camera = copy.copy(self)
        camera.position, camera.axes = pose[:3, :3] @ self.position + pose[:3, 3], self.axes @ pose[:3, :3].T
        return camera

    def to_plane(self, pixels, height):
        """Where the rays through `pixels` (n x 2) meet the horizontal plane at `height`."""
        offsets = (np.asarray(pixels, float) - self.centre) / self.focal
        rays = np.column_stack([offsets, np.ones(len(offsets))]) @ self.axes
        return self.position + rays * ((height - self.position[2]) / rays[:, 2])[:, None]

    def to_pixels(self, points):
        local = (np.asarray(points, float) - self.position) @ self.axes.T
        return local[:, :2] / local[:, 2:] * self.focal + self.centre


class Vision:
    def __init__(self, spines=None):
        """`spines` is a SpineReader, or None to go by the tags alone."""
        self.spines = spines
        self.cameras = {view: Camera(data) for view, data in VIEWS.items()}
        self.detectors = {}
        for view in self.cameras:
            parameters = cv2.aruco.DetectorParameters()
            parameters.cornerRefinementMethod = cv2.aruco.CORNER_REFINE_SUBPIX
            parameters.cornerRefinementWinSize = 3  # a module is only about 7 pixels wide
            if view == "base":
                parameters.adaptiveThreshConstant = 2  # with the usual 7 it misses a tag of a rack now and then
            self.detectors[view] = cv2.aruco.ArucoDetector(DICTIONARY, parameters)

    def detect(self, encoded, view="wrist"):
        """Which books are in an encoded (JPEG or PNG) image from camera `view`. Raises ValueError for bad input."""
        found = {}
        for tag, pixels in self._tags(encoded, view):
            number = tag % MOST_BOOKS
            if tag < FIRST_LANDMARK and number not in found:
                found[number] = {"id": number, "name": f"BOOK-{number:03d}", "corners": np.round(pixels, 2).tolist()}
        return [found[number] for number in sorted(found)]

    def read_table(self, encoded, tool, table):
        """Books on the table `table`, from a picture of the camera on the gripper, whose frame in the room is `tool` (4 x 4).

        "size" tells how large a tag is in the picture, in pixels. Of two pictures the one where it is larger tells better where a book is.
        """
        if table not in TABLES:
            raise ValueError(f"at must be one of {', '.join(TABLES)}")
        x, y, yaw = TABLES[table]
        frame = np.eye(4)
        frame[:3, :3], frame[:3, 3] = to_base((x, y, yaw)).T, (x, y, 0)
        camera = self.cameras["wrist"].carried(np.linalg.inv(frame) @ tool)
        found = {}
        for tag, pixels in self._tags(encoded, "wrist", shaded=True):
            side, number = divmod(tag, MOST_BOOKS)
            if tag >= FIRST_LANDMARK or not number:
                continue
            book = {"id": number, "name": f"BOOK-{number:03d}", "corners": np.round(pixels, 2).tolist(),
                    "size": round(float(np.linalg.norm(pixels - np.roll(pixels, -1, axis=0), axis=1).mean()), 1)}
            book |= self._locate(camera, pixels, COVERS.get(side), thickness_of(number), table)
            # It may see the spine of a standing book as well as its top edge, and the top edge of one that lies as well as its cover.
            other = found.get(number)
            if not other or not other["on_table"] and (book["on_table"] or book["flat"] and not other["flat"]):
                found[number] = book
        return [found[number] for number in sorted(found)]

    def read_shelves(self, encoded, tool, expected=None):
        """Which book stands where, from a picture of the camera on the gripper, whose frame in the room is `tool` (4 x 4).

        Returns (detections, slots in view, unclear slots). A detection of a spine in a rack has the number of its slot. One without a tag to read that was known
        by its look has "look": how sure that is, from 0 to 1. Where it cannot tell, the slot is unclear and not in view.
        With `expected`, (number, position, yaw) of a standing book anywhere, it also tells by its look whether that one is there.
        """
        camera = self.cameras["wrist"]
        local = (SPINES - tool[:3, 3]) @ tool[:3, :3]  # in the tool frame
        depth = (local - camera.position) @ camera.axes[2]
        facing = SPINE_DIRECTIONS @ (tool[:3, :3] @ camera.axes[2]) > 0.5
        near = np.flatnonzero((depth > 0.1) & (depth < READING_DISTANCE) & facing)
        pixels = camera.to_pixels(local[near])
        scale = camera.focal / depth[near]  # pixels per metre
        room = (pixels - (TAG_ROOM * scale)[:, None] > 0) & (pixels + (TAG_ROOM * scale)[:, None] < camera.size)
        detections = []
        for tag, corners in self._tags(encoded, "wrist"):
            if tag >= MOST_BOOKS:
                continue  # not on a spine
            found = {"id": tag, "name": f"BOOK-{tag:03d}", "corners": np.round(corners, 2).tolist()}
            if len(near):
                off = np.linalg.norm(pixels - corners.mean(axis=0), axis=1) / scale
                size = np.linalg.norm(corners - np.roll(corners, -1, axis=0), axis=1).mean() / scale[off.argmin()]
                # Over the top shelf it also sees books in the row behind, which look too small.
                if off.min() < HALF_PITCH and size > tag_size(thickness_of(tag)) / 2:
                    found["slot"] = int(near[off.argmin()])
            detections.append(found)
        slots = near[room.all(axis=1)].tolist()
        known = self._read_spines(encoded, tool, detections, slots, expected) if self.spines else slots
        return detections, known, [slot for slot in slots if slot not in known]

    def _read_spines(self, encoded, tool, detections, slots, expected):
        """Adds the books that can only be told by their look. Returns the slots of which it is known what is in them."""
        camera, image = self.cameras["wrist"], cv2.imdecode(np.frombuffer(encoded, np.uint8), cv2.IMREAD_COLOR)
        full, tagged = {found["slot"] for found in detections if "slot" in found}, {found["id"] for found in detections}
        wanted = [(slot, corners_in(camera, tool, SLOTS[slot].position, SLOTS[slot].yaw)) for slot in slots if slot not in full]
        if expected and expected[0] not in tagged:
            wanted.append((None, corners_in(camera, tool, *expected[1:])))
        outlines = [pixels for _, pixels in wanted if pixels is not None]
        answers = iter(self.spines.read(image, outlines))
        guesses = [(slot, pixels, *next(answers)) for slot, pixels in wanted if pixels is not None]
        known, named = set(full), set(tagged)
        for slot, pixels, number, chance in sorted(guesses, key=lambda guess: -guess[3]):
            confirmed = slot is None and number == expected[0] and chance >= LIKELY
            if number and number not in named and (confirmed or slot is not None and chance >= SURE):
                found = {"id": number, "name": f"BOOK-{number:03d}", "corners": np.round(pixels, 2).tolist(), "look": round(chance, 3)}
                detections.append(found if slot is None else found | {"slot": slot})
                named.add(number)
                known.add(slot)
            elif not number and chance >= SURE:
                known.add(slot)
        return [slot for slot in slots if slot in known]

    def find_base(self, encoded, at=None):
        """Where the robot is, from a picture of the camera on its base.

        Returns (detections, location). The location is None without a landmark in sight, else the base pose on
        the map, by which landmark it was measured ("at"), from how many tags, and the error in pixels.
        That is the landmark `at` if it is in sight, else the one that can be seen best.
        """
        seen = {tag: pixels for tag, pixels in self._tags(encoded, "base") if tag >= FIRST_LANDMARK}
        size = lambda pixels: np.linalg.norm(pixels - np.roll(pixels, -1, axis=0), axis=1).mean()
        detections, options = [], []
        for name, tags in LANDMARKS.items():
            mine = [tag for tag in tags if tag in seen]
            detections += [{"id": tag, "name": name, "corners": np.round(seen[tag], 2).tolist()} for tag in mine]
            if mine:
                options.append((name == at, len(mine), max(size(seen[tag]) for tag in mine), name, mine))
        # Landmarks are never mixed, as they may be off the map in different ways.
        for _, count, _, name, mine in sorted(options, reverse=True):
            base, error = self._solve_base(
                np.vstack([LANDMARKS[name][tag] for tag in mine]), np.vstack([seen[tag] for tag in mine]))
            if error < MAX_PIXEL_ERROR:
                return detections, {"at": name, "base": [round(float(v), 5) for v in base], "tags": count, "error": round(error, 3)}
        return detections, None

    def _solve_base(self, corners, pixels):
        """The base pose (x, y, heading) that best explains where the tags' corners appear, and the error in pixels."""
        camera = self.cameras["base"]

        def project(pose):
            return camera.to_pixels((corners - (*pose[:2], 0)) @ to_base(pose).T)

        # Start from several directions, as a single small tag looks much the same from two of them.
        width = np.linalg.norm(pixels[0] - pixels[3])
        distance = camera.focal * CELL["landmarks"]["tag"] / width
        bearing = math.atan2(camera.centre[0] - pixels[:, 0].mean(), camera.focal)
        centre, along = corners.mean(axis=0), corners[0] - corners[1]  # to the left
        facing = math.atan2(along[1], along[0]) - math.pi / 2
        best = None, math.inf
        for swing in np.radians((-50, -20, 20, 50)):
            direction = facing + swing
            pose = np.array([centre[0] - distance * math.cos(direction), centre[1] - distance * math.sin(direction), direction - bearing])
            for _ in range(20):
                error = (project(pose) - pixels).ravel()
                slopes = np.column_stack([((project(pose + step) - project(pose - step)) / 2e-5).ravel() for step in np.eye(3) * 1e-5])
                change = np.linalg.lstsq(slopes, error, rcond=None)[0]
                change *= min(1, 0.3 / max(np.abs(change).max(), 1e-12))
                pose = pose - change
                if np.abs(change).max() < 1e-7:
                    break
            local = (corners - (*pose[:2], 0)) @ to_base(pose).T
            error = float(np.sqrt(np.mean((project(pose) - pixels) ** 2)))
            if local[:, 0].min() > camera.position[0] and error < best[1]:
                best = pose, error
        pose, error = best
        if pose is not None:
            pose[2] = math.remainder(pose[2], 2 * math.pi)
        return pose, error

    def _tags(self, encoded, view, shaded=False):
        """(number, corners in pixels) of every tag in a picture, in order. `shaded` takes more care, for tags on which there may be the edge of a shadow."""
        if view not in self.cameras:
            raise ValueError(f"view must be one of {', '.join(self.cameras)}")
        camera = self.cameras[view]
        image = cv2.imdecode(np.frombuffer(encoded, np.uint8), cv2.IMREAD_GRAYSCALE) if encoded else None
        if image is None:
            raise ValueError("the body is not a readable image")
        if image.shape[::-1] != camera.size:
            raise ValueError("the image must be {} x {} pixels".format(*camera.size))
        light = TO_LIGHT[image]
        found = self._markers(light, view)
        if shaded:
            # Where the edge of a shadow runs over a tag, its white in the shadow is darker than it should be. In the
            # picture itself that matters less. Only the corners are better measured by light.
            # If they are far apart, the edge of the shadow was taken for the tag's.
            # The same number may be in the picture twice, on the spine and the top edge of a book.
            for tag, pixels in self._markers(image, view):
                size = np.linalg.norm(pixels[0] - pixels[2])
                same = next((i for i, (other, corners) in enumerate(found) if other == tag and np.linalg.norm((corners - pixels).mean(axis=0)) < size / 2), None)
                if same is None:
                    same = len(found)
                    found.append((tag, cv2.cornerSubPix(light, pixels.reshape(4, 1, 2).copy(), (3, 3), (-1, -1), REFINING).reshape(4, 2)))
                exact = found[same][1]
                astray = np.linalg.norm(exact - pixels, axis=1) > SHADOW_SHIFT
                found[same] = tag, np.where(astray[:, None], pixels, exact)
        return sorted(found, key=lambda item: item[0])

    def _markers(self, image, view):
        corners, ids, _ = self.detectors[view].detectMarkers(image)
        return [(tag, pixels.reshape(4, 2)) for tag, pixels in zip([] if ids is None else ids.ravel().tolist(), corners)]

    def _measure(self, camera, pixels, height, true_size):
        """Centre, direction and relative size of a tag lying at `height`."""
        points = camera.to_plane(pixels, height)
        # Corners run clockwise from the tag's top left. Use both horizontal edges for the direction.
        along = points[1] - points[0] + points[2] - points[3]
        size = np.linalg.norm(points - np.roll(points, -1, axis=0), axis=1).mean()
        return points.mean(axis=0)[:2], math.atan2(along[1], along[0]), size / true_size

    def _tilted(self, camera, pixels, cover, thickness):
        """Centre, direction and height of a book that lies crooked, from the shape of its cover's tag in the picture."""
        half = COVER_TAG_SIZE / 2
        corners = np.array([[-half, half, 0], [half, half, 0], [half, -half, 0], [-half, -half, 0]])
        lens = np.array([[camera.focal, 0, camera.centre[0]], [0, camera.focal, camera.centre[1]], [0, 0, 1]])
        _, turn, shift = cv2.solvePnP(corners, np.asarray(pixels, float).reshape(4, 1, 2), lens, None, flags=cv2.SOLVEPNP_IPPE_SQUARE)
        right, up, out = (camera.axes.T @ cv2.Rodrigues(turn)[0]).T
        centre = camera.position + camera.axes.T @ shift.ravel() - CELL["book"]["cover_tag"] * up - thickness / 2 * out
        yaw = math.atan2(right[1], right[0]) + (0 if cover == "front" else math.pi)
        return centre[:2], math.remainder(yaw, 2 * math.pi), centre[2]

    def _locate(self, camera, pixels, cover, thickness, table):
        """The place of a book on a table, from the tag on its top edge or on the cover that is up."""
        bottom = 0.0  # height above the table of what the book is on
        if cover:
            # A tag that looks larger than it would on the table is nearer to the camera.
            lowest = TABLE["top"] + thickness
            _, _, size = self._measure(camera, pixels, lowest, COVER_TAG_SIZE)
            bottom = (camera.position[2] - lowest) * (1 - 1 / size)
            plausible = abs(bottom) < HEIGHT_TOLERANCE or (
                min(CELL["book"]["thicknesses"]) - HEIGHT_TOLERANCE < bottom < CELL["piles"]["height"] - thickness + HEIGHT_TOLERANCE)
            if abs(bottom) < HEIGHT_TOLERANCE:
                bottom = 0.0
            centre, turn, _ = self._measure(camera, pixels, lowest + bottom, COVER_TAG_SIZE)
            points = camera.to_plane(pixels, lowest + bottom)
            sides = np.linalg.norm(points - np.roll(points, -1, axis=0), axis=1)
            plausible = plausible and sides.max() < MOST_SKEW * sides.min()
            # The tag's top points to the book's top edge. Its right is the book's x, or on the back cover -x.
            centre = centre - CELL["book"]["cover_tag"] * np.array([-math.sin(turn), math.cos(turn)])
            yaw = turn if cover == "front" else math.remainder(turn + math.pi, 2 * math.pi)
            z = TABLE["top"] + bottom + thickness / 2
            if not plausible:
                centre, yaw, z = self._tilted(camera, pixels, cover, thickness)
        else:
            points = camera.to_plane(pixels, TABLE["top"] + HEIGHT)
            centre, yaw, size = self._measure(camera, pixels, TABLE["top"] + HEIGHT, tag_size(thickness))
            sides = np.linalg.norm(points - np.roll(points, -1, axis=0), axis=1)
            plausible = abs(size - 1) < SIZE_TOLERANCE and sides.max() < MOST_EDGE_SKEW * sides.min()  # else it is on the spine
            z = TABLE["top"] + HEIGHT / 2
        # All this is as seen from where the robot parks at the table.
        x, y = centre
        (room_x, room_y), yaw = from_table(table, [centre])[0], math.remainder(yaw + TABLES[table][2], 2 * math.pi)
        return {
            "position": [round(float(room_x), 5), round(float(room_y), 5), round(float(z), 5)], "yaw": round(yaw, 5), "thickness": thickness, "table": table,
            "flat": cover, "on_pile": bool(bottom > 0),
            "on_table": bool(plausible and TABLE["x"][0] < x < TABLE["x"][1] and TABLE["y"][0] < y < TABLE["y"][1]),
        }
