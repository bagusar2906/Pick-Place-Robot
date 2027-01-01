"""One-off conversion of the original robot assets into what the web app uses.

    python build_assets.py <niryo_one.urdf> <joint_limits.yaml> <output dir>

Writes robot.json (kinematics, limits, convex hulls) and one compact GLB per
link. The results are committed, so this is only needed if the source model
changes. Needs: numpy scipy trimesh pycollada pyyaml
"""
import json
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

import numpy as np
import trimesh
import yaml

GRIPPER_COLOR = np.array([0.16, 0.16, 0.17])


def vec(text, default=(0, 0, 0)):
    return [float(v) for v in text.split()] if text else list(default)


def srgb_to_linear(c):
    c = np.asarray(c, float)
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)


def convert_dae(path):
    """Merge the hundreds of sub-meshes into one vertex-coloured mesh."""
    verts, normals, colors, faces, offset = [], [], [], [], 0
    for g in trimesh.load(path).dump():
        material = getattr(g.visual, "material", None)
        rgba = np.asarray(material.main_color, float) / 255
        verts.append(g.vertices)
        normals.append(g.vertex_normals)
        colors.append(np.tile(srgb_to_linear(rgba[:3]), (len(g.vertices), 1)))
        faces.append(g.faces + offset)
        offset += len(g.vertices)
    packed = np.hstack([np.vstack(verts).round(6), np.vstack(normals).round(3), np.vstack(colors).round(4)])
    unique, inverse = np.unique(packed, axis=0, return_inverse=True)
    rgba = np.hstack([unique[:, 6:9], np.ones((len(unique), 1))])
    return trimesh.Trimesh(
        unique[:, :3], inverse.reshape(-1)[np.vstack(faces)], vertex_normals=unique[:, 3:6],
        vertex_colors=(rgba * 255).round().astype(np.uint8), process=False), True


def convert_stl(path, scale):
    mesh = trimesh.load(path)
    mesh.apply_scale(scale)
    rgba = np.append(srgb_to_linear(GRIPPER_COLOR), 1)
    mesh.visual.vertex_colors = np.tile((rgba * 255).round().astype(np.uint8), (len(mesh.vertices), 1))
    return mesh, False  # no normals: the loader then shades it flat, which suits CAD parts


def main(urdf, limits_file, out):
    urdf, out = Path(urdf), Path(out)
    limits = yaml.safe_load(Path(limits_file).read_text())["joint_limits"]
    root = ET.parse(urdf).getroot()
    locate = lambda uri: urdf.parent / uri.replace("package://", "")

    links = {}
    for link in root.findall("link"):
        name, entry = link.get("name"), {}
        visual, collision = link.find("visual//mesh"), link.find("collision//mesh")
        if visual is not None:
            src = locate(visual.get("filename"))
            scale = vec(visual.get("scale"), (1, 1, 1))[0]
            mesh, with_normals = convert_dae(src) if src.suffix == ".dae" else convert_stl(src, scale)
            (out / f"{name}.glb").write_bytes(mesh.export(file_type="glb", include_normals=with_normals))
            entry["mesh"] = f"{name}.glb"
        if collision is not None:
            mesh = trimesh.load(locate(collision.get("filename")))
            mesh.apply_scale(vec(collision.get("scale"), (1, 1, 1))[0])
            points = mesh.convex_hull.vertices.round(3)
            entry["hull"] = np.unique(points, axis=0).tolist()
        links[name] = entry

    joints = []
    for joint in root.findall("joint"):
        child = joint.find("child").get("link")
        origin = joint.find("origin")
        # The URDF uses the name hand_tool_joint twice.
        name = "gripper_base_joint" if child == "gripper_base" else joint.get("name")
        entry = {
            "name": name, "type": joint.get("type"),
            "parent": joint.find("parent").get("link"), "child": child,
            "xyz": vec(origin.get("xyz")), "rpy": vec(origin.get("rpy")),
        }
        if entry["type"] != "fixed":
            axis, limit = joint.find("axis"), joint.find("limit")
            entry["axis"] = vec(axis.get("xyz")) if axis is not None else [1.0, 0.0, 0.0]
            entry["lower"], entry["upper"] = float(limit.get("lower")), float(limit.get("upper"))
            if name in limits:
                entry["max_velocity"] = limits[name]["max_velocity"]
                entry["max_acceleration"] = limits[name]["max_acceleration"]
        joints.append(entry)

    robot = {
        "name": root.get("name"), "links": links, "joints": joints,
        "arm_joints": [f"joint_{i}" for i in range(1, 7)],
        # Grip point between the finger tips, in the tool_link frame. Tool +x points out of the gripper.
        "tcp": {"link": "tool_link", "xyz": [0.0708, -0.0006, -0.0088]},
    }
    (out / "robot.json").write_text(json.dumps(robot, separators=(",", ":")), newline="\n")


if __name__ == "__main__":
    main(*sys.argv[1:])
