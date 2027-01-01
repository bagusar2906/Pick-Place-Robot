import math

import cv2
import numpy as np
import pytest

from server.cell import CELL, HEIGHT, SPOTS, TABLE, THICKNESS, Place
from server.vision import COVER_TAG_SIZE, DICTIONARY, TAG_SIZE, Vision

TOP = TABLE["top"] + HEIGHT


@pytest.fixture(scope="module")
def vision():
    return Vision()


def flat(x, y, yaw, height=TOP):
    """A tag's centre and the directions of its right and its top, for one lying flat."""
    return (x, y, height), (math.cos(yaw), math.sin(yaw), 0), (-math.sin(yaw), math.cos(yaw), 0)


def photo(camera, tags, noise=3):
    """A camera image of tags, given as (tag, (centre, right, top))."""
    scale = 2  # drawn larger and shrunk, for smooth edges
    image = np.full((camera.size[1] * scale, camera.size[0] * scale), 190, np.uint8)
    for tag, (centre, right, up) in tags:
        face = cv2.copyMakeBorder(cv2.aruco.generateImageMarker(DICTIONARY, tag, 192), *[24] * 4,
                                  cv2.BORDER_CONSTANT, value=255)
        half = (COVER_TAG_SIZE if tag > 9 else TAG_SIZE) / 2 * 240 / 192
        world = [np.add(centre, np.multiply(right, u) + np.multiply(up, v))
                 for u, v in ((-half, half), (half, half), (half, -half), (-half, -half))]
        target = ((camera.to_pixels(world) + 0.5) * scale - 0.5).astype(np.float32)
        source = np.float32([(-0.5, -0.5), (239.5, -0.5), (239.5, 239.5), (-0.5, 239.5)])
        matrix = cv2.getPerspectiveTransform(source, target)
        size = image.shape[::-1]
        mask = cv2.warpPerspective(np.full_like(face, 255), matrix, size)
        image = np.where(mask > 127, cv2.warpPerspective(face, matrix, size, flags=cv2.INTER_AREA), image)
    image = cv2.resize(image, camera.size, interpolation=cv2.INTER_AREA).astype(float)
    image += np.random.default_rng(0).normal(0, noise, image.shape)
    return cv2.imencode(".jpg", image.clip(0, 255).astype(np.uint8))[1].tobytes()


def test_pixels_and_planes_are_inverse(vision):
    camera = vision.cameras["table"]
    points = np.array([[0.7, 0.2, 0.65], [0.9, -0.1, 0.65]])
    assert np.allclose(camera.to_plane(camera.to_pixels(points), 0.65), points)


def test_finds_every_book(vision):
    books = [(i + 1, spot.position[0], spot.position[1], spot.yaw + 0.1 * i) for i, spot in enumerate(SPOTS)]
    found = vision.detect(photo(vision.cameras["table"], [(tag, flat(*at)) for tag, *at in books]))
    assert [d["name"] for d in found] == [f"BOOK-00{i}" for i in range(1, 6)]
    for detection, (_, x, y, yaw) in zip(found, books):
        assert math.dist(detection["position"], (x, y, TABLE["top"] + HEIGHT / 2)) < 0.001
        assert abs(math.remainder(detection["yaw"] - yaw, 2 * math.pi)) < math.radians(2)
        assert detection["on_table"]


@pytest.mark.parametrize("at", [flat(0.75, 0, 0, TOP + 0.15), flat(0.45, 0, 0)])
def test_notices_a_book_that_is_not_standing_on_the_table(vision, at):
    (found,) = vision.detect(photo(vision.cameras["table"], [(1, at)]))
    assert not found["on_table"]


@pytest.mark.parametrize("side", [1, -1])  # the gripper may be either way up
def test_wrist_camera_reads_the_spine(vision, side):
    spine = (0.07, 0, 0), (0, -side, 0), (0, 0, side)
    (found,) = vision.detect(photo(vision.cameras["wrist"], [(4, spine)]), "wrist")
    assert found["id"] == 4 and "position" not in found


@pytest.mark.parametrize("level", range(1, 6))
@pytest.mark.parametrize("flat, tens, side", [("front", 10, 1), ("back", 20, -1)])
def test_finds_the_top_of_a_pile(vision, level, flat, tens, side):
    for x, y, yaw in ((0.63, -0.35, -0.5), (0.75, 0.3, 2.0)):
        place = Place((x, y, TABLE["top"] + (level - 0.5) * THICKNESS), yaw, flat=flat)
        book = place.pose()
        tag = book[:3, 3] + CELL["book"]["cover_tag"] * book[:3, 2] + (0, 0, THICKNESS / 2)
        (found,) = vision.detect(photo(vision.cameras["table"], [(tens + 3, (tag, side * book[:3, 0], book[:3, 2]))]))
        assert (found["id"], found["flat"], found["level"], found["on_table"]) == (3, flat, level, True)
        assert math.dist(found["position"], place.position) < 0.002
        assert abs(math.remainder(found["yaw"] - yaw, 2 * math.pi)) < math.radians(2)


def test_one_entry_for_a_book_seen_twice(vision):
    """A book that lies: its cover, and its top edge, which faces sideways."""
    place = Place((0.63, -0.3, TABLE["top"] + THICKNESS / 2), 0, flat="front")
    book = place.pose()
    cover = (book[:3, 3] + CELL["book"]["cover_tag"] * book[:3, 2] + (0, 0, THICKNESS / 2), book[:3, 0], book[:3, 2])
    (found,) = vision.detect(photo(vision.cameras["table"], [(13, cover), (3, flat(0.9, 0.3, 0, 0.3))]))
    assert found["flat"] == "front" and found["on_table"]


def test_empty_table(vision):
    assert vision.detect(photo(vision.cameras["table"], [])) == []


@pytest.mark.parametrize("data", [b"", b"not an image", cv2.imencode(".png", np.zeros((4, 4), np.uint8))[1].tobytes()])
def test_rejects_other_data(vision, data):
    with pytest.raises(ValueError):
        vision.detect(data)
