# Pick-Place-Robot

A UR5e robot arm on a wheeled base carries books between a table and three storage racks around a room, in an HTML page with a Python server.
It finds the books by their ArUco tags with simulated cameras. It started as a port of the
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

## The cell

The robot drives on two wheels, so it turns on the spot and goes straight. It has a parking place at the table and one in front
of each rack, marked on the floor. It folds the arm before it drives, and the arm only works while the robot is parked.

Each rack has five shelves with room for four books each, 60 places in all. Books stand in the racks with the spine out. On the table they stand, or lie in piles of up to five.

The gripper (Robotiq 2F-85) holds a standing book by its covers, from the spine side. A book in a pile is too wide for it,
so there is a suction cup on its side. That takes the top book by its cover and stands it up on the table,
and then the fingers take it to the rack. On the way back it goes in reverse.

- **All to racks** and **All to table** move every book. The button beside a book moves just that one.
- The **Drive to** buttons send the robot to a parking place. **Go home** brings it back to the table.
- Books go to the emptiest rack unless you choose one.
- Books go back to the table in piles, or standing if you choose so.
- Drag a book to move it on the table, onto a pile, or out of a rack. Only the top book of a pile can move.
- A book is skipped, with the reason, if its spine faces away from the robot or a neighbour leaves no room for the gripper.

Sizes and places are in `static/assets/cell.json`, which the page and the server both read. Restart the server after a change.
To put a rack elsewhere, change its `position` (the middle of its front, x and y) and `angle` (the direction one faces when looking
into it). Keep 0.6 m free around its parking place and the way there. Racks can also be added or taken away.

## How the cameras work

Every book has a tag (4x4_50) on its top edge and the same one on its spine. Its covers have tags of their own.

1. The camera **above the table** sends its picture to `POST /api/detect`. `server/vision.py` finds the tags with OpenCV.
   The camera's position and lens are known (`static/assets/camera.json`) and so is a book's height, so each tag's
   pixels give the book's position and direction. The page shows how far off that is.
   In a pile it sees only the top book. How large the tag looks tells how high the pile is.
2. The camera **on the gripper** reads the spine before the fingers grip a book, so it never takes the wrong one,
   and again after it has put the book down.
3. The page keeps a list of what the robot put where. The camera above the table cannot see into the racks.

The planner gets these positions, never the simulator's own. `tools/make_tags.py` draws the tags.

## How it is built

| Part | Where |
|---|---|
| Kinematics (exact inverse), motion planning (RRT-Connect), timing | `server/kinematics.py`, `server/planner.py` (numpy) |
| Driving: shortest way around the table and the racks | `server/drive.py` |
| Places and collision boxes | `server/cell.py` |
| Tag detection | `server/vision.py` (OpenCV) |
| Web server | `server/app.py` (aiohttp) |
| 3D view | `static/js/viewer.js`, `robot.js`, `cell.js` (three.js) |
| Physics, gripper, playing a plan | `static/js/simulation.js` (Rapier) |
| Cameras and controls | `static/js/camera.js`, `main.js` |
| Messaging demo of the original tutorials | `/messaging`, `static/js/messaging.js` |
| Conversion of the robot model | `tools/build_robot.py` |

Units are metres and radians. The origin is on the floor where the robot parks at the table. x points from there to the table, y to the left, z up.

Good to know:

- The planner keeps the arm, the gripper and the carried book clear of the table, the racks, the other books and the arm itself.
- Once the fingers or the suction cup touch a book it is attached to the gripper until the gripper opens. Friction is not simulated.
- The base always knows exactly where it is. A real one would have to measure that, and correct for it at each rack.
- Joint speeds are limited to about half of what a real UR5e can do. This is a simulation, not a controller for a real robot.

## API

`POST /api/plan` with `{"joints": [6 angles], "base": [x, y, heading], "take": place, "put": place, "others": [place, ...]}`
returns `{"stages": [{"name", "points": [{"t", "q"}], "gripper": "close" | "open" | "suck" | "release" | null}], "flat"}`.
A place is `{"slot": 0-59}` in a rack, `{"spot": 0-4}` on the table, or `{"position": [x, y, z], "yaw": a, "flat": f}`:
a book's centre, the direction from its spine to its opening edge, and for a book that lies which cover is up, `"front"` or `"back"`.
For `put` that may be `"any"`; the answer's `flat` tells which it became. One move cannot take a lying book into a rack. `others` are the books to stay clear of.
Without `base` the robot is at the table.
The points of a `drive` stage also have a `"base"`.
Without `take` and `put` it folds the arm, and drives to `"parking"` if that is given: `"table"` or the name of a rack. It answers 400 for malformed input and 422 when there is no motion,
with an `error` text and a `target` (`"take"`, `"put"` or null) that says which place is the trouble.

`POST /api/detect?view=table` with a 1280 x 960 JPEG or PNG returns
`{"detections": [{"id", "name", "corners", "position", "yaw", "flat", "level", "on_table"}]}`.
`view=wrist` takes 640 x 480 and returns only `id`, `name` and `corners`.

`POST /api/color` (`{}` or `{"rgb": [r, g, b]}`) recolours the cube on every open messaging page.
`GET /api/objects/Cube/pose` asks the newest messaging page where its cube is.

## Licence

Copyright (C) 2027 Bagus Arjanto. Licensed under the [GNU General Public License v3.0](LICENSE).

Parts by others keep their own licences. The robot and gripper models (`static/assets/ur5e`) were converted from
[MuJoCo Menagerie](https://github.com/google-deepmind/mujoco_menagerie), © ROS-Industrial, BSD; see the licence files there.
three.js (MIT) and Rapier (Apache 2.0) are in `static/vendor`, so the page works offline.
