# Pick-Place-Robot

A Niryo One robot arm finds tagged cubes with a simulated overhead camera and puts them in a tray, in an HTML page
with a Python server. It started as a port of the
pick-and-place tutorial from [Unity Robotics Hub](https://github.com/Unity-Technologies/Unity-Robotics-Hub),
and needs neither Unity nor ROS.

## Run it

Needs Python 3.11 or newer. In PowerShell, from this folder:

```powershell
python -m venv .venv
.venv\Scripts\pip install -r requirements.txt
.venv\Scripts\python -m server.app
```

On Linux or macOS use `.venv/bin/` instead of `.venv\Scripts\`. Then open <http://localhost:8080>.
`--port` and `--host` change the address. The server has no login, so keep it on `127.0.0.1` unless you trust the network.

Tests: `pip install -r requirements-dev.txt`, then `python -m pytest`.

## How the camera works

1. The page renders the scene from the overhead camera and sends the picture to `POST /api/detect`.
2. `server/vision.py` finds the ArUco tags (4x4_50) with OpenCV. The camera's position and lens are known
   (`static/assets/camera.json`), so each tag's pixels give its place on the table.
3. The planner gets those positions, never the simulator's own. The page shows the difference as "off by".
4. If a cube is hidden behind the parked arm, the arm swings aside for a second look.
   Afterwards the camera checks that the cube is in the tray.

The tags are on the cubes' top faces only, so a cube that has tipped over is not seen.
To change the camera, edit `camera.json` and restart the server. `tools/make_tags.py` draws the tags.

## What replaced what

| Original | Here |
|---|---|
| Unity scene, URDF importer | three.js: `static/js/viewer.js`, `robot.js` |
| Unity physics, `TrajectoryPlanner.cs`, `TargetPlacement.cs` | Rapier and `static/js/simulation.js` |
| MoveIt and `mover.py` | `server/planner.py`, `server/kinematics.py` (numpy) |
| ROS topics and services, ROS-TCP-Connector | HTTP and a WebSocket: `server/app.py` |
| ROS–Unity integration tutorials | `/messaging` page, `static/js/messaging.js` |
| `niryo_one.urdf`, `joint_limits.yaml` | `static/assets/niryo_one/robot.json` |

Units are metres and radians. x points forward from the robot, y to its left, z up. The table top is at z = 0.63.

## How it differs from the original

- **Grip point.** The original aims the tool flange, which puts the finger tips about 16 mm inside the table.
  Here the point between the finger tips goes to the cube.
- **Obstacles.** The planner avoids the table, the robot's base and the other cubes. The original ignored them all.
- **Placing.** The arm always lowers the cube. The original dropped it from 5 cm, which is too loose for a tray.
- **Holding the cube.** Once both fingers touch the cube it is attached to the gripper until the gripper opens.
  The original relied on friction.
- **Reach.** Joint 1 turns 175° each way, so a strip a few degrees wide directly behind the robot cannot be reached.
- **Left out.** Driving a real Niryo One (tutorial part 4), which needs the robot's ROS driver.

## API

`POST /api/plan` with `{"joints": [6 angles], "pick": [x, y, z], "pick_yaw": 0, "place": [x, y, z], "place_yaw": 0}`
returns `{"stages": [{"name", "points": [{"t", "q"}], "gripper": "close" | "open" | null}]}`.
Optional: `"gentle": true` lowers the cube before letting go, `"obstacles": [[x, y], ...]` are other cubes to avoid,
and `"return_home": true` ends with the arm parked. It answers 400 for malformed input and 422 with an `error` text when there is no motion.

`POST /api/detect` with a 1280 x 960 JPEG or PNG from the overhead camera returns
`{"detections": [{"id", "name", "corners", "position", "yaw", "on_table"}]}`.

`POST /api/color` (`{}` or `{"rgb": [r, g, b]}`) recolours the cube on every open messaging page.
`GET /api/objects/Cube/pose` asks the newest messaging page where its cube is.

## Licence

Copyright (C) 2027 Bagus Arjanto. Licensed under the [GNU General Public License v3.0](LICENSE).

Parts by others keep their own licences. The robot model (`static/assets/niryo_one`) is © Niryo, GPLv3. The table comes from Unity Robotics Hub,
© Unity Technologies, Apache 2.0, converted to GLB. three.js (MIT) and Rapier (Apache 2.0) are in
`static/vendor`, so the page works offline. `tools/` holds the scripts that converted the original model files.
