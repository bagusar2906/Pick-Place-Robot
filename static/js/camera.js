// The simulated overhead camera: takes pictures, has the server find the tags, draws the result.
import * as THREE from 'three';

const PERIOD = 0.15;  // s between pictures

// Render targets hold linear light; a camera picture is sRGB.
const SRGB = Uint8ClampedArray.from({ length: 256 }, (_, i) => {
  const v = i / 255;
  return 255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);
});

export async function createOverheadCamera(viewer, canvas) {
  const settings = await (await fetch('/static/assets/camera.json')).json();
  return new OverheadCamera(viewer, canvas, settings);
}

class OverheadCamera {
  constructor({ renderer, scene }, canvas, settings) {
    const { width, height } = settings;
    Object.assign(this, { renderer, scene, canvas, width, height });
    this.detections = [];
    this.error = null;
    this.elapsed = 0;
    this.pending = null;
    this.camera = new THREE.PerspectiveCamera(settings.vertical_fov_degrees, width / height, 0.1, 5);
    this.camera.up.set(...settings.up);
    this.camera.position.set(...settings.position);
    this.camera.lookAt(...settings.target);
    this.camera.updateMatrixWorld();

    this.housing = new THREE.Group();
    const dark = new THREE.MeshStandardMaterial({ color: 0x23262e, roughness: 0.5 });
    const box = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.04, 0.05), dark);
    const lens = new THREE.Mesh(new THREE.CylinderGeometry(0.014, 0.014, 0.03).rotateX(Math.PI / 2), dark);
    box.position.z = 0.03;
    this.housing.add(box, lens);
    this.housing.position.copy(this.camera.position);
    this.housing.quaternion.copy(this.camera.quaternion);
    scene.add(this.housing);

    this.target = new THREE.WebGLRenderTarget(width, height, { samples: 4 });
    this.pixels = new Uint8Array(width * height * 4);
    this.picture = new OffscreenCanvas(width, height);
    canvas.width = width / 2;
    canvas.height = height / 2;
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

  /** Takes a new picture and resolves to what the server found in it. */
  async look() {
    while (this.pending) await this.pending;
    this.pending = this.lookOnce().finally(() => { this.pending = null; });
    return this.pending;
  }

  async lookOnce() {
    try {
      const body = await this.takePicture();
      const response = await fetch('/api/detect', { method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body })
        .catch(() => { throw new Error('The server is not answering. Is it still running?'); });
      const reply = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(reply.error ?? `The server failed (${response.status}).`);
      this.detections = reply.detections;
      this.error = null;
    } catch (e) {
      this.detections = [];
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
    const context = this.canvas.getContext('2d');
    const scale = this.canvas.width / this.width;
    context.drawImage(this.picture, 0, 0, this.canvas.width, this.canvas.height);
    context.lineWidth = 3;
    context.font = '600 20px "Segoe UI", system-ui, sans-serif';
    for (const { name, corners, on_table: onTable } of this.detections) {
      context.strokeStyle = onTable ? '#00e07a' : '#ffb020';
      context.beginPath();
      for (const [x, y] of corners) context.lineTo((x + 0.5) * scale, (y + 0.5) * scale);
      context.closePath();
      context.stroke();
      const x = Math.max(...corners.map((c) => c[0])) * scale + 8;
      const y = corners.reduce((sum, c) => sum + c[1], 0) / 4 * scale + 7;
      const width = context.measureText(name).width + 12;
      context.fillStyle = 'rgba(15, 20, 32, .8)';
      context.fillRect(x, y - 19, width, 25);
      context.fillStyle = '#fff';
      context.fillText(name, x + 6, y);
    }
  }
}
