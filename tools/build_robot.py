"""Converts the UR5e and Robotiq 2F-85 models of MuJoCo Menagerie. The results are committed.

    python tools/build_robot.py path/to/universal_robots_ur5e path/to/robotiq_2f85

Writes static/assets/ur5e/robot.glb (the looks, simplified) and robot.json (links, joints, collision hulls).
Get the folders from https://github.com/google-deepmind/mujoco_menagerie.
"""
import json
import shutil
import struct
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

import numpy as np

OUT = Path(__file__).parent.parent / "static" / "assets" / "ur5e"
CELL = 0.0016           # m, corners closer than about this are merged
HULL_DIRECTIONS = 220   # the more, the closer the hull
# The gripper moves like a parallelogram: what its coupler joints would do under load is left out.
FIXED_JOINTS = ("right_coupler_joint", "left_coupler_joint")
SPEED, ACCELERATION = 1.6, 3.0  # rad/s and rad/s2, about half of what the real arm can do


def numbers(text, default):
    return np.array([float(v) for v in text.split()]) if text else np.array(default, float)


def matrix(element):
    w, x, y, z = (q := numbers(element.get("quat"), (1, 0, 0, 0))) / np.linalg.norm(q)
    t = np.eye(4)
    t[:3, :3] = [[1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
                 [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
                 [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]]
    t[:3, 3] = numbers(element.get("pos"), (0, 0, 0))
    return t


def read_mesh(path):
    """Triangles as an n x 3 x 3 array, in metres."""
    if path.suffix == ".stl":
        data = path.read_bytes()
        count, = struct.unpack_from("<I", data, 80)
        records = np.frombuffer(data, np.dtype([("v", "<f4", (4, 3)), ("a", "<u2")]), count, 84)
        return records["v"][:, 1:].astype(float) * 0.001
    vertices, faces = [], []
    for line in path.read_text().splitlines():
        kind, *rest = line.split() or [""]
        if kind == "v":
            vertices.append([float(v) for v in rest[:3]])
        elif kind == "f":
            corners = [int(c.split("/")[0]) - 1 for c in rest]
            faces += [(corners[0], a, b) for a, b in zip(corners[1:], corners[2:])]
    return np.array(vertices)[np.array(faces)]


def simplify(triangles):
    """Merges corners that share a small cell. Returns (vertices, faces)."""
    points = triangles.reshape(-1, 3)
    _, index = np.unique(np.round(points / CELL).astype(int), axis=0, return_inverse=True)
    index = index.ravel()
    vertices = np.stack([np.bincount(index, points[:, k]) for k in range(3)], 1) / np.bincount(index)[:, None]
    faces = index.reshape(-1, 3)
    faces = faces[(faces[:, 0] != faces[:, 1]) & (faces[:, 1] != faces[:, 2]) & (faces[:, 2] != faces[:, 0])]
    _, first = np.unique(np.sort(faces, axis=1), axis=0, return_index=True)
    faces = faces[np.sort(first)]
    used, faces = np.unique(faces, return_inverse=True)
    return vertices[used], faces.reshape(-1, 3)


def hull_corners(points):
    """The points furthest out in many directions: corners of a polyhedron just inside the convex hull."""
    k = np.arange(HULL_DIRECTIONS) + 0.5
    z, turn = 1 - 2 * k / HULL_DIRECTIONS, np.pi * (1 + 5 ** 0.5) * k
    directions = np.stack([np.sqrt(1 - z * z) * np.cos(turn), np.sqrt(1 - z * z) * np.sin(turn), z])
    directions = np.hstack([directions, np.eye(3), -np.eye(3)])
    return points[np.unique((points @ directions).argmax(axis=0))]


class Glb:
    def __init__(self):
        self.data = b""
        self.json = {"asset": {"version": "2.0"}, "scene": 0, "scenes": [{"nodes": []}], "nodes": [], "meshes": [],
                     "materials": [], "accessors": [], "bufferViews": [], "buffers": []}

    def accessor(self, array, kind, component, target, **extra):
        raw = array.tobytes()
        self.json["bufferViews"].append({"buffer": 0, "byteOffset": len(self.data), "byteLength": len(raw), "target": target})
        self.data += raw + b"\0" * (-len(raw) % 4)
        self.json["accessors"].append({
            "bufferView": len(self.json["bufferViews"]) - 1, "componentType": component, "count": array.size // (3 if kind == "VEC3" else 1),
            "type": kind, **extra})
        return len(self.json["accessors"]) - 1

    def add(self, name, parts):
        primitives = []
        for (vertices, faces), color in parts:
            linear = [round(c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4, 5) for c in color[:3]]
            material = {"pbrMetallicRoughness": {"baseColorFactor": [*linear, 1], "metallicFactor": 0.15, "roughnessFactor": 0.5}}
            if material not in self.json["materials"]:
                self.json["materials"].append(material)
            vertices = vertices.astype("<f4")
            primitives.append({
                "attributes": {"POSITION": self.accessor(vertices, "VEC3", 5126, 34962, min=vertices.min(0).tolist(), max=vertices.max(0).tolist())},
                "indices": self.accessor(faces.ravel().astype("<u4"), "SCALAR", 5125, 34963),
                "material": self.json["materials"].index(material)})
        self.json["meshes"].append({"primitives": primitives})
        self.json["nodes"].append({"name": name, "mesh": len(self.json["meshes"]) - 1})
        self.json["scenes"][0]["nodes"].append(len(self.json["nodes"]) - 1)

    def save(self, path):
        self.json["buffers"] = [{"byteLength": len(self.data)}]
        text = json.dumps(self.json, separators=(",", ":")).encode()
        text += b" " * (-len(text) % 4)
        path.write_bytes(struct.pack("<4sII", b"glTF", 2, 28 + len(text) + len(self.data))
                         + struct.pack("<I4s", len(text), b"JSON") + text
                         + struct.pack("<I4s", len(self.data), b"BIN\0") + self.data)


links = []  # {name, parent, matrix, joint?, parts}


def read_body(body, folder, colors, parent, offset):
    """Adds `body` and what hangs on it. Bodies without a joint become part of their parent."""
    here = offset @ matrix(body)
    joint = body.find("joint")
    name = body.get("name")
    if name == "base_mount":
        name = "gripper"
    elif joint is not None and joint.get("name") in FIXED_JOINTS:
        joint = None
    if parent is None or joint is not None or name == "gripper":
        link = {"name": name, "parent": parent and parent["name"], "matrix": here, "parts": []}
        links.append(link)
        parent, here = link, np.eye(4)
        if joint is not None:
            kind, hinge = joint.get("class"), joint.get("name")
            link["joint"] = {"name": hinge}
            if kind in ("driver", "spring_link", "follower"):
                # These turn with the gripper: +1 or -1 times its angle, about the pivot.
                link["joint"] |= {"axis": [1, 0, 0], "gripper": -1 if kind == "follower" else 1,
                                  "pivot": [0, -0.018, 0.0065] if kind == "follower" else [0, 0, 0]}
            else:
                limit = 3.1415 if kind == "size3_limited" else 6.28319
                link["joint"] |= {"axis": numbers(joint.get("axis"), (0, 1, 0)).tolist(), "lower": -limit, "upper": limit,
                                  "max_velocity": SPEED, "max_acceleration": ACCELERATION}
    for geom in body.findall("geom"):
        if geom.get("class") != "visual":
            continue
        path = next(folder.glob(f"assets/{geom.get('mesh')}.*"))
        triangles = read_mesh(path)
        local = here @ matrix(geom)
        triangles = triangles @ local[:3, :3].T + local[:3, 3]
        parent["parts"].append((simplify(triangles), colors.get(geom.get("material"), (0.6, 0.6, 0.6))))
    for child in body.findall("body"):
        read_body(child, folder, colors, parent, here)
    site = body.find("site")
    return parent, here @ matrix(site) if site is not None else None


def read_model(folder, file, parent, offset):
    root = ET.parse(folder / file).getroot()
    colors = {m.get("name"): numbers(m.get("rgba"), ()) for m in root.iter("material") if m.get("rgba")}
    read_body(root.find("worldbody/body"), folder, colors, parent, offset)
    return root


arm_folder, gripper_folder = map(Path, sys.argv[1:3])
arm = read_model(arm_folder, "ur5e.xml", None, np.eye(4))
flange = matrix(next(s for s in arm.iter("site") if s.get("name") == "attachment_site"))
gripper = read_model(gripper_folder, "2f85.xml", links[-1], flange)
base = gripper.find("worldbody/body/body")
pinch = matrix(base) @ matrix(base.find("site"))
# The tool frame: x points out of the gripper, y from one finger to the other.
pinch = pinch @ np.array([[0, 0, -1, 0], [0, 1, 0, 0], [1, 0, 0, 0], [0, 0, 0, 1]], float)

OUT.mkdir(exist_ok=True)
glb, data = Glb(), []
for link in links:
    glb.add(link["name"], link["parts"])
    corners = hull_corners(np.vstack([vertices for (vertices, _), _ in link["parts"]]))
    entry = {"name": link["name"], "parent": link["parent"], "matrix": np.round(link["matrix"], 7).tolist()}
    if "joint" in link:
        entry["joint"] = link["joint"]
    data.append(entry | {"hull": np.round(corners, 4).tolist()})
glb.save(OUT / "robot.glb")
(OUT / "robot.json").write_text(json.dumps({
    "links": data, "tcp": {"link": "gripper", "matrix": np.round(pinch, 7).tolist()}}, separators=(",", ":")) + "\n")
shutil.copy(arm_folder / "LICENSE", OUT / "LICENSE-ur5e")
shutil.copy(gripper_folder / "LICENSE", OUT / "LICENSE-robotiq_2f85")
print(f"{len(links)} links, {sum(len(f) for l in links for (_, f), _ in l['parts'])} triangles, "
      f"{(OUT / 'robot.glb').stat().st_size / 1e6:.1f} MB")
for link in data:
    print(link["name"], "<-", link["parent"], len(link["hull"]), link.get("joint", {}).get("name"))
