"""Tells which book it is by the look of its spine, for when there is no tag to read: a small neural network has learned the title, the colour and the thickness of each.

Where a spine is in the picture is known, as the camera's place and that of the book are. The part with the title, which begins above the tag, is cut out as if
seen from straight ahead. The network never gets to see the tag. tools/training has made it, see the README.
"""
import math
import threading
from pathlib import Path

import cv2
import numpy as np

from .cell import LENGTH

MODEL = Path(__file__).parent.parent / "static" / "assets" / "spines.onnx"
SIZE = 112, 72                # pixels of a cut-out. The title runs from left to right in it
ALONG = 0.027, 0.101          # m above the middle of the spine. The largest tag ends at 0.022
ACROSS = 0.025                # m to either side
LEAST_VISIBLE = 0.4           # share of it that has to be in the picture
SURE = 0.9                    # below that it does not say anything
LIKELY = 0.5                  # enough if it only has to confirm which book is there


def outline(position, yaw):
    """Corners (4 x 3) of the part of a standing book's spine that has the title, from the top left as one reads it. `position` is the middle of the book."""
    ahead, left = np.array([math.cos(yaw), math.sin(yaw), 0]), np.array([-math.sin(yaw), math.cos(yaw), 0])
    middle = np.asarray(position, float) - ahead * LENGTH / 2
    return np.array([middle + side * ACROSS * left + (0, 0, up) for up, side in ((ALONG[1], -1), (ALONG[0], -1), (ALONG[0], 1), (ALONG[1], 1))])


def corners_in(camera, tool, position, yaw):
    """Where that part is in the picture of a `camera` on the gripper at `tool`, or None if it cannot be seen well enough."""
    points = (outline(position, yaw) - tool[:3, 3]) @ tool[:3, :3]
    if ((points - camera.position) @ camera.axes[2]).min() < 0.03:
        return None
    pixels = camera.to_pixels(points).astype(np.float32)
    (across, down), (width, height) = np.subtract(pixels[1], pixels[0]), np.subtract(pixels[3], pixels[0])
    if across * height - down * width <= 0:
        return None  # from behind
    area = cv2.contourArea(pixels)
    frame = np.array([(0, 0), (camera.size[0], 0), camera.size, (0, camera.size[1])], np.float32)
    shown, _ = cv2.intersectConvexConvex(pixels, frame)
    return pixels if area > 200 and shown >= LEAST_VISIBLE * area else None


def cut_out(image, pixels):
    """That part of a picture, as seen from straight ahead. What is outside the picture is black."""
    width, height = SIZE
    flat = np.array([(0, 0), (width, 0), (width, height), (0, height)], np.float32)
    return cv2.warpPerspective(image, cv2.getPerspectiveTransform(pixels, flat), SIZE, flags=cv2.INTER_AREA)


def to_input(patches):
    """Cut-outs as the network wants them: n x 3 x height x width, from -1 to 1."""
    return np.asarray(patches).transpose(0, 3, 1, 2).astype(np.float32) / 127.5 - 1


class SpineReader:
    def __init__(self, path=MODEL):
        self.network = cv2.dnn.readNetFromONNX(np.frombuffer(Path(path).read_bytes(), np.uint8))  # a path may have letters that OpenCV cannot open
        self.lock = threading.Lock()  # both robots may ask at once

    def read(self, image, outlines):
        """For each outline in a colour picture (number, how sure from 0 to 1). The number 0 stands for no book there."""
        if not outlines:
            return []
        spines = to_input([cut_out(image, pixels) for pixels in outlines])
        with self.lock:
            self.network.setInput(spines)
            scores = self.network.forward().copy()
        chances = np.exp(scores - scores.max(axis=1, keepdims=True))
        chances /= chances.sum(axis=1, keepdims=True)
        return [(int(row.argmax()), float(row.max())) for row in chances]
