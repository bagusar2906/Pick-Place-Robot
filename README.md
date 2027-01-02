# Pick-Place-Robot

Two UR5e robot arms on wheeled bases carry books between two tables and eight wooden bookcases around a room, in an HTML page with a Python server.
They find the books, and their own place in the room, by ArUco tags with simulated cameras.

## Run it

Needs Python 3.11 or newer. In PowerShell, from this folder:

```powershell
python -m venv .venv
.venv\Scripts\pip install -r requirements.txt
.venv\Scripts\python -m server.app
```

On Linux or macOS use `.venv/bin/` instead of `.venv\Scripts\`. Then open <http://localhost:8080>.
The server needs Chrome, Edge or Chromium on the same computer, and runs the room in it without a window. It finds the usual ones. `--browser` and a path names another.

`--port` and `--host` change the address. The server has no login, so keep it on `127.0.0.1` unless you trust the network.

Tests: `pip install -r requirements-dev.txt`, then `python -m pytest`.

## The cell

A robot drives on two wheels, so it turns on the spot and goes straight. There is a parking place at each table and one in front
of each rack. It folds the arm before it drives, and the arm only works while the robot is parked.

The main table is in front of where the first robot starts, the side table along the wall to its left.
There are eight bookcases (racks), always two side by side: on the left, on the right, and in two rows at the back. Those further from the main table are called "far":
left, far left, right, far right, back left, back right, far back left and far back right. To get to the second row, the robots have to drive around the first one
into the aisle between them, 2.2 m wide. Each rack has five shelves with room for six books each, 240 places in all. At the start 232 are filled. The other
eight books lie on the tables, five on the main one and three on the side table. Books are 30 to 45 mm thick. They stand in the racks with the spine out. The gaps between them
are for the gripper's fingers. On a table books stand, or lie in piles of up to 22 cm.

The gripper (Robotiq 2F-85) holds a standing book by its covers, from the spine side. A book in a pile is too wide for it,
so there is a suction cup on its side. That takes the top book by its cover and stands it up on the table,
and then the fingers take it to the rack. On the way back it goes in reverse.

- **Ask the robot** takes requests in plain words, see below.
- **Fill the racks** puts away every book on the tables. **Bring 5 books** fetches some from anywhere in the racks. The button beside a book moves just that one.
- **Robots** sets whether there are two or one. This starts the scene afresh. Of two, the chosen one shows its cameras, plan and joints, and does what takes only one.
- The **Drive to** buttons send the chosen robot to a parking place. **Go home** brings it back to the main table.
- **Push the robot** shoves it a little without it noticing. Then see how it finds its place again.
- **Take stock** looks at every shelf and table and corrects the robot's list of books. **Mix up books** moves some without the robot knowing.
- **Sort** puts the books of one rack, or of all, in order by title or colour.
- Books go to the emptiest rack unless you choose one.
- Books are brought to any table unless you choose one. They are left there in piles, or standing if you choose so.
- Everything on the page works while the robots do. A job waits for those before it, and the page lists what comes next. **Stop** drops them all, and so does a job that fails.
  The button beside a book turns into **Cancel** until that book's move is done. It ends or drops only that move, and the other robot goes on.
  A robot that had the book in its gripper by then holds it until you press **Open gripper** or **Let go** with that robot chosen. Then it takes the next one.
  Moving the arm by hand, the gripper's button and **Reset scene** stop the robots first. A push comes when the robot drives with its arm folded.
- The pictures of the cameras can be dragged by their title. A click on it hides or shows one, **Hide cameras** all of them.
- Click a heading in the panel to fold that part, **Hide panel** to give the whole window to the scene. **Stop** stays in reach either way.
- The room runs on the server, see below. Close the page whenever you like: the robots go on with their jobs, and the page shows how far they are when you open it again.
  Several windows can be open at once, also on other computers. All show the same room, and share the chosen robot and where books go.
- The server keeps where everything is, what the robots know, their jobs and the layout of the page in `state.json`. `--state` names another file.
  So the work also goes on after a restart of the server. A robot that held a book then puts it on its tray first, or on the table if it hangs on the suction cup.
  **Reset scene** starts the room afresh, and so does a change in `cell.json` or in the number of robots.
- Point at a bookshelf to see its number, its name and how full it is. They are numbered in the order of `rack.sides` in `static/assets/cell.json`.
- Drag a book to move it on a table, to the other one, onto a pile, or out of a rack. Only the top book of a pile can move.
- A book is skipped, with the reason, if its spine faces away from the robot or a neighbour leaves no room for the gripper.

Sizes and places are in `static/assets/cell.json`, which the page and the server both read. Restart the server after a change.
That file is the robot's map. To put a rack elsewhere, change its `position` (the middle of its front, x and y) and `angle` (the direction one faces when looking
into it). Keep 0.6 m free around its parking place and the way there. Between the middles of two racks side by side leave 1 m, so that their tags do not hide each other. Tables are under `tables`: where the robot parks at each, and which way it faces there. Racks can also be added or taken away: list the new name in `AROUND` in
`server/sort.py`, and run `tools/make_tags.py` with a higher `COUNT` if there are more than eight. Every place gets a book, up to 299 of them.
`waiting` is where each robot goes to make room. Both places have to be 1.2 m from everything that a robot drives to.

## Two robots

They share the work of **Fill the racks**, **Bring 5 books**, **Take stock** and **Sort**, and what you ask for. Each takes books nobody else has taken,
up to its share, from a rack where the other one is not. They share one list of books. Moves of single books, asked for with the buttons beside them, wait in a queue from which
each robot takes its next one: first those where the other robot is not. The robot that has the book or stands at its rack goes before the other, then the chosen one.
They can be added while the robots are at it. A job for both, such as **Sort**, waits until those before it are done, and those after it wait for the job.

They tell each other where they are and where they want to go (`static/js/team.js`):

- Only one works at a parking place at a time. Of two racks side by side that goes for both, as the arms could touch.
- Only one drives at a time, at least 1.17 m from the middle of the other. That is room for both arms.
- Who has nothing to do and is in the way goes to its waiting place. If each wants to go where the other is, the second one does.
- A robot reserves the place in the rack that it takes a book to.

With two robots sorting everything takes a little more than half the time. At the tables each has one to itself, so they can load and unload at the same time:
when any table will do, a robot takes the one where the other is not.

## The library

The switch **Visitors borrow, return and read books** turns this on and off. It is off at first. With it on, people come in. They walk up to the far side of a table, hand in a book, ask for another one, or both. What they bring goes to
the racks, and what they want comes to their table (`static/js/library.js`). Somebody else comes in as soon as fewer errands are open than the robots
and two more, so the robots always have something to do. At most two people stand at each table, and no more come to one that has five books.

- About a third of them are readers. They come in through the side door of the reading room, take a book out of a rack themselves, sit down with it at the
  table there for about a minute, and leave it on the table. A robot drives in through the wide door and takes it back to a rack.
- A reader waits outside the side door until there is a rack where no robot works, and then no robot goes there until they have their book. Readers walk around the robots.
- Robots bring nothing to the reading table unless you name it, as in "bring the chess book to the reading table". At most two people read at a time.
- The text over each person's head, and the list in the panel, say what they want, borrowed, bring back, returned or read. The robots' cameras do not see that text.
- At first all borrow. The more books are lent, the more people bring one back. On average about ten are lent.
- The books that lie on the tables when you switch it on go to the racks too, to make space. Books that you ask for later stay where you have them brought.
- What people want goes before what only has to be put away, unless that has waited for a minute and a half.
- People reach onto a table only while no robot works there, as the robots rely on what they saw. Each looks at the table again when it gets there.
- Your own jobs go on as usual. One for all robots, such as **Sort**, waits for the errands before it, and the people wait for it.
- If the robots fail twice to bring a book, the person leaves without it. A robot that still holds a book after a failure puts it away by itself while the visitors are on.
- Switched off, all people leave and their waiting errands are dropped. The robots finish the book they are at, and your own jobs go on. Books that are lent stay away until you switch it on again, or press **Reset scene**.
- **Stop** switches it off too. **Cancel** beside a book sends away who waits for it.
- A book that is lent is on no list of the robots. The page says who has it. All this goes on after a restart of the server.

## Asking for books

Type what you want, such as "bring me the chess book", "put the physics books in the left rack", "bring me two red books",
"clear the side table, then go to the far back left rack" or "get book 12". Books go by title, number or colour. "The chess book" is the first
volume, "chess 2" the second and "the chess books" are all of them.

The server understands such requests by itself (`server/ask.py`). It only acts if it knows every word. That costs nothing and needs no internet.

### The foreman

For freer requests, such as "tidy up, but keep the red books on the side table" or "something for a rainy day, but nothing heavy", an AI can
lead the robots (`server/foreman.py`). It plans some steps, hears how each of them went, and changes the plan if something failed. It can only
have the robots move books, sort, take stock and drive, and the server checks every step: a wrong answer ends as a message, not in a shelf.
A request that is under way survives a restart of the server.

**Gemini** has a free tier. Create a key in [Google AI Studio](https://aistudio.google.com/apikey), then set it and restart the server in a new terminal:

```powershell
[Environment]::SetEnvironmentVariable('GEMINI_API_KEY', (Read-Host 'Key'), 'User')
```

Only requests that the rules do not understand are sent, along with the list of books (title, colour, place) and how the steps went. On the free
tier Google may use them to improve its products, and limits the requests per minute and day. AI Studio shows the limits. Each request takes a few.

**OpenAI** costs money: a request takes a few thousand tokens per step, well under a cent with the model that is set (`gpt-6-luna`). A ChatGPT subscription
is not the same as the API, which needs a key and credit of its own. Create a key at [platform.openai.com](https://platform.openai.com/api-keys) and set it:

```powershell
[Environment]::SetEnvironmentVariable('OPENAI_API_KEY', (Read-Host 'Key'), 'User')
```

Then, in a new terminal:

```powershell
.venv\Scripts\python -m server.app --ai openai
```

Without `--ai`, Gemini goes first if both have a key. OpenAI gets the same as Gemini does, and is asked not to store it.

**Ollama** runs a model on your own computer, so nothing leaves it. It is slower, above all without a graphics card, and plans less well.
Install [Ollama](https://ollama.com), then:

```powershell
ollama pull qwen3:4b
.venv\Scripts\python -m server.app --ai ollama
```

**Claude** reads such a request once and does not lead (`server/ask.py`). It costs a little per request. It is used if there is no key for Gemini or OpenAI, or with `--ai claude`:

```powershell
.venv\Scripts\pip install -r requirements-ai.txt
ant auth login   # or set ANTHROPIC_API_KEY, ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart
```

`--ai none` turns all of them off. `--model` chooses another model of Gemini, OpenAI or Ollama.

## Asking about the room

**Ask about the room** answers questions such as "what is lying on the side table?", "is any book in the left rack in the wrong place?" or "which book has lost its tag?"
(`server/question.py`). Gemini gets the pictures that the robots' cameras take at that moment, the list of books, and what the robots read from the tags. If that does not show the place in
question, a robot goes there as soon as the work in hand is done, and takes pictures of it, at most at three places for one question. Under the answer are the pictures that show it, with a yellow box around what it is about.

Which books stand where comes from the tags, as an AI easily mixes up 30 similar spines. What lies, leans, blocks or looks odd it sees in the pictures. It only answers and moves no books. It can be wrong, so look at the pictures.

This needs `GEMINI_API_KEY`, see above. `--ai openai`, `ollama`, `claude` and `none` keep Gemini out, also here. It uses a model of its own, `gemini-robotics-er-2-preview`,
since the free tier counts requests for each model. `--question-model` chooses another one. On the free tier Google may use the pictures and questions to improve its products.

## When something goes wrong

The tags tell a robot where its books are, but not that a parcel covers one, or that a book lies crooked. If a robot cannot do its task and a picture may tell why, Gemini
looks at what the robot's cameras saw (`server/solver.py`). It says in a sentence what is wrong, shows it in the picture, and chooses one step: set another book aside, look at a rack or
table and correct the list, search all tables, try again, ask somebody for help, or leave the book. If that was not enough it is asked again with the new pictures, up to five times for a book.

The AI only chooses. Every motion goes through the same planning and checks as always. A robot that asks for help shows a card in the 3D view, with **Do it** and **Leave it**. Nobody has to
be there: after 3 minutes it gives up and goes on with other work.

Three buttons under **When something goes wrong** make such a problem and send a robot into it:

- **Drop a book crooked**: with one edge on another book. That needs a pile of two on a table. The robot can take the lower one out from under it, and the crooked one then drops flat. The arm keeps
  clear of the crooked book, and if there is no room to stand the lower one up, somebody has to help.
- **Leave a parcel on a book**: it has no tag, so the robots do not know of it. Somebody has to take it away, as they can only carry books.
- **Swap two books**: in the same rack, so that the gripper finds the wrong one.

It uses the same model and key as **Ask about the room**, and sends the same things, here without being asked each time. On the free tier Gemini may allow only 20 requests a day
for this model, and a problem takes one to five. It asks at most 30 times an hour, waits half an hour when a limit is reached, and leaves a book that it gave up on alone for 10 minutes. The switch there turns it off. Without it, or without a key, a robot reports what went wrong and goes on, as before.

## When AI is at work

A violet sign at the bottom of the 3D view says which AI is at work, what it does, and whether it is an online service or runs on this computer: Gemini, OpenAI, Claude or Ollama, and the
spine reader when it knows a book without its tag. The server shows it around each real call (`server/activity.py`). The signs beside the headings say who would help, and the line under a reply says where it
came from: "Understood without AI" if the rules were enough.

## Taking stock

The robot fetches books by its own list of what is where. It starts with a correct one, but somebody may move books. Then the
gripper's camera notices the wrong spine, and the robot does not take the book. **Take stock** puts the list right: the robot parks
at each rack and holds the gripper's camera 45 cm in front of every shelf, where it can read all six spines at once. It also looks at both tables. Which place a
spine is in follows from where the robot stands, how it holds its arm and where the tag is in the picture. A place in view without
a tag counts as empty. At the end the page says which books were not where the list had them.

"Take stock of the left rack" does the same for one rack.

## Books without a tag

Labels fall off. **Peel off 5 tags** takes the tags off the spines of five books in the racks. The robots then tell those books by the look of their spines, with a
small neural network that has learned the titles and the colours (`server/spines.py`). They use it in Take stock, before they grip a book and after
they have put one down. What was recognised that way has a blue outline in the picture of the gripper's camera. A tag always counts for more, and where the
network is less than 90 % sure it says nothing: the list then stays as it was, and if it has no book there, the robots put none there either. On the tables the robots still need the tags on the covers and the top edges, as those also tell where a book is.

It knows only the 240 books of this room, which are made up. It learned them from pictures that the simulation took of racks in random order, in changing light, with the fingers
in the way as they are at work. To train it again, for example after changing the titles, which takes about 40 minutes without a graphics card:

```powershell
.venv\Scripts\pip install -r requirements-train.txt
.venv\Scripts\python -m tools.training.take_pictures
.venv\Scripts\python -m tools.training.train
```

The last rounds of pictures are kept apart, and at the end `train` says how well the network does on those.
With all tags hidden in them, it named 1,581 books in racks, 2 of them wrongly, mistook none for an empty place, and left 8 % of the places open. It confirmed the
book in front of the gripper 282 times out of 283.
The pictures go to `training/`, which is not committed. The server only needs the finished network, `static/assets/spines.onnx`, and OpenCV runs it.

## The tray

Behind the arm is a tray for four standing books. When several are to go somewhere, the robot loads the tray, even from more than one
rack, takes one more in the gripper and drives once. The tray is higher than the table and within the reach of the folded arm, so
the robot drives and turns as it would without it. The planner keeps the arm clear of the tray and its books. In the simulation a book
on the tray is clamped, so it cannot fall over. If the robot is stopped on its way, the books stay on the tray: **Fill the racks** and
**Sort** put them away, and so does the button beside each book.

The tray saves drives, but little time in this small room: loading and unloading a book takes the arm about as long as a short drive.

## Sorting the shelves

**Sort** first takes stock, because a book where the list has an empty place would be run into. Then `server/sort.py` works out the
moves, and which robot makes which. Books run from the top shelf down and from left to right, and over the racks in this order: far left, left, back left, back right,
far back left, far back right, right, far right. Empty places may stay anywhere between the books, so that as many books as possible can stay where they are. Books change
racks on the tray, several at a time. When books have only swapped places with each other, one of them waits on the tray, so it
works with full racks too.

Sorting one rack takes about 30 moves of 10 to 15 seconds each, and one robot. All racks take about 450 moves, since most books change racks.
By estimate that is over two hours for one robot and a bit more than one for two. A robot waits before a move until the other one has made those with the
same book or place that come before it. After **Stop**, **Sort** goes on from where it was. "Sort the left rack by colour" works as a request too.

## How the robot knows where it is

It is not told. As with a real robot:

- The wheels slip, so each drive goes up to 2 % too far or too short, turns up to 2.5 % wrong and drifts sideways.
- It starts up to 3 cm and 3° off its parking place.
- Each rack really stands up to 4 cm and 2° from where the map has it, differently each time the page loads.

There are two tags on the front of each rack and table. The robot stops 0.6 m before a parking place, looks for them with the
camera on its base and works out where it stands relative to them. It corrects its course, drives in and looks again. If it is then
more than 3 cm or 2.6° off, it backs out and tries again. The small rest is measured, and the arm's motion is planned from there.
If it does not see the tags where it expects them, it turns around until it does. Tags further off than that it does not trust: there a pixel makes too much of a difference.

On a long drive, such as around the first row at the back, the slipping wheels would take it into a corner. So after each larger turn and each
stretch of more than 1.2 m it stops for a moment, and the server compares what the laser scanner sees with the racks on the map and
corrects where the robot is (`find_base` in `server/floor.py`). In tests it was never more than 9 cm off then. On the last bit it goes by the tags again.

The outline on the floor is where a robot thinks it is, blue for the first and orange for the second. The page also shows how far off that really is: in tests up to 9 cm
after a drive, and about 1 mm once it has parked and looked.

## Things in the way

**Add a box** puts a box on the floor, **Let somebody walk** sends a person through the room. Drag either of them anywhere, also in
front of a moving robot.

A laser scanner in the base measures how far off things are all around, 7 cm above the floor (the red dots). The server fits the
measurements to the racks of its map, since the wheels slip, and takes what is left for something new (`server/floor.py`). It plans the
way around that, with room for the folded arm. The page draws that way in the robot's colour and a yellow outline around each thing.

On the way the robot keeps looking 2 s ahead. If something is there it brakes, waits 1.5 s, and then plans another way from where it
stands. If it stands too close to turn, it first backs off a little. If something stands where it has to go, or leaves no way around, it waits up to 20 s and then gives up with a message. With a book in
the gripper it waits until the way is free, or until **Stop**.

## How the cameras work

Every book has a tag (ArUco 4x4_1000) on its top edge and the same one on its spine. Its covers have tags of their own: 300 and 600 more.

1. The camera **on the gripper** finds the books on a table. Parked there, the robot takes two pictures from above, one of each half, and sends them
   to `POST /api/detect`. `server/vision.py` finds the tags with OpenCV. Where the camera is follows from the arm's joints, its lens is known
   (`static/assets/camera.json`) and so is a book's height, so each tag's pixels give the book's position and direction. The page shows how far off that is,
   mostly less than 1 mm. Where the edge of a shadow runs over a tag, the tag is looked for in two versions of the picture.
   In a pile it sees only the top book. How large the tag looks tells how high the pile is, to about 2 mm.
2. The same camera reads the spine before the fingers grip a book, so the robot never takes the wrong one,
   and again after it has put the book down. It also reads the shelves when taking stock.
3. The camera **on the base** sees the tags of the racks and the tables, see above.

There is no camera above the tables, so the robots only know what one of them has seen, and they tell each other:

- They keep a list of which book is in which place of a rack or on which table. It starts with a correct one. Where on a table a book lies they only know after a look.
- A robot looks each time it has parked at a table, as it never stands in quite the same place twice, and again after it has taken a book with the suction cup or put one down there.
- If you move a book on a table, they do not notice before the next look. The page says so beside the book.
- If a book is not in sight on the table where the list has it, it may be under others. The robot sets those aside, pile by pile, until it sees the book. They stay on that table.
  If there is no space for that, it first lays a book that stands there on another pile. Books that are in sight are taken before the hidden ones.
- If that does not help, the robot looks at the other table too. If the book is in sight on neither, the page says so and the robots go on with the next one.
- A book in the gripper blocks the camera's view. So books for a table ride on the tray, and the robot looks at the table before it takes them off.
  Only if the tray is full does it put a book from the gripper where the last look showed room.

The planner gets these positions, never the simulator's own. `tools/make_tags.py` writes the patterns of the tags.

## How it is built

| Part | Where |
|---|---|
| Kinematics (exact inverse), motion planning (RRT-Connect), timing | `server/kinematics.py`, `server/planner.py` (numpy) |
| Driving: shortest way around the tables, the racks and things on the floor | `server/drive.py` |
| Finding things on the floor, and the robot's place, in what the scanner sees | `server/floor.py` |
| Places and collision boxes | `server/cell.py` |
| Tag detection, and the robot's place from the tags | `server/vision.py` (OpenCV) |
| Telling books by their spines | `server/spines.py`, trained by `tools/training` (PyTorch, only for that) |
| Requests in plain words | `server/ask.py` (rules, and optionally Claude) |
| Leading the robots through free-form requests | `server/foreman.py` (Gemini, OpenAI or Ollama) |
| Questions about the room | `server/question.py` (Gemini), `static/js/question.js` |
| Solving problems from pictures | `server/solver.py` (Gemini), `static/js/solver.js` |
| Showing when AI is at work | `server/activity.py`, `static/js/ai.js` |
| Order of moves for sorting, for one robot or more | `server/sort.py` |
| Web server | `server/app.py` (aiohttp) |
| Starting the browser that runs the room, and passing on what it and the pages say | `server/room.py` |
| What runs in that browser | `static/js/host.js` |
| How the room gets to the pages | `static/js/live.js` |
| 3D view | `static/js/viewer.js`, `room.js`, `robot.js`, `cell.js` (three.js) |
| Physics of the room and the books | `static/js/simulation.js` (Rapier) |
| Gripper and wheels of a robot, playing a plan | `static/js/machine.js` |
| What one robot does: finding its place, driving, carrying a book | `static/js/worker.js` |
| Who does what, and who may go where | `static/js/team.js` |
| People who borrow and return books | `static/js/library.js` |
| Boxes, the person and the laser scanner | `static/js/floor.js` |
| Cameras | `static/js/camera.js` |
| The page with its controls | `static/js/main.js` |
| What outlives a restart | `static/js/state.js` |
| Messaging demo | `/messaging`, `static/js/messaging.js` |
| Conversion of the robot model | `tools/build_robot.py` |

Units are metres and radians. The origin is on the floor where the robot parks at the main table. x points from there to the table, y to the left, z up.

Good to know:

- The planner keeps the arm, the gripper and the carried book clear of the tables, the racks, the other books and the arm itself.
- Once the fingers or the suction cup touch a book it is attached to the gripper until the gripper opens. Friction is not simulated.
- The cameras are where the robot believes they are, and the arm goes exactly where it is told. On a real robot both have to be calibrated.
- The scanner only minds the base while it drives. The arm does not stop for people beside a parked robot.
- The robots do not look out for each other's arms. They keep clear by staying apart.
- Things on the floor are not solid in the physics. Nothing but the scanner keeps the robot from driving through them.
- On a drive the robot remembers for half a minute what it saw and a rack hides now, or it would turn back and forth between two people.
- The scanner takes anything within 15 cm of a rack, a wall or a table on the map for part of it (25 cm while it watches the way).
- Joint speeds are limited to about half of what a real UR5e can do. This is a simulation, not a controller for a real robot.

## API

`POST /api/plan` with `{"joints": [6 angles], "base": [x, y, heading], "take": place, "put": place, "others": [place, ...]}`
returns `{"stages": [{"name", "points": [{"t", "q"}], "gripper": "close" | "open" | "suck" | "release" | null}], "flat"}`.
A place is `{"slot": 0-239}` in a rack, `{"tray": 0-3}` on the tray, `{"spot": 0-4}` on the main table, or `{"position": [x, y, z], "yaw": a, "flat": f}`:
a book's centre, the direction from its spine to its opening edge, and for a book that lies which cover is up, `"front"` or `"back"`.
For `put` that may be `"any"`; the answer's `flat` tells which it became. One move cannot take a lying book into a rack. `others` are the books to stay clear of.
A place may have the `"thickness"` of its book in metres, 0.03 to 0.045. Without it the book counts as 0.045 thick.
Without `base` the robot is at the main table.
The points of a `drive` stage also have a `"base"`.
If `put` is at another parking place, the plan ends with the book in the folded arm and has a `"hold"` number. Drive there, then send
`{"joints", "base", "hold", "put", "others"}` to put the book down, again with its thickness in `put`.
`{"joints", "base", "grasp", "thickness", "put", "others"}` puts down a held book from wherever the arm is with it. `grasp` is the book's frame in the gripper's, a 4 x 4 matrix
column by column. Without `put` it folds the arm with the book.
`{"joints", "base", "scan": rack}` passes the gripper's camera along the shelves of a rack: one stage `look` for each.
`{"joints", "base", "look": table}` holds it above the two halves of a table: two stages `survey`, and the arm stays there.
`{"joints", "base", "drive": [x, y, heading]}` plans a drive, and `{"joints", "base"}` only folds the arm.
A drive goes around what the scanner has `"seen"`, a list of up to 1000 points [x, y] in the room. It also stays clear of other `"robots"`, a list of their base poses. With `"locate": true` it first corrects `"base"` by what was seen, and returns it. The answer lists the `"things"` as
`{"centre", "yaw", "half"}`, rectangles with half their length and width. The planner answers 400 for malformed input and 422 when there is no motion,
with an `error` text and a `target` (`"take"`, `"put"`, `"floor"` if something is in the way, or null) that says which place is the trouble.

`POST /api/detect?view=wrist` with a 960 x 720 JPEG or PNG returns `{"detections": [{"id", "name", "corners"}]}`.
With `&joints=` (6 angles) and `&base=` (x, y, heading), separated by commas, a spine in a rack also has its `slot`, `slots` lists the places in the picture of which it knows what is in them,
and `unclear` the others.
One that was told by its look instead of its tag has `look`, how sure that is. With `&expect=` (number, x, y, z, yaw) it also tells whether that book is there, by its look if need be.
With `&at=side table` as well, the picture is of that table, and each book on it has `position`, `yaw`, `flat`, `thickness`, `on_pile`, `on_table`, `table` and
`size`: how large its tag is in the picture, in pixels. Of two pictures, trust the one where it is `on_table` and larger.
`view=base` takes 960 x 540 and also returns `"location"`: null or `{"at", "base": [x, y, heading], "tags", "error"}`, where `at` is
the rack or table it was measured from (the one in `&at=`, if it is in sight), `tags` how many of its two tags were seen, and `error` the mismatch in pixels.

`POST /api/ask` with `{"text", "books": [{"id", "title", "color", "place"}]}`, where `place` is the name of a table or rack, or `"tray"`, returns
`{"actions": [{"do": "move", "books": [ids], "to"} or {"do": "drive" | "check", "to"} or {"do": "sort", "to", "by": "title" | "color"}], "reply", "by": "rules" | "gemini" | "openai" | "ollama" | "claude"}`, or 422 with an `error`
if it does not understand. In the answer the place `"table"` means any table.
If one of these but the rules and Claude leads, the answer also has a `"talk"`, and each action a `"call"`. When the actions are done, send the same request again with that `"talk"`, the `"books"`
where they are now and `"results": [{"call", "said", "failed"}]`, to get the next actions. When there are none, the request is done.
An `error` with `"slow"`, the name of who leads, means that no answer came in time. The room then tries once more.

`GET /api/state` returns what was saved with `POST /api/state`: `{"room", "page"}`, each an object that only the pages look into. A part that is not sent stays as it was.
Only the browser that runs the room can save that. It has a `?key=` which the server makes up at each start.

The WebSocket `/live` shows the room: the top of `static/js/live.js` lists what comes from it. To have something done, send `{"do": ...}` with one of the `commands` in `static/js/host.js`,
such as `{"do": "send", "book": 3, "to": "racks"}` or `{"do": "stop"}`.

`POST /api/question` with `{"text", "books": [{"id", "title", "color", "where"}], "facts": ["..."], "pictures": [{"shows", "reads", "data"}], "may_look"}`, where `data` is a JPEG in base64, returns
`{"answer", "evidence": [{"picture", "taken", "marks": [{"shows", "box"}]}], "by"}`, or `{"look": place}` if a robot has to go and look first. A `box` is left, top, right and bottom from 0 to 1.
`GET /api/question/pictures/{picture}` returns a picture of the last answers and problems.

`POST /api/problem` with `{"task", "trouble", "tried": ["..."], "books", "facts", "pictures"}`, the last three as above, returns `{"do", "wrong", "evidence", "by"}`. `do` is `"set_aside"` with a `"book"`,
`"look_at"` with a `"place"`, `"ask_person"` with `"please"` and `"help"`, `"search_tables"`, `"try_again"` or `"give_up"`. `GET /api/problem` returns `{"by"}`, who can do that, or null.

`POST /api/sort` with `{"rack", "at", "books": [{"id", "slot"}]}` returns `{"moves": [{"id", "slot", "robot"}]}` that sort a rack, or all without `rack`.
`books` are all books in the racks and on the tray, in the wanted order. The `slot` null means the tray, and `at` is the rack
where the robot is, or a list with one for each robot. Then a book on a tray also has the number of its `"robot"`, from 0. It returns 422 if the books on the tray do not fit.

`POST /api/color` (`{}` or `{"rgb": [r, g, b]}`) recolours the cube on every open messaging page.
`GET /api/objects/Cube/pose` asks the newest messaging page where its cube is.

## Licence

Copyright (C) 2027 Bagus Arjanto. Licensed under the [GNU General Public License v3.0](LICENSE).

Parts by others keep their own licences. The robot and gripper models (`static/assets/ur5e`) were converted from
[MuJoCo Menagerie](https://github.com/google-deepmind/mujoco_menagerie), © ROS-Industrial, BSD; see the licence files there.
three.js (MIT) and Rapier (Apache 2.0) are in `static/vendor`, so the page works offline.
