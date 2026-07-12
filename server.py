#!/usr/bin/env python3
"""RoomPlan 房间编辑器后端。

用法:
    python3 server.py [房间目录] [--port 8090]

房间目录中需要有 RoomPlan 导出的 .json 和 .usdz 文件（默认取目录里第一对）。
导出结果写为 <原名>.edited.json / <原名>.edited.usdz。

原理:
  - RoomPlan 的 USDZ 内部全部是 ASCII .usda 文件, 每个家具/墙/门/窗一个文件,
    其 customData.UUID 与 JSON 中的 identifier 一一对应, transform 数值一致。
  - 修改尺寸 = 按 新尺寸/旧尺寸 逐轴缩放该 usda 的顶点(局部坐标系原点缩放),
    并替换 xformOp:transform; 之后按 USDZ 规范(无压缩 + 数据 64 字节对齐,
    extra 字段 ID 0x1986 零填充)重新打包。与 Apple 自己的打包方式逐字节同构。
"""
import argparse
import io
import json
import math
import re
import struct
import sys
import threading
import zipfile
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
DEFAULT_ROOM_DIR = HERE.parent / "ExportRoomPlan"

ITEM_KINDS = ("objects", "doors", "windows", "openings", "walls", "floors")
EDITABLE_KINDS = ("objects", "doors", "windows", "openings", "walls")

POINTS_RE = re.compile(r"point3f\[\] points = \[[^\]]*\]")
NORMALS_RE = re.compile(r"normal3f\[\] normals = \[[^\]]*\]")
TRANSFORM_RE = re.compile(
    r"matrix4d xformOp:transform = \( \([^)]*\), \([^)]*\), \([^)]*\), \([^)]*\) \)"
)
UUID_RE = re.compile(r'string UUID = "([0-9A-Fa-f-]+)"')

# 新增家具允许的类别(RoomPlan CapturedRoom.Object.Category)
OBJECT_CATEGORIES = {
    "storage", "refrigerator", "stove", "bed", "sink", "washerDryer", "toilet",
    "bathtub", "oven", "dishwasher", "table", "sofa", "chair", "fireplace",
    "television", "stairs",
}

# Room.usda 里的引用组块: def Xform "X_grp" ( kind="group" prepend references = ... ) { }
GROUP_RE = re.compile(
    r'(?P<indent>[ \t]*)def Xform "(?P<name>[A-Za-z0-9_]+_grp)" \(\s*'
    r'kind = "group"\s*'
    r'prepend references = (?P<refs>\[[^\]]*\]|@[^@\n]*@)\s*'
    r"\)\s*\{\s*\}"
)


# ---------------------------------------------------------------- usda 解析

def parse_usda_mesh(text):
    """从 usda 文本提取 (points, indices, transform16)。transform16 为列主序。"""
    m = re.search(r"point3f\[\] points = \[([^\]]*)\]", text)
    pts = []
    if m:
        for tup in re.findall(r"\(([^)]+)\)", m.group(1)):
            x, y, z = (float(v) for v in tup.split(","))
            pts.extend((x, y, z))
    m = re.search(r"int\[\] faceVertexIndices = \[([^\]]*)\]", text)
    indices = [int(v) for v in m.group(1).split(",")] if m else []
    m = TRANSFORM_RE.search(text)
    transform = None
    if m:
        nums = [float(v) for v in re.findall(r"[-+0-9.eE]+", m.group(0).split("=", 1)[1])]
        if len(nums) == 16:
            # usda 打印为 4 行, 与 JSON 列主序的 16 个数内存顺序一致
            transform = nums
    return pts, indices, transform


def fmt_float(v):
    """usda 里的浮点格式(Python repr 即普通十进制/科学计数, 与 Apple 输出兼容)。"""
    return repr(float(v))


def patch_usda(text, scale, transform16):
    """缩放 points 并替换 transform。scale=(sx,sy,sz), transform16 列主序。"""
    m = re.search(r"point3f\[\] points = \[([^\]]*)\]", text)
    if not m:
        raise ValueError("usda 中没有 points")
    tuples = []
    for tup in re.findall(r"\(([^)]+)\)", m.group(1)):
        x, y, z = (float(v) for v in tup.split(","))
        tuples.append(
            "(%s, %s, %s)" % (fmt_float(x * scale[0]), fmt_float(y * scale[1]), fmt_float(z * scale[2]))
        )
    text = POINTS_RE.sub("point3f[] points = [" + ", ".join(tuples) + "]", text, count=1)

    # 非等比缩放时法线需要按逆转置(逐轴除以缩放)变换后归一化
    sx, sy, sz = scale
    if not (abs(sx - sy) < 1e-12 and abs(sy - sz) < 1e-12):
        m = re.search(r"normal3f\[\] normals = \[([^\]]*)\]", text)
        if m:
            tuples = []
            for tup in re.findall(r"\(([^)]+)\)", m.group(1)):
                nx, ny, nz = (float(v) for v in tup.split(","))
                nx, ny, nz = nx / sx, ny / sy, nz / sz
                length = math.sqrt(nx * nx + ny * ny + nz * nz) or 1.0
                tuples.append(
                    "(%s, %s, %s)" % (fmt_float(nx / length), fmt_float(ny / length), fmt_float(nz / length))
                )
            text = NORMALS_RE.sub("normal3f[] normals = [" + ", ".join(tuples) + "]", text, count=1)

    t = transform16
    rows = ", ".join(
        "(%s, %s, %s, %s)" % tuple(fmt_float(t[r * 4 + c]) for c in range(4)) for r in range(4)
    )
    new_tr = "matrix4d xformOp:transform = ( %s )" % rows
    text, n = TRANSFORM_RE.subn(new_tr, text, count=1)
    if n != 1:
        raise ValueError("usda 中没有 xformOp:transform")
    return text


# ---------------------------------------------------------------- 新增元素

# 与 Apple 导出的盒子 mesh 相同的拓扑: 24 顶点(每面 4 个) 12 三角形
BOX_FACES = [
    # (法线, 4 个角的符号 (sx, sy, sz)), 顶点序与 Apple 模板一致
    ((0, 0, -1), [(-1, -1, -1), (-1, 1, -1), (1, 1, -1), (1, -1, -1)]),
    ((0, 0, 1), [(-1, -1, 1), (1, -1, 1), (1, 1, 1), (-1, 1, 1)]),
    ((0, -1, 0), [(-1, -1, 1), (-1, -1, -1), (1, -1, -1), (1, -1, 1)]),
    ((0, 1, 0), [(1, 1, 1), (1, 1, -1), (-1, 1, -1), (-1, 1, 1)]),
    ((-1, 0, 0), [(-1, 1, 1), (-1, 1, -1), (-1, -1, -1), (-1, -1, 1)]),
    ((1, 0, 0), [(1, -1, 1), (1, -1, -1), (1, 1, -1), (1, 1, 1)]),
]


def make_box_usda(name, category_label, uuid, dims, transform16):
    """按 Apple RoomPlan 的资产模板生成一个盒子 usda。"""
    hx, hy, hz = dims[0] / 2, dims[1] / 2, dims[2] / 2
    points, normals, indices = [], [], []
    for n, corners in BOX_FACES:
        base = len(points)
        for sx, sy, sz in corners:
            points.append((sx * hx, sy * hy, sz * hz))
            normals.append(n)
        indices += [base, base + 1, base + 2, base, base + 2, base + 3]
    pts = ", ".join("(%s, %s, %s)" % tuple(fmt_float(v) for v in p) for p in points)
    nrm = ", ".join("(%d, %d, %d)" % n for n in normals)
    idx = ", ".join(str(i) for i in indices)
    counts = ", ".join(["3"] * 12)
    t = transform16
    rows = ", ".join(
        "(%s, %s, %s, %s)" % tuple(fmt_float(t[r * 4 + c]) for c in range(4)) for r in range(4)
    )
    return f'''#usda 1.0
(
    defaultPrim = "{name}"
    metersPerUnit = 1
    upAxis = "Y"
)

def Xform "{name}" (
    assetInfo = {{
        asset identifier = @./{name}.usda@
        string name = "{name}"
    }}
    customData = {{
        string Category = "{category_label}"
        string UUID = "{uuid}"
    }}
    kind = "component"
)
{{
    def Mesh "{name}"
    {{
        int[] faceVertexCounts = [{counts}]
        int[] faceVertexIndices = [{idx}]
        rel material:binding = </{name}/{name}_color>
        normal3f[] normals = [{nrm}]
        point3f[] points = [{pts}]
        uniform token subdivisionScheme = "none"
        matrix4d xformOp:transform = ( {rows} )
        uniform token[] xformOpOrder = ["xformOp:transform"]
    }}

    def Material "{name}_color"
    {{
        token outputs:surface.connect = </{name}/{name}_color/surfaceShader.outputs:surface>

        def Shader "surfaceShader"
        {{
            uniform token info:id = "UsdPreviewSurface"
            color3f inputs:diffuseColor = (1, 1, 1)
            color3f inputs:emissiveColor = (0, 0, 0)
            normal3f inputs:normal = (1, 1, 1)
            float inputs:occlusion = 1
            float inputs:opacity = 1
            token outputs:surface
        }}
    }}
}}
'''


def _emit_group(indent, name, refs):
    if len(refs) == 1:
        ref_str = "@%s@" % refs[0]
    else:
        inner = ",\n".join("%s        @%s@" % (indent, r) for r in refs)
        ref_str = "[\n" + inner + "\n" + indent + "    ]"
    return (
        f'{indent}def Xform "{name}" (\n'
        f"{indent}    kind = \"group\"\n"
        f"{indent}    prepend references = {ref_str}\n"
        f"{indent})\n"
        f"{indent}{{\n"
        f"{indent}}}"
    )


def patch_root_usda(text, remove_paths=(), add_refs=None):
    """增删 Room.usda 中的资产引用。

    remove_paths: 要移除的引用路径集合(./assets/...)。引用清空的组块整体删除。
    add_refs: {组名: [新引用路径]}; 组不存在时在 Object_grp 里新建。
    """
    remove = set(remove_paths)
    add_refs = dict(add_refs or {})

    def rebuild(m):
        refs = re.findall(r"@([^@]+)@", m.group("refs"))
        refs = [r for r in refs if r not in remove]
        refs += add_refs.pop(m.group("name"), [])
        if not refs:
            return ""
        return _emit_group(m.group("indent"), m.group("name"), refs)

    text = GROUP_RE.sub(rebuild, text)

    # 剩下的是不存在的组 → 在 Object_grp 开头新建
    if add_refs:
        anchor = re.search(
            r'def Xform "Object_grp" \(\s*kind = "group"\s*\)\s*\{', text
        )
        if not anchor:
            raise ValueError("Room.usda 中找不到 Object_grp")
        blocks = "".join(
            "\n" + _emit_group(" " * 12, name, refs) + "\n"
            for name, refs in add_refs.items()
        )
        pos = anchor.end()
        text = text[:pos] + blocks + text[pos:]

    # 清理删除组块留下的连续空行
    text = re.sub(r"\n[ \t]*\n([ \t]*\n)+", "\n\n", text)
    return text


# ---------------------------------------------------------------- usdz 打包

def dos_datetime(date_time):
    y, mo, d, h, mi, s = date_time
    dosdate = ((y - 1980) << 9) | (mo << 5) | d
    dostime = (h << 11) | (mi << 5) | (s // 2)
    return dosdate, dostime


def pack_usdz(entries):
    """entries: [(name, bytes, date_time)]。无压缩、数据偏移 64 字节对齐。"""
    out = io.BytesIO()
    central = []
    for name, data, date_time in entries:
        nameb = name.encode("utf-8")
        offset = out.tell()
        base = offset + 30 + len(nameb) + 4  # 4 = extra 字段头
        pad = (-base) % 64
        extra = struct.pack("<HH", 0x1986, pad) + b"\x00" * pad
        crc = zlib.crc32(data) & 0xFFFFFFFF
        dosdate, dostime = dos_datetime(date_time)
        out.write(
            struct.pack(
                "<IHHHHHIIIHH", 0x04034B50, 20, 0, 0, dostime, dosdate,
                crc, len(data), len(data), len(nameb), len(extra),
            )
        )
        out.write(nameb)
        out.write(extra)
        out.write(data)
        central.append((nameb, crc, len(data), offset, dostime, dosdate))

    cd_start = out.tell()
    for nameb, crc, size, offset, dostime, dosdate in central:
        out.write(
            struct.pack(
                "<IHHHHHHIIIHHHHHII", 0x02014B50, 20, 20, 0, 0, dostime, dosdate,
                crc, size, size, len(nameb), 0, 0, 0, 0, 0, offset,
            )
        )
        out.write(nameb)
    cd_size = out.tell() - cd_start
    out.write(
        struct.pack("<IHHHHIIH", 0x06054B50, 0, 0, len(central), len(central), cd_size, cd_start, 0)
    )
    return out.getvalue()


def _parse_numbers(uuid, dims, tr):
    """校验并转换 dimensions(3 个有限数) + transform(16 个有限数); 失败一律 ValueError。"""
    if not (isinstance(dims, list) and len(dims) == 3):
        raise ValueError(f"{uuid}: dimensions 必须是 3 个数")
    if not (isinstance(tr, list) and len(tr) == 16):
        raise ValueError(f"{uuid}: transform 必须是 16 个数")
    try:
        dims = [float(v) for v in dims]
        tr = [float(v) for v in tr]
    except (TypeError, ValueError):
        raise ValueError(f"{uuid}: dimensions/transform 必须全是数字") from None
    if not all(math.isfinite(v) for v in dims + tr):
        raise ValueError(f"{uuid}: 含 NaN/Infinity")
    return dims, tr


# ---------------------------------------------------------------- 房间数据

class Room:
    def __init__(self, room_dir):
        self.io_lock = threading.Lock()  # 导出写盘 / 下载读盘互斥
        self.dir = Path(room_dir).resolve()
        jsons = sorted(p for p in self.dir.glob("*.json") if ".edited" not in p.name)
        usdzs = sorted(p for p in self.dir.glob("*.usdz") if ".edited" not in p.name)
        if not jsons or not usdzs:
            sys.exit(f"错误: {self.dir} 里找不到 RoomPlan 的 .json / .usdz 文件")
        self.json_path, self.usdz_path = jsons[0], usdzs[0]
        self.data = json.loads(self.json_path.read_text())

        # 读 usdz 所有条目(保持顺序), 建 UUID → 条目名 索引
        self.entries = []  # [(name, bytes, date_time)]
        self.uuid_to_entry = {}
        with zipfile.ZipFile(self.usdz_path) as zf:
            for info in zf.infolist():
                data = zf.read(info.filename)
                self.entries.append((info.filename, data, info.date_time))
                if info.filename.endswith(".usda"):
                    m = UUID_RE.search(data.decode("utf-8", "replace"))
                    if m:
                        self.uuid_to_entry[m.group(1).upper()] = info.filename

        self.items_by_uuid = {}
        for kind in ITEM_KINDS:
            for it in self.data.get(kind, []):
                self.items_by_uuid[it["identifier"].upper()] = (kind, it)

    # ---- 场景数据(给前端) ----
    def scene(self):
        items = []
        for kind in ITEM_KINDS:
            for it in self.data.get(kind, []):
                items.append(
                    {
                        "uuid": it["identifier"].upper(),
                        "kind": kind,
                        "category": next(iter(it.get("category", {"unknown": {}}))),
                        "attributes": it.get("attributes") or {},
                        "confidence": next(iter(it.get("confidence", {"": {}}))),
                        "parent": (it.get("parentIdentifier") or "").upper() or None,
                        "dimensions": it["dimensions"],
                        "transform": it["transform"],
                    }
                )
        meshes = {}
        for name, data, _ in self.entries:
            if not name.endswith(".usda") or name == "Room.usda":
                continue
            text = data.decode("utf-8", "replace")
            m = UUID_RE.search(text)
            if not m:
                continue
            pts, indices, transform = parse_usda_mesh(text)
            if pts and transform:
                meshes[m.group(1).upper()] = {
                    "points": pts,
                    "indices": indices,
                    "transform": transform,
                }
        return {
            "jsonPath": str(self.json_path),
            "usdzPath": str(self.usdz_path),
            "sections": self.data.get("sections", []),
            "items": items,
            "meshes": meshes,
        }

    # ---- 导出 ----
    @staticmethod
    def _validate_edits(edits, items_by_uuid):
        if not isinstance(edits, dict):
            raise ValueError("edits 必须是对象")
        clean = {}
        for uuid, e in edits.items():
            if not isinstance(e, dict):
                raise ValueError(f"{uuid}: 编辑内容必须是对象")
            u = str(uuid).upper()
            if u not in items_by_uuid:
                raise ValueError(f"未知元素: {uuid}")
            dims, tr = _parse_numbers(u, e.get("dimensions"), e.get("transform"))
            if any(v < 0 for v in dims):
                raise ValueError(f"{uuid}: 尺寸不能为负")
            clean[u] = {"dimensions": dims, "transform": tr}
        return clean

    def _validate_deletions(self, deletions):
        if not isinstance(deletions, list):
            raise ValueError("deletions 必须是数组")
        dele = set()
        for u in deletions:
            u = str(u).upper()
            if u not in self.items_by_uuid:
                raise ValueError(f"未知元素: {u}")
            if self.items_by_uuid[u][0] == "floors":
                raise ValueError("地板不可删除")
            dele.add(u)
        # 级联: 被删元素的子元素(门/窗/洞口挂在墙上)一并删除
        changed = True
        while changed:
            changed = False
            for u, (kind, it) in self.items_by_uuid.items():
                parent = (it.get("parentIdentifier") or "").upper()
                if parent and parent in dele and u not in dele:
                    dele.add(u)
                    changed = True
        return dele

    def _validate_additions(self, additions):
        if not isinstance(additions, list):
            raise ValueError("additions 必须是数组")
        clean = []
        seen = set()
        for a in additions:
            if not isinstance(a, dict):
                raise ValueError("additions 元素必须是对象")
            u = str(a.get("uuid", "")).upper()
            if not re.fullmatch(
                r"[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}", u
            ):
                raise ValueError(f"新增元素 UUID 格式不对: {u}")
            if u in self.items_by_uuid or u in seen:
                raise ValueError(f"新增元素 UUID 与已有元素冲突: {u}")
            seen.add(u)
            cat = a.get("category")
            if not isinstance(cat, str) or cat not in OBJECT_CATEGORIES:
                raise ValueError(f"不支持的家具类别: {cat!r}")
            dims, tr = _parse_numbers(u, a.get("dimensions"), a.get("transform"))
            if any(v <= 0 for v in dims):
                raise ValueError(f"{u}: 新增家具尺寸必须为正")
            clean.append({"uuid": u, "category": cat, "dimensions": dims, "transform": tr})
        return clean

    def export(self, edits, deletions=(), additions=()):
        """应用 edits/deletions/additions, 写出 .edited.json / .edited.usdz。"""
        edits = self._validate_edits(edits, self.items_by_uuid)
        deleted = self._validate_deletions(list(deletions))
        additions = self._validate_additions(list(additions))
        edits = {u: e for u, e in edits.items() if u not in deleted}

        # --- JSON (仅在内存中构建) ---
        data = json.loads(self.json_path.read_text())  # 重新读原始
        for kind in ITEM_KINDS:
            kept = []
            for it in data.get(kind, []):
                u = it["identifier"].upper()
                if u in deleted:
                    continue
                e = edits.get(u)
                if e:
                    old = it["dimensions"]
                    new = e["dimensions"]
                    scale = [
                        (new[i] / old[i]) if abs(old[i]) > 1e-6 else 1.0 for i in range(3)
                    ]
                    it["dimensions"] = list(new)
                    it["transform"] = list(e["transform"])
                    if it.get("polygonCorners"):
                        it["polygonCorners"] = [
                            [c[0] * scale[0], c[1] * scale[1], c[2]] for c in it["polygonCorners"]
                        ]
                kept.append(it)
            if kind in data:
                data[kind] = kept
        for a in additions:
            data.setdefault("objects", []).append(
                {
                    "attributes": {},
                    "dimensions": list(a["dimensions"]),
                    "story": 0,
                    "parentIdentifier": None,
                    "category": {a["category"]: {}},
                    "confidence": {"high": {}},
                    "identifier": a["uuid"],
                    "transform": list(a["transform"]),
                }
            )
        json_out = self.json_path.with_name(self.json_path.stem + ".edited.json")
        json_text = json.dumps(data, indent=2, ensure_ascii=False)

        # --- USDZ (仅在内存中构建) ---
        skipped = []
        removed_paths = set()
        new_entries = []
        for name, blob, date_time in self.entries:
            uuid = None
            if name.endswith(".usda") and name != "Room.usda":
                m = UUID_RE.search(blob.decode("utf-8", "replace"))
                if m:
                    uuid = m.group(1).upper()
            if uuid and uuid in deleted:
                removed_paths.add("./" + name)
                continue
            e = edits.get(uuid) if uuid else None
            if e:
                kind, it = self.items_by_uuid[uuid]
                old = it["dimensions"]
                new = e["dimensions"]
                scale = tuple(
                    (new[i] / old[i]) if abs(old[i]) > 1e-6 else 1.0 for i in range(3)
                )
                text = patch_usda(blob.decode("utf-8"), scale, e["transform"])
                blob = text.encode("utf-8")
            new_entries.append((name, blob, date_time))

        # 新增: 生成 usda 文件 + 注册引用
        add_refs = {}
        taken = {n for n, _, _ in self.entries}
        root_dt = self.entries[0][2]
        for a in additions:
            cat_dir = a["category"].capitalize()  # washerDryer → Washerdryer (与 Apple 一致)
            n = 0
            while f"assets/Mesh/{cat_dir}/{cat_dir}{n}.usda" in taken:
                n += 1
            entry_name = f"assets/Mesh/{cat_dir}/{cat_dir}{n}.usda"
            taken.add(entry_name)
            text = make_box_usda(
                f"{cat_dir}{n}", cat_dir, a["uuid"], a["dimensions"], a["transform"]
            )
            new_entries.append((entry_name, text.encode("utf-8"), root_dt))
            add_refs.setdefault(f"{cat_dir}_grp", []).append("./" + entry_name)

        if removed_paths or add_refs:
            for i, (name, blob, date_time) in enumerate(new_entries):
                if name == "Room.usda":
                    patched = patch_root_usda(blob.decode("utf-8"), removed_paths, add_refs)
                    new_entries[i] = (name, patched.encode("utf-8"), date_time)
                    break

        for uuid in edits:
            if uuid not in self.uuid_to_entry:
                skipped.append(uuid)  # 如 openings: JSON 里有但 USDZ 里没有对应 mesh

        usdz_bytes = pack_usdz(new_entries)

        # 两个输出全部构建成功后才落盘, 避免半成品/不一致文件
        usdz_out = self.usdz_path.with_name(self.usdz_path.stem + ".edited.usdz")
        with self.io_lock:
            json_out.write_text(json_text)
            usdz_out.write_bytes(usdz_bytes)

        return {
            "json": str(json_out),
            "usdz": str(usdz_out),
            "edited": len(edits),
            "deleted": len(deleted),
            "added": len(additions),
            "usdzSkipped": skipped,
        }


# ---------------------------------------------------------------- HTTP

MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".usdz": "model/vnd.usdz+zip",
}


class Handler(BaseHTTPRequestHandler):
    room = None  # 由 main 注入

    def _send(self, code, body, ctype="application/json; charset=utf-8", headers=None):
        if isinstance(body, (dict, list)):
            body = json.dumps(body).encode("utf-8")
        elif isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache")
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path == "/api/scene":
            return self._send(200, self.room.scene())
        if path in ("/api/file/json", "/api/file/usdz"):
            ext = path.rsplit("/", 1)[1]
            src = self.room.json_path if ext == "json" else self.room.usdz_path
            p = src.with_name(src.stem + ".edited." + ext)
            with self.room.io_lock:
                blob = p.read_bytes() if p.exists() else None
            if blob is None:
                return self._send(404, {"error": "还没有导出过, 请先点击导出"})
            return self._send(
                200, blob, MIME["." + ext],
                {"Content-Disposition": f'attachment; filename="{p.name}"'},
            )
        # 静态文件
        if path == "/":
            path = "/index.html"
        f = (HERE / path.lstrip("/")).resolve()
        if not f.is_relative_to(HERE) or not f.is_file():
            return self._send(404, {"error": "not found"})
        return self._send(200, f.read_bytes(), MIME.get(f.suffix, "application/octet-stream"))

    def _same_origin(self):
        """挡掉恶意网页的跨站 POST(浏览器会带上真实 Origin)。"""
        origin = self.headers.get("Origin")
        if origin is None:
            return True  # curl 等本地工具
        host = self.headers.get("Host", "")
        return origin in (f"http://{host}", f"https://{host}")

    def do_POST(self):
        if self.path.split("?", 1)[0] != "/api/export":
            return self._send(404, {"error": "not found"})
        if not self._same_origin():
            return self._send(403, {"error": "跨站请求被拒绝"})
        try:
            n = int(self.headers.get("Content-Length", 0))
            payload = json.loads(self.rfile.read(n))
            if not isinstance(payload, dict):
                raise ValueError("请求体必须是 JSON 对象")
            result = self.room.export(
                payload.get("edits", {}),
                payload.get("deletions", []),
                payload.get("additions", []),
            )
            return self._send(200, result)
        except ValueError as exc:
            return self._send(400, {"error": str(exc)})
        except Exception as exc:  # noqa: BLE001 — 把错误报给前端
            import traceback

            traceback.print_exc()
            return self._send(500, {"error": str(exc)})

    def log_message(self, fmt, *args):
        msg = fmt % args
        if "/api/" in msg:
            sys.stderr.write("%s %s\n" % (self.address_string(), msg))


def main():
    ap = argparse.ArgumentParser(description="RoomPlan 房间编辑器")
    ap.add_argument("room_dir", nargs="?", default=None,
                    help="RoomPlan 导出目录(含 .json + .usdz); 缺省时尝试当前目录和 ../ExportRoomPlan")
    ap.add_argument("--port", type=int, default=8090)
    args = ap.parse_args()

    room_dir = args.room_dir
    if room_dir is None:
        for cand in (Path.cwd(), DEFAULT_ROOM_DIR):
            if any(".edited" not in p.name for p in Path(cand).glob("*.usdz")):
                room_dir = cand
                break
        else:
            ap.error("没有指定房间目录, 且当前目录/../ExportRoomPlan 里没有 .usdz 文件")

    Handler.room = Room(room_dir)
    print(f"房间: {Handler.room.json_path}")
    print(f"      {Handler.room.usdz_path}")
    print(f"编辑器: http://localhost:{args.port}  (Ctrl+C 退出)")
    ThreadingHTTPServer(("127.0.0.1", args.port), Handler).serve_forever()


if __name__ == "__main__":
    main()
