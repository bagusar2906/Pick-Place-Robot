import * as THREE from 'three';
import { loadRobot } from './robot.js';
import { createCameras } from './camera.js';
import { loadCell, makeBase, makeBook, makeHighlight, makeLandmarks, makeOutline, makeRack, makeSuctionCup, makeTable, makeTray, standRack } from './cell.js';
import { createSimulation } from './simulation.js';
import { fits, keepState, loadState, restoreRoom, saveRoom } from './state.js';
import { Team } from './team.js';
import { createViewer } from './viewer.js';
import { DRAWN } from './worker.js';

const STAGE_NAMES = {
  look: 'Look at a shelf', survey: 'Look at the table', drive: 'Drive', fold: 'Fold the arm', approach: 'Move to the book', reach: 'Take hold', lift: 'Take it out', carry: 'Carry',
  insert: 'Put on the shelf', lower: 'Put on the table', stand: 'Stand it up', lay: 'Lay it down', retreat: 'Back off', home: 'Return',
};
const PAINT = [{ shell: 0xe2e6ec, lines: 0x35c2ff }, { shell: 0xf2a65a, lines: 0xff9a3c }];  // of each robot, and of its way and outline
const ROBOTS = new URLSearchParams(location.search).get('robots') === '1' ? 1 : PAINT.length;
const DEGREES = 180 / Math.PI;
const $ = (id) => document.getElementById(id);

const viewer = createViewer($('view'), { eye: [3.6, -2.8, 8.6], target: [-3.6, -0.3, 0.3], extent: 5, light: [1.1, -0.5, 1.7] });

function setStatus(text, bad = false) {
  $('status').textContent = text;
  $('status').classList.toggle('bad', bad);
}

async function main() {
  const { room, page = {} } = await loadState();
  const cell = await loadCell(room);
  const robots = await Promise.all(PAINT.slice(0, ROBOTS).map(() => loadRobot(cell.robot.height)));
  const bases = robots.map(({ base }) => base);
  const sim = await createSimulation(robots, cell);
  await Promise.all(sim.books.map(async (book) => book.object.add(await makeBook(cell.book, book))));
  viewer.scene.add(
    ...bases, ...cell.tables.map((at) => standRack(makeTable(cell.table), { angle: at.turn * DEGREES, position: [at.x, at.y] })), ...sim.books.map((book) => book.object),
    ...cell.realSides.map((side) => standRack(makeRack(cell), side)));
  // The main table has the first tags, then come the racks, then the other tables.
  const [first, ...more] = cell.tables.map((at) => {
    const { x, y } = cell.fromTable(at, { x: cell.table.x[0], y: 0, turn: 0 });
    return { angle: at.turn * DEGREES, position: [x, y], side: cell.landmarks.table };
  });
  const marked = [first, ...cell.realSides.map((side) => ({ ...side, side: cell.landmarks.rack })), ...more];
  viewer.scene.add(...await Promise.all(marked.map(async (at, i) => standRack(await makeLandmarks(cell.landmarks, i, at.side), at))));
  viewer.scene.add(sim.floor.group);
  viewer.camera.layers.enable(DRAWN);
  const cameras = await createCameras(viewer, robots, { wrist: $('wrist-camera'), base: $('base-camera') });
  const team = new Team(sim, cell, cameras, PAINT.map(({ lines }) => lines), { say: setStatus, tell: (text) => { $('said').textContent = text; } });
  const drawings = robots.map((robot, i) => {
    const laser = new THREE.Points(new THREE.BufferGeometry(), new THREE.PointsMaterial({ color: 0xff3b30, size: 0.035 }));  // what its scanner sees
    laser.geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(3 * 360), 3));
    laser.frustumCulled = false;
    laser.layers.set(DRAWN);
    const ghost = makeOutline(cell.base, PAINT[i].lines);  // where it thinks it is
    viewer.scene.add(ghost, team.workers[i].plans);
    const { model: chassis, wheels } = makeBase(cell.robot, cell.base, ROBOTS > 1 ? i + 1 : 0, PAINT[i].shell);
    robot.base.add(laser, chassis, makeTray(cell));
    robot.wheels = wheels;
    robot.tcp.add(makeSuctionCup(cell.suction));
    return { laser, ghost };
  });
  Object.assign(window, { sim, team });  // handy in the browser console
  const nameOf = ({ number }) => (ROBOTS > 1 ? `Robot ${number}` : 'The robot');

  // --- which robot ------------------------------------------------------------------
  // One is selected. Its cameras, its plan and its joints are shown, and it does what one robot is enough for.

  function select(worker) {
    team.selected = worker;
    robotRows[worker.index].radio.checked = true;
    for (const { cameras: own } of team.workers) for (const name of ['wrist', 'base']) own[name].shown = own === worker.cameras;
    for (const name of ['wrist', 'base']) worker.cameras[name].draw();
  }
  const robotRows = team.workers.map((worker) => {
    const row = document.createElement('label');
    row.innerHTML = '<input type="radio" name="robot"><strong></strong><span></span>';
    row.style.setProperty('--paint', `#${PAINT[worker.index].lines.toString(16).padStart(6, '0')}`);
    row.children[0].addEventListener('change', () => select(worker));
    row.children[1].textContent = nameOf(worker);
    $('robots').append(row);
    return { worker, radio: row.children[0], text: row.children[2] };
  });
  $('robots').hidden = ROBOTS === 1;
  team.select = select;
  select(team.workers[0]);
  $('robot-count').value = ROBOTS;
  $('robot-count').addEventListener('change', () => { location.search = $('robot-count').value === '1' ? '?robots=1' : ''; });

  // --- moving books by hand ---------------------------------------------------------

  const rows = sim.books.map((book) => {
    const label = document.createElement('span');
    label.textContent = book.name;
    const inputs = ['x in centimetres', 'y in centimetres', 'rotation in degrees'].map((what, i) => {
      const input = document.createElement('input');
      Object.assign(input, { type: 'number', step: i === 2 ? 5 : 1 });
      input.setAttribute('aria-label', `${book.name} ${what}`);
      input.addEventListener('change', () => {
        if (sim.isHeld(book)) return;
        const [x, y, turn] = inputs.map((field) => field.valueAsNumber || 0);
        sim.moveBook(book, { x: x / 100, y: y / 100, turn: turn / DEGREES });
      });
      return input;
    });
    $('fields').append(label, ...inputs);
    return { book, inputs, fields: [label, ...inputs] };
  });

  const raycaster = new THREE.Raycaster();
  /** The box or person on the floor that the mouse points at. These can be moved at any time, also in front of a robot. */
  function pointedThing() {
    let object = raycaster.intersectObjects([...bases, ...sim.books.map((book) => book.object), sim.floor.group])[0]?.object;
    while (object && !object.userData.thing) object = object.parent;
    return object?.userData.thing;
  }
  // The bookshelf under the mouse gets a frame and a label. They are numbered in the order of the map.
  const shelves = cell.realSides.map((side, i) => {
    const { model, body } = makeHighlight(cell);
    standRack(model, side).traverse((part) => part.layers.set(DRAWN));  // the robots' cameras do not see it
    model.updateMatrixWorld(true);
    model.visible = false;
    viewer.scene.add(model);
    return { model, body, name: side.name, number: i + 1 };
  });
  const shelfRay = new THREE.Raycaster();
  shelfRay.layers.set(DRAWN);
  function pointAtShelf(event) {
    let shelf = null;
    if (event) {
      shelfRay.ray.copy(raycaster.ray);
      const hit = shelfRay.intersectObjects(shelves.map(({ body }) => body), false)[0];
      const before = hit && raycaster.intersectObjects([...bases, sim.floor.group])[0];
      if (hit && !(before?.distance < hit.distance)) shelf = shelves.find(({ body }) => body === hit.object);
    }
    for (const { model } of shelves) model.visible = model === shelf?.model;
    const tip = $('shelf-tip');
    tip.hidden = !shelf;
    if (!shelf) return;
    const places = cell.slots.map(({ rack }, slot) => ({ rack, slot })).filter(({ rack }) => rack === shelf.name);
    tip.querySelector('strong').textContent = `Bookshelf ${shelf.number}`;
    tip.querySelector('span').textContent = `${shelf.name} rack, ${places.filter(({ slot }) => team.shelved.has(slot)).length} of ${places.length} places filled`;
    const view = $('view').getBoundingClientRect(), x = event.clientX - view.left, y = event.clientY - view.top;
    tip.style.left = `${Math.max(4, Math.min(x + 14, view.width - tip.offsetWidth - 4))}px`;
    tip.style.top = `${y + 18 + tip.offsetHeight > view.height ? y - tip.offsetHeight - 10 : y + 18}px`;
  }
  viewer.canvas.addEventListener('pointerleave', () => pointAtShelf(null));
  viewer.controls.addEventListener('change', () => pointAtShelf(null));  // another one may be under the mouse now

  let drag = null;
  function aim(event) {
    const box = viewer.canvas.getBoundingClientRect();
    raycaster.setFromCamera(new THREE.Vector2(
      ((event.clientX - box.left) / box.width) * 2 - 1, 1 - ((event.clientY - box.top) / box.height) * 2), viewer.camera);
  }
  function pointedBook() {
    const hit = raycaster.intersectObjects([...bases, ...sim.books.map((book) => book.object)])[0]?.object;
    const book = sim.books.find(({ object }) => object === hit?.parent?.parent);
    return book && !sim.isHeld(book) && !sim.isRiding(book) && !sim.isCovered(book) ? book : null;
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
    pointAtShelf(event.buttons === 0 && !drag ? event : null);
    if (!drag) {
      viewer.canvas.style.cursor = event.buttons === 0 && (pointedThing() || pointedBook()) ? 'grab' : '';
      return;
    }
    viewer.canvas.style.cursor = 'grabbing';
    const point = raycaster.ray.intersectPlane(drag.plane, new THREE.Vector3());
    if (point && drag.thing) sim.floor.place(drag.thing, point.x + drag.dx, point.y + drag.dy);
    else if (point) sim.moveBook(drag.book, { x: point.x + drag.dx, y: point.y + drag.dy, turn: drag.turn });
  });
  for (const type of ['pointerup', 'pointercancel']) {
    viewer.canvas.addEventListener(type, () => {
      if (drag?.thing) drag.thing.grabbed = false;
      drag = null;
      viewer.controls.enabled = true;
    });
  }

  // --- arm ------------------------------------------------------------------------

  const jointRows = robots[0].arm.map(({ lower, upper }, i) => {
    const row = document.createElement('label');
    row.className = 'joint';
    row.innerHTML = `<span>Joint ${i + 1}</span><input type="range" step="1"><output></output>`;
    const [, slider, output] = row.children;
    slider.min = Math.ceil(lower * DEGREES);
    slider.max = Math.floor(upper * DEGREES);
    slider.addEventListener('input', () => {
      const { machine } = team.selected, angle = slider.value / DEGREES;
      team.byHand(() => {
        if (machine.jog(i, angle)) setStatus('Moving the arm by hand.');
        else setStatus('That would push the arm into something.', true);
      }, team.selected);
    });
    $('joints').append(row);
    return { slider, output };
  });
  $('gripper').addEventListener('click', () => {
    const { machine } = team.selected, closed = machine.gripperClosed, letsGo = machine.held && machine.sucking;
    team.byHand(() => (letsGo ? machine.setSuction(false) : machine.setGripper(!closed)), team.selected);
  });
  $('reset').addEventListener('click', () => team.byHand(() => {
    team.reset();
    setStatus('Ready.');
  }));

  // --- what the robots can do -------------------------------------------------------
  // While they are at work, a job waits until those before it are done. It keeps what was chosen when it was asked for.

  for (const { name } of cell.rack.sides) for (const id of ['rack', 'sort-rack']) $(id).append(new Option(`${name} rack`, name));
  for (const { name } of cell.tables) $('table').append(new Option(name, name));
  const choose = () => Object.assign(team, { rack: $('rack').value, table: $('table').value, isPiling: $('table-mode').value === 'pile' });
  for (const id of ['rack', 'table', 'table-mode']) $(id).addEventListener('change', choose);
  const choices = ['rack', 'table', 'table-mode', 'sort-rack', 'sort-by'].map($);
  for (const field of choices) {
    const chosen = page.choices?.[field.id];
    if ([...field.options].some(({ value }) => value === chosen)) field.value = chosen;
  }
  choose();
  $('to-racks').disabled = $('to-table').disabled = false;
  $('to-racks').addEventListener('click', () => {
    const { rack } = team;
    team.run(() => team.fillRacks(rack), rack ? `fill the ${rack} rack` : 'fill the racks');
  });
  $('to-table').addEventListener('click', () => {
    const { table } = team;
    team.run(() => team.fetchBooks(table), `bring 5 books${table && ` to the ${table}`}`);
  });
  $('stock').addEventListener('click', () => team.run(() => team.takeStock(), 'take stock'));
  $('sort').addEventListener('click', () => {
    const rack = $('sort-rack').value, by = $('sort-by').value;
    team.run(() => team.sortBooks(rack, by), `sort ${rack ? `the ${rack} rack` : 'all racks'}`);
  });
  // Nobody reaches into a rack where an arm is at work, so this waits as well.
  $('mix').addEventListener('click', () => team.run(async () => {
    if (!team.workers.every((worker) => worker.isHome())) throw new Error('Fold the arm first, with Go home.');
    const moved = sim.mixUp();
    return `Somebody moved ${moved} ${moved === 1 ? 'book' : 'books'} in the racks. The ${ROBOTS > 1 ? 'robots do' : 'robot does'} not know that yet.`;
  }, 'mix up books'));
  $('ask').addEventListener('submit', (event) => {
    event.preventDefault();
    const text = $('wish').value.trim();
    if (text) team.run(() => team.fulfil(text), `“${text}”`);
  });
  $('stop').addEventListener('click', () => team.stop());
  const sendTo = (place, label) => {
    const robot = team.selected;
    team.run(async () => {
      await team.drive(place, robot);
      return `${nameOf(robot)} is at the ${label}.`;
    }, `${nameOf(robot).replace('The', 'the')} to the ${label}`);
  };
  $('home').addEventListener('click', () => sendTo(cell.tables[0].name, cell.tables[0].name));
  for (const { name } of cell.parking) {
    const button = document.createElement('button');
    button.textContent = `${name[0].toUpperCase()}${name.slice(1)}${cell.isTable(name) ? '' : ' rack'}`;
    button.addEventListener('click', () => sendTo(name, button.textContent.toLowerCase()));
    $('drives').append(button);
  }

  $('push').addEventListener('click', () => {
    if (team.busy) pushes.add(team.selected);
    else if (team.selected.isHome()) push(team.selected);
    else setStatus('Fold the arm first, with Go home.', true);
  });
  const pushes = new Set();  // robots that get a push once they drive. With its arm in a rack, one would break something
  function push(worker) {
    pushes.delete(worker);
    worker.machine.push();
    setStatus(`Somebody pushed ${nameOf(worker).replace('The', 'the')}. It does not know that yet.`);
  }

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
    button.addEventListener('click', () => {
      if (team.errandOf(book.id)) return team.cancel(book.id);
      const to = team.slotWith(book.id) === undefined ? 'racks' : team.table || 'table', { rack } = team;
      team.send(book.id, to, rack);
    });
    $('seen').append(row);
    return { book, row, button, detail: row.querySelector('small') };
  });

  // --- camera pictures --------------------------------------------------------------

  const views = Object.fromEntries(Object.keys(team.selected.cameras).map((name) => [name, document.querySelector(`[data-camera="${name}"]`)]));
  const pictures = {};  // name -> how to save and restore where it is
  let topmost = 0;
  const isShown = (name) => !$('cameras').hidden && !team.selected.cameras[name].canvas.hidden;
  const show = (button, element, shown) => {
    element.hidden = !shown;
    button.setAttribute('aria-expanded', shown);
  };
  for (const [name, button] of Object.entries(views)) {
    const { canvas } = team.selected.cameras[name];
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
    pictures[name] = {
      save: () => ({ ...offset, folded: canvas.hidden }),
      restore({ x, y, folded: isFolded }) {
        show(button, canvas, !isFolded);
        shift(x, y);
      },
    };
  }
  const showCameras = (isShown) => {
    show($('toggle-cameras'), $('cameras'), isShown);
    $('toggle-cameras').textContent = isShown ? 'Hide cameras' : 'Show cameras';
  };
  $('toggle-cameras').addEventListener('click', () => showCameras($('cameras').hidden));

  const folded = new Set(page.folded);
  const fold = (name, isFolded) => {
    if (isFolded) folded.add(name);
    else folded.delete(name);
  };
  for (const section of document.querySelectorAll('[data-fold]')) {
    section.open = !folded.has(section.dataset.fold);
    section.addEventListener('toggle', () => fold(section.dataset.fold, !section.open));
  }
  const showPanel = (isShown) => {
    show($('toggle-panel'), $('panel'), isShown);
    $('toggle-panel').textContent = isShown ? 'Hide panel' : 'Show panel';
  };
  showPanel(!folded.has('panel'));
  $('toggle-panel').addEventListener('click', () => {
    showPanel($('panel').hidden);
    fold('panel', $('panel').hidden);
  });
  $('stop-here').addEventListener('click', () => team.stop());
  for (const [name, layout] of Object.entries(page.pictures ?? {})) pictures[name]?.restore(layout);  // now that it is clear how much room there is
  if (page.camerasHidden) showCameras(false);

  // --- every frame ----------------------------------------------------------------

  const count = (books) => `${books} ${books === 1 ? 'book' : 'books'}`;

  let listed = null;  // the stages on the page
  /** Lists the stages of a robot's plan. */
  function showPlan({ stages, stageAt }) {
    const key = stages.map(({ name, time }) => name + time).join();
    if (key !== listed) {
      listed = key;
      $('stages').replaceChildren(...stages.map(({ name, time }) => {
        const item = document.createElement('li');
        item.innerHTML = '<span></span><span></span>';
        item.children[0].textContent = STAGE_NAMES[name] ?? name;
        item.children[1].textContent = `${time.toFixed(1)} s`;
        return item;
      }));
    }
    [...$('stages').children].forEach((item, i) => { item.className = i < stageAt ? 'done' : i === stageAt ? 'active' : ''; });
  }

  function refreshPanel() {
    $('person').textContent = sim.floor.person ? 'Send them away' : 'Let somebody walk';
    $('clear-floor').disabled = !sim.floor.things.length;
    drawings.forEach(({ laser, ghost }, i) => {
      const scanned = sim.floor.scan(robots[i]), { position } = laser.geometry.attributes;
      scanned.forEach(([x, y], k) => position.setXYZ(k, x, y, 0.07));
      position.needsUpdate = true;
      laser.geometry.setDrawRange(0, scanned.length);
      const [x, y, heading] = team.workers[i].machine.belief;
      ghost.position.set(x, y, 0);
      ghost.rotation.z = heading;
    });
    const { selected, shelved, busy } = team, { machine, landmark } = selected;
    if (busy) setStatus(team.job.stopped ? 'Stopping…' : ROBOTS > 1 ? 'At work.' : selected.text);
    for (const worker of pushes) if (!busy || worker.isRolling()) push(worker);
    // How the job before this one ended, and what comes after it.
    const next = [busy && team.said && `Before this: ${team.said}`, team.queue.length && `Next: ${team.queue.map(({ name }) => name).join(', ')}.`]
      .filter(Boolean).join(' ');
    if ($('queue').textContent !== next) $('queue').textContent = next;
    for (const { worker, text } of robotRows) {
      const doing = worker.text || (worker.trayed.size ? `${count(worker.trayed.size)} on its tray.` : 'Ready.');
      if (text.textContent !== doing) text.textContent = doing;
    }
    showPlan(selected);
    $('stop').hidden = !busy;
    $('stop-here').hidden = !busy || !$('panel').hidden;
    $('gripper').textContent = machine.held && machine.sucking ? 'Let go' : machine.gripperClosed ? 'Open gripper' : 'Close gripper';
    const [x, y, heading] = machine.belief;
    const { shift, turn } = machine.error(landmark ?? cell.tables[0].name);
    $('where').textContent = `${nameOf(selected)} thinks it is at x ${(x * 100).toFixed(1)}, y ${(y * 100).toFixed(1)} cm, turned ${Math.round(heading * DEGREES) + 0}°. `
      + `Really that is off by ${(shift * 1000).toFixed(1)} mm and ${Math.abs(turn * DEGREES).toFixed(1)}°, measured from the ${landmark && !cell.isTable(landmark) ? `${landmark} rack` : landmark ?? cell.tables[0].name}.`;
    const where = new Map([...shelved].map(([slot, id]) => [id, slot]));
    $('count').textContent = `${shelved.size} of ${cell.slots.length} places in the racks are filled, says the ${ROBOTS > 1 ? "robots'" : "robot's"} list.`;
    const onTray = team.workers.reduce((sum, { trayed }) => sum + trayed.size, 0);
    if (onTray) $('count').textContent += ` ${count(onTray)} on ${onTray === selected.trayed.size ? 'its' : 'their'} tray${onTray === selected.trayed.size ? '' : 's'}.`;
    const wrong = [...shelved].filter(([slot, id]) => !sim.isIn(slot, id)).length;
    if (wrong) $('count').textContent += ` Really ${count(wrong)} ${wrong === 1 ? 'is' : 'are'} not where it says.`;
    for (const { book, row, button, detail } of bookRows) {
      const carrier = team.carrierOf(book.id);
      const slot = where.get(book.id);
      row.style.order = slot === undefined ? 0 : 1;  // those on the table first
      const listed = team.tabled.get(book.id), found = listed?.seen;
      const task = team.errandOf(book.id);
      button.disabled = task === 'ending';
      const action = task ? 'Cancel' : slot === undefined ? 'To rack' : 'To table';
      if (button.textContent !== action) {
        button.textContent = action;
        button.setAttribute('aria-label', task ? `Cancel moving ${book.name}` : `${book.name} ${action.toLowerCase()}`);
      }
      let text = listed ? `${listed.table}, not in sight so far` : 'not on any list';
      if (sim.isHeld(book)) text = 'in a gripper';
      else if (slot !== undefined) text = `${cell.slots[slot].rack} rack, shelf ${cell.slots[slot].shelf}, place ${cell.slots[slot].place}`;
      else if (carrier) text = `on the tray of ${nameOf(carrier).replace(/^./, (c) => c.toLowerCase())}`;
      else if (found && !found.on_table) text = 'seen, but not standing or on top of a pile';
      else if (found) {
        const error = Math.hypot(found.position[0] - book.object.position.x, found.position[1] - book.object.position.y) * 1000;
        text = (found.flat ? found.on_pile ? 'on a pile, ' : 'lying, ' : 'standing, ') + `${found.table}, x ${(found.position[0] * 100).toFixed(1)}, y ${(found.position[1] * 100).toFixed(1)} cm`
          + (!book.atRest ? '' : error < 30 ? `, off by ${error.toFixed(1)} mm` : ', but it has been moved since');
      }
      if (detail.textContent !== text) detail.textContent = text;
    }
    for (const { book, inputs, fields } of rows) {
      const hidden = where.has(book.id) || team.carrierOf(book.id) !== undefined;
      for (const field of fields) field.hidden = hidden;
      if (hidden) continue;
      const values = [book.object.position.x * 100, book.object.position.y * 100, book.turn * DEGREES];
      inputs.forEach((field, i) => {
        field.disabled = sim.isHeld(book) || sim.isCovered(book);
        const text = (Math.round(values[i] * 10) / 10 + 0).toString();
        if (document.activeElement !== field && field.value !== text) field.value = text;
      });
    }
    for (const [i, { slider, output }] of jointRows.entries()) {
      const joint = machine.robot.arm[i];
      slider.value = joint.value * DEGREES;
      output.textContent = `${Math.round(joint.value * DEGREES) + 0}°`;
    }
  }

  // --- over a reload --------------------------------------------------------------
  // The server keeps the room and the layout of the page.

  const { camera, controls } = viewer;
  if (page.view) {
    camera.position.fromArray(page.view.eye);
    controls.target.fromArray(page.view.target);
    controls.update();
  }
  setStatus('Ready.');
  if (fits(room, cell.mark, ROBOTS)) {
    try {
      restoreRoom(room, sim, team);
      if (room.busy) setStatus('The page was reloaded, which stopped the robots. Everything is where it was.');
    } catch (e) {
      console.error('The saved room cannot be restored:', e);
      team.reset();
    }
  }
  if (team.workers[page.robot]) select(team.workers[page.robot]);
  const places = (vector) => vector.toArray().map((v) => Math.round(v * 1000) / 1000);
  keepState({
    room: () => saveRoom(sim, team),
    page: () => ({
      folded: [...folded].sort(), camerasHidden: $('cameras').hidden, robot: team.selected.index,
      pictures: Object.fromEntries(Object.entries(pictures).map(([name, picture]) => [name, picture.save()])),
      choices: Object.fromEntries(choices.map(({ id, value }) => [id, value])),
      view: { eye: places(camera.position), target: places(controls.target) },
    }),
  });

  let sinceRefresh = 1;
  viewer.start((seconds) => {
    sim.update(seconds);
    // In between the robots take pictures of their own. These are only to look at.
    for (const name of ['wrist', 'base']) if (isShown(name)) team.selected.cameras[name].update(seconds);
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
