// Rio's body: the body itself, the camera, her face, and the frame loop.
//
// No animation clips ship with the model, so every pose is generated on her
// real humanoid rig and blended additively over a captured base pose. The motion
// layers live in motion.js; the joints and their measured axes live in rig.js;
// her mouth, blink and eye look-at live in face.js.

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { VRMLoaderPlugin, VRMUtils } from '@pixiv/three-vrm';

import { clamp, approach, emptyChannels } from './gestures.js?v=43';
import { captureRig, emptyDeltas, measureArms, applyPose, applyLegs } from './rig.js?v=43';
import { buildVisemePlan, readEmotion, advanceMood, applyFaceRig, MORPH_NAMES, MORPH_RATE, FACE, MOODS } from './face.js?v=46';
import { playGesture, beginClause, endSpeech, buildChannels, applyChannels } from './motion.js?v=43';
import { Animator } from './animator.js?v=44';

const STATES = ['idle', 'listening', 'thinking', 'speaking', 'greeting', 'excited', 'confused', 'error'];

export class Avatar {
  constructor(host) {
    this.host = host;
    this.state = 'idle';
    this.weights = Object.fromEntries(STATES.map((s) => [s, s === 'idle' ? 1 : 0]));
    this.time = 0;
    this.rig = {};
    this.fingers = [];
    this.deltas = {};
    this.channels = emptyChannels();
    this.handShape = {};
    this.available = new Set();
    this.vrm = null;
    this.scene = null;
    this.camera = null;
    this.renderer = null;
    this.controls = null;
    this.lookTarget = null;
    this.ready = false;
    this.greeted = false;

    // Performance mode is decided before the avatar exists: app.src.js sets
    // globalThis.__rioWantPerf while the module body runs, so the renderer can
    // honour it the moment it is created. Keeping the flag on the instance too
    // means setPerformance() and the quality governor agree on one value.
    this.performance = globalThis.__rioWantPerf === true;
    this.basePixelRatio = this.performance ? 1 : Math.min(globalThis.devicePixelRatio || 1, 1.5);
    this.pixelRatio = this.basePixelRatio;
    // Rolling frame-time window for the automatic quality governor.
    this.quality = { acc: 0, n: 0, cooldown: 0, drops: 0, climbs: 0 };
    this.contextLost = false;
    this.paused = false;

    // The face is the model's full 66-shape rig, not just the five VRM emotion
    // presets. Morph-name weights are smoothed here so every mood is a
    // transition; the brow, eye and mouth layers stay independent.
    this.face = {};
    this.faceTarget = {};
    this.faceMesh = null;
    this.faceShapes = [];
    this.moodName = 'calm';
    this.moodWait = 3 + Math.random() * 4;
    this.browWait = 4 + Math.random() * 5;
    this.browPulse = 0;
    this.smileWait = 6 + Math.random() * 6;
    this.smilePulse = 0;

    this.mouth = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 };
    this.mouthLevel = 0;
    this.speaking = false;
    this.plan = [];
    this.planProgress = 0;
    this.planDuration = 1;
    this.clauseIndex = 0;

    this.gestures = [];
    this.recentGestures = [];
    this.idleGestureWait = 2.5 + Math.random() * 3;
    this.speechGestureWait = 0.4;
    this.nextIdleLook = 2 + Math.random() * 3;
    this.gestureSeed = Math.random() * 1000;
    this.stateTimer = 0;

    this.blinkWait = 2 + Math.random() * 3;
    this.blinkPhase = -1;
    this.blinkDouble = false;
    this.eyeBlink = 0;

    this.lookOffset = new THREE.Vector3();
    this.lookAim = new THREE.Vector3();
    this.info = { visemes: [], fingers: 0, lookAt: false, bones: 0 };

    // One controller owns gaze, blinking, lip-sync and head attention. The
    // body layers in motion.js read its head values; nothing schedules a blink
    // or a glance anywhere else.
    this.animator = new Animator(this);
  }

  async load(url, onProgress) {
    // Transparent, so the painted shrine behind the canvas shows through; the
    // backdrop lives in index.html, not in a WebGL clear colour.
    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setClearColor(0x000000, 0);
    this.renderer = renderer;
    this.#applyPixelRatio(this.pixelRatio);
    renderer.setSize(innerWidth, innerHeight);
    this.host.appendChild(renderer.domElement);
    this.#wireCanvas(renderer.domElement);

    const scene = new THREE.Scene();
    scene.background = null;
    this.scene = scene;

    const light = new THREE.DirectionalLight(0xffffff, Math.PI);
    light.position.set(1, 1, 1);
    scene.add(light);
    scene.add(new THREE.HemisphereLight(0xffffff, 0xd9d9e5, 0.5));

    const camera = new THREE.PerspectiveCamera(30, innerWidth / innerHeight, 0.1, 30);
    this.camera = camera;

    const loader = new GLTFLoader();
    loader.register((parser) => new VRMLoaderPlugin(parser));
    const gltf = await loader.loadAsync(url, (event) => {
      if (onProgress && event.total) onProgress(event.loaded / event.total);
    });


    const vrm = gltf.userData.vrm;
    if (!vrm) throw new Error('rio_optimized.vrm did not contain a VRM model');
    this.vrm = vrm;
    VRMUtils.rotateVRM0(vrm);
    scene.add(vrm.scene);

    // The body arrives as one mesh split into 25 material primitives that all
    // share one vertex buffer. Merging them keeps the exact appearance and the
    // full 66-shape face at 1/25th of the morph-texture memory.
    this.#mergeMeshes(vrm);
    // The mouth-interior shell is heavier than the lips it hides behind; see
    // #fixMouthShell. This runs once, on the loaded geometry, before the first
    // frame, and only touches the shell's own vertices.
    this.mouthShellFixed = this.#fixMouthShell(this.faceMesh);
    // And this proves it held: the cavity's front rim is measured against the
    // lip line across the smile/vowel grid at load time. If a future model or
    // export ever pushes it through again, this reports a negative clearance
    // instead of letting a black band appear mid-conversation.
    this.mouthCheck = this.checkMouthClearance();
    if (this.mouthCheck && this.mouthCheck.clearance < 0) {
      console.warn('[avatar] mouth interior still crosses the lip line', this.mouthCheck);
    }

    // Arms down. VRM 0.x models are mirrored on this axis.
    const arm = vrm.meta?.metaVersion === '0' ? -1.46 : 1.46;
    const leftUpper = vrm.humanoid.getNormalizedBoneNode('leftUpperArm');
    const rightUpper = vrm.humanoid.getNormalizedBoneNode('rightUpperArm');
    if (leftUpper) leftUpper.rotation.z = -arm;
    if (rightUpper) rightUpper.rotation.z = arm;

    this.#frameCamera();
    const captured = captureRig(vrm);
    this.rig = captured.rig;
    this.fingers = captured.fingers;
    this.deltas = emptyDeltas(this.rig);
    this.#setupExpressions();
    this.#setupFace();
    this.#setupLookAt();
    this.armAxes = measureArms(vrm, this.rig);

    this.ready = true;
    this.info = {
      visemes: [...this.available].filter((n) => ['aa', 'ih', 'ou', 'ee', 'oh'].includes(n)),
      fingers: this.fingers.length,
      lookAt: !!vrm.lookAt,
      bones: Object.keys(this.rig).length,
      expressions: this.expressionNames?.length || 0,
      faceShapes: this.faceShapes.length,
    };
    return this.info;
  }

  // The camera is deliberately not user-driven: no orbit, no zoom, no pan. She
  // used to be a full-body turntable, but her arms are the least convincing part
  // of the rig, so the default framing is a locked portrait that keeps them out
  // of shot. setFraming('full') restores the old full-body view for later.
  #frameCamera() {
    const vrm = this.vrm;
    vrm.scene.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(vrm.scene);
    const span = box.max.y - box.min.y;
    const height = span > 0.3 && span < 20 ? span : 1.6;
    this.frame = { box, height, top: box.max.y, y: box.min.y + height * 0.7 };
    // 'face' is the default: her head, hair and shoulders, close enough that
    // the eyes and mouth are the subject instead of the silhouette.
    this.framing = this.framing || 'face';
    this.#placeCamera();

    const onResize = () => {
      if (!this.camera || !this.renderer) return;
      this.camera.aspect = innerWidth / innerHeight;
      this.camera.updateProjectionMatrix();
      this.renderer.setSize(innerWidth, innerHeight);
      this.#placeCamera();
    };
    addEventListener('resize', onResize);
    // Mobile browsers change the usable height when the URL bar collapses or
    // the keyboard opens, which fires visualViewport before window.resize.
    globalThis.visualViewport?.addEventListener('resize', onResize);
    addEventListener('orientationchange', () => setTimeout(onResize, 120));
  }

  /**
   * 'face' (default, head and shoulders), 'portrait' (chest up) or 'full'
   * (whole model). All three are locked in place; only the distance changes.
   */
  setFraming(mode) {
    this.framing = ['face', 'portrait', 'full'].includes(mode) ? mode : 'face';
    if (this.frame && this.camera) this.#placeCamera();
  }

  #placeCamera() {
    const { height, top } = this.frame;
    const mode = this.framing;
    const vFov = THREE.MathUtils.degToRad(this.camera.fov);
    const halfFov = Math.tan(vFov / 2);
    const aspect = this.camera.aspect || 1;

    // How much of her the frame covers, in fractions of her own height measured
    // from the top of her head. 'face' ends just above her chest, which is the
    // head, hair and shoulders shot; 'portrait' ends at the waist.
    const visible = height * (mode === 'full' ? 1.06 : mode === 'portrait' ? 0.42 : 0.34);
    // A little air above her hair, so blinking and head tilts never crop it.
    const topEdge = mode === 'full' ? top + height * 0.03 : top + visible * 0.05;
    const center = mode === 'full' ? top - height * 0.5 : topEdge - visible / 2;

    // Fit vertically, then give ground only when the viewport is narrow enough
    // to cut her shoulders away entirely. A phone crops a little shoulder, which
    // is what a close-up is meant to do; it never crops her face.
    const distanceForHeight = visible / 2 / halfFov;
    const shoulderWidth = height * 0.3;
    const keepWidth = mode === 'full' ? 1 : mode === 'portrait' ? 0.86 : 0.58;
    const distanceForWidth = (shoulderWidth * keepWidth) / 2 / (halfFov * aspect);
    const cap = mode === 'face' ? 1.3 : 1.2;
    const distance = Math.min(Math.max(distanceForHeight, distanceForWidth), distanceForHeight * cap);

    this.frame.distance = distance;
    this.frame.centerY = center;
    this.frame.visible = visible;
    this.camera.position.set(0, center, distance);
    this.camera.lookAt(0, center, 0);
    this.camera.updateMatrixWorld();
  }

  #setupExpressions() {
    const manager = this.vrm.expressionManager;
    if (!manager) return;
    const wanted = ['aa', 'ih', 'ou', 'ee', 'oh', 'blink', 'blinkLeft', 'blinkRight', 'happy', 'sad', 'angry', 'surprised', 'relaxed', 'neutral'];
    // VRM expressions are matched case-insensitively, because this model calls
    // one of them "Surprised" and a name lookup alone would miss it.
    this.exprNames = {};
    const actual = Object.keys(manager.expressionMap || {});
    this.expressionNames = actual;
    for (const key of wanted) {
      const real = actual.find((name) => name.toLowerCase() === key);
      if (real) {
        this.available.add(key);
        this.exprNames[key] = real;
      }
    }
    this.blinkKey = this.available.has('blink');
    this.hasSplitBlink = this.available.has('blinkLeft') && this.available.has('blinkRight');
  }

  /**
   * Collapses the 25 material primitives into one geometry with groups. They
   * already share one vertex buffer; drawing them separately made three.js
   * upload 25 copies of every morph target to the GPU. The material order and
   * every index buffer are preserved, so this is pixel-identical.
   */
  #mergeMeshes(vrm) {
    const meshes = [];
    vrm.scene.traverse((object) => { if (object.isSkinnedMesh) meshes.push(object); });
    if (!meshes.length) return;
    const base = meshes[0].geometry;
    const shared = meshes.every((mesh) => {
      const g = mesh.geometry;
      if (!g || !g.index || g.attributes.position !== base.attributes.position) return false;
      for (const key in base.attributes) if (g.attributes[key] !== base.attributes[key]) return false;
      for (const key in base.morphAttributes) {
        const mine = g.morphAttributes[key];
        const theirs = base.morphAttributes[key];
        if (!mine || mine.length !== theirs.length || mine.some((attr, i) => attr !== theirs[i])) return false;
      }
      return true;
    });
    if (meshes.length < 2 || !shared) {
      this.faceMesh = meshes[0];
      return;
    }

    let total = 0;
    for (const mesh of meshes) total += mesh.geometry.index.count;
    const indices = new Uint32Array(total);
    const groups = [];
    let offset = 0;
    for (let i = 0; i < meshes.length; i++) {
      const index = meshes[i].geometry.index;
      indices.set(index.array, offset);
      groups.push([offset, index.count, i]);
      offset += index.count;
    }

    const geometry = new THREE.BufferGeometry();
    for (const key in base.attributes) geometry.setAttribute(key, base.attributes[key]);
    for (const key in base.morphAttributes) geometry.morphAttributes[key] = base.morphAttributes[key];
    geometry.morphTargetsRelative = base.morphTargetsRelative;
    // Restore the facial shape names. The loader can drop them when it returns
    // the GLB JSON untouched, and without them every shape is just an index.
    const names = globalThis.__rioMorphNames || globalThis.__rikoMorphNames;
    if (Array.isArray(names)) {
      for (const key in geometry.morphAttributes) {
        geometry.morphAttributes[key].forEach((attr, i) => { attr.name = names[i] || String(i); });
      }
    }
    geometry.morphTargetDictionary = base.morphTargetDictionary;
    geometry.setIndex(new THREE.BufferAttribute(indices, 1));
    for (const [start, count, materialIndex] of groups) geometry.addGroup(start, count, materialIndex);

    const first = meshes[0];
    const merged = new THREE.SkinnedMesh(geometry, meshes.map((mesh) => mesh.material));
    merged.name = 'RioMerged';
    merged.position.copy(first.position);
    merged.quaternion.copy(first.quaternion);
    merged.scale.copy(first.scale);
    merged.bindMode = first.bindMode;
    merged.bindMatrix.copy(first.bindMatrix);
    merged.bindMatrixInverse.copy(first.bindMatrixInverse);
    merged.skeleton = first.skeleton;
    merged.frustumCulled = false;
    merged.renderOrder = first.renderOrder;
    merged.castShadow = first.castShadow;
    merged.receiveShadow = first.receiveShadow;
    first.parent.add(merged);
    for (const mesh of meshes) mesh.parent?.remove(mesh);

    this.faceMesh = merged;
    console.info(`[avatar] merged ${meshes.length} primitives into one skinned mesh`);
  }

  /**
   * This model's mouth-interior shell (a2_kounai) does not stay inside the
   * mouth: the smile and the five vowel shapes all push its front rim forward,
   * and above about half weight the rim travels 1–3 mm past the lip line and
   * the tongue. It is a flat, dark, unlit surface, so wherever it wins that
   * depth fight it shows up as a black band across an open mouth — which is
   * exactly the artefact that appears when she is happy and starts talking.
   *
   * The fix is in the deformation, not the material: strip the forward (z)
   * component of every shape for the shell's vertices only, so it keeps its
   * sideways and vertical spread — the mouth still opens — but never crosses
   * the lips. Nothing is hidden, no material is changed, and no other part of
   * the model is touched.
   */
  #fixMouthShell(mesh) {
    const geometry = mesh?.geometry;
    const index = geometry?.index?.array;
    const groups = geometry?.groups;
    const attrs = geometry?.morphAttributes?.position;
    const materials = Array.isArray(mesh?.material) ? mesh.material : [mesh?.material];
    if (!index || !groups || !attrs?.length) return 0;

    const group = groups.find((g) => materials[g.materialIndex]?.name === 'a2_kounai');
    if (!group) return 0;

    const shell = new Set();
    for (let i = group.start; i < group.start + group.count; i++) shell.add(index[i]);

    let changed = 0;
    for (const attr of attrs) {
      const array = attr.array;
      for (const vertex of shell) {
        const z = vertex * 3 + 2;
        if (array[z] > 0) {
          array[z] = 0;
          changed += 1;
        }
      }
    }
    for (const attr of attrs) attr.needsUpdate = true;
    if (changed) console.info(`[avatar] seated the mouth interior behind the lips (${changed} shape offsets)`);
    return changed;
  }

  #setupFace() {
    const mesh = this.faceMesh;
    if (!mesh?.morphTargetDictionary) return;
    this.faceShapes = Object.keys(mesh.morphTargetDictionary);
    this.face = {};
    this.faceTarget = {};
  }

  #setupLookAt() {
    // Rio's model carries no VRM look-at extension, but her humanoid rig has
    // both eye bones, so the gaze is driven straight from those.
    
    this.lookTarget = new THREE.Object3D();
    const head = this.vrm.humanoid.getNormalizedBoneNode('head');
    const y = head ? head.getWorldPosition(new THREE.Vector3()).y : this.frame.y + this.frame.height * 0.35;
    // Just in front of the lens, so she meets the viewer's eyes from where the
    // camera actually sits rather than from the old full-body distance.
    this.lookTarget.position.set(0, y - 0.02, (this.frame?.distance || 1.4) * 0.92);
    this.scene.add(this.lookTarget);
    if (this.vrm.lookAt) this.vrm.lookAt.target = this.lookTarget;
    this.gazeY = y;

    // This VRM 0.x model declares very wide first-person ranges, and the
    // built-in look-at therefore moves her pupils by under two degrees even
    // when the target is right beside her head. Capture the eye rest pose and
    // drive the two eye bones directly at a believable range instead.
    this.eyes = [];
    for (const side of ['left', 'right']) {
      const node = this.vrm.humanoid.getRawBoneNode(`${side}Eye`);
      if (node) this.eyes.push({ node, base: node.rotation.clone() });
    }
    if (this.eyes.length && this.vrm.lookAt) this.vrm.lookAt.autoUpdate = false;
  }

  #applyEyes() {
    if (!this.eyes?.length) return;
    const gaze = this.animator?.gaze || { x: 0, y: 0 };
    const distance = Math.max(0.3, this.lookTarget?.position.z || 1);
    // The gaze target is already an offset at the camera plane, so this is the
    // angle she would need to look at it. The head is already part-way there
    // (and the neck adds its own share), so the eyes only take the remainder —
    // otherwise a glance reads as two rotations stacked on top of each other.
    const head = this.channels?.head || { nod: 0, turn: 0 };
    const yaw = clamp(Math.atan2(gaze.x, distance) - head.turn * 1.25, -0.42, 0.42);
    const pitch = clamp(Math.atan2(gaze.y, distance) - head.nod * 1.25, -0.26, 0.26);
    for (const eye of this.eyes) {
      eye.node.rotation.set(eye.base.x + pitch, eye.base.y + yaw, eye.base.z);
    }
  }

  /** One place that resizes the drawing buffer, so nothing can drift. */
  #applyPixelRatio(ratio) {
    const value = clamp(Number(ratio) || 1, 0.6, 1.5);
    this.pixelRatio = value;
    try {
      this.renderer?.setPixelRatio(value);
    } catch (err) {
      console.warn('[avatar] could not change the pixel ratio', err);
    }
    return value;
  }

  /** Performance mode: the same character at fewer device pixels. */
  setPerformance(on) {
    this.performance = !!on;
    globalThis.__rioWantPerf = this.performance;
    this.basePixelRatio = on ? 1 : Math.min(globalThis.devicePixelRatio || 1, 1.5);
    this.quality = { acc: 0, n: 0, cooldown: 0, drops: 0, climbs: 0 };
    this.#applyPixelRatio(this.basePixelRatio);
    return this.performance;
  }

  /** Debug view of the render resolution, so performance mode is measurable. */
  getQuality() {
    return {
      performance: !!this.performance,
      pixelRatio: this.renderer?.getPixelRatio?.() ?? this.pixelRatio,
      basePixelRatio: this.basePixelRatio,
      drops: this.quality.drops,
      climbs: this.quality.climbs,
      contextLost: this.contextLost,
      paused: this.paused,
      mouthCheck: this.mouthCheck || null,
    };
  }

  /**
   * Automatic quality: if real frames are consistently slower than ~36 fps,
   * lower the drawing-buffer resolution in small steps; if there is headroom
   * again, climb back toward the display's ratio. Hysteresis (a cooldown after
   * every change, and separate slow/fast thresholds) keeps it from oscillating
   * on a machine that sits exactly on the boundary.
   */
  observeFrame(dt) {
    if (!this.renderer || this.performance || this.contextLost || this.paused) return;
    if (document.hidden) return;
    const q = this.quality;
    q.acc += dt;
    q.n += 1;
    if (q.acc < 1) return;
    const avg = q.acc / q.n;
    q.acc = 0;
    q.n = 0;
    if (q.cooldown > 0) {
      q.cooldown -= 1;
      return;
    }
    if (avg > 0.028 && this.pixelRatio > 0.76) {
      this.#applyPixelRatio(this.pixelRatio - 0.2);
      q.cooldown = 5;
      q.drops += 1;
    } else if (avg < 0.017 && this.pixelRatio < this.basePixelRatio - 0.01) {
      this.#applyPixelRatio(Math.min(this.basePixelRatio, this.pixelRatio + 0.2));
      q.cooldown = 9;
      q.climbs += 1;
    }
  }

  /**
   * WebGL contexts are lost on mobile when the app is backgrounded or the GPU
   * resets. Ignoring the event leaves a frozen canvas; preventing its default
   * and waiting for the restore lets the browser rebuild the buffers.
   */
  #wireCanvas(canvas) {
    if (!canvas) return;
    canvas.addEventListener('webglcontextlost', (event) => {
      event.preventDefault();
      this.contextLost = true;
      console.warn('[avatar] WebGL context lost; waiting for the browser to restore it');
      this.onContextLost?.();
    });
    canvas.addEventListener('webglcontextrestored', () => {
      this.contextLost = false;
      this.#applyPixelRatio(this.pixelRatio);
      this.renderer?.setSize(innerWidth, innerHeight);
      console.info('[avatar] WebGL context restored');
      this.onContextRestored?.();
    });
  }

  /**
   * Load-time regression check for the mouth fix. Deforms the cavity shell and
   * the black lip line by hand for the smile/vowel combinations that caused the
   * artefact and returns how far the lip line stays in front of the shell, in
   * model units. Positive means the interior is seated behind the lips.
   */
  checkMouthClearance() {
    const geometry = this.faceMesh?.geometry;
    const index = geometry?.index?.array;
    const attrs = geometry?.morphAttributes?.position;
    // three keeps the name→index map on the mesh, not always on the geometry.
    const dict = this.faceMesh?.morphTargetDictionary || geometry?.morphTargetDictionary;
    const materials = Array.isArray(this.faceMesh?.material) ? this.faceMesh.material : [this.faceMesh?.material];
    if (!index || !attrs?.length || !dict || !geometry.groups) return null;
    const groupFor = (name) => {
      const group = geometry.groups.find((g) => materials[g.materialIndex]?.name === name);
      if (!group) return null;
      const set = new Set();
      for (let i = group.start; i < group.start + group.count; i++) set.add(index[i]);
      return [...set];
    };
    const shell = groupFor('a2_kounai');
    const lip = groupFor('a3_kuti_line');
    if (!shell?.length || !lip?.length) return null;
    const pos = geometry.attributes.position.array;
    const shape = (name) => {
      const slot = dict[name];
      return slot === undefined ? null : attrs[slot]?.array;
    };
    const smile = shape('笑顔');
    const aa = shape('あ');
    const combos = [[0, 0], [0.95, 0], [0, 1], [0.6, 0.6], [0.95, 1]];
    let worst = Infinity;
    let worstCombo = null;
    const front = (vertices, weights) => {
      let z = -Infinity;
      for (const v of vertices) {
        let value = pos[v * 3 + 2];
        for (const [array, weight] of weights) if (array) value += array[v * 3 + 2] * weight;
        if (value > z) z = value;
      }
      return z;
    };
    for (const [sm, vowel] of combos) {
      const weights = [[smile, sm], [aa, vowel]];
      const clearance = front(lip, weights) - front(shell, weights);
      if (clearance < worst) {
        worst = clearance;
        worstCombo = { smile: sm, aa: vowel };
      }
    }
    return {
      clearance: +worst.toFixed(4),
      combo: worstCombo,
      shellVertices: shell.length,
      lipVertices: lip.length,
      fixed: this.mouthShellFixed || 0,
    };
  }

  setState(next) {
    if (!STATES.includes(next) || this.state === next) return;
    this.state = next;
    this.animator?.setState(next);
    if (next === 'thinking') this.deliberateBlink();
    if (next === 'error') this.setEmotion({ sad: 0.35, happy: 0 });
    if (next === 'greeting' || next === 'excited' || next === 'confused') {
      // These read as a moment, not a mode: they settle back on their own.
      this.stateTimer = next === 'greeting' ? 2.9 : 2.2;
    }
  }

  greet() {
    // In close-up a wave happens entirely out of frame, so she greets with her
    // face instead. The wave still fires if anyone asks for the full body.
    if (this.framing === 'full') playGesture(this, 'wave');
    this.setEmotion({ happy: 0.55, relaxed: 0.3 });
    this.deliberateBlink();
    this.setState('greeting');
  }

  // A mood writes the steady expression; a moment like this tints it. Both fade
  // through the same path, so nothing on her face ever snaps.
  setEmotion(partial) {
    this.tone = this.tone || { happy: 0, sad: 0, surprised: 0, angry: 0, shy: 0 };
    for (const key in partial) {
      if (typeof partial[key] === 'number') this.tone[key] = clamp(partial[key], 0, 1);
    }
  }

  // The colour of her own words also picks a body mood.
  reactTo(text) {
    const s = String(text || '');
    const excited = /(wow|amazing|great news|so excited|yay|love it|awesome)/i.test(s);
    const puzzled = /(not sure|i do not know|confus|what do you mean|hmm)/i.test(s);
    if (excited) this.setState('excited');
    else if (puzzled) this.setState('confused');
  }

  /**
   * Holds one mood on her face for a few seconds, chosen by her personality
   * layer. Names are the ones face.js knows; an unknown one is ignored rather
   * than allowed to blank her expression.
   */
  applyMood(name, hold = 6) {
    // Every mood the personality layer can emit has a face arrangement. An
    // unknown name is ignored rather than allowed to blank her expression.
    if (!FACE[name] && !MOODS[name]) return false;
    this.moodName = FACE[name] ? name : 'calm';
    this.moodHold = clamp(hold, 0.5, 20);
    this.moodWait = this.moodHold;
    return true;
  }

  readTextEmotion(text) {
    const s = String(text || '');
    const felt = readEmotion(s);
    this.setEmotion(felt);
    // The words tint the face immediately. They only pick the whole mood when
    // nothing else has claimed it, so a teasing line cannot overwrite the
    // emotion the reply itself asked for.
    if (this.moodHold <= 0 && !this.speaking) {
      if (felt.sad > 0.12) this.applyMood('sad', 3);
      else if (felt.shy > 0.28) this.applyMood('embarrassed', 3);
      else if (felt.surprised > 0.32) this.applyMood('surprised', 3);
      else if (felt.happy > 0.34) this.applyMood('happy', 3);
    }
    this.reactTo(s);
  }

  deliberateBlink() {
    this.animator?.forceBlink();
  }

  buildPlan(text) {
    return buildVisemePlan(text);
  }

  playGesture(name, strength = 1) {
    return playGesture(this, name, strength);
  }

  beginClause(text, duration, clock = null) {
    if (clock) this.clauseClock = clock;
    beginClause(this, text, duration);
    this.animator?.beginClause(text, duration);
  }

  endSpeech() {
    endSpeech(this);
  }

  // She waves hello once the boot screen actually clears, so the wave is not
  // wasted behind it. This keeps the greeting inside the body itself.
  #watchBoot() {
    if (this.greeted || !this.ready) return;
    const boot = document.getElementById('boot');
    if (!boot || boot.classList.contains('gone')) {
      this.greeted = true;
      this.greet();
    }
  }

  update(dt, level = 0) {
    if (!this.ready) return;
    const d = Math.min(dt, 0.05);
    this.time += d;

    for (const key in this.weights) {
      this.weights[key] = approach(this.weights[key], key === this.state ? 1 : 0, 3.6, d);
    }
    if (this.stateTimer > 0) {
      this.stateTimer -= d;
      if (this.stateTimer <= 0) {
        this.stateTimer = 0;
        this.setState(this.speaking ? 'speaking' : 'idle');
      }
    }

    this.mouthLevel = approach(this.mouthLevel, this.speaking ? clamp(level, 0, 1) : 0, this.speaking ? 18 : 10, d);
    // Nothing is voiced once speech stops, so the viseme layer is closed at the
    // source instead of being left to whatever shape the last syllable had.
    if (!this.speaking) {
      for (const key of Object.keys(this.mouth)) this.mouth[key] = approach(this.mouth[key] || 0, 0, 14, d);
    }

    // The controller runs before the body layers, so the head follows the eyes
    // in the same frame instead of a frame late.
    this.animator.update(d, this.speaking ? level : 0);

    buildChannels(this, d);
    applyChannels(this);

    const hipRoll = this.deltas.hips?.z || 0;
    applyPose(this.rig, this.deltas, hipRoll);
    // The fingers are posed by the motion layer; the legs take her weight
    // shift, so the knees and ankles follow the hip she is resting on.
    applyLegs(this.rig, this.channels.legs.shift, this.channels.legs.knee);

    advanceMood(this, d);
    this.#updateGaze(d);

    // One smoothing pass over every morph channel. Each layer travels at its
    // own speed (eyes answer first, the mouth follows speech, brows settle
    // last) and each step is eased, so a mood change is a transition rather
    // than a fade. Arriving faster than leaving keeps her responsive without
    // ever snapping. No objects are created here: the shape list is a module
    // constant, so this loop allocates nothing per frame.
    const targets = this.faceTarget || {};
    const context = this.speaking ? 1.15 : this.state === 'thinking' ? 0.8 : 1;
    for (let i = 0; i < MORPH_NAMES.length; i++) {
      const name = MORPH_NAMES[i];
      const goal = targets[name] || 0;
      const current = this.face[name] || 0;
      if (!goal && current < 0.0005) {
        if (current) this.face[name] = 0;
        continue;
      }
      const layer = MORPH_RATE[name] || 5.4;
      const k = clamp((goal > current ? layer : layer * 0.72) * context * d, 0, 1);
      const eased = k * k * (3 - 2 * k);
      this.face[name] = current + (goal - current) * eased;
    }

    this.#watchBoot();
    this.vrm.update(d);
    // After vrm.update, because the expression manager writes its own (now
    // unused) morph weights during that call. The visemes are added only to the
    // mouth layer, so a smile or a scowl survives every spoken syllable.
    // The idle face gets an explicitly empty mouth layer: a mood can still open
    // her mouth on purpose, but a leftover viseme never can.
    const lip = this.speaking ? this.mouth : { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 };
    applyFaceRig(this.faceMesh, this.face, lip, this.animator.blink, this.animator.squint);
    // After vrm.update, and only after it: nothing in the model can overwrite
    // the gaze once her eyes have been aimed for this frame.
    this.#applyEyes();
    this.controls?.update();
  }

  render() {
    if (!this.renderer || this.contextLost) return;
    this.renderer.render(this.scene, this.camera);
  }

  // Eye contact is the loudest thing on a face at this distance, so she holds
  // the viewer and only glances away in small, brief darts. The controller
  // decides where; this only moves the point her eye bones are aimed at.
  #updateGaze(d) {
    if (!this.lookTarget) return;
    const hint = this.moodGaze || { x: 0, y: 0 };
    const gaze = this.animator?.gaze || { x: 0, y: 0 };
    const y = this.gazeY ?? this.frame.y;
    this.lookAim.set(gaze.x + hint.x * 0.6, y + gaze.y + hint.y * 0.6, this.lookTarget.position.z);
    this.lookTarget.position.lerp(this.lookAim, Math.min(1, d * 9));
  }

  /** Debug view of the face layers, used while tuning a mood. */
  getFaceDebug() {
    return {
      mood: this.moodName,
      hold: +(this.moodHold || 0).toFixed(2),
      state: this.state,
      target: { ...this.faceTarget },
      current: { ...this.face },
      shapes: this.faceShapes.length,
    };
  }

  getMouthShape() {
    return { ...this.mouth, level: this.mouthLevel };
  }

  getMouthDebug() {
    return {
      targets: this.lastTargets || null,
      planLength: this.plan.length,
      progress: this.planProgress,
      // The audio playhead the visemes are following, when a clip is playing.
      timing: this.clauseClock?.() || null,
      indexSample: this.plan.slice(0, 24).map((p) => p.v || '.').join(''),
    };
  }

  getMotion() {
    const bones = {};
    for (const name in this.rig) {
      const entry = this.rig[name];
      const r = entry.node.rotation;
      bones[name] = {
        x: +(r.x - entry.base.x).toFixed(4),
        y: +(r.y - entry.base.y).toFixed(4),
        z: +(r.z - entry.base.z).toFixed(4),
      };
    }
    const fingers = {};
    for (const finger of this.fingers) {
      fingers[finger.name] = {
        z: +(finger.node.rotation.z - finger.base.z).toFixed(4),
        y: +(finger.node.rotation.y - finger.base.y).toFixed(4),
      };
    }
    return {
      state: this.state,
      gestures: this.gestures.map((g) => g.name),
      channels: JSON.parse(JSON.stringify(this.channels)),
      bones,
      fingers,
      axes: this.armAxes,
      animator: this.animator?.stats() || null,
      mood: this.moodName,
      moodHold: +(this.moodHold || 0).toFixed(2),
      face: { ...this.face },
      eyes: this.eyes?.map((eye) => ({
        x: +eye.node.rotation.x.toFixed(4),
        y: +eye.node.rotation.y.toFixed(4),
      })) || null,
    };
  }
}
