"""Draws the labels on the books: an ArUco tag (4x4_50) in a white border. The results are committed.

    python tools/make_tags.py
"""
from pathlib import Path

import cv2
import numpy as np

ASSETS = Path(__file__).parent.parent / "static" / "assets"
FACE, TAG = 0.0425, 0.034  # m

dictionary = cv2.aruco.getPredefinedDictionary(cv2.aruco.DICT_4X4_50)
side = 384  # a multiple of the tag's 6 modules
border = round(side * (FACE / TAG - 1) / 2)
for tag in range(1, 6):
    face = cv2.copyMakeBorder(cv2.aruco.generateImageMarker(dictionary, tag, side), *[border] * 4,
                              cv2.BORDER_CONSTANT, value=255)
    cv2.imwrite(str(ASSETS / f"tag{tag}.png"), np.asarray(face))
