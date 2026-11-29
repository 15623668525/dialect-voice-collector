# 方言语料采集工具（Dialect Voice Collector）

面向方言语音测试的本地采集工具：采集人按屏幕上的语料文本朗读，浏览器按住说话录音，前端编码为 16k/16bit WAV 直传服务端落盘，形成「语料 ID → 文本 → 音频」的可核对台账。零第三方依赖，Node.js 原生 `http/https` + 原生前端。

> 本仓库为**脱敏发布版**：服务器地址、端口、口令、采集人姓名、会话 ID、录音与台账数据一律不入库（规则见下文「脱敏与安全」）。`data/corpus.json` 只有 12 条通用示例语料，真实语料请通过后台自行导入。

## 功能

| 模块 | 说明 |
|---|---|
| 采集页 `/` | 保存姓名 + 语种 → 按住说话（最长 5 秒，带倒计时）→ 试听后「保存 / 重录 / 跳过」；语料基线可切换 |
| 语料基线 | 一次导入生成一条独立基线，与既有基线共存；支持启停与全局唯一默认；采集页按所选基线加载语料 |
| 跨基线同步 | 保存信息时自动预检同姓名 + 同语种在其它基线已录的**相同文本**语料，命中则**后台并行**复用（不阻塞录音），完成后写一条汇总操作日志 |
| 会话维护 | 会话 ID 由「姓名 + 语种 + 语料基线」唯一确定（17 位），同一组合再次进入延续进度 |
| 录音台账 | 单行紧凑列表：播放/暂停、展开详情、删除（移入回收站）；支持按会话筛选（四项统计同步跟随过滤）与 CSV 导出 |
| 回收站 | 删除移入回收站（wav 保留），可恢复或彻底删除 |
| 操作日志 | 生成 / 删除 / 恢复 / 彻底删除 / 同步，按类型筛选 |
| 进度计数 | 「已录 / 同步中 / 跳过 / 待录」四段互斥，任意时刻相加等于当前基线语料数；卡片标题显示「待录 N / 共 M」 |
| 自动试听 | 松开「按住说话」后**立即播放**刚录的录音，无需手动点播放；重录/跳过自动停播 |
| 连续录制 | 松开后无需三选一，麦克风立即恢复可用；再按住即保存上一条并切到下一条开录（等同原「保存并继续」，该按钮已取消），重录/跳过仍可选 |
| 数据路径 | 后台配置数据归集绝对路径（默认 /data）、配额大小（默认 1G）与报警比例；按语料基线/台账/音频/日志分类显示实际占用；改路径自动迁移并保留原目录备份 |

## 技术栈

- 服务端：Node.js 18+（实测 v22），**零第三方依赖**；数据落盘为 JSON / JSONL
- 前端：原生 HTML/CSS/JS，无构建步骤；`getUserMedia` + `ScriptProcessor` 采 PCM，前端编码 WAV
- 部署：可选 HTTPS（Node 自身终结 TLS），frpc TCP 透传供公网访问（浏览器仅在 HTTPS/localhost 下允许麦克风）

## 目录结构

```
.
├── server.js                     # HTTP/HTTPS 服务、API、静态资源
├── public/
│   ├── index.html                # 采集页
│   ├── app.js                    # 录音状态机、进度计数、后台同步
│   ├── style.css
│   └── admin.html                # 后台：登录/语料基线/导入/台账/回收站/会话/操作日志
├── data/
│   └── corpus.json               # 12 条示例语料（真实语料请后台导入）
├── docs/                         # 技术方案 / 需求说明书 / 缺陷记录 / 操作记录
├── deploy/
│   ├── deploy.sh                 # 服务器初始化：systemd + 自签名证书
│   ├── corpus-collector.service.template
│   ├── frpc.toml.template        # 公网穿透模板
│   ├── remote_helper.py          # SSH/SFTP 部署助手（paramiko）
│   ├── sync_seed.py              # 同步功能隔离测试数据
│   ├── sync_smoke.js             # 同步 API 冒烟（8 组）
│   ├── sync_ui_smoke.js          # 同步 UI 冒烟（CDP，含「拷贝中仍可录音」）
│   ├── autoplay_ui_smoke.js      # 自动试听冒烟（CDP，松开即播放/停播断言）
│   ├── datapath_smoke.js         # 数据路径冒烟（配置/占用/迁移/非法路径/幂等）
│   ├── datapath_ui_smoke.js      # 数据路径 UI 冒烟（CDP，超限高亮/配额保存）
│   ├── ledger_filter_smoke.js    # 台账会话筛选统计冒烟（CDP，四项统计跟随筛选）
│   └── hold_continue_smoke.js    # 按住麦克风续录冒烟（CDP，保存并续录/失败回退/重录跳过）
└── tools/
    └── sanitize.py               # 脱敏与敏感串终扫
```

运行时会自动创建 `data/ledger.jsonl`、`data/sessions.json`、`data/baselines.json`、`data/oplog.jsonl`、`data/trash.jsonl`、`recordings/<会话ID>/*.wav`，这些均在 `.gitignore` 中，不入库。

## 快速开始

```bash
# Node 18+，无 npm install
node server.js
# 浏览器打开 http://127.0.0.1:8080/
# 后台 http://127.0.0.1:8080/admin  默认账号 admin / admin
```

环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | 8080（有证书时 8443） | 监听端口 |
| `HTTPS_CERT` / `HTTPS_KEY` | 空 | 证书与私钥路径，设置后启用 HTTPS |
| `ADMIN_USER` / `ADMIN_PASS` | `admin` / `admin` | 后台账号，**部署后必须修改** |
| `ADMIN_TOKEN` | 空 | 兼容旧的固定令牌（可选） |

公网访问必须 HTTPS（浏览器麦克风权限的硬约束）。`deploy/deploy.sh` 会用 `PUBLIC_IP` 生成自签名证书并以 systemd 托管；frpc 模板见 `deploy/frpc.toml.template`。

## 数据格式

台账 `data/ledger.jsonl` 每行一条事件，`type` 为 `record`（录音/跳过）或 `skip`：

```json
{"type":"record","record_id":"R...","corpus_id":"C001","text":"服务台在哪里",
 "session_id":"<会话ID>","name":"<采集人>","language":"河南话",
 "wav_file":"recordings/<会话ID>/R..._C001.wav","duration_ms":1800,"sha256":"..."}
```

跨基线同步产生的行额外带 `synced: true` 与 `synced_from{session_id, record_id, corpus_id, baseline_id, created_at}`，用于溯源；同一语料若随后被真人重录，同步副本会被替换而非并存。

语料导入 CSV 列：`id,source_no,faq_id,destination,baseline,text,accent`（`id` 冲突时自动重编号，每次导入新建独立基线）。

## 测试

```bash
python deploy/sync_seed.py .tmp_sync          # 造隔离数据（7 条语料 / 3 条基线）
cp server.js .tmp_sync/ && cp -r public .tmp_sync/
cd .tmp_sync && PORT=18090 node server.js     # 另开终端
node deploy/sync_smoke.js http://127.0.0.1:18090 .tmp_sync
```

`sync_ui_smoke.js` 需要无头浏览器（Edge/Chrome）以 `--remote-debugging-port` 启动，并开启假麦克风：

```
--headless=new --use-fake-ui-for-media-stream --use-fake-device-for-media-stream
node deploy/sync_ui_smoke.js <CDP端口> http://127.0.0.1:18090 .tmp_sync
```

它会用 CDP 拦截把 `POST /sync` 挂起 4 秒，验证「拷贝进行中仍能完成录音与保存」，并断言进度四段之和始终等于语料总数。

## 版本发布记录

| 版本 | 日期 | 主要内容 |
|---|---|---|
| V1.0 ~ V1.2 | 2026-11-27 | 初始版本：采集页按住说话（5 秒倒计时）、语料导入、HTTPS + frp 公网部署、录音台账与 CSV 导出 |
| V1.3 ~ V1.7 | 2026-11-28 | 后台管理统一入口与账号密码登录、后台页手机竖屏适配、登录页顶部居中；修复部署覆盖生产数据问题 |
| V1.8 | 2026-11-28 | 后台模块首页与子页面导航 |
| V1.9 | 2026-11-28 | 数据清洗模块预留 |
| V2.0 | 2026-11-28 | 语料基线清单、启停与全局唯一默认基线 |
| V2.1 | 2026-11-28 | 数据清洗逐条删除 |
| V2.2 | 2026-11-28 | 录音台账改为列表方式 |
| V2.3 | 2026-11-28 | 修复更新后首次登录跳到录音台账页 |
| V2.4 | 2026-11-28 | 台账改为紧凑单行列表（ID + 播放暂停 + 更多展开详情） |
| V2.5 | 2026-11-28 | 数据清洗升级为回收站（可恢复 / 彻底删除）+ 操作日志 |
| V2.6 | 2026-11-28 | 采集页语料基线选择器，按基线加载语料 |
| V2.7 | 2026-11-28 | 导入改为「每次新建独立基线」并支持 GBK/ANSI 自动解码；修复覆盖既有基线 |
| V2.8 | 2026-11-28 | 修复基线「设为默认」按钮白底白字（CSS 层叠顺序） |
| V2.9 | 2026-11-28 | 会话维护：会话 ID 由「姓名 + 语种 + 语料基线」唯一确定并复用 |
| V3.0 | 2026-11-28 | 跨基线语料同步：按相同文本复用同人同语种在其它基线已录的语料 |
| V3.1 | 2026-11-28 | 同步改为后台并行，不阻塞录入；真录可覆盖同步副本；日志整批一条 |
| V3.2 | 2026-11-28 | 统一进度计数口径：标题显示「待录 N / 总数」，四段互斥，后台按语料去重 |
| V3.3 | 2026-11-29 | 松开「按住说话」后自动播放刚录的录音，无需手动点播放 |
| V3.4 | 2026-11-29 | 后台新增「数据路径」模块：自定义归集路径（默认 /data）、配额与报警比例、实际占用统计；改路径自动迁移并保留原目录备份 |
| V3.5 | 2026-11-29 | 修复录音台账按会话筛选后，四项统计（录音条数/会话数/跳过条数/台账总条目）未跟随过滤的问题 |
| V3.6 | 2026-11-29 | 松开后不再三选一：麦克风直接续录，再按即保存上一条并进入下一条；取消「保存并继续」按钮 |
| — | 2026-11-28 | 脱敏发布到 GitHub 公开仓库（`dialect-voice-collector`） |

> 版本变更的详细证据见 [操作记录](docs/操作记录.md)，缺陷修复见 [缺陷记录](docs/缺陷记录.md)。

## 文档

- [技术方案](docs/技术方案.md)：架构、状态机、API、同步与计数口径、部署
- [需求说明书](docs/需求说明书.md)：FR/NFR 与追溯矩阵
- [缺陷记录](docs/缺陷记录.md)：19 条缺陷及修复证据
- [操作记录](docs/操作记录.md)：关键操作与验证结果

## 脱敏与安全

本仓库的发布流程（与本地工作副本分离）：

1. 从工作副本复制源码、文档、脚本进本目录；
2. 运行 `python tools/sanitize.py`，规则覆盖：公网/内网 IP、SSH 与公网端口、生产主机名、服务器口令、采集人姓名、会话 ID、客户语料源文件名、具体站名；
3. 提交前运行 `python tools/sanitize.py --check`，必须输出「0 命中」；
4. 录音（`recordings/`）、台账、会话、操作日志、证书、测试截图一律不入库。

占位符约定：`<FRP_IP>`（公网入口）、`<SERVER_IP>`、`<LAN_IP>`、`<SSH_PORT>`、`<PUBLIC_PORT>`、`<HOSTNAME>`、`<SERVER_PW>`、`<SESSION_ID>`、`<语料源文件>`。

`sanitize.py` 自身也不含明文敏感值（IP 分段拼接、姓名与口令 Base64 存放），因此 `--check` 能覆盖包括脚本在内的全部文件。

另外注意：

- 后台默认口令 `admin/admin` 仅供本地起步，公网部署务必通过 `ADMIN_USER/ADMIN_PASS` 覆盖；
- 录音包含真人语音，属个人信息，采集前需取得被采集人同意，并按需设置保留期限；
- 台账与会话文件是唯一索引，部署时**不要**用本地空文件覆盖生产数据（`remote_helper.py` 默认跳过已存在的 `data/*` 与 `recordings/`）。
