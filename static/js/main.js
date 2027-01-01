import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { loadRobot } from './robot.js';
import { createSimulation, TABLE_TOP, TABLE_RADIUS, CUBE_HALF } from './simulation.js';
import { createViewer } from './viewer.js';

const STATE_COLORS = { outside: 0xff0000, floating: 0xffe600, placed: 0x00e040 };
const STAGE_NAMES = {
  pre_grasp: 'Move above the cube', grasp: 'Reach down and grip', pick_up: 'Lift',
  place: 'Carry to the placement', lower: 'Lower', retreat: 'Back off',
};
const INNER_RADIUS = 0.13, OUTER_RADIUS = TABLE_RADIUS - 0.03;  // where things may be put on the table
const DEGREES = 180 / Math.PI;
const $ = (id) => document.getElementById(id);

const viewer = createViewer($('view'), { eye: [-0.85, -0.15, 1.45], target: [0, 0, 0.72], extent: 0.8 });

function setStatus(text, bad = false) {
  $('status').textContent = text;
  $('status').classList.toggle('bad', bad);
}

async function loadScenery() {
  const loader = new GLTFLoader();
  const [table, cube, texture] = await Promise.all([
    loader.loadAsync('/static/assets/table.glb'), loader.loadAsync('/static/assets/cube.glb'),
    new THREE.TextureLoader().loadAsync('/static/assets/cube.png')]);
  texture.colorSpace = THREE.SRGBColorSpace;
  const dress = (root, material) => root.traverse((node) => {
    if (node.isMesh) Object.assign(node, { material, castShadow: true, receiveShadow: true });
  });
  dress(table.scene, new THREE.MeshStandardMaterial({ color: 0xc9c5ba, roughness: 0.4 }));
  dress(cube.scene, new THREE.MeshStandardMaterial({ map: texture, roughness: 0.6 }));
  return { table: table.scene, cube: cube.scene };
}

async function main() {
  const [robot, { table, cube }] = await Promise.all([loadRobot(), loadScenery()]);
  const sim = await createSimulation(robot);
  sim.cube.add(cube);
  const placement = new THREE.Mesh(
    new THREE.BoxGeometry(0.05, 0.05, 0.02),
    new THREE.MeshStandardMaterial({ transparent: true, opacity: 100 / 255, depthWrite: false }));
  viewer.scene.add(table, robot.root, sim.cube, placement);
  window.sim = sim;  // handy in the browser console

  let planning = false;
  const busy = () => planning || sim.run !== null;

  // --- positions ------------------------------------------------------------------

  /** Nearest spot on the table that is clear of the robot's base and the table edge. */
  function onTable(x, y) {
    const distance = Math.hypot(x, y);
    if (distance < 1e-6) return { x: INNER_RADIUS, y: 0 };
    const scale = THREE.MathUtils.clamp(distance, INNER_RADIUS, OUTER_RADIUS) / distance;
    return { x: x * scale, y: y * scale };
  }
  const moveCube = (x, y, turn = sim.cubeTurn) => sim.setCube({ ...onTable(x, y), turn });
  const movePlacement = (x, y) => Object.assign(sim.placement, onTable(x, y));

  const fields = Object.fromEntries(['cube-x', 'cube-y', 'cube-turn', 'place-x', 'place-y'].map((id) => [id, $(id)]));
  const entered = (id, scale) => (Number.isFinite(fields[id].valueAsNumber) ? fields[id].valueAsNumber / scale : 0);
  for (const [id, field] of Object.entries(fields)) {
    field.addEventListener('change', () => {
      if (busy() || sim.held) return;
      if (id.startsWith('cube')) moveCube(entered('cube-x', 100), entered('cube-y', 100), entered('cube-turn', DEGREES));
      else movePlacement(entered('place-x', 100), entered('place-y', 100));
    });
  }

  const raycaster = new THREE.Raycaster();
  const tablePlane = new THREE.Plane(new THREE.Vector3(0, 0, 1), -(TABLE_TOP + CUBE_HALF));
  let drag = null;
  function aim(event) {
    const box = viewer.canvas.getBoundingClientRect();
    raycaster.setFromCamera(new THREE.Vector2(
      ((event.clientX - box.left) / box.width) * 2 - 1, 1 - ((event.clientY - box.top) / box.height) * 2), viewer.camera);
  }
  const pointed = () => {
    if (busy()) return null;
    const hit = raycaster.intersectObjects([robot.root, cube, placement])[0]?.object;
    if (hit === placement) return movePlacement;
    return hit && !sim.held && cube.getObjectById(hit.id) ? moveCube : null;
  };
  // Capture phase, so that this runs before the orbit controls see the event.
  viewer.canvas.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    aim(event);
    const move = pointed();
    if (!move) return;
    const start = raycaster.ray.intersectPlane(tablePlane, new THREE.Vector3());
    if (!start) return;
    const from = move === moveCube ? sim.cube.position : sim.placement;
    drag = { move, dx: from.x - start.x, dy: from.y - start.y };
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

  sim.onStage = (index) => [...$('stages').children].forEach((item, i) => {
    item.className = i < index ? 'done' : i === index ? 'active' : '';
  });

  async function requestPlan() {
    const response = await fetch('/api/plan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        joints: robot.angles,
        pick: sim.cube.position.toArray(), pick_yaw: sim.cubeTurn,
        place: [sim.placement.x, sim.placement.y, TABLE_TOP + CUBE_HALF], place_yaw: 0,
        gentle: $('gentle').checked,
      }),
    }).catch(() => { throw new Error('The server is not answering. Is it still running?'); });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error ?? `The server failed (${response.status}).`);
    return body.stages;
  }

  $('run').addEventListener('click', async () => {
    if (sim.run) return sim.stop();
    if (planning) return;
    $('stages').replaceChildren();
    if (sim.held) return setStatus('The gripper is already holding the cube. Open it first.', true);
    if (!sim.cubeOnTable) return setStatus('The cube is not lying on the table. Reset the scene.', true);
    planning = true;
    setStatus('Planning…');
    try {
      sim.setGripper(false);
      const stages = await requestPlan();
      $('stages').replaceChildren(...stages.map(({ name, points }) => {
        const item = document.createElement('li');
        item.innerHTML = '<span></span><span></span>';
        item.children[0].textContent = STAGE_NAMES[name] ?? name;
        item.children[1].textContent = `${points.at(-1).t.toFixed(1)} s`;
        return item;
      }));
      const done = sim.play(stages);
      planning = false;
      setStatus('Running.');
      if (await done === 'stopped') setStatus('Stopped.');
      else if (sim.placementState === 'placed') setStatus('Done. The cube is in the placement area.');
      else setStatus('Finished, but the cube is not in the placement area.', true);
    } catch (e) {
      setStatus(e.message, true);
    } finally {
      planning = false;
    }
  });

  // --- every frame ----------------------------------------------------------------

  function refreshPanel() {
    const locked = busy();
    $('run').textContent = sim.run ? 'Stop' : 'Pick and place';
    $('run').disabled = planning;
    $('gentle').disabled = $('gripper').disabled = locked;
    $('reset').disabled = planning;
    $('gripper').textContent = sim.gripperClosed ? 'Open gripper' : 'Close gripper';
    const values = {
      'cube-x': sim.cube.position.x * 100, 'cube-y': sim.cube.position.y * 100, 'cube-turn': sim.cubeTurn * DEGREES,
      'place-x': sim.placement.x * 100, 'place-y': sim.placement.y * 100,
    };
    for (const [id, field] of Object.entries(fields)) {
      field.disabled = locked || (sim.held !== null && id.startsWith('cube'));
      const text = (Math.round(values[id] * 10) / 10 + 0).toString();
      if (document.activeElement !== field && field.value !== text) field.value = text;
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
    placement.position.copy(sim.placement);
    placement.material.color.setHex(STATE_COLORS[sim.placementState]);
    refreshPanel();
  });
}

main().catch((e) => {
  console.error(e);
  setStatus(`The scene could not be loaded: ${e.message}`, true);
});
