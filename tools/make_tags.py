"""Writes the patterns of the ArUco tags (4x4_1000) for the page, which draws them. The result is committed.

    python tools/make_tags.py

tags.json lists, by tag number, the 16 inner squares as a number, top left first. Set bits are white.
Book n has tag n on its spine and top edge, 300 + n on the front cover and 600 + n on the back.
From 901 on they are on the tables and the racks.
"""
import json
from pathlib import Path

import cv2

COUNT = 923
dictionary = cv2.aruco.getPredefinedDictionary(cv2.aruco.DICT_4X4_1000)
patterns = []
for tag in range(COUNT):
    inner = cv2.aruco.generateImageMarker(dictionary, tag, 6)[1:5, 1:5]
    patterns.append(int("".join("1" if v else "0" for v in inner.ravel()), 2))
path = Path(__file__).parent.parent / "static" / "assets" / "tags.json"
path.write_text(json.dumps(patterns) + "\n", newline="\n")
