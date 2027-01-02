// The page: shows the room that the server runs, see host.js, and passes on what somebody wants of it.
import * as THREE from 'three';
import { loadCell, makeHighlight, makeOutline, standRack } from './cell.js';
import { showAi, showAnswer, showBy, showSolving } from './ai.js';
import { CAMERAS, connect, show as showFrame } from './live.js';
import { PAINT, furnish } from './room.js';
import { keepState, loadState } from './state.js';
import { createViewer } from './viewer.js';
import { DRAWN } from './worker.js';

const STAGE_NAMES = {
  look: 'Look at a shelf', survey: 'Look at the table', drive: 'Drive', fold: 'Fold the arm', approach: 'Move to the book', reach: 'Take hold', lift: 'Take it out', carry: 'Carry',
  insert: 'Put on the shelf', lower: 'Put on the table', stand: 'Stand it up', lay: 'Lay it down', retreat: 'Back off', home: 'Return',
};
const DEGREES = 180 / Math.PI;
const $ = (id) => document.getElementById(id);

const viewer = createViewer($('view'), { eye: [7.2, -8.2, 10.6], target: [-0.7, -1.5, 0.3], extent: 5, light: [1.1, -0.5, 1.7] });

function setStatus(text, bad = false) {
  $('status').textContent = text;
  $('status').classList.toggle('bad', bad);
}

// --- the connection to the room ---------------------------------------------------

let trouble = 'The room is starting…';  // why there is nothing new to show, or null
let world = null;                       // { map, robots, racks } of the room on this page
let onFrame = () => {}, onPicture = () => {};
let started;
const firstRoom = new Promise((resolve) => { started = resolve; });
const isSame = (a, b) => JSON.stringify([a.map, a.robots, a.racks]) === JSON.stringify([b.map, b.robots, b.racks]);
const link = connect('', (message) => {
  if (message instanceof ArrayBuffer) return onPicture(message);
  if (message.type === 'frame') return onFrame(message);
  if (message.type === 'ai') return showAi(message);
  if (message.type === 'room') {
    if (world && !isSame(world, message)) return location.reload();  // another room, with other racks or robots
    world = message;
    trouble = null;
    started(message);
  } else if (message.type === 'host') {
    if (message.up) link.send({ do: 'hello' });
    else trouble = message.trouble || 'The room is starting…';
  }
  if (trouble) setStatus(trouble, trouble !== 'The room is starting…');
}, () => {
  trouble = 'The server is not answering. Is it still running?';
  setStatus(trouble, true);
  showAi({ uses: [] });
});
/** Asks the room for something, see `commands` in host.js. */
const ask = (what, details) => link.send({ do: what, ...details });

async function main() {
  const [{ page = {} }, room] = await Promise.all([loadState(), firstRoom]);
  const cell = await loadCell(room);
  const ROBOTS = room.robots;
  const { sim, team, robots } = await furnish(viewer, cell, ROBOTS, (name) => $(`${name}-camera`), { say() {}, tell() {} });
  const bases = robots.map(({ base }) => base);
  viewer.camera.layers.enable(DRAWN);
  const drawings = robots.map((robot, i) => {
    const laser = new THREE.Points(new THREE.BufferGeometry(), new THREE.PointsMaterial({ color: 0xff3b30, size: 0.035 }));  // what its scanner sees
    laser.geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(3 * 360), 3));
    laser.frustumCulled = false;
    laser.layers.set(DRAWN);
    const ghost = makeOutline(cell.base, PAINT[i].lines);  // where it thinks it is
    viewer.scene.add(ghost, team.workers[i].plans);
    robot.base.add(laser);
    return { laser, ghost };
  });
  Object.assign(window, { sim, team });  // handy in the browser console
  const nameOf = (worker) => team.titleOf(worker);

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
    row.children[0].addEventListener('change', () => {
      select(worker);
      ask('select', { robot: worker.index });
    });
    row.children[1].textContent = nameOf(worker);
    $('robots').append(row);
    return { worker, radio: row.children[0], text: row.children[2] };
  });
  $('robots').hidden = ROBOTS === 1;
  select(team.workers[0]);
  $('robot-count').value = ROBOTS;
  $('robot-count').addEventListener('change', () => ask('robots', { count: Number($('robot-count').value) }));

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
        ask('book', { book: book.id, x: x / 100, y: y / 100, turn: turn / DEGREES });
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
    return book && !book.isOut && !sim.isHeld(book) && !sim.isRiding(book) && !sim.isCovered(book) ? book : null;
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
    if (thing) ask('thing', { thing: thing.id, grabbed: true });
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
    if (point && drag.thing) ask('thing', { thing: drag.thing.id, x: point.x + drag.dx, y: point.y + drag.dy, grabbed: true });
    else if (point) ask('book', { book: drag.book.id, x: point.x + drag.dx, y: point.y + drag.dy, turn: drag.turn });
  });
  for (const type of ['pointerup', 'pointercancel']) {
    viewer.canvas.addEventListener(type, () => {
      if (drag?.thing) ask('thing', { thing: drag.thing.id, grabbed: false });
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
    slider.addEventListener('input', () => ask('jog', { robot: team.selected.index, joint: i, angle: slider.value / DEGREES }));
    $('joints').append(row);
    return { slider, output };
  });
  $('gripper').addEventListener('click', () => ask('gripper', { robot: team.selected.index }));
  $('reset').addEventListener('click', () => ask('reset'));

  // --- what the robots can do -------------------------------------------------------
  // While they are at work, a job waits until those before it are done. It keeps what was chosen when it was asked for.

  for (const { name } of cell.rack.sides) for (const id of ['rack', 'sort-rack']) $(id).append(new Option(`${name} rack`, name));
  for (const { name } of cell.tables) $('table').append(new Option(name, name));
  const choose = () => ask('choose', { rack: $('rack').value, table: $('table').value, isPiling: $('table-mode').value === 'pile' });
  for (const id of ['rack', 'table', 'table-mode']) $(id).addEventListener('change', choose);
  /** Shows what is chosen in the room, maybe on another page. */
  const showChoices = ({ rack, table, isPiling }) => {
    for (const [id, value] of Object.entries({ rack, table, 'table-mode': isPiling ? 'pile' : 'stand' })) if (document.activeElement !== $(id)) $(id).value = value;
  };
  const choices = ['sort-rack', 'sort-by'].map($);
  for (const field of choices) {
    const chosen = page.choices?.[field.id];
    if ([...field.options].some(({ value }) => value === chosen)) field.value = chosen;
  }
  $('to-racks').disabled = $('to-table').disabled = false;
  $('to-racks').addEventListener('click', () => {
    const { rack } = team;
    ask('run', { kind: 'fill', args: { rack }, name: rack ? `fill the ${rack} rack` : 'fill the racks' });
  });
  $('to-table').addEventListener('click', () => {
    const { table } = team;
    ask('run', { kind: 'fetch', args: { table }, name: `bring 5 books${table && ` to the ${table}`}` });
  });
  $('stock').addEventListener('click', () => ask('run', { kind: 'stock', args: {}, name: 'take stock' }));
  $('sort').addEventListener('click', () => {
    const rack = $('sort-rack').value, by = $('sort-by').value;
    ask('run', { kind: 'sort', args: { rack, by }, name: `sort ${rack ? `the ${rack} rack` : 'all racks'}` });
  });
  // Nobody reaches into a rack where an arm is at work, so this waits as well.
  $('peel').addEventListener('click', () => ask('peel'));
  $('relabel').addEventListener('click', () => ask('relabel'));
  $('mix').addEventListener('click', () => ask('run', { kind: 'mix', args: {}, name: 'mix up books' }));
  $('ask').addEventListener('submit', (event) => {
    event.preventDefault();
    const text = $('wish').value.trim();
    if (text) ask('run', { kind: 'ask', args: { text }, name: `“${text}”` });
  });
  $('ask-room').addEventListener('submit', (event) => {
    event.preventDefault();
    const text = $('question').value.trim();
    if (text) ask('question', { text });
  });
  $('solving').addEventListener('change', () => {
    ask('solving', { isOn: $('solving').checked });
    $('solving').blur();  // from here on it shows what the room says
  });
  for (const button of document.querySelectorAll('[data-trouble]')) {
    button.addEventListener('click', () => ask('run', { kind: 'trouble', args: { what: button.dataset.trouble }, name: button.textContent.toLowerCase() }));
  }
  $('stop').addEventListener('click', () => ask('stop'));
  $('library').addEventListener('change', () => {
    team.library.isOpen = $('library').checked;  // until the room says so itself
    ask('library', { open: team.library.isOpen });
  });
  const sendTo = (place, label) => {
    const robot = team.selected;
    ask('run', { kind: 'drive', args: { place, robot: robot.index }, name: `${nameOf(robot).replace('The', 'the')} to the ${label}` });
  };
  $('home').addEventListener('click', () => sendTo(cell.tables[0].name, cell.tables[0].name));
  for (const { name } of cell.parking) {
    const button = document.createElement('button');
    button.textContent = `${name[0].toUpperCase()}${name.slice(1)}${cell.isTable(name) ? '' : ' rack'}`;
    button.addEventListener('click', () => sendTo(name, button.textContent.toLowerCase()));
    $('drives').append(button);
  }

  $('push').addEventListener('click', () => ask('push', { robot: team.selected.index }));
  $('add-box').addEventListener('click', () => ask('box'));
  $('person').addEventListener('click', () => ask('person'));
  $('clear-floor').addEventListener('click', () => ask('clear'));

  const bookRows = sim.books.map((book) => {
    const row = document.createElement('li');
    row.innerHTML = '<div><strong></strong><small></small></div><button></button>';
    row.querySelector('strong').textContent = `${book.name} ${book.title}`;
    const button = row.querySelector('button');
    button.addEventListener('click', () => {
      if (team.errandOf(book.id)) return ask('cancel', { book: book.id });
      const to = team.slotWith(book.id) === undefined ? 'racks' : team.table || 'table', { rack } = team;
      ask('send', { book: book.id, to, rack });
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
  $('stop-here').addEventListener('click', () => ask('stop'));
  for (const [name, layout] of Object.entries(page.pictures ?? {})) pictures[name]?.restore(layout);  // now that it is clear how much room there is
  if (page.camerasHidden) showCameras(false);

  // --- every frame ----------------------------------------------------------------

  const count = (books) => `${books} ${books === 1 ? 'book' : 'books'}`;

  let status = ['Ready.', false];  // what the room says while the robots do nothing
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

  /** What the people in the library do. */
  function showLibrary({ isOpen, lent, borrowed, returned, read, visitors }) {
    $('library').checked = isOpen;
    $('lent').hidden = !isOpen && !lent.size;
    const text = `${count(lent.size)} with visitors now. ${isOpen ? `So far ${borrowed} borrowed, ${returned} returned, ${read} read here.` : 'They come back once visitors are on again.'}`;
    if ($('lent').textContent !== text) $('lent').textContent = text;
    team.library.showLabels();
    const lines = visitors.map((visitor) => team.library.describe(visitor)), key = lines.join();
    if ($('people').dataset.shown === key) return;
    $('people').dataset.shown = key;
    $('people').replaceChildren(...lines.map((line) => Object.assign(document.createElement('li'), { textContent: line })));
  }

  function refreshPanel() {
    showLibrary(team.library);
    $('person').textContent = sim.floor.person ? 'Send them away' : 'Let somebody walk';
    $('clear-floor').disabled = !sim.floor.things.length;
    $('relabel').disabled = !sim.books.some((book) => book.isPeeled);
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
    if (trouble) setStatus(trouble, trouble !== 'The room is starting…');
    else if (!busy) setStatus(...status);
    else setStatus(team.job.stopped ? 'Stopping…' : ROBOTS > 1 ? 'At work.' : selected.text);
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
      button.disabled = task === 'ending' || book.isOut;
      const action = task ? 'Cancel' : slot === undefined ? 'To rack' : 'To table';
      if (button.textContent !== action) {
        button.textContent = action;
        button.setAttribute('aria-label', task ? `Cancel moving ${book.name}` : `${book.name} ${action.toLowerCase()}`);
      }
      let text = listed ? `${listed.table}, not in sight so far` : 'not on any list';
      if (book.isOut) text = `lent to ${team.library.lent.get(book.id)}`;
      else if (sim.isHeld(book)) text = 'in a gripper';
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
      const hidden = book.isOut || where.has(book.id) || team.carrierOf(book.id) !== undefined;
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

  // --- what comes from the room ---------------------------------------------------

  let chosen = null;  // the robot that the room said is selected
  onFrame = (frame) => {
    showFrame(frame, sim, team);
    if (!frame.info) return;
    status = frame.info.status;
    if ($('said').textContent !== frame.info.told) $('said').textContent = frame.info.told;
    showBy($('said-by'), frame.info.told && frame.info.toldBy);
    showAnswer(frame.info.question);
    showSolving(frame.info.solving, (plea, isDone) => ask('helped', { plea, isDone }));
    showChoices(frame.info.choices);
    if (frame.info.selected !== chosen) select(team.workers[chosen = frame.info.selected]);
  };
  onPicture = async (message) => {
    const [robot, name] = new Uint8Array(message, 0, 2), camera = team.workers[robot].cameras[CAMERAS[name]];
    camera.sent = await createImageBitmap(new Blob([new Uint8Array(message, 2)], { type: 'image/jpeg' }));
    camera.draw();
  };
  ask('hello');  // for the first whole frame

  // --- over a reload --------------------------------------------------------------
  // The server keeps the layout of the page.

  const { camera, controls } = viewer;
  if (page.view) {
    camera.position.fromArray(page.view.eye);
    controls.target.fromArray(page.view.target);
    controls.update();
  }
  const places = (vector) => vector.toArray().map((v) => Math.round(v * 1000) / 1000);
  keepState({
    page: () => ({
      folded: [...folded].sort(), camerasHidden: $('cameras').hidden,
      pictures: Object.fromEntries(Object.entries(pictures).map(([name, picture]) => [name, picture.save()])),
      choices: Object.fromEntries(choices.map(({ id, value }) => [id, value])),
      view: { eye: places(camera.position), target: places(controls.target) },
    }),
  });

  let sinceRefresh = 1, sinceWatch = Infinity, watched = '';
  viewer.start((seconds) => {
    sim.floor.time += seconds;  // the scanners' dots are worked out here
    // The robots' cameras take pictures for the page as long as it goes on asking.
    sinceWatch += seconds;
    const cameras = CAMERAS.filter(isShown), wanted = team.selected.index + cameras.join();
    if (sinceWatch > 1 || wanted !== watched) {
      [sinceWatch, watched] = [0, wanted];
      if (cameras.length) ask('watch', { robot: team.selected.index, cameras });
    }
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
