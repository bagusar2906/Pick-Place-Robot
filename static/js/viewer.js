// Renderer, camera, lights and floor shared by both pages. Units are metres, z is up.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const FLOOR = 0x5664a0;

export function createViewer(container, { eye, target, extent, light = [-0.9, 0.7, 2] }) {
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.shadowMap.enabled = true;
  container.append(renderer.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(FLOOR);
  scene.fog = new THREE.Fog(FLOOR, extent * 4, extent * 14);

  const camera = new THREE.PerspectiveCamera(50, 1, extent / 100, extent * 30);
  camera.up.set(0, 0, 1);
  camera.position.set(...eye);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.target.set(...target);
  controls.maxPolarAngle = Math.PI / 2 - 0.02;
  controls.minDistance = extent * 0.3;
  controls.maxDistance = extent * 5;
  controls.update();

  scene.add(new THREE.HemisphereLight(0xffffff, 0x8f96b8, 1.6));
  const sun = new THREE.DirectionalLight(0xfff4d6, 2.4);
  sun.position.set(...light).multiplyScalar(extent * 2).add(controls.target);
  sun.target.position.copy(controls.target);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.normalBias = extent / 1000;
  Object.assign(sun.shadow.camera, { left: -extent, right: extent, top: extent, bottom: -extent, near: extent / 10, far: extent * 8 });
  scene.add(sun, sun.target);

  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(extent * 60, extent * 60), new THREE.MeshStandardMaterial({ color: FLOOR, roughness: 0.9 }));
  floor.receiveShadow = true;
  scene.add(floor);

  new ResizeObserver(() => {
    const { clientWidth: width, clientHeight: height } = container;
    if (!width || !height) return;
    renderer.setSize(width, height);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
  }).observe(container);

  return {
    renderer, scene, camera, controls, canvas: renderer.domElement,
    /** Calls update(seconds since the last frame) and draws, unless `isShown` is false, every frame. */
    start(update, isShown = true) {
      let last = performance.now();
      renderer.setAnimationLoop(() => {
        const now = performance.now();
        update(Math.min((now - last) / 1000, 0.1));
        last = now;
        if (!isShown) return;
        controls.update();
        renderer.render(scene, camera);
      });
    },
  };
}
