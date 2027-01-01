import random
from itertools import combinations

import pytest

from server.cell import SLOTS
from server.sort import AROUND, READING_ORDER, NoRoom, sort_moves, targets

ALL = [slot for rack in AROUND for slot in READING_ORDER[rack]]


def carry_out(books, moves):
    where = dict(books)
    for book, slot in moves:
        assert slot not in where.values()
        where[book] = slot
    return where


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
    slots = rng.sample(range(len(SLOTS)), rng.choice((20, 60, 85, 89)))
    books = list(enumerate(slots, 1))
    moves = sort_moves(books, rack)
    where = carry_out(books, moves)
    scope = READING_ORDER[rack] if rack else ALL
    inside = [book for book, slot in books if slot in scope]
    places = [scope.index(where[book]) for book in inside]
    assert places == sorted(places)
    assert all(where[book] == slot for book, slot in books if slot not in scope)
    assert len(moves) <= 1.5 * len(inside)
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


def test_swapped_books_need_one_empty_place():
    order = READING_ORDER["left"]
    books = list(enumerate([order[1], order[0], *order[2:]], 1))
    moves = sort_moves(books, "left")  # the left rack is full, so one waits in another
    assert len(moves) == 3 and SLOTS[moves[0][1]].rack != "left"
    full = books + [(100 + slot, slot) for slot in range(len(SLOTS)) if slot not in order]
    with pytest.raises(NoRoom, match="empty place"):
        sort_moves(full, "left")


def test_does_not_drive_back_and_forth():
    """One rack after the other where possible, instead of crossing the room for every book."""
    rng = random.Random(3)
    books = list(enumerate(rng.sample(range(len(SLOTS)), 85), 1))
    where, at, drives = dict(books), None, 0
    moves = sort_moves(books)
    for book, slot in moves:
        for rack in (SLOTS[where[book]].rack, SLOTS[slot].rack):
            drives += rack != at
            at = rack
        where[book] = slot
    assert drives < 1.4 * len(moves)
