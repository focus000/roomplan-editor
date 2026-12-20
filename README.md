# RoomPlan 编辑器

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](https://github.com/the-shop/mitnc/blob/main/LICENSE)

可视化编辑 iOS [RoomPlan](https://developer.apple.com/augmented-reality/roomplan/) 导出的房间数据（JSON + USDZ）：
拖拽修正家具尺寸/位置/朝向，删除误识别的元素，添加漏扫的家具，然后把修改同步导出回 JSON 和 USDZ。

*A local web editor for iOS RoomPlan exports — visually fix furniture dimensions, delete or add
objects, and re-export both the JSON and the USDZ with your edits applied.*

![screenshot](docs/screenshot.png)

## 特点

- **零依赖**：后端只用 Python 3 标准库，three.js 已本地化，完全离线可用
- **精确同步导出**：不依赖 Apple USD 工具链，直接按 USDZ 规范（无压缩、64 字节对齐）重新打包；
  未修改的元素与原文件逐字节一致，改过的元素 JSON 与 USDZ 严格同步
- 触摸板友好的三维编辑：面手柄改尺寸、平面拖拽移动、圆环旋转、数值面板精确输入
- 完整撤销/重做，随时恢复单项或全部

## 使用

需要一对 RoomPlan 导出文件（同目录下的 `.json` + `.usdz`）：

```swift
// 在你的 RoomPlan App 里导出:
let room: CapturedRoom = ...
try JSONEncoder().encode(room).write(to: dir.appending(path: "Room.json"))
try room.export(to: dir.appending(path: "Room.usdz"))
```

启动编辑器：

```bash
python3 server.py /path/to/export/dir      # 目录里放 Room.json + Room.usdz
# 打开 http://localhost:8090
```

## 操作（MacBook 触摸板）

| 操作 | 手势 |
|---|---|
| 旋转视角 | 单指拖拽空白处 |
| 缩放 | 双指上下滑动（指向光标缩放） |
| 平移视角 | 双指按压拖拽（右键拖拽） |
| 选中元素 | 单击；Esc 取消；双击 = 聚焦到该元素 |
| **改尺寸** | 拖拽彩色面手柄（红X/绿Y/蓝Z）；默认对面固定，按住 **⌥ Option = 中心对称** |
| 移动 | 拖拽选中的物体本体（水平面内）；按住 **⇧ Shift = 垂直移动** |
| 旋转物体 | 拖拽黄色圆环；按住 ⇧ Shift = 15° 吸附 |
| 精确输入 | 右侧面板直接键入尺寸/位置/角度（米 / 度） |
| **删除元素** | 选中后按 ⌫，或点检查器里的「删除」；列表中可随时「恢复」；删墙会级联删除其上的门窗 |
| **添加家具** | 顶栏「＋ 添加家具…」选类别，新家具出现在视野中心、底部贴地，再用手柄调整 |
| 撤销 / 重做 | ⌘Z / ⇧⌘Z（含删除、添加） |
| 顶视图 / 全景 | T / F |

改"高度"时底部保持贴地；修改过的元素会显示橙色标记。

## 导出

点右上角「导出 JSON + USDZ」，在数据目录生成：

- `Room.edited.json` — 更新 `dimensions`/`transform`（及墙/门窗的 `polygonCorners`），
  删除的元素从数组移除，新增家具按 RoomPlan 结构追加到 `objects`
- `Room.edited.usdz` — 修改的 usda 网格按新旧尺寸比例缩放、transform 同步替换；
  删除的元素连同其 zip 条目和 `Room.usda` 里的引用一起移除；新增家具生成与
  Apple 模板一致的盒子 usda 并注册引用；可直接在 macOS 快速查看 / ARKit 中打开

## 原理

RoomPlan 的 USDZ 内部全部是 ASCII `.usda` 文件——每个墙/门/窗/家具一个文件，其
`customData.UUID` 与 JSON 里的 `identifier` 一一对应，`transform` 数值完全一致
（两者都是列主序 16 元素，与 `THREE.Matrix4` 布局相同）。因此：

- **改尺寸** = 按 `新尺寸/旧尺寸` 逐轴缩放该 usda 的顶点（非等比缩放时同步修正法线），
  并替换 `xformOp:transform`
- **删除** = 同时从 JSON 数组、USDZ zip 条目、根 `Room.usda` 的引用列表三处移除
- **新增** = 生成与 Apple 模板逐字段一致的盒子 usda，并在 `Object_grp` 注册引用
- **打包** = zip 无压缩存储、数据偏移 64 字节对齐（extra 字段 ID `0x1986` 零填充，
  与 Apple `usdzip` 的输出方式一致）

## 已知边界

- JSON 里的 `coreModel` 是 Apple 私有二进制快照，无法同步修改（保持原样）；
  读取标准字段（dimensions/transform 等）的下游程序不受影响。
- 「洞口 opening」在 USDZ 里本来就没有网格，修改只写入 JSON。
- 缩放带门窗洞的墙时，洞随墙按比例缩放，门窗板本身不会跟着变形。

## 致谢

- [three.js](https://threejs.org/)（MIT）已本地化于 `vendor/`

## License

MITNC-1.0 (`LICENSE`)
