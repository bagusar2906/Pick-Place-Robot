import * as THREE from 'three';
import { loadRobot } from './robot.js';
import { createCameras } from './camera.js';
import { loadCell, makeBase, makeBook, makeParking, makeRack, makeSuctionCup, makeTable, standRack } from './cell.js';
import { createSimulation } from './simulation.js';
import { createViewer } from './viewer.js';

const STAGE_NAMES = {
  drive: 'Drive', fold: 'Fold the arm', approach: 'Move to the book', reach: 'Take hold', lift: 'Take it out', carry: 'Carry',
  insert: 'Put on the shelf', lower: 'Put on the table', stand: 'Stand it up', lay: 'Lay it down', retreat: 'Back off', home: 'Return',
};
const SHELF_ORDER = [3, 2, 4, 1, 5], PLACE_ORDER = [2, 3, 1, 4];  // the easiest to see come first
const SPOT_GAP = 0.17;  // m between a free spot on the table and the next book
const PILE_GAP = 0.22;  // the same for a new pile
const NICE_PILE = 3;    // books in a pile before another one is started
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
    robot.base, ...cell.parking.map((at) => makeParking(cell.base, at)), makeTable(cell.table), ...sim.books.map((book) => book.object),
    ...cell.rack.sides.map((side) => standRack(makeRack(cell.rack), side)));
  const { model: chassis, wheels } = makeBase(cell.robot, cell.base);
  robot.base.add(chassis);
  robot.wheels = wheels;
  robot.tcp.add(makeSuctionCup(cell.suction));
  const cameras = await createCameras(viewer, robot.tcp, { table: $('table-camera'), wrist: $('wrist-camera') });
  const shelved = new Map();  // slot index -> id of the book the wrist camera last saw there
  Object.assign(window, { sim, cameras, shelved });  // handy in the browser console

  let job = null;  // the running move, or sequence of moves: { stopped }
  const busy = () => job !== null;
  const nameOf = (id) => sim.books.find((book) => book.id === id)?.name ?? `tag ${id}`;
  const describe = ({ rack, shelf, place }) => `${rack} rack, shelf ${shelf}, place ${place}`;
  const slotWith = (id) => [...shelved].find(([, other]) => other === id)?.[0];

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
    return { book, inputs };
  });

  const raycaster = new THREE.Raycaster();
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
    return book && !sim.isHeld(book) && !sim.isCovered(book) ? book : null;
  }
  // Capture phase, so that this runs before the orbit controls see the event.
  viewer.canvas.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    aim(event);
    const book = pointedBook();
    if (!book) return;
    const from = book.object.position;
    const plane = new THREE.Plane(new THREE.Vector3(0, 0, 1), -from.z);
    const start = raycaster.ray.intersectPlane(plane, new THREE.Vector3());
    if (!start) return;
    drag = { book, plane, dx: from.x - start.x, dy: from.y - start.y, turn: book.turn };
    viewer.controls.enabled = false;
    viewer.canvas.setPointerCapture(event.pointerId);
  }, true);
  viewer.canvas.addEventListener('pointermove', (event) => {
    aim(event);
    if (!drag) {
      viewer.canvas.style.cursor = event.buttons === 0 && pointedBook() ? 'grab' : '';
      return;
    }
    viewer.canvas.style.cursor = 'grabbing';
    const point = raycaster.ray.intersectPlane(drag.plane, new THREE.Vector3());
    if (point && !busy()) sim.moveBook(drag.book, { x: point.x + drag.dx, y: point.y + drag.dy, turn: drag.turn });
  });
  for (const type of ['pointerup', 'pointercancel']) {
    viewer.canvas.addEventListener(type, () => { drag = null; viewer.controls.enabled = true; });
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
    $('stages').replaceChildren();
    setStatus('Ready.');
  });

  // --- moving books ---------------------------------------------------------------
  // The robot uses only what its cameras saw, and its own list of what it put where.
  // The simulator's own positions serve to show the error.

  sim.onStage = (index) => [...$('stages').children].forEach((item, i) => {
    const at = index + (sim.firstStage ?? 0);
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
      body: JSON.stringify({ joints: robot.angles, base: robot.pose, ...body }),
    }).catch(() => { throw new Error('The server is not answering. Is it still running?'); });
    const reply = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(reply.error ?? `The server failed (${response.status}).`);
      throw Object.assign(error, { noMotion: response.status === 422, target: reply.target });
    }
    return reply.stages;
  }

  function showStages(stages) {
    $('stages').replaceChildren(...stages.map(({ name, points }) => {
      const item = document.createElement('li');
      item.innerHTML = '<span></span><span></span>';
      item.children[0].textContent = STAGE_NAMES[name] ?? name;
      item.children[1].textContent = `${points.at(-1).t.toFixed(1)} s`;
      return item;
    }));
  }

  /** Plays stages `from` to `to`. Returns false if stopped. */
  async function play(stages, from, to, current) {
    sim.firstStage = from;
    return !current.stopped && await sim.play(stages.slice(from, to)) === 'finished' && !current.stopped;
  }

  const placeOf = ({ position, yaw, flat }) => ({ position, yaw, flat });
  const othersThan = (id, seen) => [
    ...seen.filter((book) => book.id !== id && book.on_table).map(placeOf),
    ...[...shelved].filter(([, other]) => other !== id).map(([slot]) => ({ slot })),
  ];

  /** Folds the arm and, if `parking` names a place, drives there. */
  async function goHome(seen, current, parking = null) {
    const stages = await requestPlan({ parking, others: othersThan(null, seen) });
    if (current.stopped) return;
    showStages(stages);
    await play(stages, 0, stages.length, current);
  }

  /** The books the camera sees on the table. If some are missing, the arm gets out of the way first. */
  async function survey(current) {
    let seen = await look(cameras.table);
    const missing = () => sim.books.some(({ id }) => slotWith(id) === undefined && !seen.some((book) => book.id === id));
    if (missing() && !isHome()) {
      setStatus('Some books are hidden. Moving the arm out of the way…');
      await goHome(seen, current);
      if (!current.stopped) seen = await look(cameras.table);
    }
    for (const { id, on_table: onTable } of seen) {
      if (onTable) shelved.delete(slotWith(id));  // somebody took it out
    }
    return seen;
  }

  /** Free slots, best first: the emptiest rack, then the shelves and places that are easiest to see. */
  function freeSlots() {
    const filled = (rack) => [...shelved.keys()].filter((i) => cell.slots[i].rack === rack).length;
    const cost = ({ rack, shelf, place: at }) => filled(rack) * 100 + SHELF_ORDER.indexOf(shelf) * 10 + PLACE_ORDER.indexOf(at);
    return cell.slots.map((slot, i) => ({ ...slot, i }))
      .filter((slot) => !shelved.has(slot.i) && (!$('rack').value || slot.rack === $('rack').value))
      .sort((a, b) => cost(a) - cost(b));
  }

  const distance = ({ x, y }, { position }) => Math.hypot(position[0] - x, position[1] - y);

  /** Free places for a standing book. With `roomy`, those furthest from everything come first. */
  function standingPlaces(seen, roomy) {
    const room = (spot) => Math.min(1, ...seen.map((book) => distance(spot, book) - (book.flat ? 0.05 : 0)));
    const free = cell.spots.filter((spot) => room(spot) > SPOT_GAP);
    return roomy ? free.sort((a, b) => room(b) - room(a)) : free;
  }

  /** Where a book can lie: on low piles first, then where a new pile can start, then on higher piles. */
  function lyingPlaces(seen) {
    const tops = seen.filter((book) => book.flat && book.on_table && book.level < cell.piles.max).map((book) => ({
      x: book.position[0], y: book.position[1], z: sim.levelHeight(book.level + 1), turn: book.yaw,
      cost: book.level < NICE_PILE ? 0 : book.level }));
    const starts = cell.pileSpots.filter((spot) => seen.every((book) => distance(spot, book) > PILE_GAP))
      .map((spot) => ({ ...spot, z: sim.levelHeight(1), cost: 1 }));
    return [...tops, ...starts].sort((a, b) => a.cost - b.cost);
  }

  /**
   * Plans and makes one move of book `id` to the first of `targets` that the arm can reach. Resolves to
   * that target, or null if stopped. Throws with a message if it cannot.
   */
  async function carry(id, take, targets, toPut, where, seen, current) {
    const name = nameOf(id);
    setStatus(`Planning for ${name}…`);
    let target, stages;
    for (const left = targets.slice(0, 6); !stages;) {
      target = left.shift();
      try {
        stages = await requestPlan({ take, put: toPut(target), others: othersThan(id, seen) });
      } catch (e) {
        if (e.target !== 'put' || !left.length) throw e;  // otherwise try the next place
      }
    }
    if (current.stopped) return null;
    showStages(stages);
    setStatus(where(target));

    const byFingers = stages.some((stage) => stage.gripper === 'close');
    const grip = stages.findIndex((stage) => stage.name === 'reach');
    const backedOff = stages.findIndex((stage) => stage.name === 'retreat') + 1;
    if (!await play(stages, 0, grip, current)) return null;
    if (byFingers) {
      const ahead = await look(cameras.wrist);
      if (!ahead.some((d) => d.id === id)) {
        shelved.delete(take.slot);
        const other = ahead[0] ? `${nameOf(ahead[0].id)} instead of ${name}` : `no book where ${name} should be`;
        await goHome(seen, current);
        throw new Error(`The gripper's camera sees ${other}.`);
      }
    }
    if (!await play(stages, grip, grip + 1, current)) return null;
    if (!sim.held) {
      await goHome(seen, current);
      throw new Error(`The gripper could not get hold of ${name}.`);
    }
    shelved.delete(take.slot);
    if (!await play(stages, grip + 1, backedOff, current)) return null;
    const placed = !byFingers || (await look(cameras.wrist)).some((d) => d.id === id);
    if (placed && target.i !== undefined) shelved.set(target.i, id);
    if (!await play(stages, backedOff, stages.length, current)) return null;
    if (!placed) throw new Error(`The gripper's camera does not see ${name} where it was put down.`);
    return target;
  }

  const isPiling = () => $('table-mode').value === 'pile';
  /** Whether a book is where "To table" would leave it. */
  const isDone = (book) => book?.on_table && Boolean(book.flat) === isPiling();

  /**
   * Takes book `id` to the racks or to the table, in up to two moves: only a standing book fits in a rack,
   * and only a standing one can be laid down. Resolves to where it is now, or null if stopped.
   */
  async function move(id, toRack, current) {
    const name = nameOf(id);
    for (let moves = 0; moves < 3; moves++) {
      const seen = await survey(current);
      if (current.stopped) return null;
      const slot = slotWith(id);
      const book = seen.find((d) => d.id === id);
      if (slot === undefined) {
        if (!book) throw new Error(`The camera does not see ${name}. It may be under another book.`);
        if (!book.on_table) throw new Error(`${name} is neither standing nor lying flat on the table.`);
        if (!toRack && isDone(book)) return 'the table';
      }
      const take = slot === undefined ? placeOf(book) : { slot };
      const others = seen.filter((d) => d.id !== id);
      let targets, toPut, where;
      if (slot === undefined && book.flat) {
        [targets, toPut, where] = [standingPlaces(book.level > 1 ? seen : others, toRack), place, () => `Standing ${name} up.`];
      } else if (toRack) {
        [targets, toPut, where] = [freeSlots(), ({ i }) => ({ slot: i }), (target) => `Taking ${name} to the ${describe(target)}.`];
      } else if (slot === undefined) {
        [targets, toPut, where] = [lyingPlaces(others), (target) => ({ ...place(target), flat: 'any' }), () => `Laying ${name} down.`];
      } else {
        [targets, toPut, where] = [standingPlaces(others, isPiling()), place, () => `Taking ${name} to the table.`];
      }
      if (!targets.length) throw new Error(`There is no free place ${toRack && !book?.flat ? 'in the rack' : 'on the table'}.`);
      const target = await carry(id, take, targets, toPut, where, others, current);
      if (!target) return null;
      if (target.i !== undefined) return describe(target);
    }
    throw new Error(`${name} did not end up where it should.`);
  }

  async function run(work) {
    if (busy()) return;
    $('stages').replaceChildren();
    if (sim.held) return setStatus('The gripper is already holding a book. Make it let go first.', true);
    const current = job = { stopped: false };
    sim.setGripper(false);
    sim.setSuction(false);
    setStatus('Looking…');
    try {
      const result = await work(current);
      setStatus(current.stopped ? 'Stopped.' : result);
    } catch (e) {
      setStatus(e.message, true);
    } finally {
      if (job === current) job = null;
    }
  }

  /** Moves every book to the racks or the table. Books the arm cannot move are skipped and reported. */
  const moveAll = (toRack) => run(async (current) => {
    let moved = 0;
    const skipped = new Map();
    while (!current.stopped) {
      const seen = await survey(current);
      if (current.stopped) return null;
      const next = sim.books.find(({ id }) => !skipped.has(id)
        && (toRack ? seen.some((d) => d.id === id && d.on_table)
          : slotWith(id) !== undefined || seen.some((d) => d.id === id && d.on_table && !isDone(d))));
      if (!next) break;
      try {
        if (!await move(next.id, toRack, current)) continue;
        moved += 1;
        skipped.clear();  // the book that moved may have been in the way
      } catch (e) {
        if (!e.noMotion) throw e;
        skipped.set(next.id, `${next.name}: ${e.message}`);
      }
    }
    if (skipped.size) throw new Error(`Moved ${moved}. ${[...skipped.values()].join(' ')}`);
    const seen = cameras.table.detections;
    const missing = sim.books.filter(({ id }) => slotWith(id) === undefined && !seen.some((d) => d.id === id));
    const piled = seen.reduce((sum, d) => sum + (d.on_table && d.level ? d.level - 1 : 0), 0);  // hidden under others
    if (toRack ? missing.length : missing.length > piled) throw new Error(`Moved ${moved}. The camera does not see ${missing.map((b) => b.name).join(' or ')}.`);
    if (!moved) return `Every book is ${toRack ? 'in a rack' : 'on the table'} already.`;
    return `Done. Moved ${moved} ${moved === 1 ? 'book' : 'books'} to ${toRack ? 'the racks' : 'the table'}.`;
  });

  for (const { name } of cell.rack.sides) $('rack').append(new Option(`${name} rack`, name));
  $('to-racks').addEventListener('click', () => moveAll(true));
  $('to-table').addEventListener('click', () => moveAll(false));
  $('stop').addEventListener('click', () => {
    if (job) job.stopped = true;
    sim.stop();
  });
  $('home').addEventListener('click', () => run(async (current) => {
    await goHome(await look(cameras.table), current, 'table');
    return 'Ready.';
  }));
  const driveButtons = cell.parking.map(({ name }) => {
    const button = document.createElement('button');
    button.textContent = name === 'table' ? 'Table' : `${name[0].toUpperCase()}${name.slice(1)} rack`;
    button.addEventListener('click', () => run(async (current) => {
      const seen = await look(cameras.table);
      setStatus(`Driving to the ${button.textContent.toLowerCase()}.`);
      await goHome(seen, current, name);
      return `The robot is at the ${button.textContent.toLowerCase()}.`;
    }));
    $('drives').append(button);
    return button;
  });

  const bookRows = sim.books.map((book) => {
    const row = document.createElement('li');
    row.innerHTML = '<div><strong></strong><small></small></div><button></button>';
    row.querySelector('strong').textContent = `${book.name} ${book.title}`;
    const button = row.querySelector('button');
    button.addEventListener('click', () => run(async (current) => {
      const where = await move(book.id, slotWith(book.id) === undefined, current);
      return `Done. ${book.name} is now ${where === 'the table' ? 'on' : 'in'} the ${where?.replace('the ', '')}.`;
    }));
    $('seen').append(row);
    return { book, button, detail: row.querySelector('small') };
  });

  // --- every frame ----------------------------------------------------------------

  function refreshPanel() {
    const locked = busy();
    $('moves').hidden = locked;
    $('stop').hidden = !locked;
    for (const id of ['to-racks', 'to-table', 'gripper', 'home', 'reset', 'rack', 'table-mode']) $(id).disabled = locked;
    for (const button of driveButtons) button.disabled = locked;
    $('gripper').textContent = sim.held && sim.sucking ? 'Let go' : sim.gripperClosed ? 'Open gripper' : 'Close gripper';
    for (const { book, button, detail } of bookRows) {
      const slot = slotWith(book.id);
      const found = cameras.table.detections.find((d) => d.id === book.id);
      button.disabled = locked || (slot === undefined && (!found || !found.on_table));
      const action = slot === undefined ? 'To rack' : 'To table';
      if (button.textContent !== action) {
        button.textContent = action;
        button.setAttribute('aria-label', `${book.name} ${action.toLowerCase()}`);
      }
      let text = cameras.table.error ?? 'not seen, maybe under another book';
      if (sim.isHeld(book)) text = 'in the gripper';
      else if (slot !== undefined) text = describe(cell.slots[slot]);
      else if (found && !found.on_table) text = 'seen, but not standing or on top of a pile';
      else if (found) {
        const error = Math.hypot(found.position[0] - book.object.position.x, found.position[1] - book.object.position.y) * 1000;
        text = (found.flat ? `lying, level ${found.level}, ` : 'standing, ') + `x ${(found.position[0] * 100).toFixed(1)}, y ${(found.position[1] * 100).toFixed(1)} cm`
          + (book.atRest ? `, off by ${error.toFixed(1)} mm` : '');
      }
      if (detail.textContent !== text) detail.textContent = text;
    }
    for (const { book, inputs } of rows) {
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
  viewer.start((seconds) => {
    sim.update(seconds);
    cameras.table.update(seconds);
    cameras.wrist.update(seconds);
    refreshPanel();
  });
}

main().catch((e) => {
  console.error(e);
  setStatus(`The scene could not be loaded: ${e.message}`, true);
});
