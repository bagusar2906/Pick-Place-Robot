// The four messaging patterns of the original tutorials, over one WebSocket:
// publish a pose, subscribe to a colour, call a server service, answer a server's question.
import * as THREE from 'three';
import { createViewer } from './viewer.js';

const PUBLISH_PERIOD = 0.5;  // s
const SPEED = 2;             // m/s
const ARRIVED = 1;           // m, close enough to ask for the next destination
const RETRY = 1;             // s, before asking again without an answer
const $ = (id) => document.getElementById(id);

const viewer = createViewer($('view'), { eye: [-9, -4, 7], target: [0, 0, 0.5], extent: 7 });
const cube = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0xffffff }));
cube.name = 'Cube';
cube.position.z = 1;
cube.castShadow = true;
viewer.scene.add(cube);

const destination = cube.position.clone();
let socket = null, sincePublish = 0, waiting = 0;

function log(text) {
  const line = document.createElement('div');
  line.textContent = text;
  $('log').prepend(line);
  while ($('log').children.length > 40) $('log').lastChild.remove();
}

const round = (values) => values.map((v) => Math.round(v * 1000) / 1000);
const pose = (object) => ({ position: object.position.toArray(), rotation: object.quaternion.toArray() });

function send(message) {
  if (socket?.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify(message));
  return true;
}

const handlers = {
  color({ rgb }) {
    cube.material.color.setRGB(...rgb.map((v) => v / 255), THREE.SRGBColorSpace);
    log(`received color ${rgb.join(', ')}`);
  },
  destination({ position }) {
    destination.set(...position);
    waiting = 0;
    log(`received destination ${round(position).join(', ')}`);
  },
  get_object_pose({ id, name }) {
    const object = viewer.scene.getObjectByName(name);
    send({ type: 'object_pose', id, found: Boolean(object), pose: object ? pose(object) : null });
    log(`answered object_pose for ${name}${object ? '' : ' (not found)'}`);
  },
  error({ message }) { log(`server error: ${message}`); },
};

function connect() {
  socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  socket.onopen = () => { $('status').textContent = 'Connected.'; $('status').classList.remove('bad'); };
  socket.onmessage = ({ data }) => { const message = JSON.parse(data); handlers[message.type]?.(message); };
  socket.onclose = () => {
    $('status').textContent = 'Not connected. Trying again…';
    $('status').classList.add('bad');
    setTimeout(connect, 2000);
  };
}

$('host').textContent = location.host;
$('color').addEventListener('click', async () => {
  const response = await fetch('/api/color', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  }).catch(() => null);
  if (!response?.ok) log('the colour could not be sent');
});
$('ask').addEventListener('click', async () => {
  const response = await fetch('/api/objects/Cube/pose').catch(() => null);
  const reply = await response?.json().catch(() => null);
  log(response?.ok ? `server replied: position ${round(reply.position).join(', ')}` : `no pose: ${reply?.error ?? 'server not answering'}`);
});

connect();
viewer.start((seconds) => {
  sincePublish += seconds;
  if ($('publish').checked && sincePublish >= PUBLISH_PERIOD) {
    sincePublish = 0;
    cube.quaternion.random();
    if (send({ type: 'pose', ...pose(cube) })) log(`sent pose, rotation ${round(cube.quaternion.toArray()).join(', ')}`);
  }

  const offset = destination.clone().sub(cube.position);
  if ($('wander').checked) {
    cube.position.add(offset.clampLength(0, SPEED * seconds));
    waiting -= seconds;
    if (cube.position.distanceTo(destination) < ARRIVED && waiting <= 0) {
      waiting = RETRY;
      send({ type: 'next_position', position: cube.position.toArray() });
    }
  }
});
