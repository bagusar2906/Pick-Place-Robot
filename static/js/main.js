import * as THREE from 'three';
import { loadRobot } from './robot.js';
import { createCameras } from './camera.js';
import { loadCell, makeBase, makeBook, makeLandmarks, makeOutline, makeRack, makeSuctionCup, makeTable, makeTray, standRack } from './cell.js';
import { COLORS, createSimulation } from './simulation.js';
import { createViewer } from './viewer.js';

const STAGE_NAMES = {
  look: 'Look at a shelf', drive: 'Drive', fold: 'Fold the arm', approach: 'Move to the book', reach: 'Take hold', lift: 'Take it out', carry: 'Carry',
  insert: 'Put on the shelf', lower: 'Put on the table', stand: 'Stand it up', lay: 'Lay it down', retreat: 'Back off', home: 'Return',
};
const SHELF_ORDER = [3, 2, 4, 1, 5], PLACE_ORDER = [3, 4, 2, 5, 1, 6];  // the easiest to see come first
const SPOT_GAP = 0.17;  // m between a free spot on the table and the next book
const PILE_GAP = 0.22;  // the same for a new pile
const NICE_PILE = 0.1;   // m, height of a pile before another one is started
const PILE_LIFT = 0.002;
const APPROACH = 0.6;    // m in front of a parking place, where the robot stops to look at the tags
const PARKED = { shift: 0.03, turn: 0.045 };  // how well it has to park, in m and rad
const FETCH = 5;         // books that one click brings to the table
const ROOM = 0.57;       // m from the middle of the base that have to stay free: the folded arm turns in there
const ON_MAP = 0.25;     // m around the racks and the table in which the scanner sees those
const PATIENCE = 20;     // s to wait for something to get out of the way
const DRAWN = 1;         // layer of what is drawn for the user only. The robot's cameras do not see it
const DEGREES = 180 / Math.PI;
const $ = (id) => document.getElementById(id);

const viewer = createViewer($('view'), { eye: [4.5, -1.7, 4.6], target: [-0.9, -0.55, 0.3], extent: 3.4, light: [1.1, -0.5, 1.7] });

function setStatus(text, bad = false) {
  $('status').textContent = text;
  $('status').classList.toggle('bad', bad);
}

async function main() {
  const cell = await loadCell();
  const robot = await loadRobot(cell.robot.height);
  const sim = await createSimulation(robot, cell);
  await Promise.all(sim.books.map(async (book) => book.object.add(await makeBook(cell.book, book))));
  viewer.scene.add(
    robot.base, makeTable(cell.table), ...sim.books.map((book) => book.object),
    ...cell.realSides.map((side) => standRack(makeRack(cell), side)));
  const marked = [{ angle: 0, position: [cell.table.x[0], 0] }, ...cell.realSides];
  viewer.scene.add(...await Promise.all(marked.map(async (side, i) => standRack(await makeLandmarks(cell.landmarks, i), side))));
  viewer.scene.add(sim.floor.group);
  const laser = new THREE.Points(new THREE.BufferGeometry(), new THREE.PointsMaterial({ color: 0xff3b30, size: 0.035 }));  // what the scanner sees
  laser.geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(3 * 360), 3));
  laser.frustumCulled = false;
  laser.layers.set(DRAWN);
  viewer.camera.layers.enable(DRAWN);
  robot.base.add(laser);
  const plans = new THREE.Group();  // the way the robot means to drive, and what it drives around
  viewer.scene.add(plans);
  const ghost = makeOutline(cell.base);  // where the robot thinks it is
  viewer.scene.add(ghost);
  const { model: chassis, wheels } = makeBase(cell.robot, cell.base);
  robot.base.add(chassis, makeTray(cell));
  robot.wheels = wheels;
  robot.tcp.add(makeSuctionCup(cell.suction));
  const cameras = await createCameras(
    viewer, robot.tcp, robot.base, { table: $('table-camera'), wrist: $('wrist-camera'), base: $('base-camera') });
  cameras.wrist.query = () => ({ joints: robot.angles.join(), base: sim.belief.join() });
  // The robot's list of what is in the racks: slot index -> book id. It starts with a complete one and keeps it up
  // to date with what the camera on the gripper sees.
  const shelved = new Map(sim.inventory);
  const trayed = new Map();  // the same for its tray: place on the tray -> book id
  Object.assign(window, { sim, cameras, shelved, trayed });  // handy in the browser console

  let steady = null;  // where the running job has parked and not driven since. Then the arm need not fold in between
  let landmark = null;  // the table or rack by which the robot last found its place
  let job = null;  // the running move, or sequence of moves: { stopped }
  const busy = () => job !== null;
  const nameOf = (id) => sim.books.find((book) => book.id === id)?.name ?? `tag ${id}`;
  const describe = ({ rack, shelf, place }) => `${rack} rack, shelf ${shelf}, place ${place}`;
  const keyOf = (map, id) => [...map].find(([, other]) => other === id)?.[0];
  const slotWith = (id) => keyOf(shelved, id);
  const trayWith = (id) => keyOf(trayed, id);
  const isStored = (id) => slotWith(id) !== undefined || trayWith(id) !== undefined;

  // --- moving books by hand ---------------------------------------------------------

  const rows = sim.books.map((book) => {
    const label = document.createElement('span');
    label.textContent = book.name;
    const inputs = ['x in centimetres', 'y in centimetres', 'rotation in degrees'].map((what, i) => {
      const input = document.createElement('input');
      Object.assign(input, { type: 'number', step: i === 2 ? 5 : 1 });
      input.setAttribute('aria-label', `${book.name} ${what}`);
      input.addEventListener('change', () => {
        if (busy() || sim.isHeld(book)) return;
        const [x, y, turn] = inputs.map((field) => field.valueAsNumber || 0);
        sim.moveBook(book, { x: x / 100, y: y / 100, turn: turn / DEGREES });
      });
      return input;
    });
    $('fields').append(label, ...inputs);
    return { book, inputs, fields: [label, ...inputs] };
  });

  const raycaster = new THREE.Raycaster();
  /** The box or person on the floor that the mouse points at. These can be moved at any time, also in front of the robot. */
  function pointedThing() {
    let object = raycaster.intersectObjects([robot.base, ...sim.books.map((book) => book.object), sim.floor.group])[0]?.object;
    while (object && !object.userData.thing) object = object.parent;
    return object?.userData.thing;
  }
  let drag = null;
  function aim(event) {
    const box = viewer.canvas.getBoundingClientRect();
    raycaster.setFromCamera(new THREE.Vector2(
      ((event.clientX - box.left) / box.width) * 2 - 1, 1 - ((event.clientY - box.top) / box.height) * 2), viewer.camera);
  }
  function pointedBook() {
    if (busy()) return null;
    const hit = raycaster.intersectObjects([robot.base, ...sim.books.map((book) => book.object)])[0]?.object;
    const book = sim.books.find(({ object }) => object === hit?.parent?.parent);
    return book && !sim.isHeld(book) && !sim.riding.has(book) && !sim.isCovered(book) ? book : null;
  }
  // Capture phase, so that this runs before the orbit controls see the event.
  viewer.canvas.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    aim(event);
    const thing = pointedThing();
    const book = thing ? null : pointedBook();
    if (!thing && !book) return;
    const from = (thing ?? book).object.position;
    const plane = new THREE.Plane(new THREE.Vector3(0, 0, 1), -from.z);
    const start = raycaster.ray.intersectPlane(plane, new THREE.Vector3());
    if (!start) return;
    drag = { thing, book, plane, dx: from.x - start.x, dy: from.y - start.y, turn: book?.turn };
    if (thing) thing.grabbed = true;
    viewer.controls.enabled = false;
    viewer.canvas.setPointerCapture(event.pointerId);
  }, true);
  viewer.canvas.addEventListener('pointermove', (event) => {
    aim(event);
    if (!drag) {
      viewer.canvas.style.cursor = event.buttons === 0 && (pointedThing() || pointedBook()) ? 'grab' : '';
      return;
    }
    viewer.canvas.style.cursor = 'grabbing';
    const point = raycaster.ray.intersectPlane(drag.plane, new THREE.Vector3());
    if (point && drag.thing) sim.floor.place(drag.thing, point.x + drag.dx, point.y + drag.dy);
    else if (point && !busy()) sim.moveBook(drag.book, { x: point.x + drag.dx, y: point.y + drag.dy, turn: drag.turn });
  });
  for (const type of ['pointerup', 'pointercancel']) {
    viewer.canvas.addEventListener(type, () => {
      if (drag?.thing) drag.thing.grabbed = false;
      drag = null;
      viewer.controls.enabled = true;
    });
  }

  // --- arm ------------------------------------------------------------------------

  const jointRows = robot.arm.map((joint, i) => {
    const row = document.createElement('label');
    row.className = 'joint';
    row.innerHTML = `<span>Joint ${i + 1}</span><input type="range" step="1"><output></output>`;
    const [, slider, output] = row.children;
    slider.min = Math.ceil(joint.lower * DEGREES);
    slider.max = Math.floor(joint.upper * DEGREES);
    slider.addEventListener('input', () => {
      if (busy()) return;
      if (sim.jog(i, slider.value / DEGREES)) setStatus('Moving the arm by hand.');
      else setStatus('That would push the arm into something.', true);
    });
    $('joints').append(row);
    return { joint, slider, output };
  });
  $('gripper').addEventListener('click', () => {
    if (sim.held && sim.sucking) sim.setSuction(false);
    else sim.setGripper(!sim.gripperClosed);
  });
  $('reset').addEventListener('click', () => {
    sim.reset();
    shelved.clear();
    trayed.clear();
    for (const [slot, id] of sim.inventory) shelved.set(slot, id);
    landmark = null;
    $('stages').replaceChildren();
    setStatus('Ready.');
  });

  // --- moving books ---------------------------------------------------------------
  // The robot uses only what its cameras saw, and its own list of what it put where.
  // The simulator's own positions serve to show the error.

  let shown = 0;  // stages listed before those of the current plan
  sim.onStage = (index) => [...$('stages').children].forEach((item, i) => {
    const at = index + shown + (sim.firstStage ?? 0);
    item.className = i < at ? 'done' : i === at ? 'active' : '';
  });

  const place = ({ x, y, z, turn }) => ({ position: [x, y, z], yaw: turn });
  const isHome = () => robot.angles.every((angle, i) => Math.abs(angle - cell.robot.home[i]) < 0.01);

  async function look(camera) {
    const seen = await camera.look();
    if (camera.error) throw new Error(camera.error);
    return seen;
  }

  async function requestPlan(body) {
    const response = await fetch('/api/plan', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ joints: robot.angles, base: sim.belief, ...body }),
    }).catch(() => { throw new Error('The server is not answering. Is it still running?'); });
    const reply = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(reply.error ?? `The server failed (${response.status}).`);
      throw Object.assign(error, { noMotion: response.status === 422, target: reply.target, things: reply.things });
    }
    return reply;
  }

  function showStages(stages) {
    shown = $('stages').children.length;
    $('stages').append(...stages.map(({ name, points }) => {
      const item = document.createElement('li');
      item.innerHTML = '<span></span><span></span>';
      item.children[0].textContent = STAGE_NAMES[name] ?? name;
      item.children[1].textContent = `${points.at(-1).t.toFixed(1)} s`;
      return item;
    }));
  }
  const clearStages = () => { shown = 0; $('stages').replaceChildren(); };

  /** Plays stages `from` to `to`. Returns false if stopped. */
  async function play(stages, from, to, current) {
    sim.firstStage = from;
    return !current.stopped && await sim.play(stages.slice(from, to)) === 'finished' && !current.stopped;
  }

  const thicknessOf = (id) => sim.books.find((book) => book.id === id).thickness;  // the robot knows every book's size
  const placeOf = ({ position, yaw, flat, thickness }) => ({ position, yaw, flat, thickness });
  const othersThan = (id, seen) => [
    ...seen.filter((book) => book.id !== id && book.on_table).map(placeOf),
    ...[...shelved].filter(([, other]) => other !== id).map(([slot, other]) => ({ slot, thickness: thicknessOf(other) })),
    ...[...trayed].filter(([, other]) => other !== id).map(([tray, other]) => ({ tray, thickness: thicknessOf(other) })),
  ];

  async function playAll(stages, current) {
    if (current.stopped) return false;
    showStages(stages);
    return play(stages, 0, stages.length, current);
  }

  /** Folds the arm. */
  const goHome = async (seen, current) => playAll((await requestPlan({ others: othersThan(null, seen) })).stages, current);

  // --- finding its own place --------------------------------------------------------
  // The wheels slip and the racks are not quite where the map has them. What counts is where the robot
  // stands relative to the rack or table it works at, and that it sees from the two tags there.

  const isNear = ({ x, y, turn }) => {
    const [a, b, heading] = sim.belief;
    return Math.hypot(a - x, b - y) < PARKED.shift && Math.abs(Math.atan2(Math.sin(heading - turn), Math.cos(heading - turn))) < PARKED.turn;
  };

  /** Looks for tags and corrects the robot's idea of where it is. Resolves to the name of the place whose two tags it sees. */
  async function findPlace() {
    await look(cameras.base);
    const fix = cameras.base.location;
    if (!fix) return null;
    sim.belief = fix.base;
    landmark = fix.at;
    return fix.tags === 2 ? fix.at : null;
  }

  // --- driving around things -------------------------------------------------------
  // The scanner in the base sees what stands on the floor. The server plans around what is not on its map. On the way the
  // robot goes on looking, brakes if something is where it is about to go, and plans again if that stays there.

  /** Points seen by the scanner, in the room as far as the robot knows where it is. */
  function scanRoom() {
    const [x, y, heading] = sim.belief, c = Math.cos(heading), s = Math.sin(heading);
    return sim.floor.scan().map(([a, b]) => [x + c * a - s * b, y + s * a + c * b]);
  }

  const { table, rack } = cell;
  const mapped = [
    { x: (table.x[0] + table.x[1]) / 2, y: (table.y[0] + table.y[1]) / 2, turn: 0, half: [(table.x[1] - table.x[0]) / 2, (table.y[1] - table.y[0]) / 2] },
    ...rack.sides.map(({ angle, position: [x, y] }) => {
      const turn = angle / DEGREES, middle = rack.depth / 2;
      return { x: x + middle * Math.cos(turn), y: y + middle * Math.sin(turn), turn, half: [middle, rack.width / 2] };
    })];
  const isOnMap = ([px, py]) => mapped.some(({ x, y, turn, half }) => {
    const c = Math.cos(turn), s = Math.sin(turn), dx = px - x, dy = py - y;
    return Math.abs(c * dx + s * dy) < half[0] + ON_MAP && Math.abs(c * dy - s * dx) < half[1] + ON_MAP;
  });

  sim.isBlocked = (poses) => {
    const [[x0, y0, turn0]] = poses;
    return scanRoom().some((point) => {
      const now = Math.hypot(point[0] - x0, point[1] - y0);
      if (now > 2.5 || isOnMap(point)) return false;
      return poses.some(([x, y, turn]) => {
        const then = Math.hypot(point[0] - x, point[1] - y);
        // Away from something that is too close already is fine, but not turning beside it.
        return then < ROOM && (then < now - 0.01 || Math.abs(turn - turn0) > 0.05);
      });
    });
  };

  function showWay(stages, things) {
    plans.clear();
    const line = (points, color) => {
      const drawn = new THREE.Line(
        new THREE.BufferGeometry().setFromPoints(points.map(([x, y]) => new THREE.Vector3(x, y, 0.012))), new THREE.LineBasicMaterial({ color }));
      drawn.layers.set(DRAWN);
      plans.add(drawn);
    };
    for (const { points } of stages) if (points[0].base) line(points.map(({ base }) => base), 0x35c2ff);
    for (const { centre, yaw, half } of things) {
      const c = Math.cos(yaw), s = Math.sin(yaw), a = half[0] + 0.03, b = half[1] + 0.03;
      line([[-a, -b], [a, -b], [a, b], [-a, b], [-a, -b]].map(([u, v]) => [centre[0] + c * u - s * v, centre[1] + s * u + c * v]), 0xffb020);
    }
  }

  /** Goes straight back from something that is too close to turn beside it, forwards if it is behind. */
  async function backOff(seen) {
    const [x, y, heading] = sim.belief;
    const near = scanRoom().filter((point) => !isOnMap(point)).map(([px, py]) => [px - x, py - y])
      .sort((a, b) => Math.hypot(...a) - Math.hypot(...b))[0];
    const room = near ? Math.hypot(...near) : Infinity;
    if (room > ROOM + 0.05) return;
    const way = (near[0] * Math.cos(heading) + near[1] * Math.sin(heading) > 0 ? -1 : 1) * Math.max(0.1, ROOM + 0.1 - room);
    const back = [x + way * Math.cos(heading), y + way * Math.sin(heading), heading];
    try {
      await sim.play((await requestPlan({ drive: back, others: othersThan(null, seen) })).stages);
    } catch (e) {
      console.warn('No room to back off:', e.message);
    }
  }

  /** Drives to a base pose, around what is in the way. Resolves to false if stopped. */
  async function driveTo(pose, seen, current) {
    const doing = $('status').textContent;
    for (let waited = 0; ;) {
      let trouble = null;
      try {
        const { stages, things } = await requestPlan({ drive: pose, seen: scanRoom(), others: othersThan(null, seen) });
        if (current.stopped) return false;
        showWay(stages, things);
        setStatus(things.length && waited ? 'Driving around what is in the way…' : doing);
        showStages(stages);
        sim.firstStage = 0;
        const end = await sim.play(stages);
        if (current.stopped || end === 'stopped') return false;
        if (end === 'finished') return true;
        setStatus('Something is in the way. Looking for another way…');
        await backOff(seen);
        if (current.stopped) return false;
        waited += 1;
      } catch (e) {
        if (e.target !== 'floor') throw e;
        showWay([], e.things);
        trouble = e;
      }
      // With a book in the gripper it waits on, since it could do nothing else with its hand full. There is always Stop.
      if (waited > PATIENCE && !sim.held) throw new Error(trouble?.message ?? 'Something stays in the way of the robot.');
      if (!trouble) continue;
      setStatus(`${trouble.message} Waiting for it to go away…`);
      if (await sim.wait(1) !== 'finished' || current.stopped) return false;
      waited += 1;
    }
  }

  /** Drives to the parking place `name` and makes sure by its tags that it stands there. Resolves to false if stopped. */
  async function park(name, seen, current) {
    const goal = cell.parking.find((at) => at.name === name);
    steady = null;
    // The arm may be in front of the camera on the base.
    if (!isHome() && !sim.held && !await goHome(seen, current)) return false;
    const driveBase = (...pose) => driveTo(pose, seen, current);
    const title = name === 'table' ? 'table' : `${name} rack`;
    let at = await findPlace();
    for (let tries = 0; tries < 4; tries++) {
      if (at === name && isNear(goal)) return !current.stopped;
      setStatus(tries ? `Not parked well at the ${title}. Trying again…` : `Driving to the ${title}…`);
      const x = goal.x - APPROACH * Math.cos(goal.turn), y = goal.y - APPROACH * Math.sin(goal.turn);
      at = null;
      for (let looks = 0; at !== name; looks++) {
        if (looks === 9) throw new Error(`The camera on the base does not find the tags of the ${title}.`);
        if (looks) setStatus(`Looking around for the tags of the ${title}…`);
        if (!await driveBase(x, y, goal.turn + looks * Math.PI / 4)) return false;
        at = await findPlace();
      }
      setStatus(`Parking at the ${title}…`);
      if (!await driveBase(goal.x, goal.y, goal.turn)) return false;
      at = await findPlace();
    }
    if (at === name && isNear(goal)) return !current.stopped;
    throw new Error(`The robot could not park at the ${title}.`);
  }

  /** The books the camera sees on the table. If some are missing, the arm gets out of the way first. */
  async function survey(current) {
    let seen = await look(cameras.table);
    const missing = () => sim.books.some(({ id }) => !isStored(id) && !seen.some((book) => book.id === id));
    if (missing() && !isHome()) {
      setStatus('Some books are hidden. Moving the arm out of the way…');
      await goHome(seen, current);
      if (!current.stopped) seen = await look(cameras.table);
    }
    for (const { id, on_table: onTable } of seen) {
      if (!onTable) continue;  // somebody took it out of where the lists have it
      shelved.delete(slotWith(id));
      trayed.delete(trayWith(id));
    }
    return seen;
  }

  /** Free slots, best first: the emptiest rack, then the shelves and places that are easiest to see. */
  function freeSlots(only = $('rack').value) {
    const filled = (rack) => [...shelved.keys()].filter((i) => cell.slots[i].rack === rack).length;
    const cost = ({ rack, shelf, place: at }) => filled(rack) * 100 + SHELF_ORDER.indexOf(shelf) * 10 + PLACE_ORDER.indexOf(at);
    return cell.slots.map((slot, i) => ({ ...slot, i }))
      .filter((slot) => !shelved.has(slot.i) && (!only || slot.rack === only))
      .sort((a, b) => cost(a) - cost(b));
  }

  const freeTray = () => cell.traySlots.map((_, tray) => ({ tray })).filter(({ tray }) => !trayed.has(tray));

  const fullMessage = (only = $('rack').value) => (only ? `The ${only} rack is full.` : 'The racks are full.');

  const distance = ({ x, y }, { position }) => Math.hypot(position[0] - x, position[1] - y);

  /** Free places for a standing book. With `roomy`, those furthest from everything come first. */
  function standingPlaces(seen, roomy) {
    const room = (spot) => Math.min(1, ...seen.map((book) => distance(spot, book) - (book.flat ? 0.05 : 0)));
    const free = cell.spots.filter((spot) => room(spot) > SPOT_GAP);
    return roomy ? free.sort((a, b) => room(b) - room(a)) : free;
  }

  /** Where a book of this thickness can lie: on low piles first, then where a new pile can start, then on higher piles. */
  function lyingPlaces(seen, thickness) {
    const { top } = cell.table;
    const tops = seen.filter((book) => book.flat && book.on_table)
      .map((book) => ({ book, height: book.position[2] + book.thickness / 2 - top }))
      .filter(({ height }) => height + thickness <= cell.piles.height)
      // The height is measured to a few mm, so the book is let go a little above it.
      .map(({ book, height }) => ({
        x: book.position[0], y: book.position[1], z: top + height + PILE_LIFT + thickness / 2, turn: book.yaw,
        cost: height < NICE_PILE ? 0 : 1 + height }));
    const starts = cell.pileSpots.filter((spot) => seen.every((book) => distance(spot, book) > PILE_GAP))
      .map((spot) => ({ ...spot, z: top + thickness / 2, cost: 1 }));
    return [...tops, ...starts].sort((a, b) => a.cost - b.cost);
  }

  /** The first of `targets` for which `plan` finds a motion: { target, stages, hold }. */
  async function firstPossible(targets, plan) {
    for (const left = targets.slice(0, 6); ;) {
      const target = left.shift();
      try {
        return { target, ...await plan(target) };
      } catch (e) {
        if (e.target !== 'put' || !left.length) throw e;  // otherwise try the next place
      }
    }
  }

  /**
   * Makes one move of book `id` to the first of `targets` that the arm can reach, driving there if need be.
   * Leaves the arm where it let go of the book. Resolves to that target, or null if stopped. Throws with a message if it cannot.
   */
  async function carry(id, take, targets, toPut, where, seen, current) {
    const name = nameOf(id);
    const placeName = (slot) => (slot === undefined ? 'table' : cell.slots[slot].rack);
    clearStages();
    const forget = () => (fromTray ? trayed.delete(take.tray) : shelved.delete(take.slot));
    const fromTray = take.tray !== undefined;
    const station = placeName(fromTray ? targets[0].i : take.slot);
    if (fromTray) targets = targets.filter(({ i }) => placeName(i) === station);
    if (steady !== station && !await park(station, seen, current)) return null;
    steady = station;
    setStatus(`Planning for ${name}…`);
    const others = othersThan(id, seen);
    let { target, stages, hold } = await firstPossible(targets, (at) => requestPlan({ take, put: toPut(at), others }));
    if (current.stopped) return null;
    showStages(stages);
    setStatus(where(target));

    const byFingers = stages.some((stage) => stage.gripper === 'close');
    const grip = stages.findIndex((stage) => stage.name === 'reach');
    if (!await play(stages, 0, grip, current)) return null;
    if (byFingers) {
      const ahead = await look(cameras.wrist);
      if (!ahead.some((d) => d.id === id)) {
        forget();
        const other = ahead[0] ? `${nameOf(ahead[0].id)} instead of ${name}` : `no book where ${name} should be`;
        await goHome(seen, current);
        throw new Error(`The gripper's camera sees ${other}. Take stock to correct the list.`);
      }
    }
    if (!await play(stages, grip, grip + 1, current)) return null;
    if (!sim.held) {
      await goHome(seen, current);
      throw new Error(`The gripper could not get hold of ${name}.`);
    }
    forget();

    let next = grip + 1;
    if (hold !== null) {
      // The rest is planned once the robot has parked and measured where it stands.
      if (!await play(stages, next, stages.length, current)) return null;
      const goal = placeName(target.i);
      if (!await park(goal, seen, current)) return null;
      steady = goal;
      const there = [target, ...targets.filter((at) => at !== target && placeName(at.i) === goal)];
      ({ target, stages } = await firstPossible(there, (at) => requestPlan({ hold, put: { ...toPut(at), thickness: thicknessOf(id) }, others })));
      if (current.stopped) return null;
      showStages(stages);
      setStatus(where(target));
      next = 0;
    }
    const backedOff = stages.findIndex((stage) => stage.name === 'retreat') + 1;
    if (!await play(stages, next, backedOff, current)) return null;
    const placed = !byFingers || (await look(cameras.wrist)).some((d) => d.id === id);
    if (placed && target.i !== undefined) shelved.set(target.i, id);
    if (placed && target.tray !== undefined) trayed.set(target.tray, id);
    if (!placed) throw new Error(`The gripper's camera does not see ${name} where it was put down.`);
    return target;
  }

  const isPiling = () => $('table-mode').value === 'pile';
  /** Whether a book is where "To table" would leave it. */
  const isDone = (book) => book?.on_table && Boolean(book.flat) === isPiling();

  /**
   * Takes book `id` `to` the "racks" (if given, to this `rack` or `slot`), the "table" or the "tray", in up to three moves: only
   * a standing book fits in a rack or on the tray, and only a standing one can be laid down.
   * Resolves to where it is now, or null if stopped.
   */
  async function move(id, to, current, { rack = $('rack').value, slot: only } = {}) {
    const name = nameOf(id);
    const room = () => {
      if (to === 'tray') return freeTray();
      const free = freeSlots(only === undefined ? rack : '').filter(({ i }) => only === undefined || i === only);
      // From the tray first to the rack where the robot is.
      return trayWith(id) === undefined ? free : free.sort((a, b) => (b.rack === landmark) - (a.rack === landmark));
    };
    const full = to === 'tray' ? 'The tray is full.' : fullMessage(rack);
    if (to !== 'table' && !room().length) throw new Error(full);
    for (let moves = 0; moves < 3; moves++) {
      const seen = await survey(current);
      if (current.stopped) return null;
      const slot = slotWith(id), tray = trayWith(id);
      const others = seen.filter((d) => d.id !== id);
      const book = isStored(id) ? null : seen.find((d) => d.id === id);
      if (book !== null) {
        if (!book) throw new Error(`The camera does not see ${name}. It may be under another book.`);
        if (!book.on_table) throw new Error(`${name} is neither standing nor lying flat on the table.`);
        if (to === 'table' && isDone(book)) return 'the table';
      }
      const take = book ? placeOf(book) : { ...(tray === undefined ? { slot } : { tray }), thickness: thicknessOf(id) };
      let targets, toPut, where;
      if (book?.flat) {
        [targets, toPut, where] = [standingPlaces(book.on_pile ? seen : others, to !== 'table'), place, () => `Standing ${name} up.`];
      } else if (to === 'tray') {
        [targets, toPut, where] = [room(), (target) => target, () => `Taking ${name} to the tray.`];
      } else if (to === 'racks') {
        [targets, toPut, where] = [room(), ({ i }) => ({ slot: i }), (target) => `Taking ${name} to the ${describe(target)}.`];
      } else if (book) {
        [targets, toPut, where] = [lyingPlaces(others, thicknessOf(id)), (target) => ({ ...place(target), flat: 'any' }), () => `Laying ${name} down.`];
      } else {
        [targets, toPut, where] = [standingPlaces(others, isPiling()), place, () => `Taking ${name} to the table.`];
      }
      if (!targets.length) throw new Error(to !== 'table' && !book?.flat ? full : 'There is no free place on the table.');
      const target = await carry(id, take, targets, toPut, where, others, current);
      if (!target) return null;
      if (target.i !== undefined) return describe(target);
      if (target.tray !== undefined) return 'the tray';
    }
    throw new Error(`${name} did not end up where it should.`);
  }

  async function run(work) {
    if (busy()) return;
    clearStages();
    if (sim.held) return setStatus('The gripper is already holding a book. Make it let go first.', true);
    const current = job = { stopped: false };
    sim.setGripper(false);
    sim.setSuction(false);
    setStatus('Looking…');
    steady = null;
    plans.clear();
    const fold = async () => {
      if (!current.stopped && !sim.held && !isHome()) await goHome(await look(cameras.table), current);
    };
    try {
      const result = await work(current);
      await fold();
      setStatus(current.stopped ? 'Stopped.' : result);
    } catch (e) {
      await fold().catch(() => {});  // what went wrong before matters more
      setStatus(e.message, true);
    } finally {
      if (job === current) job = null;
      plans.clear();
    }
  }

  /**
   * Takes the books `ids` `to` the "racks" or the "table". Several go together: as many as fit ride on the tray, and one
   * more stays in the gripper. Resolves to how many it moved, or null if stopped.
   * Books the arm cannot move, or that the camera does not see, are skipped and reported at the end.
   */
  async function moveAll(ids, to, current, rack = $('rack').value) {
    const left = new Set(ids), skipped = new Map();
    let moved = 0, loading = true;
    while (left.size > skipped.size) {
      const seen = await survey(current);
      if (current.stopped) return null;
      const open = [...left].filter((id) => !skipped.has(id));
      const aboard = open.filter((id) => trayWith(id) !== undefined);
      // Those in a pile can be seen once what is on them is gone.
      const waiting = open.filter((id) => slotWith(id) !== undefined || seen.some((d) => d.id === id && d.on_table));
      // First those where the robot is, then where most are.
      const near = (id) => waiting.filter((other) => rackOf(other) === rackOf(id)).length + (rackOf(id) === landmark ? 1000 : 0);
      waiting.sort((a, b) => near(b) - near(a));
      const fits = freeTray().length && (to === 'table' || freeSlots(rack).length > aboard.length);
      if (!aboard.length) loading = true;
      const load = loading && waiting.length && fits && open.length - aboard.length > 1;
      const id = loading && waiting.length ? waiting[0] : aboard[0];
      if (id === undefined) break;
      if (!load) loading = false;  // this one goes straight there, and then those on the tray
      try {
        if (await move(id, load ? 'tray' : to, current, { rack }) === null) return null;
        if (!load) {
          left.delete(id);
          moved += 1;
        }
        skipped.clear();  // the book that moved may have been in the way
      } catch (e) {
        if (!e.noMotion) throw new Error(moved ? `Moved ${moved}. ${e.message}` : e.message);
        skipped.set(id, `${nameOf(id)}: ${e.message}`);
      }
    }
    const unseen = [...left].filter((id) => !skipped.has(id)).map(nameOf);
    if (unseen.length) skipped.set(null, `The camera does not see ${unseen.join(' or ')}. It may be under another book.`);
    if (skipped.size) throw new Error(`Moved ${moved}. ${[...skipped.values()].join(' ')}`);
    return moved;
  }

  const count = (books) => `${books} ${books === 1 ? 'book' : 'books'}`;

  /** Takes every book on the table and on the tray to the racks. */
  const fillRacks = () => run(async (current) => {
    await survey(current);
    const moved = await moveAll(sim.books.map(({ id }) => id).filter((id) => slotWith(id) === undefined), 'racks', current);
    const full = shelved.size === cell.slots.length ? ' The racks are full.' : '';
    return moved ? `Done. Moved ${count(moved)} to the racks.${full}` : `No book is on the table.${full}`;
  });

  /** Fetches a few books from anywhere in the racks. */
  const fetchBooks = () => run(async (current) => {
    const left = [...shelved.values()], ids = [];
    while (ids.length < FETCH && left.length) ids.push(...left.splice(Math.floor(Math.random() * left.length), 1));
    return `Done. Moved ${count(await moveAll(ids, 'table', current))} to the table.`;
  });

  /**
   * Passes the gripper's camera along the shelves of the racks `names` and corrects the robot's list of books.
   * Resolves to what it found, in words, or to null if stopped.
   */
  async function takeStock(names, current) {
    const before = new Map([...shelved].map(([slot, id]) => [id, slot]));
    for (const name of names) {
      clearStages();
      const seen = await look(cameras.table);
      if (!isHome() && !await goHome(seen, current)) return null;
      if (!await park(name, seen, current)) return null;
      setStatus(`Looking at the books in the ${name} rack…`);
      const { stages } = await requestPlan({ scan: name, others: othersThan(null, seen) });
      if (current.stopped) return null;
      showStages(stages);
      const inView = new Set(), found = new Map();  // slot index -> book id
      for (let i = 0; i < stages.length; i++) {
        if (!await play(stages, i, i + 1, current)) return null;
        if (stages[i].name !== 'look') continue;
        for (const { id, slot } of await look(cameras.wrist)) if (slot !== undefined) found.set(slot, id);
        for (const slot of cameras.wrist.slots) inView.add(slot);
      }
      for (const slot of inView) shelved.delete(slot);
      for (const [slot, id] of found) {
        shelved.delete(slotWith(id));  // it is not where the list had it
        trayed.delete(trayWith(id));
        shelved.set(slot, id);
      }
    }
    const onTable = new Set(cameras.table.detections.map((d) => d.id));
    const list = (ids) => (ids.length > 6 ? `${ids.length} books` : ids.map(nameOf).join(', '));
    const moved = [...shelved].filter(([slot, id]) => before.get(id) !== slot).map(([, id]) => id);
    const gone = [...before.keys()].filter((id) => !isStored(id) && !onTable.has(id));
    return `Done. ${count(shelved.size)} in the racks. `
      + (moved.length ? `Not where the list had them: ${list(moved)}.` : 'All are where the list has them.')
      + (gone.length ? ` Not found: ${list(gone)}.` : '');
  }

  const rackNames = cell.rack.sides.map(({ name }) => name);
  const rackOf = (id) => cell.slots[slotWith(id)]?.rack ?? (trayWith(id) === undefined ? 'table' : 'tray');

  async function post(url, body) {
    const response = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }).catch(() => { throw new Error('The server is not answering. Is it still running?'); });
    const reply = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(reply.error ?? `The server failed (${response.status}).`);
    return reply;
  }

  const colorRank = new Map(COLORS.map(([name], i) => [name, i]));
  const ORDERS = {
    title: (a, b) => a.title.localeCompare(b.title, 'en'),
    color: (a, b) => colorRank.get(a.colorName) - colorRank.get(b.colorName) || ORDERS.title(a, b),
  };

  /** Sorts the books in `rack`, or in all racks if it is ''. Resolves to what it did, in words, or to null if stopped. */
  async function sortBooks(rack, by, current) {
    // A book where the list has an empty place would be run into.
    if (await takeStock(rack ? [rack] : rackNames, current) === null) return null;
    const books = sim.books.filter(({ id }) => isStored(id)).sort(ORDERS[by]);
    const { moves } = await post('/api/sort', {
      rack: rack || null, at: rackNames.includes(landmark) ? landmark : null, books: books.map(({ id }) => ({ id, slot: slotWith(id) ?? null })),
    });
    const title = `${rack ? `the ${rack} rack` : 'the racks'} by ${by === 'color' ? 'colour' : by}`;
    for (const [done, { id, slot }] of moves.entries()) {
      $('said').textContent = `Sorting ${title}: move ${done + 1} of ${moves.length}.`;
      try {
        if (await move(id, slot === null ? 'tray' : 'racks', current, { slot: slot ?? undefined }) === null) return null;
      } catch (e) {
        throw new Error(`Sorting ended after ${done} of ${moves.length} moves. ${e.message}`);
      }
    }
    $('said').textContent = '';
    return moves.length ? `Done. Sorted ${title}, in ${moves.length} ${moves.length === 1 ? 'move' : 'moves'}.` : `Nothing to do. It is sorted already: ${title}.`;
  }

  /** Has the server turn a request in plain words into actions, and carries them out. */
  const fulfil = (text) => run(async (current) => {
    setStatus('Thinking…');
    await survey(current);
    const { actions, reply } = await post('/api/ask', { text, books: sim.books.map(({ id, title, colorName }) => ({ id, title, color: colorName, place: rackOf(id) })) });
    $('said').textContent = reply;
    let moved = 0, stock = '';
    for (const { do: what, books, to, by } of actions) {
      if (current.stopped) return null;
      if (what === 'drive') {
        const seen = await look(cameras.table);
        if (!isHome() && !await goHome(seen, current)) return null;
        if (!await park(to, seen, current)) return null;
      } else if (what === 'check') {
        stock = await takeStock(to === 'racks' ? rackNames : [to], current);
      } else if (what === 'sort') {
        stock = await sortBooks(to === 'racks' ? '' : to, by, current);
      } else {
        const elsewhere = books.filter((id) => (to === 'racks' ? ['table', 'tray'].includes(rackOf(id)) : rackOf(id) !== to));
        moved += await moveAll(elsewhere, to === 'table' ? to : 'racks', current, to === 'racks' ? '' : to);
      }
    }
    if (stock) return stock;
    if (moved) return `Done. Moved ${count(moved)}.`;
    return actions.some((action) => action.do === 'drive') ? 'Done.' : actions.length ? 'Already there.' : 'Ready.';
  });

  for (const { name } of cell.rack.sides) for (const id of ['rack', 'sort-rack']) $(id).append(new Option(`${name} rack`, name));
  $('to-racks').addEventListener('click', fillRacks);
  $('to-table').addEventListener('click', fetchBooks);
  $('stock').addEventListener('click', () => run((current) => takeStock(rackNames, current)));
  $('sort').addEventListener('click', () => run((current) => sortBooks($('sort-rack').value, $('sort-by').value, current)));
  $('mix').addEventListener('click', () => {
    if (!isHome()) return setStatus('Fold the arm first, with Go home.', true);
    setStatus(`Somebody moved ${count(sim.mixUp())} in the racks. The robot does not know that yet.`);
  });
  $('ask').addEventListener('submit', (event) => {
    event.preventDefault();
    const text = $('wish').value.trim();
    if (!text || busy()) return;
    $('said').textContent = '';
    fulfil(text);
  });
  $('stop').addEventListener('click', () => {
    if (job) job.stopped = true;
    sim.stop();
  });
  $('home').addEventListener('click', () => run(async (current) => {
    const seen = await look(cameras.table);
    if (!isHome() && !await goHome(seen, current)) return null;
    await park('table', seen, current);
    return 'Ready.';
  }));
  const driveButtons = cell.parking.map(({ name }) => {
    const button = document.createElement('button');
    button.textContent = name === 'table' ? 'Table' : `${name[0].toUpperCase()}${name.slice(1)} rack`;
    button.addEventListener('click', () => run(async (current) => {
      const seen = await look(cameras.table);
      if (!isHome() && !await goHome(seen, current)) return null;
      await park(name, seen, current);
      return `The robot is at the ${button.textContent.toLowerCase()}.`;
    }));
    $('drives').append(button);
    return button;
  });

  $('push').addEventListener('click', () => {
    if (!isHome()) return setStatus('Fold the arm first, with Go home.', true);
    sim.push();
    setStatus('Somebody pushed the robot. It does not know that yet.');
  });

  $('add-box').addEventListener('click', () => {
    if (!sim.floor.addBox()) setStatus('There is no room for another box. Drag one of them, or clear the floor.', true);
  });
  $('person').addEventListener('click', () => {
    if (sim.floor.person) sim.floor.remove(sim.floor.person);
    else sim.floor.addPerson();
  });
  $('clear-floor').addEventListener('click', () => sim.floor.clear());

  const bookRows = sim.books.map((book) => {
    const row = document.createElement('li');
    row.innerHTML = '<div><strong></strong><small></small></div><button></button>';
    row.querySelector('strong').textContent = `${book.name} ${book.title}`;
    const button = row.querySelector('button');
    button.addEventListener('click', () => run(async (current) => {
      const where = await move(book.id, slotWith(book.id) === undefined ? 'racks' : 'table', current);
      return `Done. ${book.name} is now ${where === 'the table' ? 'on' : 'in'} the ${where?.replace('the ', '')}.`;
    }));
    $('seen').append(row);
    return { book, row, button, detail: row.querySelector('small') };
  });

  // --- camera pictures --------------------------------------------------------------

  const views = Object.fromEntries(Object.keys(cameras).map((name) => [name, document.querySelector(`[data-camera="${name}"]`)]));
  let topmost = 0;
  const isShown = (name) => !$('cameras').hidden && !cameras[name].canvas.hidden;
  const show = (button, element, shown) => {
    element.hidden = !shown;
    button.setAttribute('aria-expanded', shown);
  };
  for (const [name, button] of Object.entries(views)) {
    const { canvas } = cameras[name];
    const figure = canvas.parentElement;
    const offset = { x: 0, y: 0 };
    /** Moves the picture by this much, but not out of the 3D view. */
    const shift = (dx, dy) => {
      const box = figure.getBoundingClientRect(), room = $('view').getBoundingClientRect();
      offset.x += Math.max(room.left - box.left, Math.min(dx, room.right - box.right));
      offset.y += Math.max(room.top - box.top, Math.min(dy, room.bottom - box.bottom));
      figure.style.translate = `${offset.x}px ${offset.y}px`;
    };
    let grip = null, dragged = false;
    button.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      grip = { x: event.clientX, y: event.clientY };
      dragged = false;
      button.setPointerCapture(event.pointerId);
      figure.style.zIndex = ++topmost;  // over the others
    });
    button.addEventListener('pointermove', (event) => {
      if (!grip) return;
      const dx = event.clientX - grip.x, dy = event.clientY - grip.y;
      if (!dragged && Math.hypot(dx, dy) < 4) return;
      dragged = true;
      grip = { x: event.clientX, y: event.clientY };
      shift(dx, dy);
    });
    for (const type of ['pointerup', 'pointercancel']) button.addEventListener(type, () => { grip = null; });
    button.addEventListener('keydown', (event) => {
      const way = { ArrowLeft: [-20, 0], ArrowRight: [20, 0], ArrowUp: [0, -20], ArrowDown: [0, 20] }[event.key];
      if (!way) return;
      event.preventDefault();
      shift(...way);
    });
    button.addEventListener('click', () => {
      if (!dragged) show(button, canvas, canvas.hidden);
      dragged = false;
      shift(0, 0);
    });
    window.addEventListener('resize', () => shift(0, 0));
  }
  $('toggle-cameras').addEventListener('click', () => {
    show($('toggle-cameras'), $('cameras'), $('cameras').hidden);
    $('toggle-cameras').textContent = $('cameras').hidden ? 'Show cameras' : 'Hide cameras';
  });

  // --- every frame ----------------------------------------------------------------

  function refreshPanel() {
    $('person').textContent = sim.floor.person ? 'Send them away' : 'Let somebody walk';
    $('clear-floor').disabled = !sim.floor.things.length;
    const scanned = sim.floor.scan(), { position } = laser.geometry.attributes;
    scanned.forEach(([x, y], i) => position.setXYZ(i, x, y, 0.07));
    position.needsUpdate = true;
    laser.geometry.setDrawRange(0, scanned.length);
    const locked = busy();
    $('moves').hidden = locked;
    $('stop').hidden = !locked;
    for (const id of ['to-racks', 'to-table', 'gripper', 'home', 'reset', 'push', 'rack', 'table-mode', 'send', 'stock', 'mix', 'sort', 'sort-rack', 'sort-by']) $(id).disabled = locked;
    for (const button of driveButtons) button.disabled = locked;
    $('gripper').textContent = sim.held && sim.sucking ? 'Let go' : sim.gripperClosed ? 'Open gripper' : 'Close gripper';
    const [x, y, heading] = sim.belief;
    ghost.position.set(x, y, 0);
    ghost.rotation.z = heading;
    const { shift, turn } = sim.error(landmark ?? 'table');
    $('where').textContent = `It thinks it is at x ${(x * 100).toFixed(1)}, y ${(y * 100).toFixed(1)} cm, turned ${Math.round(heading * DEGREES) + 0}°. `
      + `Really that is off by ${(shift * 1000).toFixed(1)} mm and ${Math.abs(turn * DEGREES).toFixed(1)}°, measured from the ${landmark && landmark !== 'table' ? `${landmark} rack` : 'table'}.`;
    const where = new Map([...shelved].map(([slot, id]) => [id, slot]));
    $('count').textContent = `${shelved.size} of ${cell.slots.length} places in the racks are filled, says the robot's list.${trayed.size ? ` ${count(trayed.size)} on its tray.` : ''}`;
    const wrong = [...shelved].filter(([slot, id]) => !sim.isIn(slot, id)).length;
    if (wrong) $('count').textContent += ` Really ${count(wrong)} ${wrong === 1 ? 'is' : 'are'} not where it says.`;
    for (const { book, row, button, detail } of bookRows) {
      const slot = where.get(book.id);
      row.style.order = slot === undefined ? 0 : 1;  // those on the table first
      const found = cameras.table.detections.find((d) => d.id === book.id);
      button.disabled = locked || (!isStored(book.id) && !found?.on_table);
      const action = slot === undefined ? 'To rack' : 'To table';
      if (button.textContent !== action) {
        button.textContent = action;
        button.setAttribute('aria-label', `${book.name} ${action.toLowerCase()}`);
      }
      let text = cameras.table.error ?? 'not seen, maybe under another book';
      if (sim.isHeld(book)) text = 'in the gripper';
      else if (slot !== undefined) text = describe(cell.slots[slot]);
      else if (trayWith(book.id) !== undefined) text = 'on the tray of the robot';
      else if (found && !found.on_table) text = 'seen, but not standing or on top of a pile';
      else if (found) {
        const error = Math.hypot(found.position[0] - book.object.position.x, found.position[1] - book.object.position.y) * 1000;
        text = (found.flat ? found.on_pile ? 'on a pile, ' : 'lying, ' : 'standing, ') + `x ${(found.position[0] * 100).toFixed(1)}, y ${(found.position[1] * 100).toFixed(1)} cm`
          + (book.atRest ? `, off by ${error.toFixed(1)} mm` : '');
      }
      if (detail.textContent !== text) detail.textContent = text;
    }
    for (const { book, inputs, fields } of rows) {
      const hidden = where.has(book.id) || trayWith(book.id) !== undefined;
      for (const field of fields) field.hidden = hidden;
      if (hidden) continue;
      const values = [book.object.position.x * 100, book.object.position.y * 100, book.turn * DEGREES];
      inputs.forEach((field, i) => {
        field.disabled = locked || sim.isHeld(book) || sim.isCovered(book);
        const text = (Math.round(values[i] * 10) / 10 + 0).toString();
        if (document.activeElement !== field && field.value !== text) field.value = text;
      });
    }
    for (const { joint, slider, output } of jointRows) {
      slider.disabled = locked;
      slider.value = joint.value * DEGREES;
      output.textContent = `${Math.round(joint.value * DEGREES) + 0}°`;
    }
  }

  setStatus('Ready.');
  let sinceRefresh = 1;
  viewer.start((seconds) => {
    sim.update(seconds);
    cameras.table.update(seconds);
    // The picture from above keeps the list of books up to date. The others are only to look at.
    for (const name of ['wrist', 'base']) if (isShown(name)) cameras[name].update(seconds);
    sinceRefresh += seconds;
    if (sinceRefresh < 0.1) return;
    sinceRefresh = 0;
    refreshPanel();
  });
}

main().catch((e) => {
  console.error(e);
  setStatus(`The scene could not be loaded: ${e.message}`, true);
});
