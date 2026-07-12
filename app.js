// RoomPlan 编辑器前端
// 坐标系: 与 RoomPlan/USD 一致 — 米制, Y 向上; transform 为列主序 16 元素,
// 与 THREE.Matrix4.fromArray/toArray 的布局完全一致。
import * as THREE from 'three';
import { OrbitControls } from './vendor/OrbitControls.js';

// ---------------------------------------------------------------- 常量

const ZH = {
  storage: '储物柜', table: '桌子', chair: '椅子', bed: '床', sofa: '沙发',
  sink: '水槽', refrigerator: '冰箱', toilet: '马桶', stove: '灶台',
  washerDryer: '洗衣机', oven: '烤箱', dishwasher: '洗碗机', television: '电视',
  bathtub: '浴缸', fireplace: '壁炉', stairs: '楼梯', unknown: '未知',
  wall: '墙', door: '门', window: '窗', opening: '洞口', floor: '地板',
  bedroom: '卧室', livingRoom: '客厅', diningRoom: '餐厅', kitchen: '厨房',
  bathroom: '卫生间', office: '书房', hallway: '走廊', laundryRoom: '洗衣房',
  high: '高', medium: '中', low: '低',
};
const zh = (k) => ZH[k] || k;

const KIND_LABEL = { objects: '家具', doors: '门', windows: '窗', openings: '洞口', walls: '墙' };
const KIND_ORDER = ['objects', 'doors', 'windows', 'openings', 'walls'];

const CAT_COLOR = {
  storage: 0x9a7f58, table: 0xc9924e, chair: 0x5ca87a, bed: 0x7a6fd1,
  sofa: 0xd16f8e, sink: 0x58aebd, refrigerator: 0x6a93cf, toilet: 0xa8bccd,
  stove: 0xd1654e, washerDryer: 0x7fb0a1, oven: 0xba6a43, dishwasher: 0x6aa9c9,
  television: 0x555f6b, bathtub: 0x88c0d0,
  wall: 0xb9c0c9, door: 0xb98a4e, window: 0x9fd0e8, opening: 0xf2a33c,
  floor: 0x3f444b, unknown: 0x8a9099,
};

const EDIT_EPS = 1e-4;

// ---------------------------------------------------------------- 全局状态

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x17191c);

const canvas = document.getElementById('canvas');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));

const camera = new THREE.PerspectiveCamera(55, 1, 0.05, 200);
const controls = new OrbitControls(camera, canvas);
controls.enableDamping = true;
controls.dampingFactor = 0.1;
controls.zoomToCursor = true;
controls.screenSpacePanning = true;
controls.maxPolarAngle = Math.PI * 0.52;
controls.minDistance = 0.4;
controls.maxDistance = 80;

scene.add(new THREE.HemisphereLight(0xe8eeff, 0x33291f, 1.1));
const sun = new THREE.DirectionalLight(0xffffff, 1.7);
sun.position.set(6, 12, 4);
scene.add(sun);
const fill = new THREE.DirectionalLight(0xbcd0ff, 0.5);
fill.position.set(-7, 6, -6);
scene.add(fill);

const items = new Map();       // uuid -> item
let selected = null;           // item
const undoStack = [];
const redoStack = [];
let sections = [];

const raycaster = new THREE.Raycaster();
const overlay = document.getElementById('overlay');
const dragTip = document.getElementById('dragTip');

// ---------------------------------------------------------------- 工具

const fmt = (v, n = 3) => v.toFixed(n).replace(/\.?0+$/, (m) => (m.startsWith('.') ? '' : m));
const dimsText = (d) => `${d[0].toFixed(2)}×${d[1].toFixed(2)}×${d[2].toFixed(2)}`;

function matrixOf(item) { return item.group.matrix; }

function setItemMatrix(item, m) {
  item.group.matrix.copy(m);
  item.group.matrixWorldNeedsUpdate = true;
}

function itemPos(item) {
  const e = matrixOf(item).elements;
  return new THREE.Vector3(e[12], e[13], e[14]);
}

function itemAxis(item, i) {
  const e = matrixOf(item).elements;
  return new THREE.Vector3(e[i * 4], e[i * 4 + 1], e[i * 4 + 2]).normalize();
}

function itemYRotDeg(item) {
  const e = matrixOf(item).elements;
  return THREE.MathUtils.radToDeg(Math.atan2(-e[2], e[0]));
}

function isEdited(item) {
  const m = matrixOf(item).elements;
  for (let i = 0; i < 3; i++) if (Math.abs(item.dims[i] - item.dims0[i]) > EDIT_EPS) return true;
  for (let i = 0; i < 16; i++) if (Math.abs(m[i] - item.m0[i]) > EDIT_EPS) return true;
  return false;
}

// 三类待导出变更
const modifiedItems = () => [...items.values()].filter((it) => !it.isNew && !it.deleted && isEdited(it));
const deletedItems = () => [...items.values()].filter((it) => !it.isNew && it.deleted);
const addedItems = () => [...items.values()].filter((it) => it.isNew && !it.deleted);

function snapshot(item) {
  return { dims: [...item.dims], m: [...matrixOf(item).elements], deleted: !!item.deleted };
}

function applySnapshot(item, snap) {
  item.dims = [...snap.dims];
  item.deleted = !!snap.deleted;
  setItemMatrix(item, new THREE.Matrix4().fromArray(snap.m));
  if (item.deleted && selected === item) select(null);
  refreshItem(item);
}

// ---------------------------------------------------------------- 场景构建

const pickables = [];   // 可点选 mesh 列表
let sceneBox = new THREE.Box3();

function buildGeometry(meshData) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(meshData.points, 3));
  g.setIndex(meshData.indices);
  g.computeVertexNormals();
  return g;
}

function buildItem(raw, meshData) {
  const kind = raw.kind;
  const cat = kind === 'objects' ? raw.category : { walls: 'wall', doors: 'door', windows: 'window', openings: 'opening', floors: 'floor' }[kind];
  const color = CAT_COLOR[cat] ?? CAT_COLOR.unknown;

  const group = new THREE.Group();
  group.matrixAutoUpdate = false;
  group.matrix.fromArray(raw.transform);
  group.matrixWorldNeedsUpdate = true;

  const mat = new THREE.MeshStandardMaterial({ color, roughness: 0.92, metalness: 0 });
  if (kind === 'walls') { mat.transparent = true; mat.opacity = 0.35; mat.depthWrite = false; mat.side = THREE.DoubleSide; }
  if (kind === 'windows') { mat.transparent = true; mat.opacity = 0.45; }
  if (kind === 'doors') { mat.transparent = true; mat.opacity = 0.85; }
  if (kind === 'openings') { mat.transparent = true; mat.opacity = 0.25; mat.side = THREE.DoubleSide; }

  let geom;
  if (meshData) {
    geom = buildGeometry(meshData);
  } else {
    // JSON 中有但 USDZ 中无 mesh 的元素(如洞口): 用尺寸盒子展示
    geom = new THREE.BoxGeometry(
      Math.max(raw.dimensions[0], 0.02),
      Math.max(raw.dimensions[1], 0.02),
      Math.max(raw.dimensions[2], 0.02),
    );
  }
  const mesh = new THREE.Mesh(geom, mat);
  group.add(mesh);

  const edges = new THREE.LineSegments(
    new THREE.EdgesGeometry(geom, 30),
    new THREE.LineBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.3 }),
  );
  mesh.add(edges);

  scene.add(group);

  const item = {
    uuid: raw.uuid, kind, category: cat, attributes: raw.attributes,
    confidence: raw.confidence, parent: raw.parent, color,
    dims: [...raw.dimensions], dims0: [...raw.dimensions], m0: [...raw.transform],
    hasMesh: !!meshData, group, mesh, mat, row: null,
  };
  mesh.userData.item = item;

  if (kind !== 'floors') pickables.push(mesh);
  applyMeshScale(item);
  return item;
}

function applyMeshScale(item) {
  // 与后端导出规则一致: 网格顶点按 新尺寸/原始尺寸 逐轴缩放(原始尺寸为 0 的轴不缩放)
  const s = item.dims.map((d, i) => (item.dims0[i] > 1e-6 ? d / item.dims0[i] : 1));
  item.mesh.scale.set(s[0], s[1], s[2]);
}

function kindShown(kind) {
  if (kind === 'walls') return $('chkWalls').checked;
  if (['doors', 'windows', 'openings'].includes(kind)) return $('chkArch').checked;
  return true;
}

function updateVisibility(item) {
  item.group.visible = !item.deleted && kindShown(item.kind);
}

function refreshItem(item) {
  applyMeshScale(item);
  updateVisibility(item);
  const edited = item.isNew || isEdited(item);
  item.mat.emissive.setHex(edited ? 0xf2a33c : 0x000000);
  item.mat.emissiveIntensity = edited ? 0.18 : 0;
  if (item.row) {
    item.row.classList.toggle('deleted', !!item.deleted);
    item.row.querySelector('.dims').textContent = item.deleted ? '已删除' : dimsText(item.dims);
    item.row.querySelector('.edited-dot').style.display = (edited || item.deleted) ? '' : 'none';
  }
  if (item === selected) { updateGizmo(); updateInspector(); }
  updateEditedCount();
}

// ---------------------------------------------------------------- 选择框 + 手柄

const gizmo = {
  group: null,      // 跟随选中项 transform
  boxLines: null,   // 尺寸线框
  handles: [],      // 6 个面手柄
  ring: null,       // Y 旋转环
};

function disposeGizmo() {
  if (gizmo.group) { scene.remove(gizmo.group); gizmo.group = null; gizmo.handles = []; gizmo.ring = null; gizmo.hitRing = null; gizmo.boxLines = null; }
}

const AXIS_COLOR = [0xe15b64, 0x7ec96e, 0x5b8fe1];
const AXIS_NAME = ['宽 X', '高 Y', '深 Z'];

function buildGizmo() {
  disposeGizmo();
  if (!selected) return;
  const g = new THREE.Group();
  g.matrixAutoUpdate = false;
  scene.add(g);
  gizmo.group = g;

  gizmo.boxLines = new THREE.LineSegments(
    new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 1, 1)),
    new THREE.LineBasicMaterial({ color: 0xffd166 }),
  );
  g.add(gizmo.boxLines);

  for (let axis = 0; axis < 3; axis++) {
    if (selected.dims0[axis] < 1e-6 && axis === 2) continue; // 门窗墙: 无厚度轴不给手柄
    for (const sign of [1, -1]) {
      const h = new THREE.Mesh(
        new THREE.BoxGeometry(1, 1, 1),
        new THREE.MeshBasicMaterial({ color: AXIS_COLOR[axis], depthTest: false, transparent: true, opacity: 0.9 }),
      );
      h.renderOrder = 10;
      h.userData.handle = { axis, sign };
      g.add(h);
      gizmo.handles.push(h);
    }
  }

  const ring = new THREE.Mesh(
    new THREE.TorusGeometry(1, 0.02, 10, 64),
    new THREE.MeshBasicMaterial({ color: 0xffd166, depthTest: false, transparent: true, opacity: 0.65 }),
  );
  ring.rotation.x = Math.PI / 2;
  ring.renderOrder = 9;
  ring.userData.handle = { rot: true };
  g.add(ring);
  gizmo.ring = ring;

  // 可见环很细, 用一个不可见的粗环做拾取, 触摸板才好点中
  const hitRing = new THREE.Mesh(
    new THREE.TorusGeometry(1, 0.09, 8, 48),
    new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, depthTest: false, depthWrite: false }),
  );
  hitRing.rotation.x = Math.PI / 2;
  hitRing.userData.handle = { rot: true };
  g.add(hitRing);
  gizmo.hitRing = hitRing;

  updateGizmo();
}

function updateGizmo() {
  if (!gizmo.group || !selected) return;
  gizmo.group.matrix.copy(matrixOf(selected));
  gizmo.group.matrixWorldNeedsUpdate = true;
  const d = selected.dims;
  gizmo.boxLines.scale.set(Math.max(d[0], 0.01), Math.max(d[1], 0.01), Math.max(d[2], 0.01));
  for (const h of gizmo.handles) {
    const { axis, sign } = h.userData.handle;
    const p = [0, 0, 0];
    p[axis] = (sign * d[axis]) / 2;
    h.position.set(p[0], p[1], p[2]);
  }
  const ringR = Math.hypot(d[0], d[2]) / 2 + 0.12;
  gizmo.ring.geometry.dispose();
  gizmo.ring.geometry = new THREE.TorusGeometry(ringR, 0.018, 10, 64);
  gizmo.hitRing.geometry.dispose();
  gizmo.hitRing.geometry = new THREE.TorusGeometry(ringR, 0.09, 8, 48);
}

// 手柄随距离保持屏幕上大致恒定大小
function scaleHandles() {
  if (!gizmo.group || !selected) return;
  const center = itemPos(selected);
  for (const h of gizmo.handles) {
    const wp = h.getWorldPosition(new THREE.Vector3());
    const s = THREE.MathUtils.clamp(wp.distanceTo(camera.position) * 0.016, 0.025, 0.2);
    h.scale.setScalar(s);
  }
  void center;
}

// ---------------------------------------------------------------- 交互

let drag = null; // { mode, ... }
const DRAG_PX = 4;

function ndc(ev) {
  const r = canvas.getBoundingClientRect();
  return new THREE.Vector2(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
}

function rayAt(ev) {
  raycaster.setFromCamera(ndc(ev), camera);
  return raycaster.ray;
}

// 直线 p0+t*u 与射线最近点的 t
function lineParamClosestToRay(p0, u, ray) {
  const v = ray.direction, w0 = p0.clone().sub(ray.origin);
  const b = u.dot(v), d = u.dot(w0), e = v.dot(w0);
  const denom = 1 - b * b;
  if (Math.abs(denom) < 1e-9) return null;
  return (b * e - d) / denom;
}

function planeHit(ev, plane) {
  const pt = new THREE.Vector3();
  return rayAt(ev).intersectPlane(plane, pt) ? pt : null;
}

canvas.addEventListener('pointerdown', (ev) => {
  if (ev.button !== 0 || drag) return;
  raycaster.setFromCamera(ndc(ev), camera);

  // 1. 手柄
  if (gizmo.group) {
    const targets = [...gizmo.handles];
    if (gizmo.hitRing) targets.push(gizmo.hitRing);
    const hit = raycaster.intersectObjects(targets, false)[0];
    if (hit) {
      const hd = hit.object.userData.handle;
      startHandleDrag(ev, hd);
      return;
    }
  }
  // 2. 物体(跳过被隐藏的 — Raycaster 不检查 visible)
  const hit = raycaster.intersectObjects(pickables.filter((m) => m.parent.visible), false)[0];
  const hitItem = hit ? hit.object.userData.item : null;
  if (hitItem && hitItem === selected) {
    startMoveDrag(ev, hit.point);
    return;
  }
  // 3. 空白/其他物体 → 记录 click 候选(松开时不动才算点选)
  drag = { mode: 'click', x: ev.clientX, y: ev.clientY, target: hitItem };
});

function startHandleDrag(ev, hd) {
  controls.enabled = false;
  canvas.setPointerCapture(ev.pointerId);
  const before = snapshot(selected);
  if (hd.rot) {
    const center = itemPos(selected);
    const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -center.y);
    const p = planeHit(ev, plane);
    drag = {
      mode: 'rotate', item: selected, before, center, plane,
      startAngle: p ? Math.atan2(-(p.z - center.z), p.x - center.x) : 0,
      startMatrix: matrixOf(selected).clone(),
    };
  } else {
    const dir = itemAxis(selected, hd.axis);
    const center = itemPos(selected);
    const t0 = lineParamClosestToRay(center, dir, rayAt(ev));
    drag = { mode: 'resize', item: selected, before, axis: hd.axis, sign: hd.sign, dir, center0: center, t0, startDims: [...selected.dims], startMatrix: matrixOf(selected).clone() };
  }
}

function startMoveDrag(ev, point) {
  controls.enabled = false;
  canvas.setPointerCapture(ev.pointerId);
  const vertical = ev.shiftKey;
  let plane;
  if (vertical) {
    const n = camera.getWorldDirection(new THREE.Vector3()); n.y = 0;
    if (n.lengthSq() < 1e-6) n.set(0, 0, 1);
    n.normalize();
    plane = new THREE.Plane(n, -n.dot(point));
  } else {
    plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -point.y);
  }
  drag = {
    mode: 'move', item: selected, before: snapshot(selected), plane, vertical,
    startPoint: point.clone(), startMatrix: matrixOf(selected).clone(),
    x: ev.clientX, y: ev.clientY, moved: false,
  };
}

canvas.addEventListener('pointermove', (ev) => {
  if (!drag) return;
  if (drag.mode === 'click') {
    if (Math.hypot(ev.clientX - drag.x, ev.clientY - drag.y) > DRAG_PX) drag = null; // 交给 OrbitControls
    return;
  }
  if (drag.mode === 'move') {
    if (!drag.moved && Math.hypot(ev.clientX - drag.x, ev.clientY - drag.y) <= DRAG_PX) return;
    drag.moved = true;
    const p = planeHit(ev, drag.plane);
    if (!p) return;
    const delta = p.clone().sub(drag.startPoint);
    if (drag.vertical) { delta.x = 0; delta.z = 0; } else { delta.y = 0; }
    const m = drag.startMatrix.clone();
    m.elements[12] += delta.x; m.elements[13] += delta.y; m.elements[14] += delta.z;
    setItemMatrix(drag.item, m);
    refreshItem(drag.item);
    showDragTip(ev, drag.vertical ? `↑ ${fmt(delta.y)} m` : `Δ ${fmt(Math.hypot(delta.x, delta.z))} m`);
  } else if (drag.mode === 'resize') {
    const t = lineParamClosestToRay(drag.center0, drag.dir, rayAt(ev));
    if (t == null || drag.t0 == null) return;
    let delta = (t - drag.t0) * drag.sign;           // 沿手柄外法向的位移
    const sym = ev.altKey;
    let newDim = drag.startDims[drag.axis] + (sym ? 2 : 1) * delta;
    if (newDim < 0.02) { delta -= (newDim - 0.02) / (sym ? 2 : 1); newDim = 0.02; }
    drag.item.dims[drag.axis] = newDim;
    const m = drag.startMatrix.clone();
    if (!sym) {
      // 对面固定: 中心沿轴移动 delta/2
      const off = drag.dir.clone().multiplyScalar((drag.sign * delta) / 2);
      m.elements[12] += off.x; m.elements[13] += off.y; m.elements[14] += off.z;
    }
    setItemMatrix(drag.item, m);
    refreshItem(drag.item);
    showDragTip(ev, `${AXIS_NAME[drag.axis]}: ${fmt(newDim)} m  (${delta >= 0 ? '+' : ''}${fmt(delta * (sym ? 2 : 1))})${sym ? '  对称' : ''}`);
  } else if (drag.mode === 'rotate') {
    const p = planeHit(ev, drag.plane);
    if (!p) return;
    let ang = Math.atan2(-(p.z - drag.center.z), p.x - drag.center.x) - drag.startAngle;
    if (ev.shiftKey) ang = Math.round(ang / (Math.PI / 12)) * (Math.PI / 12); // 15° 吸附
    const c = drag.center;
    const m = new THREE.Matrix4().makeTranslation(c.x, c.y, c.z)
      .multiply(new THREE.Matrix4().makeRotationY(ang))
      .multiply(new THREE.Matrix4().makeTranslation(-c.x, -c.y, -c.z))
      .multiply(drag.startMatrix);
    setItemMatrix(drag.item, m);
    refreshItem(drag.item);
    showDragTip(ev, `旋转 ${fmt(itemYRotDeg(drag.item), 1)}°  (Δ${fmt(THREE.MathUtils.radToDeg(ang), 1)}°)${ev.shiftKey ? '  15°吸附' : ''}`);
  }
});

canvas.addEventListener('pointerup', (ev) => {
  if (!drag) return;
  const d = drag;
  drag = null;
  hideDragTip();
  if (d.mode === 'click') {
    select(d.target);
    return;
  }
  controls.enabled = true;
  if (canvas.hasPointerCapture(ev.pointerId)) canvas.releasePointerCapture(ev.pointerId);
  if (d.mode === 'move' && !d.moved) return;
  commitEdit(d.item, d.before);
});

// 系统中断(切窗口、触控手势接管等): 回滚未完成的编辑, 恢复相机
canvas.addEventListener('pointercancel', () => {
  if (!drag) return;
  const d = drag;
  drag = null;
  hideDragTip();
  if (d.mode === 'click') return;
  controls.enabled = true;
  if (d.before && d.item) applySnapshot(d.item, d.before);
});

canvas.addEventListener('dblclick', (ev) => {
  raycaster.setFromCamera(ndc(ev), camera);
  const hit = raycaster.intersectObjects(pickables.filter((m) => m.parent.visible), false)[0];
  if (hit) frameItem(hit.object.userData.item);
});

function showDragTip(ev, text) {
  const r = canvas.getBoundingClientRect();
  dragTip.style.display = 'block';
  dragTip.style.left = `${ev.clientX - r.left}px`;
  dragTip.style.top = `${ev.clientY - r.top}px`;
  dragTip.textContent = text;
}
function hideDragTip() { dragTip.style.display = 'none'; }

function sameSnap(a, b) {
  return a.deleted === b.deleted
    && a.dims.every((v, i) => Math.abs(v - b.dims[i]) < 1e-9)
    && a.m.every((v, i) => Math.abs(v - b.m[i]) < 1e-9);
}

// 一次用户操作 = 一条记录, 可含多个元素(如删墙级联删门窗)
function pushRecord(entries) {
  entries = entries.filter((e) => !sameSnap(e.before, e.after));
  if (!entries.length) return;
  undoStack.push(entries);
  redoStack.length = 0;
}

function commitEdit(item, before) {
  pushRecord([{ uuid: item.uuid, before, after: snapshot(item) }]);
  refreshItem(item);
}

// ---------------------------------------------------------------- 选择 / 相机

function select(item) {
  if (item && (item.kind === 'floors' || item.deleted)) item = null;
  if (selected === item) return;
  if (selected?.row) selected.row.classList.remove('selected');
  selected = item;
  buildGizmo();
  updateInspector();
  if (item?.row) { item.row.classList.add('selected'); item.row.scrollIntoView({ block: 'nearest' }); }
}

function frameItem(item) {
  if (item.deleted) return;
  const c = itemPos(item);
  const r = Math.max(...item.dims, 0.8) * 2.2;
  const dir = camera.position.clone().sub(controls.target).normalize();
  controls.target.copy(c);
  camera.position.copy(c.clone().add(dir.multiplyScalar(r)));
}

function frameAll() {
  const c = sceneBox.getCenter(new THREE.Vector3());
  const size = sceneBox.getSize(new THREE.Vector3()).length();
  controls.target.copy(c);
  camera.position.set(c.x + size * 0.5, c.y + size * 0.55, c.z + size * 0.5);
}

function topView() {
  const c = sceneBox.getCenter(new THREE.Vector3());
  const size = sceneBox.getSize(new THREE.Vector3()).length();
  controls.target.copy(c);
  camera.position.set(c.x, c.y + size * 1.05, c.z + 0.001);
}

// ---------------------------------------------------------------- 撤销

function applyRecord(rec, key) {
  for (const e of rec) applySnapshot(items.get(e.uuid), e[key]);
  if (rec.length === 1) {
    const item = items.get(rec[0].uuid);
    select(item.deleted ? null : item);
  }
}
function undo() {
  const rec = undoStack.pop();
  if (!rec) return;
  redoStack.push(rec);
  applyRecord(rec, 'before');
}
function redo() {
  const rec = redoStack.pop();
  if (!rec) return;
  undoStack.push(rec);
  applyRecord(rec, 'after');
}

// ---------------------------------------------------------------- 侧栏

function nameOf(item, idx) {
  const extra = Object.values(item.attributes || {}).join(' ');
  return `${zh(item.category)} ${idx}${extra ? ` · ${extra}` : ''}`;
}

function buildList() {
  const list = document.getElementById('itemList');
  list.innerHTML = '';
  for (const kind of KIND_ORDER) {
    const group = [...items.values()].filter((it) => it.kind === kind);
    if (!group.length) continue;
    const h = document.createElement('div');
    h.className = 'group-h';
    h.textContent = `${KIND_LABEL[kind]} (${group.length})`;
    list.appendChild(h);
    group.forEach((item, idx) => {
      const row = document.createElement('div');
      row.className = 'item-row';
      row.innerHTML = `<span class="swatch"></span><span class="name"></span><button class="mini restore">恢复</button><span class="dims"></span><span class="edited-dot"></span>`;
      row.querySelector('.swatch').style.background = `#${item.color.toString(16).padStart(6, '0')}`;
      item.listName = nameOf(item, idx) + (item.isNew ? ' · 新增' : '');
      row.querySelector('.name').textContent = item.listName;
      row.querySelector('.dims').textContent = item.deleted ? '已删除' : dimsText(item.dims);
      row.querySelector('.edited-dot').style.display = (item.isNew || item.deleted || isEdited(item)) ? '' : 'none';
      row.classList.toggle('deleted', !!item.deleted);
      if (item === selected) row.classList.add('selected');
      row.querySelector('.restore').addEventListener('click', (ev) => {
        ev.stopPropagation();
        restoreItem(item);
      });
      row.addEventListener('click', () => { if (!item.deleted) select(item); });
      row.addEventListener('dblclick', () => frameItem(item));
      item.row = row;
      list.appendChild(row);
    });
  }
}

const $ = (id) => document.getElementById(id);
const inspector = $('inspector');
const inputs = { dims: [$('inW'), $('inH'), $('inD')], pos: [$('inPX'), $('inPY'), $('inPZ')], rot: $('inRY') };
let inspectorSyncing = false;

function updateInspector() {
  if (!selected) { inspector.classList.add('hidden'); return; }
  inspector.classList.remove('hidden');
  inspectorSyncing = true;
  $('inspName').textContent = `${selected.listName || zh(selected.category)} · 置信度${zh(selected.confidence)}`;
  const p = itemPos(selected);
  for (let i = 0; i < 3; i++) {
    inputs.dims[i].value = selected.dims[i].toFixed(3);
    inputs.dims[i].disabled = selected.dims0[i] < 1e-6;
    inputs.pos[i].value = p.getComponent(i).toFixed(3);
  }
  inputs.rot.value = itemYRotDeg(selected).toFixed(1);
  $('inspOrig').textContent = `原始: ${dimsText(selected.dims0)}`;
  inspectorSyncing = false;
}

inputs.dims.forEach((input, axis) => {
  input.addEventListener('change', () => {
    if (!selected || inspectorSyncing) return;
    const v = Math.max(parseFloat(input.value) || selected.dims[axis], 0.02);
    const before = snapshot(selected);
    const old = selected.dims[axis];
    selected.dims[axis] = v;
    // 高度改变时底部固定(中心沿局部 Y 轴上移一半); 宽/深以中心缩放
    if (axis === 1) {
      const dir = itemAxis(selected, 1).multiplyScalar((v - old) / 2);
      const m = matrixOf(selected).clone();
      m.elements[12] += dir.x; m.elements[13] += dir.y; m.elements[14] += dir.z;
      setItemMatrix(selected, m);
    }
    commitEdit(selected, before);
    refreshItem(selected);
  });
});

inputs.pos.forEach((input, i) => {
  input.addEventListener('change', () => {
    if (!selected || inspectorSyncing) return;
    const before = snapshot(selected);
    const m = matrixOf(selected).clone();
    m.elements[12 + i] = parseFloat(input.value) || 0;
    setItemMatrix(selected, m);
    commitEdit(selected, before);
    refreshItem(selected);
  });
});

inputs.rot.addEventListener('change', () => {
  if (!selected || inspectorSyncing) return;
  const before = snapshot(selected);
  const target = THREE.MathUtils.degToRad(parseFloat(inputs.rot.value) || 0);
  const delta = target - THREE.MathUtils.degToRad(itemYRotDeg(selected));
  const c = itemPos(selected);
  const m = new THREE.Matrix4().makeTranslation(c.x, c.y, c.z)
    .multiply(new THREE.Matrix4().makeRotationY(delta))
    .multiply(new THREE.Matrix4().makeTranslation(-c.x, -c.y, -c.z))
    .multiply(matrixOf(selected));
  setItemMatrix(selected, m);
  commitEdit(selected, before);
  refreshItem(selected);
});

function updateEditedCount() {
  const parts = [];
  const nm = modifiedItems().length, nd = deletedItems().length, na = addedItems().length;
  if (nm) parts.push(`改 ${nm}`);
  if (na) parts.push(`增 ${na}`);
  if (nd) parts.push(`删 ${nd}`);
  $('editedCount').textContent = parts.length ? `待导出: ${parts.join(' · ')}` : '';
  $('btnUndo').disabled = !undoStack.length;
  $('btnRedo').disabled = !redoStack.length;
}

// ---------------------------------------------------------------- 顶栏

$('btnUndo').addEventListener('click', undo);
$('btnRedo').addEventListener('click', redo);
$('btnTop').addEventListener('click', topView);

$('btnResetItem').addEventListener('click', () => {
  if (!selected) return;
  const before = snapshot(selected);
  applySnapshot(selected, { dims: selected.dims0, m: selected.m0, deleted: false });
  commitEdit(selected, before);
});

$('btnResetAll').addEventListener('click', () => {
  const entries = [];
  for (const item of items.values()) {
    const before = snapshot(item);
    // 新增项 → 移除; 其余 → 恢复原始并取消删除
    applySnapshot(item, item.isNew
      ? { ...before, deleted: true }
      : { dims: item.dims0, m: item.m0, deleted: false });
    entries.push({ uuid: item.uuid, before, after: snapshot(item) });
  }
  pushRecord(entries);
  updateEditedCount();
});

// ---- 删除 / 恢复 / 新增 ----

function deleteItem(item) {
  if (!item || item.deleted || item.kind === 'floors') return;
  // 级联: 挂在此元素上的门/窗/洞口一并删除
  const targets = [item, ...[...items.values()].filter((it) => it.parent === item.uuid && !it.deleted)];
  const entries = targets.map((it) => {
    const before = snapshot(it);
    applySnapshot(it, { ...before, deleted: true });
    return { uuid: it.uuid, before, after: snapshot(it) };
  });
  pushRecord(entries);
  if (targets.includes(selected)) select(null);
  if (targets.length > 1) toast(`已删除 ${targets.length} 项(含该墙上的门窗)`);
}

function restoreItem(item) {
  // 门/窗/洞口挂在墙上: 恢复子元素时若父墙仍被删, 必须连父级一起恢复,
  // 否则导出时服务端会再次级联删除, 界面与导出结果不一致
  const targets = [];
  for (let it = item; it; it = it.parent ? items.get(it.parent) : null) {
    if (it.deleted) targets.push(it);
  }
  const entries = targets.map((it) => {
    const before = snapshot(it);
    applySnapshot(it, { ...before, deleted: false });
    return { uuid: it.uuid, before, after: snapshot(it) };
  });
  pushRecord(entries);
  if (targets.length > 1) toast('已连同其所在的墙一起恢复');
}

$('btnDelete').addEventListener('click', () => deleteItem(selected));

const ADD_DEFAULTS = {
  storage: [0.8, 1.8, 0.45], table: [1.2, 0.75, 0.7], chair: [0.45, 0.9, 0.45],
  bed: [1.5, 0.5, 2.0], sofa: [1.8, 0.8, 0.9], sink: [0.6, 0.3, 0.5],
  refrigerator: [0.7, 1.7, 0.7], toilet: [0.4, 0.8, 0.65], stove: [0.6, 0.05, 0.55],
  washerDryer: [0.6, 0.85, 0.6], oven: [0.6, 0.6, 0.6], dishwasher: [0.6, 0.85, 0.6],
  television: [1.2, 0.7, 0.08], bathtub: [1.6, 0.55, 0.75], fireplace: [1.2, 1.0, 0.4],
  stairs: [1.0, 2.5, 3.0],
};

function addItem(category) {
  const dims = [...(ADD_DEFAULTS[category] || [0.5, 0.5, 0.5])];
  const uuid = crypto.randomUUID().toUpperCase();
  // 放在当前视野中心, 底部贴地
  const floorY = sceneBox.min.y;
  const t = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0,
    controls.target.x, floorY + dims[1] / 2, controls.target.z, 1];
  const item = buildItem({
    uuid, kind: 'objects', category, attributes: {}, confidence: 'high',
    parent: null, dimensions: dims, transform: t,
  }, null);
  item.isNew = true;
  items.set(uuid, item);
  buildList();
  refreshItem(item);
  // 让"新增"可撤销: before = 不存在(标记已删), after = 当前状态
  pushRecord([{ uuid, before: { ...snapshot(item), deleted: true }, after: snapshot(item) }]);
  select(item);
  frameItem(item);
}

const selAdd = $('selAdd');
for (const cat of Object.keys(ADD_DEFAULTS)) {
  const opt = document.createElement('option');
  opt.value = cat;
  opt.textContent = zh(cat);
  selAdd.appendChild(opt);
}
selAdd.addEventListener('change', () => {
  if (selAdd.value) addItem(selAdd.value);
  selAdd.value = '';
});

$('chkWalls').addEventListener('change', (e) => {
  for (const it of items.values()) if (it.kind === 'walls') updateVisibility(it);
  if (!e.target.checked && selected?.kind === 'walls') select(null);
});
$('chkArch').addEventListener('change', (e) => {
  for (const it of items.values()) if (['doors', 'windows', 'openings'].includes(it.kind)) updateVisibility(it);
  if (!e.target.checked && ['doors', 'windows', 'openings'].includes(selected?.kind)) select(null);
});

$('btnExport').addEventListener('click', async () => {
  const edits = {};
  for (const item of modifiedItems()) {
    edits[item.uuid] = { dimensions: [...item.dims], transform: [...matrixOf(item).elements] };
  }
  const deletions = deletedItems().map((it) => it.uuid);
  const additions = addedItems().map((it) => ({
    uuid: it.uuid, category: it.category,
    dimensions: [...it.dims], transform: [...matrixOf(it).elements],
  }));
  if (!Object.keys(edits).length && !deletions.length && !additions.length) {
    toast('没有变更, 无需导出');
    return;
  }
  $('btnExport').disabled = true;
  try {
    const res = await fetch('/api/export', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ edits, deletions, additions }),
    });
    const r = await res.json();
    if (!res.ok) throw new Error(r.error || res.statusText);
    const summary = [`修改 ${r.edited}`, r.added ? `新增 ${r.added}` : '', r.deleted ? `删除 ${r.deleted}` : '']
      .filter(Boolean).join(' · ');
    const lines = [
      `已导出: ${summary}`,
      ['JSON: ', r.json], ['USDZ: ', r.usdz],
      [['下载 JSON', '/api/file/json'], ' · ', ['下载 USDZ', '/api/file/usdz']],
    ];
    if (r.usdzSkipped?.length) lines.push(`${r.usdzSkipped.length} 个洞口仅写入 JSON (USDZ 中本就没有其网格)`);
    toast(lines, 9000);
  } catch (err) {
    toast([`导出失败: ${err.message}`], 6000);
  } finally {
    $('btnExport').disabled = false;
  }
});

let toastTimer = null;
// content: 行数组; 行内元素为字符串(文本)或 [label, href](链接), 全部经 textContent 注入
function toast(content, ms = 4000) {
  const t = $('toast');
  t.textContent = '';
  const rows = Array.isArray(content) ? content : [content];
  rows.forEach((row, i) => {
    if (i) t.appendChild(document.createElement('br'));
    for (const part of Array.isArray(row) ? row : [row]) {
      if (Array.isArray(part)) {
        const a = document.createElement('a');
        a.textContent = part[0];
        a.href = part[1];
        a.setAttribute('download', '');
        t.appendChild(a);
      } else {
        t.appendChild(document.createTextNode(part));
      }
    }
  });
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), ms);
}

// ---------------------------------------------------------------- 键盘

window.addEventListener('keydown', (ev) => {
  if (ev.target.tagName === 'INPUT') return;
  // 拖拽进行中: Escape = 取消并回滚, 其余快捷键一律忽略
  if (drag) {
    if (ev.key === 'Escape' && drag.mode !== 'click') {
      const d = drag;
      drag = null;
      hideDragTip();
      controls.enabled = true;
      if (d.before && d.item) applySnapshot(d.item, d.before);
    }
    return;
  }
  const cmd = ev.metaKey || ev.ctrlKey;
  if (cmd && ev.key.toLowerCase() === 'z') { ev.preventDefault(); ev.shiftKey ? redo() : undo(); }
  else if (ev.key === 'Escape') select(null);
  else if (ev.key === 'Delete' || ev.key === 'Backspace') { ev.preventDefault(); deleteItem(selected); }
  else if (ev.key.toLowerCase() === 't') topView();
  else if (ev.key.toLowerCase() === 'f') { if (selected) frameItem(selected); else frameAll(); }
});

// ---------------------------------------------------------------- 标签

const labelPool = [];
function syncLabels() {
  const wanted = [];
  const half = new THREE.Vector3();
  for (const s of sections) {
    wanted.push({ text: zh(s.label), cls: 'section', pos: new THREE.Vector3(...s.center) });
  }
  if (selected) {
    const d = selected.dims;
    const m = matrixOf(selected);
    const corners = [
      { text: `宽 ${fmt(d[0])}`, local: new THREE.Vector3(0, d[1] / 2, d[2] / 2) },
      { text: `高 ${fmt(d[1])}`, local: new THREE.Vector3(d[0] / 2, 0, d[2] / 2) },
      { text: `深 ${fmt(d[2])}`, local: new THREE.Vector3(d[0] / 2, d[1] / 2, 0) },
    ];
    for (const c of corners) wanted.push({ text: c.text, cls: 'dim', pos: c.local.applyMatrix4(m) });
  }
  while (labelPool.length < wanted.length) {
    const el = document.createElement('div');
    el.className = 'olabel';
    overlay.appendChild(el);
    labelPool.push(el);
  }
  const r = canvas.getBoundingClientRect();
  labelPool.forEach((el, i) => {
    if (i >= wanted.length) { el.style.display = 'none'; return; }
    const w = wanted[i];
    const v = w.pos.clone().project(camera);
    if (v.z > 1 || v.z < -1) { el.style.display = 'none'; return; }
    el.style.display = '';
    el.className = `olabel ${w.cls}`;
    el.textContent = w.text;
    el.style.left = `${(v.x * 0.5 + 0.5) * r.width}px`;
    el.style.top = `${(-v.y * 0.5 + 0.5) * r.height}px`;
  });
  void half;
}

// ---------------------------------------------------------------- 初始化

function resize() {
  const r = canvas.parentElement.getBoundingClientRect();
  renderer.setSize(r.width, r.height, false);
  camera.aspect = r.width / r.height;
  camera.updateProjectionMatrix();
}
window.addEventListener('resize', resize);

async function init() {
  const res = await fetch('/api/scene');
  const data = await res.json();
  sections = data.sections || [];

  for (const raw of data.items) {
    items.set(raw.uuid, buildItem(raw, data.meshes[raw.uuid]));
  }

  // 场景包围盒: 每个元素的局部盒 8 角经 transform 变换(地板/墙的 dims 在自身平面内, 必须走矩阵)
  sceneBox = new THREE.Box3();
  const corner = new THREE.Vector3();
  for (const item of items.values()) {
    for (let i = 0; i < 8; i++) {
      corner.set(
        ((i & 1) - 0.5) * item.dims[0],
        (((i >> 1) & 1) - 0.5) * item.dims[1],
        (((i >> 2) & 1) - 0.5) * item.dims[2],
      ).applyMatrix4(matrixOf(item));
      sceneBox.expandByPoint(corner);
    }
  }

  const grid = new THREE.GridHelper(30, 30, 0x353a41, 0x24282d);
  grid.position.y = sceneBox.min.y - 0.005;
  scene.add(grid);

  buildList();
  resize();
  frameAll();
  updateEditedCount();
  document.getElementById('title').textContent = `RoomPlan 编辑器 — ${data.jsonPath.split('/').pop()}`;
}

renderer.setAnimationLoop(() => {
  controls.update();
  camera.updateMatrixWorld(); // 先刷新本帧相机矩阵, 标签投影才不会滞后一帧
  scaleHandles();
  syncLabels();
  renderer.render(scene, camera);
});

init().catch((err) => toast(`加载失败: ${err.message}`, 10000));

// 调试/自动化测试钩子
window.__dbg = {
  scene, camera, controls, raycaster, items, gizmo,
  selected: () => selected,
  select: (uuid) => select(items.get(uuid) || null),
  undoStack, redoStack,
  deleteItem, restoreItem, addItem, undo, redo,
};
