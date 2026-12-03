// Her body arrives as one mesh split into 25 material primitives, each carrying
// the full set of 66 MMD facial blend shapes. Those primitives share one vertex
// buffer, so three.js only parses each shape once; the real cost was that every
// primitive drew its own copy of the morph texture on the GPU.
//
// avatar.js now merges those primitives into a single geometry with material
// groups before the first frame, which makes the whole facial rig affordable.
// Every shape is kept here so the expression controller can use brows, eye
// shapes and mouth corners instead of only the five VRM emotion presets.
//
// It runs on whatever `rio_optimized.vrm` is deployed, so a bloated model can ship
// without taking the tab down with it.

const GLB_MAGIC = 0x46546c67;
const CHUNK_JSON = 0x4e4f534a;

export function trimMorphTargets(buffer) {
  try {
    return trim(buffer);
  } catch (err) {
    // Never make the page worse: if anything here is unexpected, let three.js
    // load the model exactly as it is.
    console.warn('[vrm-lite] left the model untouched', err);
    return buffer;
  }
}

function trim(buffer) {
  const view = new DataView(buffer);
  if (view.byteLength < 20 || view.getUint32(0, true) !== GLB_MAGIC) return buffer;

  const total = view.getUint32(8, true);
  const jsonLength = view.getUint32(12, true);
  if (view.getUint32(16, true) !== CHUNK_JSON) return buffer;

  const jsonText = new TextDecoder().decode(new Uint8Array(buffer, 20, jsonLength));
  const doc = JSON.parse(jsonText);


  const kept = boundTargetIndices(doc);
  if (!kept.size) return buffer;

  const remaps = new Map();
  let dropped = 0;

  (doc.meshes ?? []).forEach((mesh, meshIndex) => {
    const targetsInMesh = mesh.primitives?.[0]?.targets?.length ?? 0;
    if (!targetsInMesh) return;

    const order = [...kept].filter((i) => i < targetsInMesh).sort((a, b) => a - b);
    dropped += targetsInMesh - order.length;
    const remap = new Map(order.map((oldIndex, newIndex) => [oldIndex, newIndex]));
    remaps.set(meshIndex, remap);

    const names = mesh.extras?.targetNames;
    for (const primitive of mesh.primitives) {
      const targets = primitive.targets ?? [];
      const next = order.map((i) => targets[i]).filter(Boolean);
      if (next.length) primitive.targets = next;
      else delete primitive.targets;
    }
    if (Array.isArray(names)) mesh.extras.targetNames = order.map((i) => names[i] ?? `target_${i}`);
    if (Array.isArray(mesh.weights)) mesh.weights = order.map((i) => mesh.weights[i] ?? 0);
    // The loader can drop target names when it returns the JSON untouched; keep
    // the kept names so the avatar can address the face by shape name.
    if (meshIndex === 0 && Array.isArray(names)) {
      globalThis.__rioMorphNames = order.map((i) => names[i] ?? String(i));
    }
  });

  if (!dropped) return buffer;

  const renumber = (bind, meshIndex) => {
    const remap = remaps.get(meshIndex);
    if (!remap) return true;
    const next = remap.get(bind.index);
    if (next === undefined) return false;
    bind.index = next;
    return true;
  };

  for (const group of doc.extensions?.VRM?.blendShapeMaster?.blendShapeGroups ?? []) {
    group.binds = (group.binds ?? []).filter((bind) => renumber(bind, bind.mesh ?? 0));
  }

  const vrm1 = doc.extensions?.VRMC_vrm?.expressions;
  for (const collection of [vrm1?.preset, vrm1?.custom]) {
    for (const expression of Object.values(collection ?? {})) {
      if (expression?.morphTargetBinds) {
        expression.morphTargetBinds = expression.morphTargetBinds.filter((bind) =>
          renumber(bind, 0),
        );
      }
    }
  }

  console.info(`[vrm-lite] kept ${[...kept].length} of ${[...kept].length + dropped} blend shapes`);

  // Rebuild the container with the smaller JSON chunk; every other chunk is
  // copied through byte for byte.
  let json = new TextEncoder().encode(JSON.stringify(doc));
  const padded = Math.ceil(json.length / 4) * 4;
  if (padded !== json.length) {
    const next = new Uint8Array(padded);
    next.set(json);
    next.fill(0x20, json.length);
    json = next;
  }

  const restStart = 20 + jsonLength;
  const restLength = total - restStart;
  const out = new ArrayBuffer(12 + 8 + json.length + restLength);
  const outView = new DataView(out);
  const outBytes = new Uint8Array(out);

  outView.setUint32(0, GLB_MAGIC, true);
  outView.setUint32(4, 2, true);
  outView.setUint32(8, out.byteLength, true);
  outView.setUint32(12, json.length, true);
  outView.setUint32(16, CHUNK_JSON, true);
  outBytes.set(json, 20);
  outBytes.set(new Uint8Array(buffer, restStart, restLength), 20 + json.length);

  return out;
}

// The facial shapes the expression controller drives, on top of everything a
// VRM expression already binds. Brows, eye shapes, mouth corners and visemes
// are enough for every mood; the other two dozen PMX shapes (tongue, teeth,
// star pupils, cat mouth variants) are not worth the vertex-shader cost on an
// iPad.
const FACE_SHAPES = new Set([
  '上', '下', '困る', '怒り', '照れる', 'にこり', '真面目',
  '笑い', '微笑み', '驚き', '不安', 'ジト目', '笑顔', 'ニコリ',
  '瞳収縮', 'HL無し', 'ウィンク', 'への字', 'ん', 'あ', 'い', 'う', 'え', 'お',
]);

function boundTargetIndices(doc) {
  const kept = new Set();

  for (const group of doc.extensions?.VRM?.blendShapeMaster?.blendShapeGroups ?? []) {
    for (const bind of group.binds ?? []) {
      if (Number.isInteger(bind.index)) kept.add(bind.index);
    }
  }

  const vrm1 = doc.extensions?.VRMC_vrm?.expressions;
  for (const collection of [vrm1?.preset, vrm1?.custom]) {
    for (const expression of Object.values(collection ?? {})) {
      for (const bind of expression?.morphTargetBinds ?? []) {
        if (Number.isInteger(bind.index)) kept.add(bind.index);
      }
    }
  }

  const names = doc.meshes?.[0]?.extras?.targetNames;
  if (Array.isArray(names)) {
    names.forEach((name, index) => { if (FACE_SHAPES.has(name)) kept.add(index); });
  }

  return kept;
}

/* ── wiring ──────────────────────────────────────────────────────────────── */

const BODY_URL = /rio_optimized\.vrm(\?|#|$)/;

/**
 * Wraps window.fetch so every read of rio_optimized.vrm is trimmed before three.js ever
 * parses it. app.js imports this file before the app module for that reason.
 */
export function installVrmTrim() {
  if (typeof window === 'undefined' || window.__rikoVrmTrim) return;
  window.__rikoVrmTrim = true;

  const realFetch = window.fetch.bind(window);

  window.fetch = async function fetchTrimmedBody(input, init) {
    const url = typeof input === 'string' ? input : input?.url || '';
    const response = await realFetch(input, init);
    if (!response.ok || !BODY_URL.test(url)) return response;

    const body = trimMorphTargets(await response.arrayBuffer());
    const headers = new Headers(response.headers);
    headers.set('content-length', String(body.byteLength));
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  };
}

// Self-installing: the import in app.js runs before the app module evaluates,
// so the hook is in place by the time anything requests her body.
installVrmTrim();
