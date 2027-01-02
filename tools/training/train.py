"""Teaches a small neural network to tell the books by the look of their spines, from the pictures of take_pictures.py.

    pip install -r requirements-train.txt
    python -m tools.training.train [--epochs 15] [--folder training]

It does not learn 240 books one by one, which would take many more pictures. It learns to tell the subject, the volume and the colour, each of which is on
many books, and whether there is a book at all. Its last step adds up what it found for each book.

The last rounds of pictures are kept apart to see how good it is. It has never seen those. Writes static/assets/spines.onnx.
"""
import argparse
import io
import json
import time
from pathlib import Path

import cv2
import numpy as np
import torch
from torch import nn

from server.cell import SLOTS
from server.kinematics import rotation, translation
from server.planner import Planner
from server.spines import MODEL, SIZE, SURE, SpineReader, corners_in, cut_out, to_input
from server.vision import READING_DISTANCE, SPINE_DIRECTIONS, SPINES, Vision

NUMERALS = ("", "II", "III", "IV", "V", "VI", "VII", "VIII")
KEPT = 7        # rounds to check with
BATCH = 64


def load(folder):
    """All cut-outs, with the number of the book or 0, the round and the kind of view."""
    robot, camera = Planner().robot, Vision().cameras["wrist"]
    patches, labels, rounds, kinds = [], [], [], []
    for view in json.loads((folder / "views.json").read_text()):
        image, belief = cv2.imread(str(folder / f"{view['name']}.jpg")), view["belief"]
        tool = translation((*belief[:2], 0)) @ rotation((0, 0, 1), belief[2]) @ robot.tcp(np.array(view["q"]))
        depth = ((SPINES - tool[:3, 3]) @ tool[:3, :3] - camera.position) @ camera.axes[2]
        facing = SPINE_DIRECTIONS @ (tool[:3, :3] @ camera.axes[2]) > 0.5
        for i in np.flatnonzero((depth > 0.1) & (depth < READING_DISTANCE) & facing):
            pixels = corners_in(camera, tool, SLOTS[i].position, SLOTS[i].yaw)
            if pixels is not None:
                patches.append(cut_out(image, pixels))
                labels.append(view["places"].get(str(i), 0))
                rounds.append(view["round"])
                kinds.append(view["kind"])
    return np.stack(patches), np.array(labels), np.array(rounds), np.array(kinds)


def features_of(books):
    """For each book, and before them for no book, what the network has to find: (subject, volume, colour), as columns of its findings. Column 0 is for no book."""
    parts = []
    for book in books:
        subject, _, numeral = book["title"].rpartition(" ")
        parts.append((subject, numeral) if subject and numeral in NUMERALS else (book["title"], ""))
    kinds = [sorted({subject for subject, _ in parts}), list(NUMERALS), sorted({book["color"] for book in books})]
    starts = np.cumsum([1, *map(len, kinds)])
    found = [[kind.index(value) + start for kind, start, value in zip(kinds, starts, (*part, book["color"]))] for part, book in zip(parts, books)]
    assert len(set(map(tuple, found))) == len(books), "two books look the same"
    return np.array(found), starts.tolist()


class Sum(nn.Module):
    """From how likely each subject, volume and colour is to how likely each book is."""

    def __init__(self, features, starts):
        super().__init__()
        self.starts = starts
        which = torch.zeros(starts[-1], len(features) + 1)
        which[0, 0] = 1
        for book, columns in enumerate(features, 1):
            which[torch.tensor(columns), book] = 1
        self.register_buffer("which", which)

    def forward(self, x):
        parts = [x[:, a:b].log_softmax(dim=1) for a, b in zip(self.starts, self.starts[1:])]
        return torch.cat([x[:, :1], *parts], dim=1) @ self.which


def network(features, starts):
    def layer(before, after):
        return [nn.Conv2d(before, after, 3, padding=1, bias=False), nn.BatchNorm2d(after), nn.ReLU()]
    return nn.Sequential(
        *layer(3, 16), nn.MaxPool2d(2), *layer(16, 32), nn.MaxPool2d(2), *layer(32, 64), nn.MaxPool2d(2), *layer(64, 96), nn.MaxPool2d(2),
        nn.Flatten(), nn.Dropout(0.2), nn.Linear(96 * (SIZE[0] // 16) * (SIZE[1] // 16), 192, bias=False), nn.BatchNorm1d(192), nn.ReLU(), nn.Dropout(0.2),
        nn.Linear(192, starts[-1]), Sum(features, starts))


def vary(x):
    """The same cut-outs in another light, a little moved, blurred, and with something in front."""
    n = len(x)
    turn = torch.eye(2, 3).repeat(n, 1, 1) + torch.randn(n, 2, 3) * torch.tensor([[0.03, 0.03, 0.04], [0.03, 0.03, 0.06]])
    x = nn.functional.grid_sample(x, nn.functional.affine_grid(turn, x.shape, align_corners=False), padding_mode="border", align_corners=False)
    light = (x + 1) / 2
    light = light * (0.7 + 0.6 * torch.rand(n, 1, 1, 1)) * (0.94 + 0.12 * torch.rand(n, 3, 1, 1)) + 0.1 * (torch.rand(n, 1, 1, 1) - 0.5)
    blurred = nn.functional.avg_pool2d(light, 3, 1, 1)
    light = light + torch.rand(n, 1, 1, 1) * (blurred - light) + 0.02 * torch.randn_like(light)
    for i in torch.randperm(n)[:n // 3].tolist():
        w, h = int(torch.randint(10, 45, ())), int(torch.randint(10, 40, ()))
        left, top = int(torch.randint(0, SIZE[0] - w, ())), int(torch.randint(0, SIZE[1] - h, ()))
        light[i, :, top:top + h, left:left + w] = torch.rand(()) * 0.6
    return light.clamp(0, 1) * 2 - 1


def train(x, y, epochs, features, starts):
    torch.manual_seed(1)
    model = network(features, starts)
    columns = torch.from_numpy(features)
    steps = epochs * (len(x) // BATCH)
    optimizer = torch.optim.AdamW(model.parameters(), 2e-3, weight_decay=0.01)
    schedule = torch.optim.lr_scheduler.OneCycleLR(optimizer, 3e-3, total_steps=steps)
    began = time.time()
    for epoch in range(epochs):
        model.train()
        total = 0
        for chosen in torch.randperm(len(x))[:len(x) // BATCH * BATCH].split(BATCH):
            # As floats all of them together would fill the memory.
            found, books = model[:-1](vary(torch.from_numpy(to_input(x[chosen])))), y[chosen]
            loss = nn.functional.cross_entropy(model[-1](found), books)
            filled = books > 0
            for k, (a, b) in enumerate(zip(starts, starts[1:])):
                loss = loss + nn.functional.cross_entropy(found[filled, a:b], columns[books[filled] - 1, k] - a)
            optimizer.zero_grad()
            loss.backward()
            optimizer.step()
            schedule.step()
            total += loss.item() * BATCH
        if epoch % 3 == 2 or epoch == epochs - 1:
            print(f"Epoch {epoch + 1}: loss {total / len(x):.3f}, {time.time() - began:.0f} s", flush=True)
    return model.eval()


def save(model):
    file = io.BytesIO()
    torch.onnx.export(model, torch.zeros(1, 3, SIZE[1], SIZE[0]), file, input_names=["spines"], output_names=["scores"],
                      dynamic_axes={"spines": {0: "n"}, "scores": {0: "n"}}, opset_version=13, dynamo=False)
    MODEL.write_bytes(file.getvalue())


def report(patches, labels, kinds):
    """How good the saved network is, run the way the server does."""
    reader, scores = SpineReader().network, []
    for start in range(0, len(patches), 64):
        reader.setInput(to_input(list(patches[start:start + 64])))
        scores.append(reader.forward().copy())
    scores = np.vstack(scores)
    chances = np.exp(scores - scores.max(axis=1, keepdims=True))
    chances /= chances.sum(axis=1, keepdims=True)
    guess, sure = chances.argmax(axis=1), chances.max(axis=1)
    for kind in ("shelf", "close"):
        mine = kinds == kind
        right, certain = (guess == labels)[mine], sure[mine] >= SURE
        print(f"{kind}: {mine.sum()} cut-outs, {right.mean():.2%} right. Sure of {certain.mean():.2%}, of those {(~right[certain]).sum()} wrong")
    return guess, sure


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--epochs", type=int, default=15)
    parser.add_argument("--folder", type=Path, default=Path("training"))
    args = parser.parse_args()
    patches, labels, rounds, kinds = load(args.folder)
    new = rounds > rounds.max() - KEPT
    print(f"{(~new).sum()} cut-outs to learn from, {new.sum()} to check with")
    books = json.loads((args.folder / "books.json").read_text())
    save(train(patches[~new], torch.from_numpy(labels[~new]).long(), args.epochs, *features_of(books)))
    print(f"{MODEL.name}: {MODEL.stat().st_size / 1e6:.1f} MB")
    report(patches[new], labels[new], kinds[new])
