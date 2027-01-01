"""Finds the ArUco tags on the books in the camera images.

Every book has the same tag on its top edge and its spine, and others on its covers, so that the
camera above the table sees one whether the book stands or lies. Its position and lens are known
(camera.json) and so is the height of a standing book, so each tag corner is found by following its
pixel's ray down to that height. The size of a cover's tag tells how high in a pile the book lies.
This needs no depth and has no mirror ambiguity. The camera on the wrist reads the tag on the spine,
to tell which book is in front of the gripper.
"""
import json
import math
from pathlib import Path

import cv2
import numpy as np

from .cell import CELL, HEIGHT, TABLE, THICKNESS

SETTINGS = json.loads((Path(__file__).parent.parent / "static" / "assets" / "camera.json").read_text())
VIEWS, TAG_SIZE, COVER_TAG_SIZE = SETTINGS["views"], SETTINGS["tag_size"], SETTINGS["cover_tag_size"]
DICTIONARY = cv2.aruco.getPredefinedDictionary(cv2.aruco.DICT_4X4_50)
COVERS = {1: "front", 2: "back"}  # by the tens of the tag
SIZE_TOLERANCE = 0.08  # a tag that looks this much too big or small is not on a book standing on the table
COVER_TOLERANCE = 0.025  # the same for a cover, at the nearest level. Levels differ by about 0.035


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

    def to_plane(self, pixels, height):
        """Where the rays through `pixels` (n x 2) meet the horizontal plane at `height`."""
        offsets = (np.asarray(pixels, float) - self.centre) / self.focal
        rays = np.column_stack([offsets, np.ones(len(offsets))]) @ self.axes
        return self.position + rays * ((height - self.position[2]) / rays[:, 2])[:, None]

    def to_pixels(self, points):
        local = (np.asarray(points, float) - self.position) @ self.axes.T
        return local[:, :2] / local[:, 2:] * self.focal + self.centre


class Vision:
    def __init__(self):
        self.cameras = {view: Camera(data) for view, data in VIEWS.items()}
        self.parameters = cv2.aruco.DetectorParameters()
        self.parameters.cornerRefinementMethod = cv2.aruco.CORNER_REFINE_SUBPIX
        self.parameters.cornerRefinementWinSize = 3  # a module is only about 7 pixels wide

    def detect(self, encoded, view="table"):
        """Books in an encoded (JPEG or PNG) image from camera `view`. Raises ValueError for bad input."""
        if view not in self.cameras:
            raise ValueError(f"view must be one of {', '.join(self.cameras)}")
        camera = self.cameras[view]
        image = cv2.imdecode(np.frombuffer(encoded, np.uint8), cv2.IMREAD_GRAYSCALE) if encoded else None
        if image is None:
            raise ValueError("the body is not a readable image")
        if image.shape[::-1] != camera.size:
            raise ValueError("the image must be {} x {} pixels".format(*camera.size))
        corners, ids, _ = cv2.aruco.ArucoDetector(DICTIONARY, self.parameters).detectMarkers(image)
        found = {}
        for tag, pixels in sorted(zip([] if ids is None else ids.ravel().tolist(), corners), key=lambda item: item[0]):
            pixels = pixels.reshape(4, 2)
            tens, number = divmod(tag, 10)
            book = {"id": number, "name": f"BOOK-{number:03d}", "corners": np.round(pixels, 2).tolist()}
            if view == "table":
                book |= self._locate(camera, pixels, COVERS.get(tens))
            # The camera above can also see the top edge of a book that lies, at a slant. Keep the better tag.
            if number not in found or book.get("on_table") and not found[number].get("on_table"):
                found[number] = book
        return [found[number] for number in sorted(found)]

    def _measure(self, camera, pixels, height, tag_size=TAG_SIZE):
        """Centre, direction and relative size of a tag lying at `height`."""
        points = camera.to_plane(pixels, height)
        # Corners run clockwise from the tag's top left. Use both horizontal edges for the direction.
        along = points[1] - points[0] + points[2] - points[3]
        size = np.linalg.norm(points - np.roll(points, -1, axis=0), axis=1).mean()
        return points.mean(axis=0)[:2], math.atan2(along[1], along[0]), size / tag_size

    def _locate(self, camera, pixels, cover):
        """The place of a book on the table, from the tag on its top edge or on the cover that is up."""
        level = None
        if cover:
            level, (centre, turn, size) = min(
                ((n, self._measure(camera, pixels, TABLE["top"] + n * THICKNESS, COVER_TAG_SIZE)) for n in range(1, CELL["piles"]["max"] + 1)),
                key=lambda item: abs(item[1][2] - 1))
            # The tag's top points to the book's top edge. Its right is the book's x, or on the back cover -x.
            centre = centre - CELL["book"]["cover_tag"] * np.array([-math.sin(turn), math.cos(turn)])
            yaw = turn if cover == "front" else math.remainder(turn + math.pi, 2 * math.pi)
            z = TABLE["top"] + (level - 0.5) * THICKNESS
        else:
            centre, yaw, size = self._measure(camera, pixels, TABLE["top"] + HEIGHT)
            z = TABLE["top"] + HEIGHT / 2
        x, y = centre
        return {
            "position": [round(float(x), 5), round(float(y), 5), round(z, 5)], "yaw": round(yaw, 5),
            "flat": cover, "level": level,  # level 1 lies on the table itself
            "on_table": bool(abs(size - 1) < (COVER_TOLERANCE if cover else SIZE_TOLERANCE)
                             and TABLE["x"][0] < x < TABLE["x"][1] and TABLE["y"][0] < y < TABLE["y"][1]),
        }
