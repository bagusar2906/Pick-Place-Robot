"""Finds the ArUco tags on the cubes in an overhead camera image.

The camera's position and lens are known (camera.json), and the cubes stand on the
table, so each tag corner is found by following its pixel's ray down to the height of
the cube's top face. This needs no depth and has no mirror ambiguity.
"""
import json
import math
from pathlib import Path

import cv2
import numpy as np

from .planner import CUBE_HALF, TABLE_TOP

CAMERA_FILE = Path(__file__).parent.parent / "static" / "assets" / "camera.json"
DICTIONARY = cv2.aruco.getPredefinedDictionary(cv2.aruco.DICT_4X4_50)
SIZE_TOLERANCE = 0.12  # a tag that looks this much too big or small is not lying at table height


class Camera:
    def __init__(self, path=CAMERA_FILE):
        data = json.loads(Path(path).read_text())
        self.size = data["width"], data["height"]
        self.tag_size = data["tag_size"]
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
    def __init__(self, camera=None):
        self.camera = camera or Camera()
        self.parameters = cv2.aruco.DetectorParameters()
        self.parameters.cornerRefinementMethod = cv2.aruco.CORNER_REFINE_SUBPIX
        self.parameters.cornerRefinementWinSize = 3  # a module is only about 4 pixels wide

    def detect(self, encoded):
        """Tags in an encoded (JPEG or PNG) camera image. Raises ValueError if it is not one."""
        image = cv2.imdecode(np.frombuffer(encoded, np.uint8), cv2.IMREAD_GRAYSCALE) if encoded else None
        if image is None:
            raise ValueError("the body is not a readable image")
        if image.shape[::-1] != self.camera.size:
            raise ValueError("the image must be {} x {} pixels".format(*self.camera.size))
        corners, ids, _ = cv2.aruco.ArucoDetector(DICTIONARY, self.parameters).detectMarkers(image)
        if ids is None:
            return []
        return [self._locate(int(tag), c.reshape(4, 2)) for tag, c in sorted(zip(ids.ravel(), corners), key=lambda x: x[0])]

    def _locate(self, tag, pixels):
        points = self.camera.to_plane(pixels, TABLE_TOP + 2 * CUBE_HALF)
        centre = points.mean(axis=0)
        # Corners run clockwise from the tag's top left. Use both horizontal edges for the direction.
        along = points[1] - points[0] + points[2] - points[3]
        sides = np.linalg.norm(points - np.roll(points, -1, axis=0), axis=1)
        error = np.abs(sides.mean() / self.camera.tag_size - 1)
        return {
            "id": tag,
            "name": f"SAMPLE-{tag:03d}",
            "corners": np.round(pixels, 2).tolist(),
            "position": [round(float(centre[0]), 5), round(float(centre[1]), 5), TABLE_TOP + CUBE_HALF],
            "yaw": round(math.atan2(along[1], along[0]), 5),
            "on_table": bool(error < SIZE_TOLERANCE),
        }
