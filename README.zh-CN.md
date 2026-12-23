# Pi Skydive

[English](README.md) | **简体中文**

Pi Skydive 是 [Pi](https://pi.dev/) 的 Windows 桌面与浏览器自动化实验分支。模型负责理解任务、选择目标和处理例外；本地执行器负责等待、操作和核验，减少重复截图、控件树遍历和模型往返。

本项目基于 **Alex Shpunt** 的 [Pi Agent Computer Use](https://github.com/alexshpunt/pi-agent-computer-use) 二次开发，起点是上游 `develop` 的 [8e40463](https://github.com/alexshpunt/pi-agent-computer-use/commit/8e40463950e6c4a95d81948f5d2d87ee001de9a8)。保留原项目的提交历史、版权声明和 [MIT 许可证](LICENSE)。感谢原作者和贡献者。

**后续我愿意向原作者仓库提交 Pull Request（PR）**，优先将纯截图性能优化、避免重复输入等通用改动拆成独立的小型 PR，附上复现步骤、回归测试和性能数据，并根据上游维护者的反馈调整。当前实验结果不代表上游已合并或认可这些改动。

> 本项目并非 Skydive 官方实现，也没有与 Skydive 进行直接性能对比。

[优化清单](#优化清单) · [性能对照](#性能对照) · [运行与复测](#运行与复测) · [逐轮数据](docs/benchmarks/v14.zh-CN.md) · [工具接口](docs/computer-resources.md) · [上游说明](README.md#upstream-readme)

## 优化清单

V1–V24 是本分支的开发阶段，不是上游的 npm 版本号。分析文字、定位控件和获得输入权限是三件不同的事。识别不确定时停止，不把“驱动已送达”当作业务成功。

| 阶段 | 改动 | 实测或能力边界 |
| --- | --- | --- |
| V1 | [原生截图](src/computer-resources.ts)保持 `image` 模式，后续不再补采 UI Automation（UIA）控件树；[输入保护](src/session.ts)在 UIA 像素点击繁忙、效果不可核验且未明确拒绝时阻止前台重发 | 复杂窗口每次后台按键的完整 UIA 请求从 2 次降为 0，视口从 3 次降为 0。`full` 仍保留控件信息。 |
| V2 | 受控浏览器默认返回精简 DOM 索引，支持缓存搜索；定位器输入优先比较 DOM 差异 | 动画测试页返回文本从 23,823 B 降至 3,616 B，填写并提交的截图调用从 4 次降至 0。坐标操作仍可走图像路径。 |
| V3 | [`computer_flow`](src/window-flow.ts) 在同一网页内执行有条件的填写、回车、等待和点选 | 每次 1–6 步；异步启动返回任务号中位 0.5 ms，**完成并验收仍需 498.1 ms**（各策略 5 轮，含 340 ms 模拟等待）。 |
| V4 | [Windows 原生流程](src/native-flow.ts)使用可写编辑框、按钮 Invoke 和轻量窗口身份检查 | 同一三步流程每轮 UIA 读取 11 → 9 次；结果出现到点选 589 → 120.5 ms。 |
| V5 | [视觉条件](src/visual-flow.ts)在本地判断颜色、模板、区域变化和连续稳定帧 | Windows 色卡变绿到应用收到后台空格中位 173.5 ms，6/6 正确，流程内未读 UIA。不是后台鼠标点击成绩。 |
| V6 | [局部模板重定位](src/visual-locator.ts)允许目标平移，要求唯一、停稳和发送前新帧 | 同一回环页面目标平移 64 px，4 秒预算内固定位置 0/4，重定位 4/4；重复目标、再次移动、过期帧均不点。 |
| V7 | [后台观察与事件记录](src/visual-memory.ts)只回传关键变化，不让模型循环看全屏 | 一次约 400 ms 的短提示，调用方等待 1,450 ms 后仍能查到出现和消失；11 帧中记录 4 个关键变化帧。 |
| V8 | [`computer_popup`](src/windows-popup.ts) 识别独立的 Windows“打开方式”选择器，使用一次性票据并核验最终文档 | 3 个真实选择器样本各操作一次。只覆盖已授权的本地 DOCX → WPS Office → 仅一次，不改默认应用，不代点管理员授权。 |
| V9 | [`computer_draft`](src/verified-draft.ts) 逐字核验，受限漏字纠正；[`computer_result`](src/output-watch.ts) 联合检查新文件和完成标识 | 150 字符整段写入并核验中位 183.4 ms；双路测试中文件就绪比界面确认早约 1.01 秒，仍须等待两路确认。 |
| V10 | [按编辑能力选路](src/auto-draft.ts)，支持标准 Windows 编辑框、RichEdit、网页输入框和部分可编辑区域 | WinForms、Chrome、Edge 各 26 个共同适用写入用例，独立读回 **78/78**；另测拒绝、应用改写和失焦，不计入上述分母。 |
| V11 | [自绘图块检测](src/visual-shape.ts)处理位移、缩放、变色和相似图案干扰 | 离线缩放加变色 0/24 → 20/24；纯平移原模板 12/12、新方法 10/12，因此保留两条路径。 |
| V12 | [`computer_vision`](src/visual-semantic.ts) 用 Windows OCR、图标和相对位置定位，点击前复核整块搜索区 | 自绘 Windows 9/9、Chrome Canvas 6/6 正确；12 个反例均未点击。仅限明确标签及受支持图标。 |
| V13 | [`computer_route`](src/window-route.ts) 在派发前选择 DOM、UIA 或明确授权的视觉路径；增加 [`/computer-stats`](src/computer-stats.ts) | 6 类受控界面各 6 次，共 36/36 次单击核验正确，20 个禁止派发用例无输入。效果不明不换路径重试。 |
| V14 | [`computer_scan`](src/visual-scan.ts) 一张图读取至多 10 个区域，或按预先确认的列表连续打开至多 6 个只读预览 | Chrome、Edge 的英文画布与中文 HTML 共 24/24 条详情核验正确。10 个派发前反例无点击；16 个派发后异常均未重放。 |
| V15 | [核验滚动方向](src/scroll-motion.ts)、[识别矛盾回执](src/action-capability.ts)、[检测桌面活动暂停并在空闲后自动恢复](src/desktop-takeover.ts) | 原生滚动 24/24、浏览器滚动 8/8 与独立日志一致。接管检查使用系统输入时间戳，不是持续监控全局键鼠。 |
| V16 | [本地短指令](src/quick-commands.ts)在模型回合前处理明确的导航请求，[浏览器检查](src/web-quick.ts)核对目标和结果 | 本机 Pi RPC 对照中 12 次直达滚动共 0 次模型请求。普通问题仍到达提供方。 |
| V17 | [在模型等待期间观察窗口](src/visual-sense.ts)，采到变化即阻止旧动作，即使画面恢复也不重新放行 | 短提示消失后，未开启时 6/6 次仍点击，开启后 0/10 次点击。这项按需检查会增加延迟。 |
| V18 | [模型响应流结束前并行做本地文字识别](src/stream-plan.ts)。每次只准备一条读取或有标签的画布点击，不提前派发输入 | 已完成的正例有 34 次可信单击、12 次精确读取。Chrome 的 9 个反例无指针事件。Edge 原测试在后续用例准备阶段中断。 |
| V19 | [复用已验证的搜索或预览流程](src/workflow.ts)，重新检查同一窗口、控件和起始状态 | 三步对照中，提供方请求 4 → 2 次，电脑工具调用 6 → 1 次。手写合并脚本也是 2 次请求。仅有流程编号不能授权操作。 |
| V20 | [跨屏连续读取视觉列表](src/visual-list.ts)，核对重叠区域，只识别新出现的字段，保留重复记录的位置 | 20 行合成列表经过 5 次已核验的滚动，途中无需模型再决策。只读可见字段，不读取未打开的详情页。 |
| V21 | [只为一次已声明的视觉操作降低推理档位](src/computer-pace.ts)，限 SAFE 下的自有窗口 | 脚本化提供方收到的 132/132 组指定请求均为 `max → low → max`，未更换模型或全局思考档位。 |
| V22 | 只在模型请求副本里[精简历史截图](src/visual-history.ts) | 重复画面场景下，每 51 次请求内联图片出现次数从 390 降至 72。保留原始会话与最新全图。 |
| V23 | [等待多种视觉信号](src/visual-wake.ts)，可选页面事件提示和本地文字读回 | 一次调用等待 1–4 个颜色信号。页面事件只能缩短空闲等待，不授权输入。 |
| V24 | [相邻步骤并行检查](src/window-flow.ts)与[视觉输入循环检测](src/visual-progress.ts) | 保留新就绪检查和派发前复核，已确认的滚动位移会清除循环记录。 |

## 性能对照

测试环境：Windows 11 x64、Node.js 24.16.0、Windows CUA 驱动 0.73.6。使用本地 WinForms 测试窗口及回环网页，时延取正式样本的**中位数**，`n` 为每种方案的正式轮数。降幅 = `1 − 优化后中位数 / 对照中位数`。不同任务和基线不能相乘，也不能外推到任意应用。

### 本地工具耗时

| 测试任务 | 对照 → 优化方案 | n | 对照 | 优化后 | 耗时降低 |
| --- | --- | ---: | ---: | ---: | ---: |
| 159 控件窗口，后台 Space 到图像回执 | 上游基线 → V1 `image` | 12 | 1,580.0 ms | 184.8 ms | **88.3%** |
| 同一窗口，使用视口 | 上游基线 → V1 `image` + 视口 | 12 | 2,084.3 ms | 201.5 ms | **90.3%** |
| 同一窗口，保留完整 UI 对照 | 上游基线 → V1 `full` | 12 | 1,457.8 ms | 1,457.6 ms | 约 0% |
| Chrome，读取、填写并回车 | V1 完整 DOM → V2 网页索引 | 6 | 1,030.30 ms | 40.55 ms | **96.1%** |
| WinForms，填写、提交、等待并点选结果 | V4 初版 → 轻量身份检查与就绪优化 | 6 | 1,929.5 ms | 721.0 ms | **62.6%** |
| 150 字符，标准编辑框整段写入 | 普通 UIA → V9 UIA 写入并读回 | 6 | 208.0 ms | 183.4 ms | **11.8%** |
| 同一张截图上的 10 个短标签 | V14 逐个读取 → V14 批量读取 | 6 | 275.1 ms | 97.7 ms | **64.5%** |
| WinForms 窗口和局部视口滚轮 | V15 普通反馈 → `motion_only` | 12 | 126.35 ms | 109.00 ms | **13.7%** |

- V1 计时包括身份检查、按键、采样和图像差异回执，不含首张图。真正发键只从 9.1 降至 8.7 ms，主要收益是省掉多余的控件树遍历。
- V2 使用有动画、搜索框和 280 个链接的本机页面，不含公网加载。V4 含 340 ms 模拟结果等待。V9 对照只在测试输入框禁用输入法，未修改系统输入法。
- V14 的两个方案共用同一张截图，不含初读；首次批量调用含 OCR 冷启动为 1,030.5 ms。正式样本各核对 60 个标签，不代表任意密集中文页面的识别率。
- V15 对比两种回执，不是两个版本。两组都核验位移，各 8 个整窗和 4 个局部视口样本，不含前置读取。成功时图片附件中位数从 3 张降至 0 张，仍在本机取图，不是模型延迟实测。[原生用例](test/live/scroll-motion.live.ts) · [浏览器用例](test/live/page-motion.live.ts)

### V16：本地直达与脚本化 Agent 回合对照

真实 Pi RPC 和临时浏览器，每款浏览器每个方案 6 次热态测试。每条指令在同一面板滚动 100 个 CSS 像素，回环服务独立核对可信滚轮事件和实际位移。对照使用**本机脚本化提供方**、Codemode 与 V15 像素核验，直达路径读取本地滚动区实际位移。中位数不含浏览器启动和目标绑定，衡量的是调度与核验方式变化的共同收益，**不是云模型提速**。

| 浏览器 | 脚本化回合 | 本地直达 | 耗时降低 | 每条指令的提供方请求 |
| --- | ---: | ---: | ---: | ---: |
| Chrome | 664.0 ms | 163.20 ms | 75.42% | 2 → 0 |
| Edge | 687.5 ms | 174.55 ms | 74.61% | 2 → 0 |

[RPC 对照和负例测试](test/live/quick.live.ts) · [短指令使用约束](docs/computer-resources.md#direct-user-shortcuts-windows-fast-trial)

### V17：在提供方响应期间捕捉变化

真实 Pi RPC、临时浏览器、**本机脚本化提供方**。初读后，在提供方人为等待的 1,650 ms 内，提示出现约 550 ms 后消失，再让执行器处理原本的点击计划。共 62 个用例（包括两轮中断前已执行的用例），开启监视的 36 个反例**均无点击**，其中 34 次拒绝、2 次移动指针后返回 `unknown`。开启监视的 10 个稳定页用例各收到一次可信点击。脚本只返回元数据，未传截图；每个用例仍有 4 次提供方请求。

| 稳定页，每路径 n = 5 | 等待结束至收到点击，普通 → 监视 | RPC 指令至回合结束，普通 → 监视 |
| --- | ---: | ---: |
| Chrome | 61 → 419 ms | 4,804 → 5,262 ms |
| Edge | 64 → 440 ms | 4,956 → 5,426 ms |

前一段的终点是本地服务收到页面上报的可信点击；后一段包括开关浏览器和人为等待。两次悬停测试最初在移动前就停止：末帧采样用了 261 和 260 ms，超过 250 ms 上限。之后分别在新窗口验证了悬停后的检查。只建议在界面变化会影响决策时开启，不建议每次点击都用。[RPC 测试](test/live/sense.live.ts) · [接口与复测](docs/computer-resources.md#planning-time-monitor-windows-fast-trial)

### V18：流式预检什么时候有收益

**真实 Pi RPC，脚本化提供方，未调用云模型。** 两条路径使用相同的 V17 防护、文字识别（OCR）和最终复核。串行方案在正式工具执行时才开始 OCR；并行方案收到完整的字面量请求后，就能在已授权的原图上开始计算。两者都在 Pi 授权工具后才允许移动指针。除零延迟对照外，提供方在参数发完后人为等待 750 ms。主段从发出最后一段参数到下一次携带工具结果的 HTTP 请求到达；整轮还包括临时浏览器的启动和关闭。

| Chrome + Edge，中位数 | 每路径 n | 主段：串行 → 并行 | RPC 整轮：串行 → 并行 | 整轮耗时降低 |
| --- | ---: | ---: | ---: | ---: |
| OCR 冷启动，核对标签后点击 | 6 | 1,625.5 → 1,168.5 ms | 5,046.5 → 4,549.5 ms | 9.85% |
| OCR 冷启动，读取标签 | 6 | 1,436 → 943.5 ms | 4,722 → 4,221.5 ms | 10.60% |
| OCR 冷启动，点击，不额外等待 | 6 | 893 → 812.5 ms | 4,212 → 4,153 ms | 1.40% |
| OCR 热态，核对标签后点击 | 5 | 1,137 → 1,120 ms | 5,135 → 5,104 ms | 0.60% |

共 55 个完整用例，每例 4 次提供方请求。Chrome 完成 33 个，Edge 完成 22 个，第 23 个在准备阶段未取得可用画面；该轮余下的用例和后续 Windows 测试窗未完成验证。热态每路径含 Chrome 3 个和 Edge 2 个样本，单看 Chrome，热态主段反而从 1,118 增至 1,152 ms。小样本不能证明真实模型一定提速。[真机用例](test/live/stream-plan.live.ts) · [开启方式、限制和复测](docs/computer-resources.md#streaming-preflight-windows-fast-trial)

另一次 Edge 补测完成全部 33 个场景，Windows 检查也通过。3 次完全不发送输入的对照在计划首片到达之前也记录到一次目标外、零位移的鼠标移动事件。夹具现在单列这类开页事件，仍核对计划期间的每次移动、所有目标处移动和所有按下事件。没有证据能据此解释原中断，补测未混入 V18 数字。

### V19：复用流程与重新编写完整计划对照

每个浏览器各使用一个临时页面，每次输入**新词**，点击搜索、等待结果并打开预览。只有动作和结果全部核验成功才记录模板。首次学习 Chrome 1,451 ms、Edge 1,270 ms，各 1 个样本。下表每种策略、每种延迟各 6 轮（Chrome 3 轮、Edge 3 轮）取中位数。真实 Pi RPC 搭配**脚本化回环提供方**，不含开关浏览器、夹具外部复位和清理。

| 每个任务 | 分步回合 | 一段脚本写完整计划 | 复用工作流 |
| --- | ---: | ---: | ---: |
| 提供方 HTTP 请求 | 4 | 2 | 2 |
| 电脑工具调用 | 6 | 2 | 1 |
| RPC 整轮，不额外等待 | 1,416.5 ms | 1,239.5 ms | 1,171 ms |
| RPC 整轮，每次请求额外等待 250 ms | 2,332 ms | 1,784.5 ms | 1,762.5 ms |

加入等待后，复用相对逐步执行的中位耗时降低 **24.42%**，相对完整脚本只降低 **1.23%**。单看 Edge，复用比完整脚本慢 6.10%。一次复用调用内部仍要重新读取界面。分步方案也少了另外两组的部分身份复核。这些数字不是云模型推理耗时。[浏览器用例](test/live/workflow.live.ts) · [Windows 用例](test/live/native-flow.live.ts) · [工作流约束](docs/computer-resources.md#verified-workflows-windows-fast-trial)

### V20：跨屏连续读取视觉列表

真实 Pi RPC、本机脚本化提供方和合成英文列表。每种策略均读取 20 行、每行 3 个字段，向下滚动 5 次。只合并完整轮次，每种策略 Chrome 3 次、Edge 2 次，取中位数。不含浏览器启动、夹具复位和清理，未给提供方额外增加延迟。

| 每个任务 | 分步回合 | 手写循环 | 连续读取 |
| --- | ---: | ---: | ---: |
| RPC 指令至回合结束 | 7,692 ms | 7,306 ms | 5,083 ms |
| 提供方 HTTP 请求 | 6 | 2 | 2 |
| 显式电脑工具调用 | 10 | 10 | 2 |
| 本地取图帧数，含初读 | 25 | 25 | 17 |
| 本地 OCR 调用 | 40 | 40 | 21 |

连续读取的中位耗时比**分步低 33.92%**，比**手写循环低 30.43%**。两组对照均使用相同读取器，但每次调用只允许滚动一轮，不是对比上游原版。Edge 第三轮在连续读取发出滚轮之前中断，未返回文字；未配对的手写循环（7,195 ms）也未纳入。另一个经过调试的 Chrome 中文模拟岗位样例，20 张卡片 80/80 个字段正确，耗时 6,835 ms，不能代表真实招聘网站的准确率。[测试](test/live/visual-list.live.ts) · [用法与边界](docs/computer-resources.md#continuous-visual-lists-windows-fast-trial)

### V21：只给一次简单决策降低推理档位

如果读图后确实需要模型单独做一次简单判断，规划阶段可以在读图时声明下一步工具。只给紧接着的一次合格请求使用 `low`，后续正常请求沿用原档位。不换模型，也不额外发起复核请求。步骤已经明确时仍优先用一次本地脚本完成。

真实 Pi RPC、临时 Chrome 和 Edge 配合**本机脚本化提供方**，测试 Chat Completions、Responses 及带配置更新的 Responses。共 228 个回合、612 次 HTTP 请求，132 个已启用且符合降档条件的用例都观察到 `max → low → max`。72 个正例包括 12 次可信的单次点击；60 个反例没有点击。其余 96 个回合保持原档。

| 同区域扫描，每格 18 次 | 关闭降档 | 开启降档 |
| --- | ---: | ---: |
| 带截图，RPC 整轮中位耗时 | 759.5 ms | 758.0 ms |
| 只传画面元数据，RPC 整轮中位耗时 | 711 ms | 718 ms |
| 每次扫描请求数 | 3 | 3 |

**这验证的是调度，不是云模型提速。** 带图时每个会话读取 15 张图，51 次请求累计带了 390 个内联图片块。6 个会话的 JSON 请求体合计 78,849,063 字节，只传元数据为 9,421,263 字节，相差 8.37 倍。脚本预先知道布局，真实视觉决策不能直接省掉截图。[测试](test/live/pace.live.ts) · [适用范围和限制](docs/computer-resources.md#one-step-reasoning-pace-windows-fast-trial)

<details>
<summary>用 PowerShell 复测一组 V21</summary>

完成安装后，使用独立的 PowerShell、空闲的 Windows 桌面及已安装的 Chrome 或 Edge。实测使用 npm 安装的 Pi 1.10.0。仅运行本机测试页，不使用个人页面。每组都包含降档开启和关闭。分别设置 `LIVE_PACE_WIRE` 为 `completions`、`responses` 或 `update`，`LIVE_PACE_IMAGES` 为 `1` 或 `0`，`LIVE_PACE_EDGE` 为 `1`（Edge）或 `0`（Chrome）。遇到人工接管立即停止。

```powershell
$env:PI_QUICK_CLI = Join-Path (npm.cmd root -g) '@earendil-works/pi-coding-agent/dist/bundle/cli.js'
$env:LIVE_MACHINE = 'local'
$env:LIVE_PACE = '1'
$env:LIVE_PACE_FULL = '1'
$env:LIVE_PACE_WIRE = 'update'
$env:LIVE_PACE_IMAGES = '1'
$env:LIVE_PACE_EDGE = '0'
npm.cmd run test:live -- test/live/pace.live.ts --maxWorkers=1 --bail=1 --reporter=verbose
```

</details>

### V22：避免重复发送相同的历史截图

只调整**发给模型的请求副本**，不改原始会话。`exact` 模式把较早的相同截图换成指向本次请求内同一窗口完整图的简短说明。最新画面保留全图，带传感器或标注了 `keep_image:true` 的读取不参与。可选的 `compact` 还会尝试只保留旧画面的变化区域及其相对后续完整图的位置。

使用真实 Pi RPC 和本机脚本化提供方。每种策略 6 个配对会话（Chrome、Edge × 三种接口格式），每个会话读取 15 张大部分相同的图，发出 51 次请求。两张传感器画面保留。下表为六个会话的合计数据，不是计费 Token 估算。

| 重复画面 | 关闭 | 精确去重 |
| --- | ---: | ---: |
| HTTP 请求 | 306 | 306 |
| 内联图片累计出现次数 | 2,340 | 432 |
| JSON 请求体总字节数 | 78,849,101 | 22,684,101 |
| 每个会话 RPC 各回合耗时之和的中位数，含开关窗口 | 14,503 ms | 14,581 ms |

**请求体减少 71.23%，本机未见稳定提速。** 另测局部变化的画面，每种策略 2 个会话，每次读图 8 张。关闭 / 精确去重 / 局部裁剪的请求体合计分别为 9,572,251 / 8,030,227 / 6,288,599 字节，单次扫描耗时中位数 807.5 / 797.5 / 830.5 ms（每种策略 16 次）。局部裁剪增加了本地计算。两组共 228 张原图均与 Pi 内存会话一致，最终请求中的 4 张局部图可以逐像素还原对应旧画面。这不能证明模型对局部图的理解与原图等效，也不能推算真实网络、缓存或推理收益。

复测沿用上方 V21 的 PowerShell 配置，在测试命令前设置 `$env:LIVE_HISTORY = 'exact'` 或 `'off'`。局部变化场景加 `$env:LIVE_HISTORY_SCENE = '1'` 并另测 `'compact'`。每次均使用新进程。[策略和边界](docs/computer-resources.md#screenshot-history-windows-fast-trial) · [实际请求核验](test/fixtures/history-audit.ts)

### V23：在本地等待视觉结果或错误信号

一次 `computer_sense` 可等待几个已知指示信号中的任意一个。可选在安静时降低采样率，或利用临时页面的活动提示提前截图。**信号仍须通过像素确认。** 不会自动点击、打字或在后台调用模型。

真实 Pi RPC、本机脚本化提供方、临时 Chrome 和 Edge 画布。每种策略测 6 次取中位数（每款浏览器 3 次，人为设置的任务等待为 1,980 / 2,460 / 2,840 ms）。轮询脚本在两次状态决策之间等待 200 ms。采样不含初读。返回延迟从本机收到测试页绘制报告算至收到携带结果的 HTTP 请求，不是物理屏幕显示延迟。

| 策略 | HTTP 请求 | 电脑工具 | 等待采样 | 返回延迟 | RPC 整轮 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 脚本化状态轮询 | 13 | 13 | 15 | 560.5 ms | 3,042.5 ms |
| V17 启动后等待 | 2 | 3 | 14.5 | 406 ms | 2,854.5 ms |
| V23 固定采样 | 2 | 2 | 14.5 | 413.5 ms | 2,885 ms |
| V23 自适应采样 | 2 | 2 | 9 | 668 ms | 3,099 ms |
| V23 自适应＋页面提示 | 2 | 2 | 9 | 399 ms | 2,861.5 ms |

V17 已经能避免反复请求模型。加入页面事件提示后，V23 相对固定采样的**采样次数中位数减少 37.93%**，不代表端到端同比提速。只有 5/6 次使用了提前提示，仍需要定时采样。**单纯降低采样频率反而更慢**，也可能漏掉短暂变化，因此默认仍使用固定间隔。另测 Windows 临时窗口（每种策略 6 次），采样次数中位数从 15 降至 8。这些次数不能当作 CPU 用量或云模型推理耗时。

[使用约束和示例](docs/computer-resources.md#one-shot-visual-wait-windows-fast-trial) · [回环测试](test/live/wake.live.ts)。完成安装后，在空闲 Windows 桌面使用独立 PowerShell 复测；改为 `LIVE_WAKE_EDGE=1` 测 Edge。遇到人工接管立即停止。

```powershell
$env:PI_QUICK_CLI = Join-Path (npm.cmd root -g) '@earendil-works/pi-coding-agent/dist/bundle/cli.js'
$env:LIVE_MACHINE = 'local'
$env:LIVE_WAKE = '1'
$env:LIVE_WAKE_FULL = '1'
$env:LIVE_WAKE_EDGE = '0'
npm.cmd run test:live -- test/live/wake.live.ts --maxWorkers=1 --bail=1 --reporter=verbose
```

### V24：核验当前动作时，提前检查下一个控件

已批准的 SAFE 工作流对符合条件的使用默认开启预检。只并行处理下一按钮的**只读条件**；在 `workflow` 内传 `pipeline:false` 可改为串行核验。下一步仍须重新检查就绪状态、派发前独立复核，动作完成后再核验两次。不会提前执行模型尚未输出完的指令。选项仅本次有效，不写进模板。下方数字测试时显式请求了预检，现在同一检查为默认行为。

真实 Pi RPC 和本机脚本化提供方，临时页面先填一次输入框、点击一次搜索，等待 160 ms 的延迟更新，再点击一次预览。Chrome 和 Edge 换序对照，每格 6 个样本，不含启动、夹具复位和清理。各方案均为 2 次提供方请求。Windows 另用双按钮临时窗口，结果延迟 340 ms，每种策略 6 个样本；耗时含新一轮初读，不经过 Pi RPC。

| 中位数 | 串行 | 提前检查 | 降幅 |
| --- | ---: | ---: | ---: |
| 浏览器，完整计划（`once`） | 858.5 ms | 695.5 ms | 18.99% |
| 浏览器，复用计划（`reuse`） | 821.5 ms | 727.5 ms | 11.44% |
| 浏览器，等量合并两组，每策略 12 次 | 846.5 ms | 706 ms | 16.60% |
| 应用上报结果就绪到点击预览，同一组合 | 205.5 ms | 139.5 ms | 32.12% |
| Windows UI Automation，复用计划 | 1,125 ms | 1,080.5 ms | 3.96% |

浏览器计时组有 24 次相邻步骤衔接机会，其中 23 次共用了一次就绪检查。**这是本机任务耗时，不是云模型提速。** 另测可循环画面计数器，6 次预期拦截均发生在派发前，14 次画面持续变化的点击和 12 次已确认滚动均通过。相同画面不能证明应用没有执行动作；保守策略可能阻止有意重复，也不是通用循环检测器。[使用边界](docs/computer-resources.md#read-only-lookahead-and-visual-loops-windows-fast-trial) · [工作流测试](test/live/workflow.live.ts) · [进展测试](test/live/progress.live.ts)

<details>
<summary>使用一次性本机测试夹具复测</summary>

完成安装后使用独立 PowerShell，保持桌面空闲。改为 `LIVE_WORKFLOW_EDGE=1` 测 Edge。计数器设 `LIVE_PROGRESS=1`，仅运行 `test/live/progress.live.ts`（Edge 加 `LIVE_PROGRESS_EDGE=1`）。原生窗口设 `LIVE_WORKFLOW_NATIVE=1` 和 `LIVE_PIPELINE=1`，仅运行 `test/live/native-flow.live.ts`。遇到人工接管立即停止。

```powershell
$env:PI_QUICK_CLI = Join-Path (npm.cmd root -g) '@earendil-works/pi-coding-agent/dist/bundle/cli.js'
$env:LIVE_MACHINE = 'local'
$env:LIVE_PIPELINE = '1'
$env:LIVE_WORKFLOW = '1'
$env:LIVE_WORKFLOW_FULL = '1'
$env:LIVE_WORKFLOW_EDGE = '0'
npm.cmd run test:live -- test/live/workflow.live.ts --maxWorkers=1 --reporter=verbose --bail=1
```

</details>

### 连续阅读三条详情：把模型往返和本地执行分开

真实 Pi RPC、Codemode、临时 Chrome 和本机 OCR，**模型提供方为脚本化响应**。三种策略各 3 轮，轮换顺序，9/9 个任务、27/27 次可信点击及对应完成事件均核验通过。三组都使用 V14，区别在于怎样组织调用。

| 指标 | 逐条调用 | 一段脚本循环调用 | 一次批量扫描 |
| --- | ---: | ---: | ---: |
| 主操作区间的电脑工具调用 | 6 | 6 | **2** |
| 主操作中途模拟提供方请求 | 2 | 0 | **0** |
| 含初读的本地取图帧数 | 21 | 21 | **17** |
| OCR 调用 | 12 | 12 | **8** |
| 首个主工具启动到最后一个主工具返回 | 8.508 s | 8.293 s | **6.623 s** |
| 首次模拟请求至验收，含浏览器启动 | 13.457 s | 13.423 s | **11.839 s** |
| 含测试进程准备与退出 | 19.268 s | 19.251 s | **18.420 s** |

批量方案的主操作耗时比逐条调用低 **22.15%**，比手写循环低 **20.13%**。算入浏览器启动，相对逐条调用的降幅为 **12.02%**；再计入测试进程准备和退出则为 **4.40%**。手写循环也能消除两次中途请求。**这些结果不是云模型推理延迟、计费次数或真实办公任务的提速承诺。** [逐轮数据、失败案例和复测命令](docs/benchmarks/v14.zh-CN.md)

## 运行与复测

本分支保留上游包名，**`pi install npm:pi-agent-computer-use` 安装的是上游版**。试用这里的实验功能，请在 Windows PowerShell 使用 Node.js 24 和已安装的 [Pi](https://pi.dev/)，只加载这一个副本：

```powershell
git clone https://github.com/liuzhihaotina/pi-skydive.git
cd pi-skydive
npm ci --ignore-scripts --no-audit --no-fund
node scripts/fetch-runtime.mjs
$env:PI_COMPUTER_USE_FAST = '1'
pi.cmd --no-session --no-extensions -e builtin:tool-search -e builtin:codemode -e .\src\index.ts --tools +codemode --no-skills --skill .\skills\computer-use\SKILL.md --no-mcp --no-context-files
```

- 启动后先用 `/computer-mode` 核对权限，建议用 `/computer-mode safe` 在一次性窗口体验。快速模式不授予额外权限。启用急停时，1 秒内连续按 3 次 Esc 停止输入。SAFE 是窗口所有权限制，不是操作系统沙箱。
- 快速模式在本地 Windows 上检测到桌面输入时钟变化时会暂停、取消旧动作并等待。桌面连续约 2 秒没有新输入后会自动恢复，并要求 Agent 重新读取窗口；不会重放被中断或结果不明的动作。若无法确认空闲，会保持暂停，也可输入 `/computer-mode` 手动恢复。这里只读取 Windows 最后输入时间戳，不读取按键或指针历史。Esc 连按三次急停仍需手动恢复。
- `PI_COMPUTER_USE_FAST=1` 开启实验工具；关闭它不等于回退所有底层修复。`/computer-stats` 展示最近一次已结束任务的时间、工具占用和调用间隙；间隙还可能包含调度、网络、其他工具和用户等待。
- **`PI_COMPUTER_USE_FAST=1` 是什么：** 它是启动 Pi 时的进程环境变量，不是 Pi 的斜杠命令，也不是 YOLO 开关。它只启用快速试用工具，不授予额外窗口权限，也不改变 SAFE。必须在启动 `pi` 的同一 PowerShell 中提前设置；它只对从该终端启动的进程生效。若要对当前 Windows 用户持久化，执行 `[Environment]::SetEnvironmentVariable('PI_COMPUTER_USE_FAST','1','User')`，然后退出并重新打开 Pi。在某个终端设为 `'0'` 可关闭该终端的启动开关。匹配的 `pi-skydive-dev.json` 开发配置会让快速模式默认开启；显式 `PI_COMPUTER_USE_FAST=0` 可覆盖它。
- **新机器或新会话：** 先克隆仓库并执行上面的安装准备命令，再在该 PowerShell 中设置 `$env:PI_COMPUTER_USE_FAST='1'` 后启动新的 Pi 进程；或设置用户环境变量后重新打开 Pi。已在运行的 Pi 不会读取终端后来修改的环境变量，环境变更需要重启；源码更新用 `git pull --ff-only` 后重启，或使用可选开发配置的空闲重载。默认安全优化不需要开发配置或额外功能开关。启动后用 `/computer-mode` 确认当前为 SAFE；只有用户本人可以输入 `/computer-mode yolo`。
- 快速模式下默认启用推荐的非特权性能优化：兼容模型的单步降档、精确历史截图去重、工作流预检查与视觉循环检测。它们不增加任何权限。启动前设置 `PI_COMPUTER_USE_PACE=0`、`PI_COMPUTER_USE_HISTORY=0` 或 `PI_COMPUTER_USE_WORKFLOW=0` 可对该进程关闭；`/computer-pace off` 与 `/computer-history off` 可关闭前两项的本会话选项。审批前流式预检和列表滚动仍需明确开启。
- 已有个人窗口的 `computer_scan` 仅支持在已有权限和认领条件下读取指定区域；连续预览只对本会话打开的临时页面生效。不要批量执行登录、发送、付款、授权或其他账号变更。OCR 结果可能有误，重要数字应对照原图。
- 本会话已新开一个符合条件的窗口时，在 Pi 输入 `/computer-quick on`，再单独输入 `往下滚动`、`再滚一点`、`上一个标签页` 或 `放大页面`。用 `/computer-quick off` 关闭。默认不开启，闲置 120 秒失效，不控制已有个人窗口。切标签和临时视口缩放只支持受控的临时浏览器。
- 需要边等待边观察时，对符合条件的自有窗口使用 `computer_read`，指定 `views:["image","sense"]` 或 `views:["page-image","sense"]`。`computer_sense` 只返回事件，不产生新的输入权限。重新读取窗口会结束观察，效果不明时不要重发。
- 流式预检**默认关闭**。只在可信会话中使用非敏感测试数据，在上述启动命令之前设置 `$env:PI_COMPUTER_USE_STREAM = '1'`。对已授权图像的本机 OCR 可能在工具最终审批**之前**启动，但不提前执行输入或返回识别结果。不希望提前处理图像就不要开启。
- 快速模式下工作流默认启用；启动前设置 `$env:PI_COMPUTER_USE_WORKFLOW = '0'` 可关闭。它仍要求 SAFE、自有会话窗口和每次运行的明确授权。模板仅适用于当前会话、原窗口和原文档，不是通用宏录制器，也不授权任何敏感操作。符合条件的流水线预检默认开启；在 `workflow` 内传 `pipeline:false` 可改为串行核验。
- 连续读取**默认关闭**。启动前设置 `$env:PI_COMPUTER_USE_LIST = '1'` 才能使用 `computer_scan.list`。不会点击、打字或打开详情。已有原生窗口的滚动还需要用户单独指定一次性的区域和向下滚动预算；这部分权限逻辑用模拟驱动验证，未在个人账号上实测。
- [单次推理降档](docs/computer-resources.md#one-step-reasoning-pace-windows-fast-trial)可在空闲时用 `/computer-pace status`、`/computer-pace on` 和 `/computer-pace off` 查看或切换。快速模式下，兼容模型按声明执行单个简单视觉后续时默认开启。`PI_COMPUTER_USE_PACE=0` 可在启动时移除该选项。
- `/computer-history status` 查看截图处理策略。快速模式下默认 `exact`，可用 `/computer-history off` 关闭本会话选项；`PI_COMPUTER_USE_HISTORY=0` 可移除入口，`compact` 需明确设置。历史局部图和编号不能用于定位输入。
- 对于可信的本地开发目录，[可选的开发配置](docs/computer-resources.md#local-development-profile-and-idle-reload)支持通过类型检查后在空闲时重载。`/skydive status` 查看已加载的代码指纹、功能开关和监视状态。
- 本地 `npm run typecheck` 和 **69 个相关测试文件的 2,061 项单测**通过。V18 的 Chrome 原回归两次在计划发出前记录到意外鼠标移动，无输入调用的对照也能复现。将浏览器启动页与测试页分开后，6 个用例均通过。V20 的 Edge 真机检查只完成了一部分。这不是全仓 CI 或全部软件兼容性证明。Windows 原生后台坐标点击仍可能返回 `unknown`，不能把浏览器成功当作该问题已解决。

### 长期日常使用：配置一次

如果某台机器把这份仓库作为日常 Pi 的 Computer Use 包，只配置 **一次**，以后无需每次启动都设置 `PI_COMPUTER_USE_FAST`：

1. 在 `~/.pi/agent/settings.json` 中把 Computer Use 的包路径指向这个本地仓库，并确保**只有一份** Computer Use 副本。保留你原有的其他设置和凭据，不要用下面的片段覆盖整个文件：

```json
{
  "packages": ["D:/你的路径/pi-skydive"],
  "defaultTools": ["+codemode"]
}
```

2. 在 `~/.pi/agent/pi-skydive-dev.json` 写入该仓库的绝对路径：

```json
{
  "root": "D:/你的路径/pi-skydive",
  "watch": true,
  "list": true,
  "workflow": true,
  "stream": "serial"
}
```

3. 之后直接启动普通的 `pi` 即可：它读取这个本地包和匹配的开发配置，快速模式自动开启，**不需要再设置 `PI_COMPUTER_USE_FAST=1`**。如果 Pi 进程此前已经打开，先结束当前电脑任务，再在空闲的交互会话执行 `/reload`，或退出并重启 Pi。重载会重新读取设置、包源和这个扩展；聊天记录仍在，但临时窗口认领、截图引用、内存中的工作流模板等会重置。在另一终端后设环境变量不会影响已运行的进程；如果旧进程环境里显式设置了 `PI_COMPUTER_USE_FAST=0`，它会覆盖开发配置，需要从取消该变量或设为 `1` 的终端重新启动。用 `/computer-mode` 和 `/skydive status` 核实。
