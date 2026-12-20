# Pi Skydive

**Pi 的 Windows 桌面与浏览器自动化实验分支。** 目标是减少重复截图、控件树遍历和模型往返，让本地执行器完成已获授权、可以明确核验的步骤。模型仍负责理解任务、选择目标和处理例外。

本项目基于 **Alex Shpunt** 的 [Pi Agent Computer Use](https://github.com/alexshpunt/pi-agent-computer-use) 二次开发，起点是上游 `develop` 的 [8e40463](https://github.com/alexshpunt/pi-agent-computer-use/commit/8e40463950e6c4a95d81948f5d2d87ee001de9a8)。保留原项目的提交历史、版权声明和 [MIT 许可证](LICENSE)。感谢原作者和贡献者。

**后续我愿意向原作者仓库提交 Pull Request（PR）**，优先将纯截图性能优化、避免重复输入等通用改动拆成独立的小型 PR，附上复现步骤、回归测试和性能数据，并根据上游维护者的反馈调整。当前实验结果不代表上游已合并或认可这些改动。

> **Upstream:** This is an independent experimental fork of [alexshpunt/pi-agent-computer-use](https://github.com/alexshpunt/pi-agent-computer-use). I’m happy to contribute generally useful changes back upstream as focused pull requests with tests and reproducible benchmarks. This is not an official Skydive implementation or a benchmark against Skydive.

[优化清单](#优化清单) · [性能对照](#性能对照) · [运行与复测](#运行与复测) · [逐轮数据](docs/benchmarks/v14.md) · [工具接口](docs/computer-resources.md)

## 优化清单

V1–V14 是本分支的开发阶段，不是上游的 npm 版本号。分析文字、定位控件和获得输入权限是三件不同的事。识别不确定时停止，不把“驱动已送达”当作业务成功。

| 阶段 | 改动 | 实测或能力边界 |
| --- | --- | --- |
| V1 | [原生截图](src/computer-resources.ts)保持 `image` 模式，后续不再补采 UI Automation（UIA）控件树；[不确定输入保护](src/session.ts)禁止猜测性重发 | 复杂窗口每次后台按键的完整 UIA 请求从 2 次降为 0，视口从 3 次降为 0。`full` 仍保留控件信息。 |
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

- V1 计时包括身份检查、按键、采样和图像差异回执，不含首张图。真正发键只从 9.1 降至 8.7 ms，主要收益是省掉多余的控件树遍历。
- V2 使用有动画、搜索框和 280 个链接的本机页面，不含公网加载。V4 含 340 ms 模拟结果等待。V9 对照只在测试输入框禁用输入法，未修改系统输入法。
- V14 的两个方案共用同一张截图，不含初读；首次批量调用含 OCR 冷启动为 1,030.5 ms。正式样本各核对 60 个标签，不代表任意密集中文页面的识别率。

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

批量方案的主操作耗时比逐条调用低 **22.15%**，比手写循环低 **20.13%**。算入浏览器启动，相对逐条调用的降幅为 **12.02%**；再计入测试进程准备和退出则为 **4.40%**。手写循环也能消除两次中途请求。**这些结果不是云模型推理延迟、计费次数或真实办公任务的提速承诺。** [逐轮数据、失败案例和复测命令](docs/benchmarks/v14.md)

## 运行与复测

本分支保留上游包名，**下方原项目的 npm 命令安装的是上游版**。试用这里的实验功能，请在 Windows PowerShell 使用 Node.js 24 和已安装的 [Pi](https://pi.dev/)，只加载这一个副本：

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
- 本地 `npm run typecheck` 和 **52 个相关测试文件的 946 项单测**通过，另有 4 个旧功能真机回归文件通过。这不是全仓 CI 或全部软件兼容性证明。Windows 原生后台坐标点击仍可能返回 `unknown`，不能把浏览器成功当作该问题已解决。

---

## 上游项目说明 · Upstream README

以下保留原作者的项目介绍。演示、包版本、CI 徽章和上游安装说明均来自 [Pi Agent Computer Use](https://github.com/alexshpunt/pi-agent-computer-use)，不是本分支的发布记录。

<p align="center">
  <img src="assets/banner.png" alt="Pi Agent Computer Use" width="100%">
</p>

<h2 align="center">Pi Agent Computer Use</h2>

<p align="center">Lets your Pi agent use Windows apps and browsers: it reads the window, clicks, types, draws and checks what happened.</p>

<div align="center">

[![npm version](https://img.shields.io/npm/v/pi-agent-computer-use)](https://www.npmjs.com/package/pi-agent-computer-use)
[![npm downloads](https://img.shields.io/npm/dm/pi-agent-computer-use)](https://www.npmjs.com/package/pi-agent-computer-use)
[![CI status](https://github.com/alexshpunt/pi-agent-computer-use/actions/workflows/ci.yml/badge.svg?branch=develop)](https://github.com/alexshpunt/pi-agent-computer-use/actions/workflows/ci.yml)
[![MIT license](https://img.shields.io/npm/l/pi-agent-computer-use)](./LICENSE)

</div>

<div align="center">

[![Pi package](https://img.shields.io/badge/pi-package-6b4fbb)](https://pi.dev/packages/pi-agent-computer-use)
[![Works with Pi Agent IDE](https://img.shields.io/badge/works%20with-Pi%20Agent%20IDE-2f7d4a)](https://github.com/alexshpunt/pi-agent-ide)
[![Platform: Windows and WSL](https://img.shields.io/badge/platform-Windows%20and%20WSL-0078d4)](#platforms)

</div>

Ask your agent to do something on your computer, for example "open Paint and draw a house", "fill in this form in my browser" or "check what the settings window says". It finds the window, reads its controls and screenshot, acts, and reads it again to see whether it worked.

## Demo: an agent paints a picture in GIMP

<p align="center">
  <img src="images/gimp-demo/timelapse-preview.webp" alt="Time-lapse of a Pi agent painting a cartoon robot at a computer in GIMP, with the reference picture in the corner" width="100%">
</p>

We give a Pi agent [this reference picture](assets/draw_task.png) and an empty canvas in GIMP on another Windows machine, and ask it to paint a copy. It paints every mark itself with GIMP's tools: filled selections, soft shading inside them, tapered pen strokes for the line art, hatching and hand-drawn lettering. Along the way it compares its canvas with the reference and fixes the biggest differences. The animation above is a 61-minute run of `gpt-6.1-sol`, sped up about 120 times.

We run it with different models. Click a painting to see it next to the reference and watch the full time-lapse:

<!-- gimp-gallery:start -->

<table>
<tr>
<td align="center" width="33%"><a href="demo/gimp-painting/gallery/README.md#deepseek-flash-2026-11-01"><img src="demo/gimp-painting/gallery/deepseek-flash-2026-11-01/painting.jpg" width="280" alt="Painting by deepseek/deepseek-flash"></a><br><b>deepseek-flash</b><br>82 min · $0.34</td>
<td align="center" width="33%"><a href="demo/gimp-painting/gallery/README.md#claude-haiku-5-5-2026-11-02"><img src="demo/gimp-painting/gallery/claude-haiku-5-5-2026-11-02/painting.jpg" width="280" alt="Painting by anthropic/claude-haiku-5-5"></a><br><b>claude-haiku-5-5</b><br>27 min · $0.33</td>
<td align="center" width="33%"><a href="demo/gimp-painting/gallery/README.md#claude-opus-5-5-2026-11-02"><img src="demo/gimp-painting/gallery/claude-opus-5-5-2026-11-02/painting.jpg" width="280" alt="Painting by anthropic/claude-opus-5-5"></a><br><b>claude-opus-5-5</b><br>78 min · $5.04</td>
</tr>
<tr>
<td align="center" width="33%"><a href="demo/gimp-painting/gallery/README.md#gpt-61-sol-2026-11-02"><img src="demo/gimp-painting/gallery/gpt-6.1-sol-2026-11-02/painting.jpg" width="280" alt="Painting by openai-codex/gpt-6.1-sol"></a><br><b>gpt-6.1-sol</b><br>61 min · $1.05</td>
<td align="center" width="33%"><a href="demo/gimp-painting/gallery/README.md#gpt-61-terra-2026-11-02"><img src="demo/gimp-painting/gallery/gpt-6.1-terra-2026-11-02/painting.jpg" width="280" alt="Painting by openai-codex/gpt-6.1-terra"></a><br><b>gpt-6.1-terra</b><br>14 min · $0.25</td>
</tr>
</table>

<!-- gimp-gallery:end -->

The agent follows a [painting skill](demo/gimp-painting/skill/SKILL.md) that breaks the work into stages and gives it a tested GIMP toolkit. [demo/gimp-painting](demo/gimp-painting/README.md) has the prompt and the script that sets up the machine, records the screen and makes the time-lapse, so you can repeat the run with another model or picture.

## Summary

Pi Agent Computer Use gives the [Pi coding agent](https://pi.dev/) one interface for every Windows app, browsers included. The agent finds a window, reads its accessibility tree and screenshot, and then types, clicks, drags or runs a browser action. Input always targets the latest thing the agent saw, and every result says what was delivered and what is still unknown.

| Work                                   | How                                                                         |
| -------------------------------------- | --------------------------------------------------------------------------- |
| Find windows, apps and displays        | Search or Read `computer:machine/local/windows`, `/apps` and `/displays`     |
| See a window                           | Read `computer:window/...` for its UI tree, short element hints and a screenshot |
| Act on what it saw                     | `computer_click`, `computer_type` and the other input tools on the window, by ref, locator or point |
| Work in web pages                      | Playwright snapshots and actions in browsers it opens or attaches to        |
| Check the result                       | `computer_wait`, change lists and fresh Reads                          |
| Work away from your desktop            | Windows Sandbox, isolated agent sessions and other machines over SSH        |

Native capture and input come from our fork of [Cua Driver](https://github.com/trycua/cua), [alexshpunt/cua](https://github.com/alexshpunt/cua). It adds the Windows features computer use needs and upstream doesn't have yet: held brush paths, key holds, input timelines with pen pressure, window management, strict UI Automation actions, pausing while you use the mouse and more. [FORK.md](https://github.com/alexshpunt/cua/blob/pi-computer-use/FORK.md) lists them all. [Playwright](https://playwright.dev/) handles web pages.

### With Pi Agent IDE or without it

Every action has its own tool with typed fields: `computer_open`, `computer_click`, `computer_type`, `computer_wait`, `computer_browser` and so on. They stay out of the tool list until the agent looks for them with `tool_search`, so a session that never touches the computer pays nothing for them.

If you have [Pi Agent IDE](https://github.com/alexshpunt/pi-agent-ide), looking goes through its `read`, `search` and `delete` tools, so the agent uses the same tools for files and windows, and the results show up in the IDE's tool panels. Without the IDE, computer use adds `computer_read`, `computer_search` and `computer_delete` instead. Both modes take the same addresses and work from Codemode scripts. Pi Agent IDE projects its Read and Search values for scripts; standalone tools return their own values. Each Pi session picks the mode itself, so you don't configure anything. Computer-address help in the shared tools loads on demand too; [Computer resources](docs/computer-resources.md) explains discovery.

### YOLO and Safe mode

Computer use is built for an agent you trust with your desktop. In YOLO mode, the default, the agent can read and operate any window you point it at, read whole displays, attach to browsers that are already running and start programs by path. You get the most out of it this way.

YOLO also means the agent can click and type anywhere you could. If a misclick would fuck up something you care about, switch to Safe mode with `/computer-mode safe`, or give the agent a sandbox. In Safe mode the agent only sees and touches windows it opened itself, and it can't read displays or start arbitrary programs. Safe mode is an ownership policy for this extension, not an OS security boundary. It does not restrict shell tools, files, networking, the clipboard, shared application state or what an authorized app can do.

### UI structure and screenshots

A window Read returns the app's UI Automation tree: roles, names, values, enabled state and bounds. Each element gets a short hint such as `1:a`, and the hints are drawn on the screenshot too, so the agent can point at a button by its hint instead of guessing coordinates.

From there the agent can:

- search the tree of an observation without capturing again;
- inspect, scope or highlight one element, or read its full text;
- ask for only the `image`, only the `ui`, or both (`full`);
- see what each action changed: the UI rows, and a small picture of the window or page with the changed areas outlined and numbered, the one at the input first, plus enlarged before/after crops of them;
- read only what changed since the last read with `changes`;
- run `ocr` on canvases and games, or `regions` for icons and text areas found by Cua perception;
- name a viewport, a rectangle of a window such as a game canvas, with `computer_view`: it shows that part at the window's own resolution, follows the window, takes clicks at points of its image and reports what changed only there;
- crop one element at full resolution;
- record a short sequence of frames with `computer_record` to watch an animation or a progress bar, then pick the frames it needs;
- watch a window or a viewport in the background while acting on it, such as panning a panorama by dragging: each action's receipt names the frames it covered, and stopping returns a contact sheet with the actions marked, change statistics and the frames as files;
- read a window's `state` to see whether the app is hung and how much memory it uses.

### Input

Input goes to a window by its address and targets an element by a ref from the latest read, a Playwright locator, or a point. It can:

- type literal text, press keys and chords, and hold several keys at once;
- click, double and triple click with any button, right-click, hover and scroll by wheel detents;
- drag in straight lines or draw continuous brush strokes through many points;
- run a timeline of timed key, button, mouse and pen events, with raw relative mouse motion for pointer-locked apps and pen pressure and tilt;
- invoke, select or set values through UI Automation, and open menu items by their labels.

Input goes to the agent's window in the background, so your pointer and focus stay put and several agents can work at once. What the agent sees as an element it presses through UI Automation. Points, keys, text and drags go to the window's handle as window messages, with modifiers held only in that window's own key state. An app can ignore such messages; the agent then repeats the action with the focus taken for that one action, and the tool does so by itself where the driver knows the window needs it (WPF and XAML pointer input, Blender). Foreground input brings its window to the front and runs at once, even while you use the computer. On Windows, automatic foreground return requires supported evidence that the receiver read every inserted event. Hover and foreground coordinate scrolling do not automatically restore focus or move the pointer back. Receipts report uncertainty without replaying input. To keep foreground UI work off the human desktop, use a sandbox or an isolated session.

Press Escape three times within a second to stop agents on your desktop that have the shortcut enabled. Their input stops at once, and they refuse to act until you run `/computer-mode safe` or `/computer-mode yolo` in their sessions. An agent's own Escape doesn't count. Sandboxes and isolated sessions keep running.

The shortcut is enabled by default. Open `/computer-settings` to change it globally or for a trusted project. Restart Pi and reconnect remote machines for the change to take effect. The setting applies to local and connected human desktops in this Pi session; disabling it removes their triple-Escape emergency stop.

Several Pi sessions can use the same desktop. Their actions take turns: a string one agent types or a drag it makes finishes before another agent's next action starts.

### Results and checks

Every action returns a receipt. `delivered` means it went through, `refused` means nothing was sent, and `unknown` means it may have reached the app, so the agent reads again before doing anything else instead of repeating it. Each action also says what it changed in the window, or that nothing changed, so the agent sees the effect without reading the window again. `computer_wait` waits for UI conditions or checks them once. In Codemode the receipts are plain objects, so a script chains actions and branches on `outcome` without parsing text.

### Browsers and apps built on them

Web pages go through Playwright, with aria snapshots, element refs, locator actions and Playwright's waiting. The agent can:

- open its own Chrome, Edge or Firefox with a throwaway profile, or with a persistent agent profile for sites that need a login;
- attach to a Chrome or Edge that is already running, including your own profile if you let it;
- attach to browsers inside Electron, CEF and WebView2 apps, and to VS Code's built-in browser through the included Pi Browser Bridge;
- switch tabs, answer JavaScript dialogs, upload and download files, run page code and read the console and network log.

The browser's toolbar, tabs and system dialogs are still ordinary windows, so the agent can use native input there as well.

### Sandboxes, sessions and other machines

- Windows Sandbox gives agents a disposable Windows desktop with a real mouse and networking enabled. Windows runs one per machine, so all agents on the machine share it: each sees only the apps it starts there, their clicks, drags and keys take turns, and each agent's windows show as live tiles on the desktop of the sandbox's machine, also when Pi runs elsewhere. Screen zones, which give each agent its own part of the sandbox screen (up to four agents), are off unless `.pi/computer-use.json` sets `"sandbox": {"zones": true}`. The sandbox stops 10 minutes after its last agent leaves. The extension maps its runtime and control files read-only and a private output folder writable. Requested imports are read-only unless `writable` is set; `export` is writable.
- Sandbox setup turns Smart App Control off only inside the disposable guest. The driver requires a bearer token, and the identity service requires mutual proof. Their traffic crosses temporary guest ports and host-loopback relays.
- An isolated agent session is a temporary Windows user session on the same machine with its own desktop, clipboard and keyboard. It has no pointer device, so clicks and drags often don't reach apps there. Several can run at once. Its network policy allows ingress and egress. Runtime and control files go into the temporary user's private workspace; user folders are not shared automatically. Each session streams its windows and the agent's cursor to a loopback hub on its host machine, and the machine shows them as live tiles on the human's desktop, under all windows; Ctrl+Alt+Space raises them over all windows ([Session tiles](docs/session-tiles.md), [Session window streams](docs/session-streams.md)).
- In verified Windows checks, their foreground UI stayed off the human desktop. This is desktop separation, not hostile-code containment or protection from a local administrator.
- Browsers the agent opens use throwaway profiles that get deleted when the session closes.
- Another Windows machine can be controlled over its existing SSH connection, with WSL or without it. A machine without WSL runs the driver through a small helper in the signed-in user's desktop session. Temporary loopback listeners, SSH forwards and a user-only named pipe carry control traffic; the extension does not configure a new externally reachable host listener ([Other machines](docs/setup.md#other-machines)).

### Files, clipboard and recordings

Each session has its own folder on the controlled machine for files an app opens or saves. In YOLO mode the agent can also read and write the clipboard, record the screen to video, and record what the machine plays, optionally with a transcript.

### Computer visuals

The agent's cursor carries the Pi session's name, or the project folder's name until the session has one, so you can tell agents apart. A card beside each action names it and shows the text being typed, except into password fields.

Open `/computer-settings` to change the access mode, Escape stop, screenshot settings and visual preferences. Choose Project or Global first. Global settings apply across projects, while settings in a trusted project override individual global values. Select `inherit` to clear an override; for numeric values, enter `inherit`. The selected setting shows its effective value and source. Global preferences are stored in the Pi agent directory as `computer-use-settings.json`; project preferences are stored in `.pi/computer-use-settings.json`. A mode selected with `/computer-mode` remains in effect on its session branch, even when a scoped default differs. Existing session-branch visual preferences remain the fallback where no scoped value is set. An existing `.pi/computer-use.json` `escapeStop` remains a project override until changed in the panel. Screenshot changes affect future captures. A preview shows the final operation image; it does not prove delivery to a model.

Herdr Settings > Pi extensions > Computer Use edits the same files as `/computer-settings`, globally or for a trusted project, without a running session. Changes there apply after Pi reloads (the Triple Escape stop after a restart). Where the running session holds its own mode or visual preference, the page says so beside the setting.

## Platforms

Computer use works on Windows 11 x64, with Pi running on Windows itself or in WSL, on the same machine or on another one over SSH. Linux and macOS aren't supported: window control there isn't verified, so no runtime ships for them and computer use refuses with a clear message. Some features need more: Windows Sandbox needs a Windows edition that has it, and isolated sessions need Windows 11 24H2 or newer.

The extension uses our [Cua Driver fork](https://github.com/alexshpunt/cua), whose driver also targets Linux and macOS. Support for those desktops may be possible, but it needs integration and validation, including for features currently specific to Windows. Contributions and testing on other platforms are very welcome. Please [open an issue](https://github.com/alexshpunt/pi-agent-computer-use/issues), share your findings, or send a pull request.

This is experimental and changes often, so interfaces and behavior may still move around.

## Installation

Install [Pi](https://pi.dev/) on Windows or in WSL, then install the package:

```bash
pi install npm:pi-agent-computer-use
```

Or install it directly from GitHub:

```bash
pi install git:github.com/alexshpunt/pi-agent-computer-use
```

To try it for one session without changing your settings:

```bash
pi -e npm:pi-agent-computer-use
```

The package carries the Windows Cua Driver runtime, so there's nothing else to download. An install from GitHub downloads the same pinned runtime once on first use. If you want the shared Read, Search and Delete tools, install [Pi Agent IDE](https://github.com/alexshpunt/pi-agent-ide) too:

```bash
pi install npm:pi-agent-ide
```

Pi packages run with your full system permissions, and this one drives your desktop. Read the code before you install it.

### Optional parts

Window control works right after the install. The driver, Windows Node and remote browser worker are prepared automatically when needed. Optional parts are extra downloads installed with `/computer-setup`:

| Part                  | What it's for                                                                                  |
| --------------------- | ---------------------------------------------------------------------------------------------- |
| `firefox`             | Playwright's own Firefox build. Chrome and Edge work without it.                               |
| `perception`          | The `regions` view. About 420 MB, and its icon detector is AGPL-3.0.                           |
| `mxc`                 | Isolated agent sessions. Needs Windows 11 24H2 or newer.                                       |
| `vscode-bridge`       | VS Code's integrated browser.                                                                  |

Add a machine name to install a part there, for example `/computer-setup perception lab`. Everything goes into your Windows user's own folders, and every download is checked against a pinned SHA-256. If a task needs an optional part you do not have, the agent asks before installing it. A configured remote machine is prepared automatically on first use and when the package changes.

### Unsigned binaries

The Windows binaries aren't code-signed. Signing certificates are hard to get for a solo developer, and a fork of someone else's code doesn't qualify for the free open source programs. Started from WSL, they don't get a SmartScreen prompt, but antivirus, Smart App Control or company policy can still block them. Every file is checked against its pinned SHA-256 before it runs.

## Commands

| Command                          | Effect                                                   |
| -------------------------------- | -------------------------------------------------------- |
| `/computer-settings`             | Open the unified Computer Use settings panel            |
| `/computer-mode safe\|yolo`      | Switch between Safe and YOLO; also turns computer use on again after Escape stopped it |
| `/computer-setup PART [MACHINE]` | Install an optional part; without a part it lists them   |

## Feedback and contributions

I use this every day on real tasks, but I can only test the machines, apps and workflows I have. If something breaks or doesn't fit how you work, [open an issue](https://github.com/alexshpunt/pi-agent-computer-use/issues) or start a [discussion](https://github.com/alexshpunt/pi-agent-computer-use/discussions). Bug reports, ideas, questions and pull requests are all welcome.

## Documentation

| Document                                                  | Contents                                                              |
| --------------------------------------------------------- | --------------------------------------------------------------------- |
| [Computer resources](docs/computer-resources.md)          | The agent guide `docs:computer`: rules the tool fields do not give   |
| [Operating skill](skills/computer-use/SKILL.md)           | How the agent observes, plans, acts and verifies                      |
| [Complete input](docs/complete-input.md)                  | Keys, pointer, drags, sequences and their limits                      |
| [Semantic actions](docs/semantic-actions.md)              | UI Automation invoke, select and set value                            |
| [UI resources and hints](docs/ui-resources.md)            | The native UI tree, hints and local UI operations                     |
| [Window zoom and display detail](docs/native-detail.md)   | Readonly detail from the latest overview                              |
| [Temporal capture](docs/temporal-capture.md)              | Frame sequences and their timing                                      |
| [Minimized windows](docs/minimized-windows.md)            | How a read of a minimized window gets fresh pixels, and its side effects |
| [Selected displays](docs/selected-displays.md)            | Monitor discovery and display reads                                   |
| [Image guides](docs/image-guides.md)                      | Coordinate grid and last-action marks                                 |
| [Native visuals](docs/native-observability.md)            | Human controls, previews and presentation safety                       |
| [Bundled runtime](docs/bundled-runtime.md)                | Native runtime packages and platform boundaries                       |
| [Setup and modes](docs/setup.md)                          | Install, Safe and YOLO, runtime overrides and window lifetime         |
| [Releases](docs/releases.md)                              | Promotion, release candidates, publication and first-time setup       |

## License

[MIT](./LICENSE)
