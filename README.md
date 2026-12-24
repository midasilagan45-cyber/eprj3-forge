# eprj3-forge

> **#嘉立创EDA AI生态热身赛** · 工具生态赛道（CLI / SDK / MCP / CI 门禁 / 物理场核验引擎）

**`eprj3-forge`** 是面向嘉立创 EDA 专业版 **`.eprj3` 文件夹工程格式** 与 **EasyEDA Pro CLI** 打造的**零运行时外部依赖**硬件工程语义图底座、2D 空间索引切片器、事务级 AI/MCP 工具链与板级 DFM / 等效性 / 电热 / 阻抗核验引擎。

---

## 一、解决什么工程痛点？

当 AI Agent（Claude Code、Codex、Cursor、OpenCode、QwenCode、嘉立创专用 Agent）或自动化 CI 流水线直接操作 `.eprj3` 工程时，普遍面临四大硬核瓶颈：

1. **CRDT 追加日志复杂且上下文爆炸**：`.esch2` / `.epcb2` 采用 `outer||inner|` 最终一致性日志（含多文档嵌入、逻辑时钟 `ticket` 覆盖与 `|||` 删除墓碑），中等板卡原始文本即可超过 100K Token，直接喂给大模型既昂贵又极易幻觉。
2. **缺乏事务护栏，误改即损毁工程**：脚本或 Agent 直接写文件缺少 Schema 校验、单调 `ticket` 维护、Dry-Run 预览、原子快照与出错回滚机制。
3. **缺少离线可复现的嘉立创工艺与物理场门禁**：每次改版后需人工核查嘉立创 2/4/6 层制板能力（线宽、线距、过孔焊环、板边安全距、死铜孤岛）、原理图↔PCB 器件等效性、立创商城 SMT 料号、电源走线载流温升及高速微带线特性阻抗 $Z_0$。
4. **缺少统一的 MCP + CLI + CI 标准化接口**：既需要可供各类 AI 宿主即插即用的 MCP Server，也需要可在无 GUI 的 Linux CI 环境中秒级执行的严格门禁与可视化报告。

---

## 二、系统架构

```text
┌────────────────────────────────────────────────────────────────────────────┐
│                           eprj3-forge 工具生态底座                          │
├──────────────────┬────────────────────────┬────────────────────────────────┤
│  MCP Server (8)  │   CLI & CI Gate (10)   │  TypeScript SDK / EasyEDA CLI  │
│ JSON-RPC 2.0     │ inspect/audit/slice/   │  @eprj3-forge/core +           │
│ stdio 零依赖      │ patch/tx/compact/bench │  lceda-pro / easyeda-pro 桥接   │
└────────┬─────────┴───────────┬────────────┴────────────────┬───────────────┘
         ▼                     ▼                             ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ 1. CRDT 日志解析与压缩器 (src/parser)                                        │
│    • 完整解析 .eprj3/.esch2/.epcb2/.ecfg/.evar/.epan2 多文档日志            │
│    • 严格按 ticket 大小 + client 字典序裁决冲突，精确处理 ||| / ||"" 墓碑    │
├────────────────────────────────────────────────────────────────────────────┤
│ 2. 语义硬件图 & 2D 空间网格索引 & AI 切片器 (src/graph)                       │
│    • 合并器件/属性/器件库/焊盘网表/走线/过孔/铺铜/板框/层叠物理参数            │
│    • 2D 空间网格索引缩小邻近查询候选集；支持按网络/区域/器件/电源树切片      │
│    • 基准板卡上切片后的预估 Token 比原始日志少 93.5% – 99.1%                 │
├────────────────────────────────────────────────────────────────────────────┤
│ 3. 多维度核验与物理场引擎 (src/audit)                                        │
│    • 嘉立创 2层1oz / 2层2oz / 4层7628 / 6层3313 公开制板能力 (DFM-001~006)       │
│    • 原理图↔PCB 器件/位号/飞线/未连线放置等效性 (EQV-001~004) & BOM-001   │
│    • 保守载流曲线温升/直流压降 (PHY-001) & Hammerstad–Jensen Z0 (PHY-002)    │
│    • 去耦电容邻近度 (SI-001) & SARIF 2.1.0 / 交互式 SVG-HTML 可视化报告      │
├────────────────────────────────────────────────────────────────────────────┤
│ 4. 事务级硬件 Patch DSL 与回滚护栏 (src/dsl, src/tx)                         │
│    • 声明式 ECO 操作 (加宽/间距修复/过孔/死铜/移器件/绑料号/补放缺失器件)    │
│    • 默认 Dry-Run 在临时副本上预演并给出预计得分 -> 快照 -> 写入后复验/回滚   │
└────────────────────────────────────────────────────────────────────────────┘
```

---

## 三、目标验收表（立项目标与完成情况）

| 序号 | 立项目标 | 验收指标 | 当前状态 | 复现验证命令 |
| --- | --- | --- | --- | --- |
| 1 | 官方 `.eprj3` CRDT 日志全解析与压缩 | 完整解析官方 `easyeda-eprj3-format` 示例及多文档日志，精确裁决 `ticket` 与墓碑，异常行不崩溃 | ✅ 已完成（官方示例 11 文件 / 33 文档 / 2,248 行，0 解析错误；案例 4 损坏行上报 `CRDT-001`；官方示例未随本仓库分发，见第六节的获取方式） | `npm test` / `node dist/cli/main.js compact fixtures/case4-corrupt-crdt-guard` |
| 2 | 语义硬件图 + 2D 空间索引 + AI 上下文切片 | 支持按网络、2D 坐标区域、器件邻域、电源树切片；千线级板卡 Token 压缩 > 90%，空间检索较暴力 $O(N^2)$ 加速 > 5× | ⚠️ 部分达成：切片预估 Token 减少 93.5%–99.1%；3,000 走线时加速约 12.6×，但 1,000 走线约 4.5×，200 走线时索引反而更慢（约 0.5×） | `node dist/cli/main.js bench` |
| 3 | 嘉立创工艺 DFM + 图板等效性 + 电热/阻抗物理场核验 | 覆盖 14 条核心规则（DFM/EQV/BOM/载流温升/微带线 $Z_0$/去耦/CRDT），支持 Text/JSON/SARIF/交互式 SVG-HTML 输出 | ✅ 已完成（阈值与公式依据见 `docs/physics-and-dfm-sources.md`；间距检查覆盖 track-track / track-via / track-pad / via-via / track-pour） | `node dist/cli/main.js audit fixtures/case2-dfm-thermal-defects --format html --out demo/reports/case2-defects-report.html` |
| 4 | 事务级 Patch DSL 与原子回滚护栏 | 支持 Dry-Run 预览、锁定器件保护、SHA-256 快照备份、提交后自动复验、回归自动回滚与手动回滚 | ✅ 已完成（Dry-Run 在临时副本上预演并给出预计得分；案例 2 修复后 0 错误；回滚后 SHA-256 与原文件一致） | `node dist/cli/main.js patch fixtures/case2-dfm-thermal-defects --plan fixtures/case2-fix-plan.json` |
| 5 | 标准 MCP Server 与 EasyEDA Pro CLI 桥接 | 提供 8 个 MCP 2024-11-05 JSON-RPC 工具；自动探测 `lceda-pro`/`easyeda-pro`，无桌面端时优雅降级全离线运行 | ✅ 已完成（MCP 工具经单元测试调用验证；桌面端桥接仅验证了“未安装时离线降级”路径，尚未在安装了嘉立创 EDA 桌面端的机器上实测） | `node dist/cli/main.js bridge status` & `npm test` |
| 6 | 自动化测试套件与 CI 门禁 | ≥ 3 个可运行完整工程案例，单元测试 100% 通过，提供 GitHub Actions CI 工作流 | ✅ 已完成（4 组内置工程；干净克隆运行 30 项通过、3 项官方示例测试跳过，按第六节放入官方示例后 33/33 全通；CI 以示例文件 `docs/ci-workflow-example.yml` 提供，复制到 `.github/workflows/` 后生效） | `npm run typecheck && npm run build && npm test` |

---

## 四、快速安装与运行

### 环境要求
- Node.js >= 20.0.0（**零运行时外部依赖**，离线可运行，无需任何付费 API Key）

### 安装与构建
```bash
git clone https://github.com/midasilagan45-cyber/eprj3-forge.git
cd eprj3-forge
npm install
npm run build
npm test
```

---

## 五、可运行测试案例与预期结果（4 组完整工程）

### 案例 1：合规范 2 层 Type-C 锂电池 555 呼吸灯板（`fixtures/case1-lipo-555-clean`）
验证全流程通过、100% 图板等效、立创商城料号完备及电源走线载流安全：
```bash
node dist/cli/main.js inspect fixtures/case1-lipo-555-clean
node dist/cli/main.js audit fixtures/case1-lipo-555-clean --strict
```
**预期结果**：
- 退出码 `0`，综合得分 `100/100 (评级 A+, PASS)`，错误 `0`、警告 `0`。
- `VBUS_5V` 与 `VBAT`（线宽 1.727mm @ 2A）按保守载流曲线预估温升 `13.1°C`，状态 `[PASS]`。

### 案例 2：多缺陷压力测试板 + 事务级自动修复与回滚（`fixtures/case2-dfm-thermal-defects`）
验证同时捕获 8 类工程问题（6 错误、2 警告、1 提示），并通过声明式 Patch DSL 预览、修复与验证回滚：
```bash
# 1. 运行核验并导出交互式 SVG/HTML 可视化报告
node dist/cli/main.js audit fixtures/case2-dfm-thermal-defects --format html --out demo/reports/case2-defects-report.html
node dist/cli/main.js audit fixtures/case2-dfm-thermal-defects

# 2. Dry-Run 预览修复计划（不改动任何原文件，在临时副本上预演修复后的核验）
node dist/cli/main.js patch fixtures/case2-dfm-thermal-defects --plan fixtures/case2-fix-plan.json

# 3. 在工程副本上提交修复并复核（不要直接改动仓库内的 fixtures）
cp -r fixtures/case2-dfm-thermal-defects /tmp/case2 && cd /tmp/case2
node "$OLDPWD/dist/cli/main.js" patch . --plan "$OLDPWD/fixtures/case2-fix-plan.json" --apply
node "$OLDPWD/dist/cli/main.js" audit .
# 4. 回滚（txId 取上一步输出），并确认 SHA-256 与修复前一致
node "$OLDPWD/dist/cli/main.js" tx rollback . --tx <txId>
sha256sum pcb/PCB1.epcb2
cd -
```
**预期结果**：
- 核验状态 `BLOCKED`，精准定位：`DFM-001`（3.5mil 过细走线）、`DFM-002`（`SIG_A`/`SIG_B` 间距不足）、`DFM-003`（0.15mm 微孔过孔）、`DFM-004`（`C1` 超出板框）、`DFM-006`（铺铜死铜）、`EQV-001`（原理图 `R1` 在 PCB 缺失）、`PHY-001`（`VBUS_5V` 2A 严重过温）、`BOM-001`（缺少立创料号）。
- 修复前：`0/100`，错误 `6`，警告 `2`，提示 `1`。
- Dry-Run 输出 `status: "dry-run"`、`evaluation: "projected-on-temporary-copy"`，预计修复后 `84/100`、错误 `1`（`EQV-004`），并列出 `changes`；原文件字节零变动，也不会创建 `.eprj3-forge-tx` 目录。
- `--apply` 输出 `status: "committed"`、`evaluation: "verified-after-write"`，写入后复核为 `84/100`、错误 `1`、状态未通过。DFM / 缺失器件等原错误已清除；剩余错误是 `EQV-004`：补放的 `R1` 在原理图中没有任何可恢复的焊盘网络（本案例 SCH 无 WIRE/NETLABEL/PadNet ATTR），因此不能伪装成清洁通过。另有 `BOM-001` 提示缺少立创料号。
- 修复内容：`VBUS_5V` 加宽至 1.7mm；`SIG_B` 沿 Y 平移 4mil，与 `SIG_A` 的边缘间距由 0.025mm 增至 0.127mm；过孔改为 0.3/0.6mm；关闭铺铜 `keepIsland`；`C1` 移回板内并绑定 `C19702`；将原理图中缺失的 `R1` 放到 PCB。
- `R1` 的放置仅在其封装已作为 FOOTPRINT 文档嵌入工程时执行（本案例嵌入了官方示例工程中的 `R0201` 封装），并沿用原理图的 `Unique ID` 以便图板关联；否则拒绝放置并提示改用嘉立创 EDA“更新/转换原理图到 PCB”。若原理图文件中存在显式焊盘网络（`PadNet.<n>` ATTR 或 PIN.netName），放置时会写入 `PAD_NET` 并在不引入新 DRC 的前提下尝试接到已有同网络铜皮；本案例原理图没有可恢复网络，因此保持未布线，并由 `EQV-004` 明确标为未解决，而不会静默 `PASS`。
- 执行 `tx rollback` 后，`pcb/PCB1.epcb2` 的 SHA-256 与修复前完全一致（字节级还原）；若快照被篡改，校验失败并拒绝还原。

### 案例 3：4 层高速 STM32 + USB-C 板卡叠层阻抗与上下文切片（`fixtures/case3-4layer-usb-stm32`）
验证自动识别 4 层板（`JLC04161H-7628` 叠层）、微带线特性阻抗 $Z_0$ 求解与 AI 子图切片：
```bash
node dist/cli/main.js audit fixtures/case3-4layer-usb-stm32
node dist/cli/main.js slice fixtures/case3-4layer-usb-stm32 --net "USB_.*"
node dist/cli/main.js slice fixtures/case3-4layer-usb-stm32 --component U1 --radius 300
```
**预期结果**：
- 自动匹配 `jlc-4layer-1oz` 规范；`USB_DP` / `USB_DM` 计算阻抗接近目标通过（`PASS`），`SPI_CLK`（4.7mil 过细走线）触发 `PHY-002` 阻抗超差预警（`WARN`）。
- 得分 `95/100`，`PASS`，仅 1 条警告。`USB_DP`/`USB_DM` 线宽 0.381mm，按 H=0.2104mm、Er=4.4 计算单端 Z0 约 49.4Ω。
- `slice` 命令返回紧凑子图 JSON 与**预估** Token 压缩率（按字符数估算，不是具体分词器的实测值）。

### 案例 4：异常日志与锁定器件容错护栏（`fixtures/case4-corrupt-crdt-guard`）
验证 CRDT 乱序 ticket 覆盖、墓碑删除、损坏日志行容错（不崩溃）及锁定器件防误移：
```bash
node dist/cli/main.js audit fixtures/case4-corrupt-crdt-guard
node dist/cli/main.js compact fixtures/case4-corrupt-crdt-guard
```
**预期结果**：
- 得分 `80/100`，`BLOCKED`：1 个错误 `CRDT-001`，另有 1 条 `PHY-001` 警告（`VCC` 0.305mm @ 0.8A 预估温升 28.4°C）。
- 精准识别乱序日志中 `ticket=20` 的胜出记录并忽略已删除的 `trk_deleted` 墓碑，同时上报 `CRDT-001` 损坏行位置而非抛出未捕获异常。
- `compact` 预览可压缩历史冗余日志行比例。

---

## 六、可复现性能与压缩基准测试

运行 `node dist/cli/main.js bench` 在本机（Linux x86_64, Node v24）的一次实测结果如下。耗时与加速比会随机器负载波动，Token 比例是稳定的：

| 测试规模 | 走线数 | 过孔数 | 器件数 | CRDT 解析耗时 | 语义建图耗时 | 空间索引核验耗时 | 暴力 $O(N^2)$ 间距耗时 | 空间索引加速比 | 网络切片 Token 减少（预估） | 区域切片 Token 减少（预估） |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Small | 200 | 40 | 40 | 1.71 ms | 1.93 ms | 6.24 ms | 3.23 ms | 0.5× | 96.25% | 93.53% |
| Medium | 1,000 | 200 | 150 | 3.86 ms | 3.33 ms | 5.32 ms | 23.81 ms | 4.5× | 96.25% | 97.44% |
| Large | 3,000 | 600 | 400 | 8.85 ms | 7.65 ms | 14.88 ms | 187.51 ms | **12.6×** | **96.18%** | **99.12%** |

空间索引的收益随规模增大才显现：小板上建索引的开销大于收益。

> 在官方 `easyeda/easyeda-eprj3-format/example/eprj3-example` 真实多文档工程（11 文件、33 嵌入文档、2,248 行日志、166 条墓碑）上实测：解析约 **15 ms**，全量核验约 **0.9 ms**，检出 `VCC` 网络 12 焊盘未布通（`EQV-003`），12/12 物理器件图板匹配。

官方示例未随本仓库分发。复现官方示例相关的 3 项测试：

```bash
git clone --depth 1 https://github.com/easyeda/easyeda-eprj3-format official-refs/easyeda-eprj3-format
npm test
```

也可以用环境变量 `EPRJ3_OFFICIAL_EXAMPLE` 指向已有的 `eprj3-example` 目录。未提供时这 3 项测试会跳过，其余 30 项照常运行。


---

## 七、接入 AI Agent（MCP 协议配置）

`eprj3-forge` 内置标准 **MCP (Model Context Protocol 2024-11-05)** stdio 服务，可直接接入 Claude Code、Cursor、Codex、OpenCode、QwenCode 及嘉立创专用 Agent：

```json
{
  "mcpServers": {
    "eprj3-forge": {
      "command": "node",
      "args": ["/path/to/eprj3-forge/dist/cli/main.js", "mcp"]
    }
  }
}
```

已暴露 8 个核心工具：`eprj3_inspect`、`eprj3_audit`、`eprj3_slice_net`、`eprj3_slice_region`、`eprj3_slice_component`、`eprj3_slice_power_tree`、`eprj3_apply_patch`、`eprj3_rollback`。

---

## 八、项目目录结构与演示产物

- `src/parser/` — `.eprj3` CRDT 日志解析、冲突裁决与压缩序列化
- `src/graph/` — 语义硬件图、2D 空间网格索引与 AI 上下文切片器
- `src/audit/` — 嘉立创公开制板能力、保守载流曲线电热估算、Hammerstad–Jensen 微带线 $Z_0$ 阻抗、DFM/等效性核验与 SARIF 导出
- `docs/physics-and-dfm-sources.md` — 物理公式与 DFM 阈值的来源、校验值和已知限制
- `src/dsl/` & `src/tx/` — 声明式硬件 Patch DSL 与原子快照/回滚事务管理器
- `src/mcp/` & `src/bridge/` — MCP Server 与 EasyEDA Pro CLI 桥接器
- `src/report/` — 零依赖交互式 SVG/HTML 版图与缺陷可视化报告生成器
- `demo/reports/` — 预生成的交互式 HTML/SVG 与 SARIF 审查报告样例
- `demo/eprj3-forge-demo.mp4` — 项目功能与异常回滚实测演示视频

---

## 九、现有限制与后续演进

- **当前限制**：微带线阻抗采用单端 Hammerstad–Jensen 公式（不含阻焊修正），载流温升采用保守曲线拟合而非完整 IPC-2152 图表流程；间距检查目前只覆盖同层走线之间，板边检查按器件中心估算；耦合差分对（Edge-Coupled Differential Pair）与共面波导（CPWG）精密场解算将在下一版本补齐；离线模式不执行自动推挤布线，复杂布线仍建议结合 `lceda-pro` 桌面端 CLI 桥接完成。
- **许可协议**：MIT License

**#嘉立创EDA AI生态热身赛**
