import json
import math
from pathlib import Path

import cv2
import numpy as np
import pytest

from server.cell import CELL, HEIGHT, LANDMARKS, LENGTH, PARKING, SLOTS, SPOTS, TABLE, Place, tag_size, thickness_of, to_base
from server.kinematics import rotation
from server.planner import HOME, Planner
from server.vision import COVER_TAG_SIZE, DICTIONARY, Vision

TOP = TABLE["top"] + HEIGHT


@pytest.fixture(scope="module")
def vision():
    return Vision()


@pytest.fixture(scope="module")
def looks():
    """Where the gripper is, as seen from the robot, when its camera looks at the two halves of a table."""
    planner = Planner()
    return [planner.robot.tcp(np.array(stage["points"][-1]["q"])) for stage in planner.look_over(HOME, "main table")]


@pytest.fixture(scope="module")
def see(vision, looks):
    """Shows both pictures of a table with these tags on it, given as seen from the robot. Of two finds of a book the better counts, as in worker.js."""
    def see(tags, table="main table", shade=None):
        x, y, yaw = PARKING[table]
        base = np.eye(4)
        base[:3, :3], base[:3, 3] = to_base((x, y, yaw)).T, (x, y, 0)
        best = {}
        for tool in looks:
            camera = vision.cameras["wrist"].carried(tool)
            picture = photo(camera, tags, fingers=True, shade=shade and (lambda image: shade(camera, image)))
            for book in vision.read_table(picture, base @ tool, table):
                json.dumps(book)  # the web server has to send it
                if book["id"] not in best or (book["on_table"], book["size"]) > (best[book["id"]]["on_table"], best[book["id"]]["size"]):
                    best[book["id"]] = book
        return [best[number] for number in sorted(best)]
    return see


def flat(x, y, yaw, height=TOP):
    """A tag's centre and the directions of its right and its top, for one lying flat."""
    return (x, y, height), (math.cos(yaw), math.sin(yaw), 0), (-math.sin(yaw), math.cos(yaw), 0)


def photo(camera, tags, noise=3, fingers=False, shade=None):
    """A camera image of tags, given as (tag, (centre, right, top))."""
    scale = 2  # drawn larger and shrunk, for smooth edges
    image = np.full((camera.size[1] * scale, camera.size[0] * scale), 190, np.uint8)
    for tag, (centre, right, up) in tags:
        face = cv2.copyMakeBorder(cv2.aruco.generateImageMarker(DICTIONARY, tag, 192), *[24] * 4,
                                  cv2.BORDER_CONSTANT, value=255)
        half = (CELL["landmarks"]["tag"] if tag > 900 else COVER_TAG_SIZE if tag > 300 else tag_size(thickness_of(tag))) / 2 * 240 / 192
        world = [np.add(centre, np.multiply(right, u) + np.multiply(up, v))
                 for u, v in ((-half, half), (half, half), (half, -half), (-half, -half))]
        target = ((camera.to_pixels(world) + 0.5) * scale - 0.5).astype(np.float32)
        source = np.float32([(-0.5, -0.5), (239.5, -0.5), (239.5, 239.5), (-0.5, 239.5)])
        matrix = cv2.getPerspectiveTransform(source, target)
        size = image.shape[::-1]
        mask = cv2.warpPerspective(np.full_like(face, 255), matrix, size)
        image = np.where(mask > 127, cv2.warpPerspective(face, matrix, size, flags=cv2.INTER_AREA), image)
    # Light is what blurs, not the grey values of the picture.
    light = cv2.resize((image / 255) ** 2.2, camera.size, interpolation=cv2.INTER_AREA)
    if shade:
        light = shade(light)
    image = 255 * light ** (1 / 2.2)
    if fingers:  # the open gripper hides the lower corners
        image[430:, :290] = image[430:, 670:] = 50
    image += np.random.default_rng(0).normal(0, noise, image.shape)
    return cv2.imencode(".jpg", image.clip(0, 255).astype(np.uint8))[1].tobytes()


def test_pixels_and_planes_are_inverse(vision, looks):
    camera = vision.cameras["wrist"].carried(looks[0])
    points = np.array([[0.7, 0.2, 0.65], [0.9, -0.1, 0.65]])
    assert np.allclose(camera.to_plane(camera.to_pixels(points), 0.65), points)


def test_finds_every_book(see):
    books = [(i + 1, spot.position[0], spot.position[1], spot.yaw + 0.1 * i) for i, spot in enumerate(SPOTS)]
    found = see([(tag, flat(*at)) for tag, *at in books])
    assert [d["name"] for d in found] == [f"BOOK-00{i}" for i in range(1, 6)]
    for detection, (_, x, y, yaw) in zip(found, books):
        assert math.dist(detection["position"], (x, y, TABLE["top"] + HEIGHT / 2)) < 0.001
        assert abs(math.remainder(detection["yaw"] - yaw, 2 * math.pi)) < math.radians(2)
        assert detection["on_table"]


@pytest.mark.parametrize("at", [flat(0.75, 0, 0, TOP + 0.15), flat(0.45, 0, 0)])
def test_notices_a_book_that_is_not_standing_on_the_table(see, at):
    (found,) = see([(1, at)])
    assert not found["on_table"]


@pytest.mark.parametrize("side", [1, -1])  # the gripper may be either way up
def test_wrist_camera_reads_the_spine(vision, side):
    spine = (0.07, 0, 0), (0, -side, 0), (0, 0, side)
    (found,) = vision.detect(photo(vision.cameras["wrist"], [(4, spine)]), "wrist")
    assert found["id"] == 4 and "position" not in found


@pytest.mark.parametrize("below", [0, 0.03, 0.045, 0.077, 0.12, 0.18])
@pytest.mark.parametrize("flat, block, side", [("front", 300, 1), ("back", 600, -1)])
def test_measures_the_height_of_a_pile(see, below, flat, block, side):
    for x, y, yaw in ((0.63, -0.35, -0.5), (0.75, 0.3, 2.0)):
        place = Place((x, y, TABLE["top"] + below + thickness_of(3) / 2), yaw, flat=flat)
        book = place.pose()
        tag = book[:3, 3] + CELL["book"]["cover_tag"] * book[:3, 2] + (0, 0, thickness_of(3) / 2)
        (found,) = see([(block + 3, (tag, side * book[:3, 0], book[:3, 2]))])
        assert (found["id"], found["flat"], found["on_pile"], found["on_table"]) == (3, flat, below > 0, True)
        assert found["thickness"] == thickness_of(3) and math.dist(found["position"][:2], place.position[:2]) < 0.002
        assert abs(found["position"][2] - place.position[2]) < (0.004 if below else 1e-5)
        assert abs(math.remainder(found["yaw"] - yaw, 2 * math.pi)) < math.radians(2)


def test_one_entry_for_a_book_seen_twice(see):
    """A book that lies: its cover, and its top edge, which faces sideways."""
    place = Place((0.63, -0.3, TABLE["top"] + thickness_of(3) / 2), 0, flat="front")
    book = place.pose()
    cover = (book[:3, 3] + CELL["book"]["cover_tag"] * book[:3, 2] + (0, 0, thickness_of(3) / 2), book[:3, 0], book[:3, 2])
    (found,) = see([(303, cover), (3, flat(0.9, 0.3, 0, 0.3))])
    assert found["flat"] == "front" and found["on_table"]


@pytest.mark.parametrize("number", range(1, 8))
def test_reads_the_tag_of_any_thickness(see, number):
    (found,) = see([(number, flat(0.95, 0.35, 0.7))])
    assert found["thickness"] == thickness_of(number) and math.dist(found["position"][:2], (0.95, 0.35)) < 0.0015


def test_notices_a_book_at_an_impossible_height(see):
    (found,) = see([(301, flat(0.75, 0, 0, TABLE["top"] + 0.045 + 0.015))])
    assert not found["on_table"]


@pytest.mark.parametrize("flat, block, side", [("front", 300, 1), ("back", 600, -1)])
@pytest.mark.parametrize("tilt", [-25, 25])
@pytest.mark.parametrize("x, y, yaw", [(0.63, -0.35, -0.5), (0.72, 0.3, 2.0)])
def test_measures_where_a_crooked_book_is(see, flat, block, side, tilt, x, y, yaw):
    place = Place((x, y, TABLE["top"] + 0.05), yaw, flat=flat)
    book = place.pose()
    book[:3, :3] = book[:3, :3] @ rotation((0, 0, 1), math.radians(tilt))[:3, :3]  # one long edge is higher
    out = -side * book[:3, 1]
    tag = book[:3, 3] + CELL["book"]["cover_tag"] * book[:3, 2] + thickness_of(3) / 2 * out
    edge = book[:3, 3] + HEIGHT / 2 * book[:3, 2]  # this tag is in sight as well, and tells less
    (found,) = see([(3, (edge, book[:3, 0], -book[:3, 1])), (block + 3, (tag, side * book[:3, 0], book[:3, 2]))])
    assert not found["on_table"] and found["flat"] == flat
    assert math.dist(found["position"], place.position) < 0.015 and abs(math.remainder(found["yaw"] - yaw, 2 * math.pi)) < math.radians(8)


def test_empty_table(see):
    assert see([]) == []


@pytest.mark.parametrize("data", [b"", b"not an image", cv2.imencode(".png", np.zeros((4, 4), np.uint8))[1].tobytes()])
def test_rejects_other_data(vision, data):
    with pytest.raises(ValueError):
        vision.detect(data)


def landmarks_from(base, names=LANDMARKS, hidden=()):
    """What photo() needs to show the tags on the racks and the table as the camera on a base at `base` sees them."""
    tags = []
    for name in names:
        for tag, corners in LANDMARKS[name].items():
            local = (corners - (*base[:2], 0)) @ to_base(base).T
            right, up = local[1] - local[0], local[0] - local[3]
            if tag not in hidden and local[:, 0].min() > 0.2 and np.cross(right, up) @ local.mean(axis=0) < 0:
                tags.append((tag, (local.mean(axis=0), right / np.linalg.norm(right), up / np.linalg.norm(up))))
    return tags


def off_by(location, base):
    return math.dist(location["base"][:2], base[:2]), abs(math.remainder(location["base"][2] - base[2], 2 * math.pi))


@pytest.mark.parametrize("name", PARKING)
def test_finds_the_base_where_it_is_parked(vision, name):
    rng = np.random.default_rng(4)
    for _ in range(3):
        base = np.add(PARKING[name], rng.uniform(-1, 1, 3) * (0.04, 0.04, 0.05))
        detections, location = vision.find_base(photo(vision.cameras["base"], landmarks_from(base)))
        assert (location["at"], location["tags"]) == (name, 2) and {d["name"] for d in detections} >= {name}
        shift, turn = off_by(location, base)
        assert shift < 0.002 and turn < math.radians(0.15)


def test_finds_the_base_well_enough_to_park_from_further_away(vision):
    for base in ((-0.65, 1.0, 1.5), (-0.8, 0.95, 1.75)):
        _, location = vision.find_base(photo(vision.cameras["base"], landmarks_from(base)))
        shift, turn = off_by(location, base)
        assert location["at"] == "left" and shift < 0.03 and turn < math.radians(1.5)


def test_tells_racks_side_by_side_apart(vision):
    """In front of one, turned a little to the other. It can measure from the one it is asked for."""
    photo_ = photo(vision.cameras["base"], landmarks_from((-1.16, 1.0, math.pi / 2)))
    for name in ("left", "far left"):
        _, location = vision.find_base(photo_, name)
        assert location["at"] == name and off_by(location, (-1.16, 1.0, math.pi / 2))[0] < 0.03


def test_one_tag_is_reported_as_one(vision):
    _, location = vision.find_base(photo(vision.cameras["base"], landmarks_from(PARKING["left"], ["left"], hidden=[903])))
    assert location is None or location["tags"] == 1


def test_no_location_without_landmarks(vision):
    assert vision.find_base(photo(vision.cameras["base"], [])) == ([], None)


def test_the_landmarks_are_no_books(vision, see):
    assert see([(903, flat(0.76, 0, 0))]) == []
    assert vision.detect(photo(vision.cameras["wrist"], [(903, ((0.07, 0, 0), (0, -1, 0), (0, 0, 1)))])) == []


def test_reads_which_book_is_in_which_slot(vision):
    """The camera 0.45 m in front of the third shelf of the back left rack, with one place empty."""
    camera = vision.cameras["wrist"]
    shelf = [i for i, slot in enumerate(SLOTS) if slot.rack == "back left"][12:18]
    yaw, height = SLOTS[shelf[0]].yaw, SLOTS[shelf[0]].position[2]
    ahead, left = np.array([math.cos(yaw), math.sin(yaw), 0]), np.array([-math.sin(yaw), math.cos(yaw), 0])
    tool = np.eye(4)
    tool[:3, :3] = np.column_stack([-left, (0, 0, -1), ahead]) @ camera.axes
    tool[:3, 3] = np.array([-3.8, 0.5, height]) - 0.45 * ahead - tool[:3, :3] @ camera.position
    books = dict(zip(shelf, (4, 88, 17, None, 130, 61)))
    tags = []
    for i, book in books.items():
        spine = np.array(SLOTS[i].position) - ahead * LENGTH / 2
        if book:
            tags.append((book, ((spine - tool[:3, 3]) @ tool[:3, :3], -left @ tool[:3, :3], np.array([0, 0, 1]) @ tool[:3, :3])))
    # Where the empty place is, a book far behind the rack can be seen.
    gap = next(i for i, book in books.items() if not book)
    spine = (np.array(SLOTS[gap].position) - ahead * LENGTH / 2 - tool[:3, 3]) @ tool[:3, :3]
    behind = camera.position + 2.6 * (spine - camera.position)
    tags.append((236, (behind, -left @ tool[:3, :3], np.array([0, 0, 1]) @ tool[:3, :3])))
    found, slots, _ = vision.read_shelves(photo(camera, tags), tool)
    assert "slot" not in next(d for d in found if d["id"] == 236)
    found = [d for d in found if d["id"] != 236]
    assert {d["slot"]: d["id"] for d in found} == {i: book for i, book in books.items() if book}
    assert set(shelf) <= set(slots)


def test_tags_of_racks_side_by_side_do_not_touch():
    """A rack may stand 4 cm off the map (RACK_SHIFT in cell.js). A plate in front of another would hide the edge of its tag."""
    marks, sides = CELL["landmarks"], CELL["rack"]["sides"]
    for i, one in enumerate(sides):
        for other in sides[i + 1:]:
            if one["angle"] == other["angle"]:
                assert math.dist(one["position"], other["position"]) > 2 * marks["rack"] + marks["face"] + 2 * 0.04 + 0.01


def test_finds_books_on_the_side_table(vision, looks, see):
    x, y, yaw = PARKING["side table"]
    (found,) = see([(5, flat(0.8, 0.2, 0.3))], "side table")
    assert math.dist(found["position"], (x - 0.2, y + 0.8, TABLE["top"] + HEIGHT / 2)) < 0.001
    assert abs(found["yaw"] - yaw - 0.3) < 0.03 and found["on_table"] and found["table"] == "side table"
    with pytest.raises(ValueError, match="at must be"):
        vision.read_table(photo(vision.cameras["wrist"], []), looks[0], "left")


def test_every_landmark_has_a_tag_of_its_own():
    tags = [tag for place in LANDMARKS.values() for tag in place]
    patterns = json.loads((Path(__file__).parent.parent / "static" / "assets" / "tags.json").read_text())
    assert sorted(tags) == list(range(901, 923)) and len(patterns) == 923 and list(LANDMARKS["side table"]) == [919, 920] and list(LANDMARKS["reading table"]) == [921, 922]


@pytest.mark.parametrize("x", [0.6, 0.7, 0.8, 0.93])
@pytest.mark.parametrize("y", [-0.36, -0.18, 0, 0.18, 0.36])
@pytest.mark.parametrize("turn", [-0.5, 0.5])
def test_no_place_on_the_table_is_hidden(see, x, y, turn):
    """Neither for a book that stands nor for one that lies."""
    yaw = math.atan2(y, x) + turn
    lies = Place((x, y, TABLE["top"] + thickness_of(3) / 2), yaw, flat="front").pose()
    cover = lies[:3, 3] + CELL["book"]["cover_tag"] * lies[:3, 2] + (0, 0, thickness_of(3) / 2), lies[:3, 0], lies[:3, 2]
    (found,) = see([(4, flat(x, y, yaw))])
    assert found["on_table"] and found["flat"] is None and math.dist(found["position"][:2], (x, y)) < 0.002
    assert abs(math.remainder(found["yaw"] - yaw, 2 * math.pi)) < math.radians(3)
    (found,) = see([(303, cover)])
    assert found["on_table"] and found["flat"] == "front" and math.dist(found["position"][:2], (x, y)) < 0.002


@pytest.mark.parametrize("edge", np.linspace(-0.04, 0.04, 17).round(3))
@pytest.mark.parametrize("dark", [0.3, 0.4, 0.5])
def test_finds_a_tag_on_the_edge_of_a_shadow(see, edge, dark):
    x, y, height = 0.75, 0.1, TABLE["top"] + thickness_of(1)

    def shade(camera, light):
        rows, columns = np.indices(light.shape)
        across = camera.to_plane(np.column_stack([columns.ravel(), rows.ravel()]), height)[:, 1].reshape(light.shape)
        return np.where(across > y + edge, light * dark, light)

    (found,) = see([(301, flat(x, y, 0.4, height))], shade=shade)
    centre = np.subtract((x, y), CELL["book"]["cover_tag"] * np.array([-math.sin(0.4), math.cos(0.4)]))
    assert found["on_table"] and math.dist(found["position"][:2], centre) < 0.002 and abs(found["yaw"] - 0.4) < 0.02
