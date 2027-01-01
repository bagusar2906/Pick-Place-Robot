import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { loadRobot } from './robot.js';
import { createOverheadCamera } from './camera.js';
import { createSimulation, TABLE_TOP, TABLE_RADIUS, CUBE_HALF } from './simulation.js';
import { createViewer } from './viewer.js';

const STATE_COLORS = { outside: 0xff0000, floating: 0xffe600, placed: 0x00e040 };
const STAGE_NAMES = {
  pre_grasp: 'Move above the cube', grasp: 'Reach down and grip', pick_up: 'Lift',
  place: 'Carry to the tray', lower: 'Lower', retreat: 'Back off', home: 'Return',
};
const SIDE_COLORS = { 1: 0xe4572e, 2: 0x2e86ab, 3: 0xf2b134 };
const INNER_RADIUS = 0.13, OUTER_RADIUS = TABLE_RADIUS - 0.03;  // where things may be put on the table
const DEGREES = 180 / Math.PI;
const $ = (id) => document.getElementById(id);

const viewer = createViewer($('view'), { eye: [-0.85, -0.15, 1.45], target: [0, 0, 0.72], extent: 0.8 });

function setStatus(text, bad = false) {
  $('status').textContent = text;
  $('status').classList.toggle('bad', bad);
}

async function loadTable() {
  const table = (await new GLTFLoader().loadAsync('/static/assets/table.glb')).scene;
  const material = new THREE.MeshStandardMaterial({ color: 0xc9c5ba, roughness: 0.4 });
  table.traverse((node) => {
    if (node.isMesh) Object.assign(node, { material, castShadow: true, receiveShadow: true });
  });
  return table;
}

async function makeCube({ id }) {
  const tag = await new THREE.TextureLoader().loadAsync(`/static/assets/tag${id}.png`);
  tag.colorSpace = THREE.SRGBColorSpace;
  tag.anisotropy = 8;
  const side = new THREE.MeshStandardMaterial({ color: SIDE_COLORS[id], roughness: 0.6 });
  const top = new THREE.MeshStandardMaterial({ map: tag, roughness: 0.8 });
  const size = 2 * CUBE_HALF;
  // The fifth face is +z, the top.
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(size, size, size), [side, side, side, side, top, side]);
  mesh.castShadow = mesh.receiveShadow = true;
  return mesh;
}

async function main() {
  const [robot, table] = await Promise.all([loadRobot(), loadTable()]);
  const sim = await createSimulation(robot);
  await Promise.all(sim.cubes.map(async (cube) => cube.object.add(await makeCube(cube))));
  const slotGeometry = new THREE.BoxGeometry(0.05, 0.05, 0.02);
  const slotMeshes = sim.slots().map(() => new THREE.Mesh(
    slotGeometry, new THREE.MeshStandardMaterial({ transparent: true, opacity: 100 / 255, depthWrite: false })));
  viewer.scene.add(table, robot.root, ...sim.cubes.map((cube) => cube.object), ...slotMeshes);
  const eye = await createOverheadCamera(viewer, document.querySelector('#camera canvas'));
  Object.assign(window, { sim, eye });  // handy in the browser console

  let job = null;  // the running pick, or sequence of picks: { stopped }
  const busy = () => job !== null;

  // --- positions ------------------------------------------------------------------

  /** Nearest spot on the table that is clear of the robot's base and the table edge. */
  function onTable(x, y) {
    const distance = Math.hypot(x, y);
    if (distance < 1e-6) return { x: INNER_RADIUS, y: 0 };
    const scale = THREE.MathUtils.clamp(distance, INNER_RADIUS, OUTER_RADIUS) / distance;
    return { x: x * scale, y: y * scale };
  }
  const cubeMover = (cube) => (x, y, turn = cube.turn) => cube.moveTo({ ...onTable(x, y), turn });
  function moveTray(x, y) {
    const fits = sim.slots({ x, y }).every((slot) => {
      const distance = Math.hypot(slot.x, slot.y);
      return distance >= INNER_RADIUS && distance <= OUTER_RADIUS;
    });
    if (fits) Object.assign(sim.tray, { x, y });
  }

  const things = [
    ...sim.cubes.map((cube) => ({
      name: cube.name, move: cubeMover(cube), held: () => sim.isHeld(cube),
      read: () => [cube.object.position.x * 100, cube.object.position.y * 100, cube.turn * DEGREES],
    })),
    { name: 'Tray', move: moveTray, held: () => false, read: () => [sim.tray.x * 100, sim.tray.y * 100] },
  ];
  for (const thing of things) {
    const label = document.createElement('span');
    label.textContent = thing.name;
    thing.inputs = thing.read().map((_, i) => {
      const input = document.createElement('input');
      Object.assign(input, { type: 'number', step: i === 2 ? 5 : 1 });
      input.setAttribute('aria-label', `${thing.name} ${['x in centimetres', 'y in centimetres', 'rotation in degrees'][i]}`);
      input.addEventListener('change', () => {
        if (busy() || thing.held()) return;
        const [x, y, turn] = thing.inputs.map((field) => field.valueAsNumber || 0);
        thing.move(x / 100, y / 100, turn / DEGREES);
      });
      return input;
    });
    if (thing.inputs.length === 2) thing.inputs[1].style.gridColumn = '3 / 4';
    $('fields').append(label, ...thing.inputs);
  }

  const raycaster = new THREE.Raycaster();
  const tablePlane = new THREE.Plane(new THREE.Vector3(0, 0, 1), -(TABLE_TOP + CUBE_HALF));
  let drag = null;
  function aim(event) {
    const box = viewer.canvas.getBoundingClientRect();
    raycaster.setFromCamera(new THREE.Vector2(
      ((event.clientX - box.left) / box.width) * 2 - 1, 1 - ((event.clientY - box.top) / box.height) * 2), viewer.camera);
  }
  /** What the pointer could drag: { move, from }, or null. */
  function pointed() {
    if (busy()) return null;
    const hit = raycaster.intersectObjects([robot.root, ...sim.cubes.map((c) => c.object), ...slotMeshes])[0]?.object;
    if (slotMeshes.includes(hit)) return { move: moveTray, from: sim.tray };
    const cube = sim.cubes.find((c) => c.object === hit?.parent);
    return cube && !sim.isHeld(cube) ? { move: cubeMover(cube), from: cube.object.position } : null;
  }
  // Capture phase, so that this runs before the orbit controls see the event.
  viewer.canvas.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    aim(event);
    const thing = pointed();
    const start = raycaster.ray.intersectPlane(tablePlane, new THREE.Vector3());
    if (!thing || !start) return;
    drag = { move: thing.move, dx: thing.from.x - start.x, dy: thing.from.y - start.y };
    viewer.controls.enabled = false;
    viewer.canvas.setPointerCapture(event.pointerId);
  }, true);
  viewer.canvas.addEventListener('pointermove', (event) => {
    aim(event);
    if (!drag) {
      viewer.canvas.style.cursor = event.buttons === 0 && pointed() ? 'grab' : '';
      return;
    }
    viewer.canvas.style.cursor = 'grabbing';
    const point = raycaster.ray.intersectPlane(tablePlane, new THREE.Vector3());
    if (point && !busy()) drag.move(point.x + drag.dx, point.y + drag.dy);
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
      else setStatus('That would push the arm into the table.', true);
    });
    $('joints').append(row);
    return { joint, slider, output };
  });
  $('gripper').addEventListener('click', () => sim.setGripper(!sim.gripperClosed));
  $('reset').addEventListener('click', () => {
    sim.reset();
    $('stages').replaceChildren();
    setStatus('Ready.');
  });

  // --- pick and place -------------------------------------------------------------
  // Picking uses only what the camera saw. The simulator's own positions serve to show the error.

  sim.onStage = (index) => [...$('stages').children].forEach((item, i) => {
    item.className = i < index ? 'done' : i === index ? 'active' : '';
  });

  const near = (a, b, distance) => Math.hypot(a[0] - b[0], a[1] - b[1]) < distance;
  const inTray = (detection) => sim.slots().some((slot) => near(detection.position, slot.toArray(), 0.025));

  const SWING = Array.from({ length: 49 }, (_, i) => (
    { t: i * 0.05, q: [(1 - Math.cos((Math.PI * i) / 48)) * (Math.PI / 4), 0, 0, 0, 0, 0] }));

  /** Every cube the camera can find. If some are hidden behind the parked arm, it swings aside for a second look. */
  async function survey(current) {
    const look = async () => {
      const seen = await eye.look();
      if (eye.error) throw new Error(eye.error);
      return seen;
    };
    const seen = await look();
    const parked = robot.angles.every((angle) => Math.abs(angle) < 0.01);
    if (seen.length >= sim.cubes.length || !parked || current.stopped) return seen;
    setStatus('Some cubes are hidden. Looking again with the arm aside…');
    $('stages').replaceChildren();
    await sim.play([{ name: 'aside', points: SWING, gripper: null }]);
    const more = current.stopped ? [] : await look();
    return [...seen, ...more.filter((d) => !seen.some((other) => other.id === d.id))];
  }

  async function requestPlan(cube, slot, others) {
    const response = await fetch('/api/plan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        joints: robot.angles,
        pick: cube.position, pick_yaw: cube.yaw,
        place: [slot.x, slot.y, TABLE_TOP + CUBE_HALF], place_yaw: 0,
        obstacles: others.map((other) => other.position.slice(0, 2)),
        gentle: true, return_home: true,
      }),
    }).catch(() => { throw new Error('The server is not answering. Is it still running?'); });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(body.error ?? `The server failed (${response.status}).`);
      error.noMotion = response.status === 422;
      throw error;
    }
    return body.stages;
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

  /** Plans and moves one of the cubes seen to a free slot, then checks with the camera. Throws with a message if it cannot. */
  async function pick(id, seen, current) {
    const name = `SAMPLE-${String(id).padStart(3, '0')}`;
    const cube = seen.find((d) => d.id === id);
    if (!cube) throw new Error(`The camera does not see ${name}.`);
    if (!cube.on_table) throw new Error(`${name} is not lying on the table.`);
    const others = seen.filter((d) => d !== cube);
    const slot = sim.slots().find((s) => !seen.some((d) => near(d.position, s.toArray(), 0.04)));
    if (!slot) throw new Error('The tray has no free slot.');
    setStatus(`Planning for ${name}…`);
    const stages = await requestPlan(cube, slot, others);
    if (current.stopped) return;
    showStages(stages);
    setStatus(`Moving ${name}.`);
    if (await sim.play(stages) === 'stopped') return;
    const after = (await survey(current)).find((d) => d.id === id);
    if (current.stopped) return;
    if (!after || !near(after.position, slot.toArray(), 0.025)) throw new Error(`${name} did not end up in the tray.`);
  }

  async function run(work) {
    if (busy()) return;
    $('stages').replaceChildren();
    if (sim.held) return setStatus('The gripper is already holding a cube. Open it first.', true);
    const current = job = { stopped: false };
    sim.setGripper(false);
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

  function stop() {
    if (job) job.stopped = true;
    sim.stop();
  }

  $('run').addEventListener('click', () => (busy() ? stop() : run(async (current) => {
    let moved = 0;
    const skipped = new Map();  // cube id -> why the arm cannot pick it
    while (!current.stopped) {
      const seen = await survey(current);
      if (current.stopped) return;
      const next = seen.find((d) => d.on_table && !inTray(d) && !skipped.has(d.id));
      if (!next) {
        if (skipped.size) throw new Error(`Moved ${moved}. ${[...skipped.values()].join(' ')}`);
        const missing = sim.cubes.filter((c) => !seen.some((d) => d.id === c.id)).map((c) => c.name);
        if (missing.length) throw new Error(`Moved ${moved}. The camera does not see ${missing.join(' or ')}.`);
        return moved ? 'Done. The camera sees every cube in the tray.' : 'Every cube is in the tray already.';
      }
      try {
        await pick(next.id, seen, current);
        moved += 1;
      } catch (e) {
        if (!e.noMotion) throw e;
        skipped.set(next.id, `${next.name}: ${e.message}`);
      }
    }
  })));

  const seenRows = sim.cubes.map((cube) => {
    const row = document.createElement('li');
    row.innerHTML = '<div><strong></strong><small></small></div><button>Pick</button>';
    row.querySelector('strong').textContent = cube.name;
    const button = row.querySelector('button');
    button.setAttribute('aria-label', `Pick ${cube.name}`);
    button.addEventListener('click', () => run(async (current) => {
      const seen = await survey(current);
      if (!current.stopped) await pick(cube.id, seen, current);
      return `Done. The camera sees ${cube.name} in the tray.`;
    }));
    $('seen').append(row);
    return { cube, button, detail: row.querySelector('small') };
  });

  // --- every frame ----------------------------------------------------------------

  function refreshPanel() {
    const locked = busy();
    $('run').textContent = locked ? 'Stop' : 'Pick all';
    $('run').disabled = false;
    $('gripper').disabled = $('reset').disabled = locked;
    $('gripper').textContent = sim.gripperClosed ? 'Open gripper' : 'Close gripper';
    for (const { cube, button, detail } of seenRows) {
      const found = eye.detections.find((d) => d.id === cube.id);
      button.disabled = locked || (found !== undefined && (!found.on_table || inTray(found)));
      let text = eye.error ?? 'not seen';
      if (found && !found.on_table) text = 'seen, not on the table';
      else if (found) {
        const { x, y } = cube.object.position;
        const error = Math.hypot(found.position[0] - x, found.position[1] - y) * 1000;
        text = `x ${(found.position[0] * 100).toFixed(1)}, y ${(found.position[1] * 100).toFixed(1)} cm`
          + (cube.atRest && !sim.isHeld(cube) ? `, off by ${error.toFixed(1)} mm` : '');
      }
      if (detail.textContent !== text) detail.textContent = text;
    }
    for (const thing of things) {
      const values = thing.read();
      thing.inputs.forEach((field, i) => {
        field.disabled = locked || thing.held();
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
    sim.slots().forEach((slot, i) => {
      slotMeshes[i].position.copy(slot);
      slotMeshes[i].material.color.setHex(STATE_COLORS[sim.slotState(slot)]);
    });
    eye.update(seconds);
    refreshPanel();
  });
}

main().catch((e) => {
  console.error(e);
  setStatus(`The scene could not be loaded: ${e.message}`, true);
});
