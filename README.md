# Pick-Place-Robot

A Niryo One robot arm picks up a cube and places it, in an HTML page with a Python server. It is a port of the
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
- **Obstacles.** The planner avoids the table and the robot's base. The original planned without the table.
- **Holding the cube.** Once both fingers touch the cube it is attached to the gripper until the gripper opens.
  The original relied on friction.
- **Reach.** Joint 1 turns 175° each way, so a strip a few degrees wide directly behind the robot cannot be reached.
- **Left out.** Driving a real Niryo One (tutorial part 4) needs the robot's ROS driver. Its gentler placing motion
  is available as "Lower the cube before letting go".

## API

`POST /api/plan` with `{"joints": [6 angles], "pick": [x, y, z], "pick_yaw": 0, "place": [x, y, z], "place_yaw": 0, "gentle": false}`
returns `{"stages": [{"name", "points": [{"t", "q"}], "gripper": "close" | "open" | null}]}`.
It answers 400 for malformed input and 422 with an `error` text when there is no motion.

`POST /api/color` (`{}` or `{"rgb": [r, g, b]}`) recolours the cube on every open messaging page.
`GET /api/objects/Cube/pose` asks the newest messaging page where its cube is.

## Licence

Copyright (C) 2027 Bagus Arjanto. Licensed under the [GNU General Public License v3.0](LICENSE).

Parts by others keep their own licences. The robot model (`static/assets/niryo_one`) is © Niryo, GPLv3. The table and the cube come from Unity Robotics Hub,
© Unity Technologies, Apache 2.0, converted to GLB. three.js (MIT) and Rapier (Apache 2.0) are in
`static/vendor`, so the page works offline. `tools/` holds the scripts that converted the original model files.
