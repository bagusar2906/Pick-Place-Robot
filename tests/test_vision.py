import math

import cv2
import numpy as np
import pytest

from server.planner import CUBE_HALF, TABLE_TOP
from server.vision import DICTIONARY, Vision


@pytest.fixture(scope="module")
def vision():
    return Vision()


def photo(camera, cubes, lift=0.0, noise=3):
    """A camera image of the cubes' top faces, given as (tag, x, y, yaw)."""
    scale = 2  # drawn larger and shrunk, for smooth edges
    image = np.full((camera.size[1] * scale, camera.size[0] * scale), 190, np.uint8)
    for tag, x, y, yaw in cubes:
        face = cv2.copyMakeBorder(cv2.aruco.generateImageMarker(DICTIONARY, tag, 192), *[24] * 4,
                                  cv2.BORDER_CONSTANT, value=255)
        half = camera.tag_size / 2 * 240 / 192
        c, s = math.cos(yaw), math.sin(yaw)
        top = TABLE_TOP + 2 * CUBE_HALF + lift
        world = [(x + c * u - s * v, y + s * u + c * v, top)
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
    points = np.array([[0.1, 0.2, 0.65], [-0.3, -0.1, 0.65]])
    assert np.allclose(vision.camera.to_plane(vision.camera.to_pixels(points), 0.65), points)


def test_finds_every_cube(vision):
    cubes = [(1, -0.157, -0.216, 0.0), (2, -0.25, 0.12, 0.6), (3, 0.1, -0.28, -2.5)]
    found = vision.detect(photo(vision.camera, cubes))
    assert [d["name"] for d in found] == ["SAMPLE-001", "SAMPLE-002", "SAMPLE-003"]
    for detection, (_, x, y, yaw) in zip(found, cubes):
        assert math.dist(detection["position"][:2], (x, y)) < 0.001
        assert abs(math.remainder(detection["yaw"] - yaw, 2 * math.pi)) < math.radians(3)
        assert detection["on_table"]


def test_notices_a_cube_that_is_not_on_the_table(vision):
    (detection,) = vision.detect(photo(vision.camera, [(1, -0.15, -0.1, 0)], lift=0.2))
    assert not detection["on_table"]


def test_empty_table(vision):
    assert vision.detect(photo(vision.camera, [])) == []


@pytest.mark.parametrize("data", [b"", b"not an image", cv2.imencode(".png", np.zeros((4, 4), np.uint8))[1].tobytes()])
def test_rejects_other_data(vision, data):
    with pytest.raises(ValueError):
        vision.detect(data)
