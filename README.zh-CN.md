# Pi Skydive

[English](README.md) | **简体中文**

Pi Skydive 是 [Pi](https://pi.dev/) 的 Windows 桌面与浏览器自动化实验分支。模型负责理解任务、选择目标和处理例外；本地执行器负责等待、操作和核验，减少重复截图、控件树遍历和模型往返。

本项目基于 **Alex Shpunt** 的 [Pi Agent Computer Use](https://github.com/alexshpunt/pi-agent-computer-use) 二次开发，起点是上游 `develop` 的 [8e40463](https://github.com/alexshpunt/pi-agent-computer-use/commit/8e40463950e6c4a95d81948f5d2d87ee001de9a8)。保留原项目的提交历史、版权声明和 [MIT 许可证](LICENSE)。感谢原作者和贡献者。

**后续我愿意向原作者仓库提交 Pull Request（PR）**，优先将纯截图性能优化、避免重复输入等通用改动拆成独立的小型 PR，附上复现步骤、回归测试和性能数据，并根据上游维护者的反馈调整。当前实验结果不代表上游已合并或认可这些改动。

> 本项目并非 Skydive 官方实现，也没有与 Skydive 进行直接性能对比。

[优化清单](#优化清单) · [性能对照](#性能对照) · [运行与复测](#运行与复测) · [逐轮数据](docs/benchmarks/v14.zh-CN.md) · [工具接口](docs/computer-resources.md) · [上游说明](README.md#upstream-readme)

## 优化清单

V1–V15 是本分支的开发阶段，不是上游的 npm 版本号。分析文字、定位控件和获得输入权限是三件不同的事。识别不确定时停止，不把“驱动已送达”当作业务成功。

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
| V15 | [核验滚动方向](src/scroll-motion.ts)、[识别矛盾回执](src/action-capability.ts)、[检测桌面活动并中止旧动作](src/desktop-takeover.ts) | 原生滚动 24/24、浏览器滚动 8/8 与独立日志一致。接管检查使用系统输入时间戳，不是持续监控全局键鼠。 |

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
- `PI_COMPUTER_USE_FAST=1` 开启实验工具；关闭它不等于回退所有底层修复。`/computer-stats` 展示最近一次已结束任务的时间、工具占用和调用间隙；间隙还可能包含调度、网络、其他工具和用户等待。
- 已有个人窗口的 `computer_scan` 仅支持在已有权限和认领条件下读取指定区域；连续预览只对本会话打开的临时页面生效。不要批量执行登录、发送、付款、授权或其他账号变更。OCR 结果可能有误，重要数字应对照原图。
- 本地 `npm run typecheck` 和 **57 个相关测试文件的 1,043 项单测**通过，另有 4 个旧功能真机回归文件通过。这不是全仓 CI 或全部软件兼容性证明。Windows 原生后台坐标点击仍可能返回 `unknown`，不能把浏览器成功当作该问题已解决。
