# DeepSeek Harness AI Bot 全景集成规范：AI Desktop + QMD + AI 聚合网关 + XConnect

本文档规定了如何将 **DeepSeek Harness (DSH)** 扩展成为企业级 **AI Bot** 自动化中枢，打通：
1. **AI Desktop 宿主执行域**（`https://desktop.svc.plus/`，Linux IceWM/GUI/Chrome/Terminal 环境）
2. **QMD 任务看板与三级记忆枢纽**（TaskBoard 协同、`task_claim`/`task_note`/`task_handoff`）
3. **AI 聚合网关**（Caddy + New API + CPA 统一 LLM 模型池与配额治理）
4. **XConnect 零信任互联网络**（`xconnect-gateway` + `xconnect-one` 穿透隧道）
5. **XWorkmate App 多端交互中枢**（`git@github.com:ai-workspace-lab/xworkmate-app.git`）

---

## 一、系统全景拓扑 (System Topology)

```mermaid
flowchart TD
    subgraph Client_Plane["1. 客户端交互层 (Client Experience)"]
        XWorkmateApp["XWorkmate App (Flutter)<br/>只读聚合 / 任务指派 / 移动会话监视 / 审批"]
    end

    subgraph Network_Plane["2. 零信任互联网络 (Interconnect Network: XConnect)"]
        XGateway["xconnect-gateway<br/>边缘接入网关与 WebRTC/TLS 中继"]
        XOne["xconnect-one<br/>AI Desktop 宿主节点守护进程与自安全隧道"]
    end

    subgraph Remote_Plane["3. 远程协同插件 (Remote Daemon)"]
        DSHRemote["ds-harness-remote<br/>• 彻底移除第三方知乎 OAuth 与 dsh-go<br/>• 原生对接 XWorkmate App 设备配对<br/>• 运行在 AI Desktop 宿主环境"]
    end

    subgraph Execution_Plane["4. 桌面执行域 (AI Desktop: desktop.svc.plus)"]
        DesktopEnv["AI Desktop (5.189.172.69 / DISPLAY=:1)<br/>• Chrome 浏览器自动化<br/>• 终端环境 (xfce4-terminal)<br/>• 本地工作区与代码仓库"]
        DSHCore["DeepSeek Harness (dsh 核心引擎)"]
    end

    subgraph Bot_Brain["5. 会话级自主执行器 (AI Bot / dsh-session-superagent)"]
        SuperAgent["dsh-session-superagent ('主理鱼')<br/>• 自动轮询 QMD 任务看板与代码仓库<br/>• 叫醒 DSH 会话、读取意图与上下文<br/>• 自主调用工具完成工作并结单"]
    end

    subgraph Memory_Hub["6. 任务看板与多级记忆 (QMD & L2 Storage)"]
        QMD["QMD TaskBoard & Memory Hub (:8181 / MCP)<br/>• task_board (看板聚合)<br/>• task_claim (防重互斥认领)<br/>• task_note (执行里程碑记录)<br/>• task_handoff (交接结单)"]
        Postgres["PostgreSQL 17 + pgvector (:15432 / SSOT)"]
    end

    subgraph LLM_Gateway["7. 统一模型聚合网关 (AI Aggregator)"]
        AIAggregator["AI Aggregator (:443 -> :3000 /v1)<br/>• Caddy TLS/鉴权入口<br/>• New API 调度与配额治理<br/>• CPA 账号池 (deepseek-chat / gpt-4o / claude)"]
    end

    XWorkmateApp <===>|XConnect 零信任隧道| XGateway
    XGateway <===> XOne
    XOne <===> DSHRemote

    DSHRemote <---> DSHCore
    DSHCore <---> SuperAgent

    SuperAgent <--->|轮询/认领/写回| QMD
    QMD <---> Postgres
    SuperAgent <--->|LLM 推理请求| AIAggregator
    SuperAgent <--->|桌面操作 / 终端构建 / 仓库变更| DesktopEnv
```

---

## 二、各层核心职责与规范

### 1. 客户端与认证清理（XWorkmate App 配对）
- **清理硬编码第三方 OAuth**：
  - 彻底移除 `ds-harness-remote` 中原有的知乎 OAuth（`zhihu://` intent、`com.zhihu.android`、`dsh.r2049.cn/api/v1/auth/q/...`）与遗留客户端 `dsh-go` 的二维码逻辑。
  - 标准化为设备级安全配对（`xworkmate-pairing-v1`）与 GitHub 官方 OAuth，配合 `xworkmate-app` 扫描一次性配对码直连。
- **客户端规范**：
  - `xworkmate-app`（Flutter）作为统一移动端与桌面控制台，负责监视 DSH 会话运行、审批高风险操作，并通过 XConnect 隧道安全接入桌面。

### 2. 网络层：XConnect 零信任隧道
- **无须公网开放端口**：
  - AI Desktop 宿主机（`5.189.172.69`）运行 `xconnect-one` 节点守护进程，仅主动建立向 `xconnect-gateway` 的加密出向连接（TLS / WebRTC / XHTTP）。
  - 所有移动端与外部访问均经由 XConnect 鉴权与隧道转发，宿主机无需暴露 `:3080` 或其他私有管理端口。

### 3. AI 聚合网关接入（AI Aggregator）
- **统一模型上游**：
  - DSH 的模型配置指向 AI Aggregator 的 `/v1` 端点（例如 `https://ai.svc.plus/v1` 或宿主机内网直连 `http://127.0.0.1:3000/v1`）。
  - 支持稳定别名：`deepseek-chat`、`gpt-4o`、`claude-3-5-sonnet`，统一由 New API + CPA 协议适配层负责负载均衡与限流熔断。

### 4. QMD 任务看板协同（TaskBoard & Memory Hub）
- **`dsh-session-superagent` QMD Watcher (`lib/qmd-watch.js`)**：
  - 会话主理鱼支持监听 QMD 范围：`watch_start qmd:desktop` 或 `qmd://default`。
  - 自动轮询 QMD TaskBoard 中分配给该环境的未结单任务（`status === 'open'` 或 `todo`）。
  - 发现新任务后：
    1. 调用 QMD `task_claim` 抢占任务咨询锁，防止其他 Agent 抢工；
    2. 自动唤醒 AI Desktop 上的 DSH 会话并注入结构化任务书；
    3. 执行过程中调用 `task_note` 记录阶段性结论；
    4. 任务完结后调用 `task_handoff` 或 `watch_ack` 归档。

### 5. AI Desktop 宿主环境操作
- **环境变量与执行域**：
  - 进程运行在 `DISPLAY=:1` 环境下，主理鱼和 DSH 可以：
    - 调用 Chrome 浏览器（`/usr/bin/google-chrome`）进行页面预览或 UI 自动化；
    - 使用 XFCE 终端、Git Worktree 或独立目录隔离构建；
    - 执行项目部署、Playbook 对账及系统验证。

---

## 三、快速启动与配置示例

### 1. DSH 配置文件 (`~/.dsh/config.json`)
```json
{
  "model": {
    "baseURL": "https://ai.svc.plus/v1",
    "apiKey": "${AI_WORKSPACE_AUTH_TOKEN}",
    "defaultModel": "deepseek-chat"
  },
  "plugins": {
    "ds-harness-remote": {
      "enabled": true,
      "preferredQrProvider": "github",
      "devicePairing": true
    },
    "dsh-session-superagent": {
      "enabled": true,
      "brandName": "主理鱼",
      "defaultIntervalSec": 60
    }
  }
}
```

### 2. 启动 QMD 任务监听
在 DSH 会话中执行：
```text
watch_start qmd:desktop-tasks intervalSec=60
```
或直接由系统服务自动拉起。一旦 XWorkmate App 或 CI 流水线向 QMD 发布新任务，AI Desktop 上的主理鱼将自动唤醒会话并执行！
