// Simulated cameras: take pictures, have the server find the tags, draw the result.
import * as THREE from 'three';

const PERIOD = 0.3;   // s between pictures

// Render targets hold linear light; a camera picture is sRGB.
const SRGB = Uint8ClampedArray.from({ length: 256 }, (_, i) => {
  const v = i / 255;
  return 255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);
});

/** For each robot the camera on its gripper, which sees the spine in front of it or a table below it, and the one on its base. `canvasOf(name, robot)` is what one draws on. */
export async function createCameras({ renderer, scene }, robots, canvasOf) {
  const { views } = await (await fetch('/static/assets/camera.json')).json();
  return robots.map(({ tcp, base }, i) => ({
    wrist: new TagCamera('wrist', renderer, scene, tcp, canvasOf('wrist', i), views.wrist),
    base: new TagCamera('base', renderer, scene, base, canvasOf('base', i), views.base),
  }));
}

class TagCamera {
  constructor(view, renderer, scene, mount, canvas, settings) {
    const { width, height } = settings;
    Object.assign(this, { view, renderer, scene, canvas, width, height });
    this.shown = true;     // whether its picture is the one on the canvas, which several cameras may share
    this.sent = null;      // the finished picture, if it comes from elsewhere
    this.onPicture = null;  // called when there is a new one on the canvas
    this.detections = [];
    this.slots = [];       // places in the racks that are in the picture of the gripper's camera
    this.unclear = [];     // those of which the server cannot tell what is in them
    this.query = () => ({});  // what else the server should know about a picture
    this.location = null;  // where the robot is, as far as the base's camera can tell
    this.error = null;
    this.elapsed = 0;
    this.pending = null;
    this.camera = new THREE.PerspectiveCamera(settings.vertical_fov_degrees, width / height, 0.02, 8);
    const position = new THREE.Vector3(...settings.position);
    this.camera.position.copy(position);
    this.camera.quaternion.setFromRotationMatrix(
      new THREE.Matrix4().lookAt(position, new THREE.Vector3(...settings.target), new THREE.Vector3(...settings.up)));

    this.housing = new THREE.Group();
    const dark = new THREE.MeshStandardMaterial({ color: 0x23262e, roughness: 0.5 });
    const box = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.03, 0.025), dark);
    const lens = new THREE.Mesh(new THREE.CylinderGeometry(0.009, 0.009, 0.015).rotateX(Math.PI / 2), dark);
    box.position.z = 0.015;
    this.housing.add(box, lens);
    this.housing.position.copy(this.camera.position);
    this.housing.quaternion.copy(this.camera.quaternion);
    mount.add(this.camera, this.housing);

    this.target = new THREE.WebGLRenderTarget(width, height, { samples: 4 });
    this.pixels = new Uint8Array(width * height * 4);
    this.picture = new OffscreenCanvas(width, height);
    canvas.width = width / 2;
    canvas.height = height / 2;
    if (canvas.style) canvas.style.aspectRatio = `${width} / ${height}`;
  }

  async takePicture() {
    this.housing.visible = false;
    this.renderer.setRenderTarget(this.target);
    this.renderer.render(this.scene, this.camera);
    this.renderer.setRenderTarget(null);
    this.housing.visible = true;
    await this.renderer.readRenderTargetPixelsAsync(this.target, 0, 0, this.width, this.height, this.pixels);

    const image = new ImageData(this.width, this.height);
    const row = this.width * 4;
    for (let y = 0; y < this.height; y++) {  // WebGL counts rows from the bottom
      const from = (this.height - 1 - y) * row, to = y * row;
      for (let i = 0; i < row; i++) image.data[to + i] = i % 4 === 3 ? 255 : SRGB[this.pixels[from + i]];
    }
    this.picture.getContext('2d').putImageData(image, 0, 0);
    return this.picture.convertToBlob({ type: 'image/jpeg', quality: 0.92 });
  }

  /** Takes a new picture without looking for anything in it. Resolves to the JPEG. */
  async photograph() {
    while (this.pending) await this.pending;
    const picture = this.takePicture();
    this.pending = picture.catch(() => {}).finally(() => { this.pending = null; });
    return picture;
  }

  /** The last picture again, as a JPEG. */
  copy() { return this.picture.convertToBlob({ type: 'image/jpeg', quality: 0.85 }); }

  /** Takes a new picture and resolves to what the server found in it. */
  async look() {
    while (this.pending) await this.pending;
    this.pending = this.lookOnce().finally(() => { this.pending = null; });
    return this.pending;
  }

  async lookOnce() {
    try {
      const query = new URLSearchParams({ view: this.view, ...this.query() });
      const body = await this.takePicture();
      const response = await fetch(`/api/detect?${query}`, { method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body })
        .catch(() => { throw new Error('The server is not answering. Is it still running?'); });
      const reply = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(reply.error ?? `The server failed (${response.status}).`);
      this.detections = reply.detections;
      this.location = reply.location ?? null;
      this.slots = reply.slots ?? [];
      this.unclear = reply.unclear ?? [];
      this.error = null;
    } catch (e) {
      this.detections = [];
      this.location = null;
      this.slots = [];
      this.unclear = [];
      this.error = e.message;
    }
    this.draw();
    return this.detections;
  }

  /** Keeps the picture live. Call every frame. */
  update(seconds) {
    this.elapsed += seconds;
    if (this.pending || this.elapsed < (this.error ? 2 : PERIOD)) return;
    this.elapsed = 0;
    this.look();
  }

  draw() {
    if (!this.shown) return;
    const context = this.canvas.getContext('2d');
    if (this.sent) return context.drawImage(this.sent, 0, 0, this.canvas.width, this.canvas.height);
    const scale = this.canvas.width / this.width;
    context.drawImage(this.picture, 0, 0, this.canvas.width, this.canvas.height);
    context.lineWidth = 5;
    context.font = '600 36px "Segoe UI", system-ui, sans-serif';
    const outline = (corners, color) => {
      context.strokeStyle = color;
      context.beginPath();
      for (const [x, y] of corners) context.lineTo((x + 0.5) * scale, (y + 0.5) * scale);
      context.closePath();
      context.stroke();
    };
    for (const { name, corners, on_table: onTable, look } of this.detections) {
      outline(corners, look ? '#35c2ff' : onTable === false ? '#ffb020' : '#00e07a');
      if (this.detections.length > 5 && !look) continue;  // the names would cover each other
      const y = corners.reduce((sum, c) => sum + c[1], 0) / 4 * scale + 12;
      const width = context.measureText(name).width + 12;
      const x = Math.min(Math.max(...corners.map((c) => c[0])) * scale + 8, this.canvas.width - width);
      context.fillStyle = 'rgba(15, 20, 32, .8)';
      context.fillRect(x, y - 33, width, 43);
      context.fillStyle = '#fff';
      context.fillText(name, x + 6, y);
    }
    this.onPicture?.();
  }
}
