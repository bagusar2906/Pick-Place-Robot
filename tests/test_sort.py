import random
from itertools import combinations

import pytest

from server.cell import CELL, SLOTS
from server.drive import are_close
from server.sort import AROUND, READING_ORDER, NoRoom, Tray, share_moves, sort_moves, targets

TRAY = len(CELL["tray"]["slots"])
ALL = [slot for rack in AROUND for slot in READING_ORDER[rack]]


def carry_out(books, moves):
    """Where the books are in the end. Also counts how often the robot has to drive."""
    where, at, drives = dict(books), None, 0
    for book, slot in moves:
        ends = {SLOTS[i].rack for i in (where[book], slot) if i is not None}
        assert slot is None or slot not in where.values()
        assert len(ends) == 1, "books change racks on the tray"
        drives += ends != {at}
        at, = ends
        where[book] = slot
        assert list(where.values()).count(None) <= TRAY
    return where, drives


def test_reading_order():
    assert sorted(ALL) == list(range(len(SLOTS)))
    for rack, slots in READING_ORDER.items():
        assert {SLOTS[i].rack for i in slots} == {rack}
        heights = [SLOTS[i].position[2] for i in slots]
        assert heights == sorted(heights, reverse=True) and heights[0] == heights[5] > heights[6]
    # The left rack is at +y. Who looks at it has -x on the left.
    first, second = (SLOTS[i].position for i in READING_ORDER["left"][:2])
    assert first[1] > 0 and first[0] < second[0]


@pytest.mark.parametrize("rack", [None, *AROUND])
@pytest.mark.parametrize("seed", range(8))
def test_sorts(rack, seed):
    rng = random.Random(seed)
    slots = rng.sample(range(len(SLOTS)), rng.choice((20, 90, 235, 240)))
    books = list(enumerate(slots, 1))
    moves = sort_moves(books, rack)
    where, _ = carry_out(books, moves)
    scope = READING_ORDER[rack] if rack else ALL
    inside = [book for book, slot in books if slot in scope]
    places = [scope.index(where[book]) for book in inside]
    assert places == sorted(places)
    assert all(where[book] == slot for book, slot in books if slot not in scope)
    assert None not in where.values() and len(moves) <= 2 * len(inside)
    assert sort_moves([(book, where[book]) for book, _ in books], rack) == []


def test_moves_as_few_books_as_possible():
    rng = random.Random(1)
    for _ in range(200):
        slots, count = list(range(8)), rng.randint(1, 8)
        now = rng.sample(slots, count)
        goal = targets(list(enumerate(now)), slots)
        best = max(sum(a == b for a, b in zip(now, choice)) for choice in combinations(slots, count))
        assert list(goal.values()) == sorted(set(goal.values()))
        assert sum(goal[book] == slot for book, slot in enumerate(now)) == best


def test_swapped_books_need_no_empty_place():
    order = READING_ORDER["left"]
    books = list(enumerate([order[1], order[0], *order[2:]], 1)) + [(100 + slot, slot) for slot in range(len(SLOTS)) if slot not in order]
    assert len(sort_moves(books, "left")) == 3  # one waits on the tray


@pytest.mark.parametrize("rack", [None, "back left"])
def test_goes_on_after_a_stop(rack):
    """Anywhere on the way, with what is on the tray then."""
    rng = random.Random(5)
    books = list(enumerate(rng.sample(range(len(SLOTS)), 236), 1))
    moves, loads = sort_moves(books, rack), set()
    for stop in range(0, len(moves), 3):
        where, _ = carry_out(books, moves[:stop])
        loads.add(list(where.values()).count(None))
        rest = [(book, where[book]) for book, _ in books]
        end, _ = carry_out(rest, sort_moves(rest, rack))
        assert None not in end.values() and sort_moves(list(zip(end, end.values())), rack) == []
    assert rack or len(loads) > 1


def test_books_on_the_tray_need_room():
    order = READING_ORDER["left"]
    with pytest.raises(NoRoom, match="do not fit"):
        sort_moves([*enumerate(order, 1), (99, None)], "left")
    others = [slot for slot in range(len(SLOTS)) if slot not in order]
    # The tray is full and so are all the racks, but for the places that the four on it leave.
    books = [(n, None) for n in range(4)] + [(100 + slot, slot) for slot in others + order[:26]]
    where, _ = carry_out(books, sort_moves(books, "left"))
    assert [where[n] for n in range(4)] == sorted((where[n] for n in range(4)), key=order.index)


def test_drives_little():
    """Several books change racks with each drive."""
    rng = random.Random(3)
    for _ in range(5):
        books = list(enumerate(rng.sample(range(len(SLOTS)), 235), 1))
        moves = sort_moves(books)
        _, drives = carry_out(books, moves)
        assert drives < 200


def time_taken(books, moves, robots):
    """Carries out the moves, with every robot waiting only for those before that have the same book or place. Returns the seconds it takes."""
    where, clocks, at, ready = dict(books), [0] * robots, [None] * robots, {}
    for book, slot, robot in moves:
        before = where[book]
        racks = {SLOTS[i].rack for i in (before, slot) if not isinstance(i, Tray)}
        assert len(racks) == 1 and all(i == Tray(robot) for i in (before, slot) if isinstance(i, Tray)), "robots do not share a tray"
        assert isinstance(slot, Tray) or slot not in where.values()
        rack, = racks
        keys = [before, slot, book, *(name for name in AROUND if are_close(name, rack))]
        done = max(clocks[robot] + 10 * (at[robot] != rack), *(at for key in keys for other, at in [ready.get(key, (robot, 0))] if other != robot), 0) + 12
        clocks[robot], at[robot], where[book] = done, rack, slot
        ready.update(dict.fromkeys(keys, (robot, done)))
        assert list(where.values()).count(Tray(robot)) <= TRAY
    return max(clocks), where


@pytest.mark.parametrize("seed", range(6))
def test_two_robots_share_the_sorting(seed):
    rng = random.Random(seed)
    books = list(enumerate(rng.sample(range(len(SLOTS)), rng.choice((60, 235, 240))), 1))
    alone, _ = time_taken(books, share_moves(books), 1)
    moves = share_moves(books, at=[None, "back left"])
    together, where = time_taken(books, moves, 2)
    assert {robot for *_, robot in moves} == {0, 1} and together < 0.85 * alone
    places = [ALL.index(where[book]) for book, _ in books]
    assert places == sorted(places)


def test_two_robots_go_on_after_a_stop():
    rng = random.Random(8)
    books = list(enumerate(rng.sample(range(len(SLOTS)), 238), 1))
    moves = share_moves(books, at=[None, None])
    for stop in range(0, len(moves), 9):
        _, where = time_taken(books, moves[:stop], 2)
        rest = [(book, where[book]) for book, _ in books]
        for rack in (None, "left") if list(where.values()).count(Tray(0)) + list(where.values()).count(Tray(1)) < 2 else (None,):
            _, end = time_taken(rest, share_moves(rest, rack, [None, None]), 2)
            assert not any(isinstance(slot, Tray) for slot in end.values())


def test_one_rack_is_for_one_robot():
    order = READING_ORDER["left"]
    books = list(enumerate(reversed(order), 1))
    assert {robot for *_, robot in share_moves(books, "left", ["left", None])} == {0}


def test_no_robot_gets_stuck_with_a_full_tray():
    """Books that swap places with one in another rack must not fill up the tray: nothing could be put away then."""
    for seed in range(24):
        books = list(enumerate(random.Random(seed).sample(range(len(SLOTS)), 235), 1))
        alone, _ = time_taken(books, share_moves(books), 1)
        moves = share_moves(books, at=[None, None])
        assert time_taken(books, moves, 2)[0] < 0.75 * alone, seed
        assert all(sum(robot == r for *_, robot in moves) > 0.35 * len(moves) for r in (0, 1)), seed
