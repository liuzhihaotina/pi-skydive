# Pi Skydive

**English** | [简体中文](README.zh-CN.md)

Pi Skydive is an experimental Windows desktop and browser automation extension for [Pi](https://pi.dev/). The model chooses targets and handles exceptions. A local executor waits for changes, performs authorized steps and checks the results, reducing repeated screenshots, accessibility tree walks and model round trips.

[Quick start](#quick-start) · [What changed](#what-changed) · [Benchmarks](#benchmarks) · [Per-run data](docs/benchmarks/v14.md) · [Tool reference](docs/computer-resources.md) · [Upstream README](#upstream-readme)

**Upstream:** This project builds on [Pi Agent Computer Use](https://github.com/alexshpunt/pi-agent-computer-use) by **Alex Shpunt**, starting at [8e40463](https://github.com/alexshpunt/pi-agent-computer-use/commit/8e40463950e6c4a95d81948f5d2d87ee001de9a8) on `develop`. It retains the original Git history, copyright notice and [MIT license](LICENSE). Thanks to Alex and the upstream contributors.

**Contributing back:** I’m happy to submit generally useful changes upstream as small, focused pull requests, starting with image-only capture and safeguards against duplicate input. I’ll include regression tests, reproduction steps and measurements, and adapt the changes to maintainer feedback. These experiments have not been endorsed or merged by upstream.

> Pi Skydive is an independent project, not an official Skydive implementation. The measurements below are not comparisons with Skydive.

## What changed

V1–V24 are development milestones, not upstream npm releases. Reading text or locating a control does not grant permission to click it. A `delivered` receipt confirms delivery, not that the application did what the user intended.

| Stage | Change | Results and limits |
| --- | --- | --- |
| V1 | Keep [native captures](src/computer-resources.ts) image-only after input. [Skip the foreground retry](src/session.ts) when a busy UIA pixel click reports an unverifiable effect without an explicit refusal. | Full UI Automation (UIA) walks per background keypress dropped from 2 to 0 for a complex window and from 3 to 0 for a viewport. `full` retains control information. |
| V2 | Return a compact, searchable DOM index and compare DOM changes for locator-based input. | On an animated test page, response text fell from 23,823 B to 3,616 B. Screenshot calls for fill and submit fell from 4 to 0. Point actions still support pixels. |
| V3 | Run 1–6 conditional steps in one document using [`computer_flow`](src/window-flow.ts). | The async job ID returned in 0.5 ms, but **completion and verification took 498.1 ms** (medians, 5 runs per strategy, including a 340 ms simulated delay). |
| V4 | Use writable edit controls, button invocation and lightweight window identity checks in [native flows](src/native-flow.ts). | UIA reads fell from 11 to 9 per three-step flow. Time from result availability to selection fell from 589 to 120.5 ms. |
| V5 | Check colors, templates, changes and frame stability [locally](src/visual-flow.ts). | 173.5 ms median from a green indicator to the app receiving a background Space keypress. 6/6 correct, no UIA walks. Not a mouse-click test. |
| V6 | [Reacquire a translated target](src/visual-locator.ts) only if it is unique, stationary and visible in a fresh frame. | After a 64 px shift, each run had 4 seconds to finish. Fixed coordinates succeeded 0/4 times and local search 4/4. Duplicates, renewed movement and stale frames blocked clicks. |
| V7 | [Observe regions in the background](src/visual-memory.ts) and return events instead of polling the model. | In one run, the caller could still see when a roughly 400 ms signal appeared and disappeared after waiting 1,450 ms. Of 11 frames, 4 captured key changes. |
| V8 | Detect the Windows **Open with** dialog, use a single-use ticket and verify the opened document with [`computer_popup`](src/windows-popup.ts). | One action per dialog in 3 real samples. Limited to an authorized local DOCX → WPS Office → Just once. No default-app changes or administrator approvals. |
| V9 | Verify text and narrowly repair omissions with [`computer_draft`](src/verified-draft.ts). Check both a new file and a completion label with [`computer_result`](src/output-watch.ts). | A verified 150-character write took 183.4 ms median. In a separate test the file was ready about 1.01 s before the UI; both signals were required. |
| V10 | [Choose a writer by control capability](src/auto-draft.ts) for Windows Edit, RichEdit, web inputs and supported editable regions. | WinForms, Chrome and Edge each ran 26 cases. Independent readback confirmed **78/78** writes. Refusals, app rewrites and lost focus were tested separately. |
| V11 | [Match painted shapes](src/visual-shape.ts) across moves, resizing and color changes. | Offline, resizing plus recoloring improved from 0/24 to 20/24. For translation alone, the original template scored 12/12 vs. 10/12 for shapes. Both paths remain available. |
| V12 | Locate printed labels and supported icons by Windows OCR and relative position with [`computer_vision`](src/visual-semantic.ts). Recheck the entire region before clicking. | Correct clicks in 9/9 Windows and 6/6 Chrome canvas cases; no clicks in 12 negative cases. |
| V13 | Select DOM, UIA or explicitly scoped visual input before dispatch with [`computer_route`](src/window-route.ts). Add [`/computer-stats`](src/computer-stats.ts). | Across 6 controlled surfaces with 6 runs each, 36/36 single clicks were verified. No input occurred in 20 negative cases. No route switching after an uncertain dispatch. |
| V14 | Read up to 10 regions from one screenshot or open up to 6 pre-approved, read-only previews with [`computer_scan`](src/visual-scan.ts). | 24/24 records verified on English canvases and Chinese HTML in Chrome and Edge. No clicks in 10 pre-dispatch rejection cases; no replays in 16 interrupted cases. |
| V15 | [Check scroll direction](src/scroll-motion.ts), [detect conflicting delivery evidence](src/action-capability.ts), and [pause on desktop activity, resume after idle](src/desktop-takeover.ts). | 24/24 native wheel movements and 8/8 browser movements matched the fixture logs. The takeover check uses an OS timestamp, not a continuous hook. |
| V16 | [Opt-in local commands](src/quick-commands.ts) handle exact navigation phrases before a model turn. [Browser checks](src/web-quick.ts) verify the target and result. | In a local Pi RPC comparison, 12 direct scrolls used 0 model requests. A normal question still reached the provider. |
| V17 | [Watch a window during planning](src/visual-sense.ts) and reject an old action after any observed change, even if the image returns to the original. | A transient signal was followed by a click in 6/6 unguarded cases and 0/10 guarded cases. This optional check adds latency. |
| V18 | [Overlap local OCR with the end of a streamed reply](src/stream-plan.ts). One proposed scan or labelled canvas click; no speculative input. | 34 trusted single clicks and 12 exact reads across completed positive cases. No pointer events in 9 Chrome negative cases. The original Edge run stopped during setup of another case. |
| V19 | [Reuse a verified search or preview workflow](src/workflow.ts) after a fresh check of the same window, controls and starting state. | In the three-step comparison, 4 → 2 provider requests and 6 → 1 computer tool calls. A hand-bundled script also used 2 requests. No action on a stored ID alone. |
| V20 | [Read a visual list across screens](src/visual-list.ts). Register the overlap, OCR only newly revealed cells, and retain the positions of repeated records. | A 20-row synthetic list needed 5 verified wheel requests with no intermediate model turns. This reads visible cells, not unopened detail pages. |
| V21 | [Lower reasoning effort for one declared visual step](src/computer-pace.ts) on a session-owned Safe window. | 132/132 designated sequences used `max → low → max` on a scripted provider. No change to the model or global thinking level. |
| V22 | [Deduplicate old screenshots](src/visual-history.ts) in the outgoing context only. | Across 51 requests on a repeating chart, inline image occurrences fell from 390 to 72. Original history and full current frames kept. |
| V23 | [Wait for alternative visual signals](src/visual-wake.ts), with optional activity hints and local text readback. | A single call waits for 1–4 colors. Page events can shorten an idle pause, never authorize input. |
| V24 | [Overlap adjacent checks](src/window-flow.ts) and [detect repeating visual input](src/visual-progress.ts). | A new readiness sample and the dispatch guard still run. Confirmed wheel movement breaks a cycle. |

## Benchmarks

Tests ran on Windows 11 x64 with Node.js 24.16.0 and Windows CUA 0.73.6, using WinForms fixtures and local loopback pages. Times are **medians**. `n` is the number of measured runs per strategy. Reduction = `1 − optimized median / baseline median`. The baselines differ by row. Do not multiply these reductions or extrapolate them to arbitrary applications.

### Local tool timings

| Task | Comparison | n | Baseline | Optimized | Reduction |
| --- | --- | ---: | ---: | ---: | ---: |
| 159 controls, background Space to image receipt | Upstream → V1 `image` | 12 | 1,580.0 ms | 184.8 ms | **88.3%** |
| Same window, scoped viewport | Upstream → V1 `image` + viewport | 12 | 2,084.3 ms | 201.5 ms | **90.3%** |
| Same window, full UI control case | Upstream → V1 `full` | 12 | 1,457.8 ms | 1,457.6 ms | ~0% |
| Chrome: read, fill and press Enter | V1 full DOM → V2 page index | 6 | 1,030.30 ms | 40.55 ms | **96.1%** |
| WinForms: fill, submit, wait and select | Initial V4 → lightweight identity and readiness checks | 6 | 1,929.5 ms | 721.0 ms | **62.6%** |
| Write 150 characters to a standard edit control | Plain UIA → V9 UIA with readback | 6 | 208.0 ms | 183.4 ms | **11.8%** |
| 10 short labels on the same screenshot | V14 individual reads → V14 batch | 6 | 275.1 ms | 97.7 ms | **64.5%** |
| WinForms wheel, window and viewport | V15 normal feedback → `motion_only` | 12 | 126.35 ms | 109.00 ms | **13.7%** |

- V1 includes identity checks, input, sampling and pixel comparison, excluding the initial read. Sending the key itself went from 9.1 to 8.7 ms. Most of the savings came from skipping redundant UIA walks.
- V2 used an animated local page with a search field and 280 links, not a public website. V4 includes a 340 ms simulated wait. V9 disabled the input method editor only in the fixture's edit control, not system-wide.
- Both V14 strategies used the same screenshot, excluding the initial read. The first batch call took 1,030.5 ms including OCR startup. Each strategy checked 60 labels; this is not an accuracy estimate for dense multilingual pages.
- V15 compares two feedback modes, not two releases. Both use the same displacement check. Each arm had 8 window and 4 viewport trials, excluding the initial read. Median image attachments fell from 3 to 0 on matched compact results. Local captures still occur. This does not measure model latency. [Native test](test/live/scroll-motion.live.ts) · [Browser test](test/live/page-motion.live.ts)

### V16: direct navigation vs. a scripted agent turn

Real Pi RPC and isolated browser windows, six warm trials per path per browser. Each request scrolls the same panel by 100 CSS pixels. The server checks the trusted wheel event and the actual change in scroll position. The reference path uses a **loopback scripted provider**, Codemode and the V15 pixel check. Direct input uses local scroll-container readback. Medians exclude opening the browser and binding the target. This measures both routing and verification changes, **not** cloud model speed.

| Browser | Scripted turn | Direct | Reduction | Provider requests per command |
| --- | ---: | ---: | ---: | ---: |
| Chrome | 664.0 ms | 163.20 ms | 75.42% | 2 → 0 |
| Edge | 687.5 ms | 174.55 ms | 74.61% | 2 → 0 |

[RPC comparison and negative cases](test/live/quick.live.ts) · [Shortcut contract](docs/computer-resources.md#direct-user-shortcuts-windows-fast-trial)

### V17: catching changes while the provider is responding

Real Pi RPC, disposable browsers and a **scripted loopback provider**. After the initial read, a signal appeared for about 550 ms during a 1,650 ms provider pause. The same old click was proposed after the signal disappeared. Across 62 cases (including two interrupted test runs), 36 guarded negative cases produced **no clicks**: 34 refusals and 2 `unknown` results after pointer movement. The 10 guarded stable cases each produced one trusted click. The script returned only metadata, not screenshots. There were still 4 provider requests per case.

| Stable page, n = 5 per path | Pause end to click, ordinary → guarded | RPC prompt to settlement, ordinary → guarded |
| --- | ---: | ---: |
| Chrome | 61 → 419 ms | 4,804 → 5,262 ms |
| Edge | 64 → 440 ms | 4,956 → 5,426 ms |

The first interval ends when the local server receives the page's trusted click report. The second includes opening and closing the browser and the artificial pause. Two hover tests initially stopped before moving: final samples took 261 and 260 ms against a 250 ms limit. Both later ran through the hover check on new fixtures. Use this guard for change-sensitive decisions, not every click. [RPC test](test/live/sense.live.ts) · [Contract and reproduction](docs/computer-resources.md#planning-time-monitor-windows-fast-trial)

### V18: when streaming helps, and when it does not

**Real Pi RPC, scripted provider, no cloud inference.** Both paths use the same V17 guard, OCR and final checks. The serial path starts OCR at tool execution; the overlap path can start on the previously authorized image once a complete literal request has arrived. Neither moves the pointer before Pi authorizes the tool. The provider deliberately waited 750 ms after sending complete arguments, except in the zero-delay control. The main interval runs from sending the last argument fragment to the next HTTP request carrying the tool result. Whole turns also include opening and closing the temporary browser.

| Chrome + Edge, medians | n per path | Main interval: serial → overlap | Whole RPC turn: serial → overlap | Whole-turn reduction |
| --- | ---: | ---: | ---: | ---: |
| Cold OCR, labelled click | 6 | 1,625.5 → 1,168.5 ms | 5,046.5 → 4,549.5 ms | 9.85% |
| Cold OCR, read a label | 6 | 1,436 → 943.5 ms | 4,722 → 4,221.5 ms | 10.60% |
| Cold OCR, click, no added delay | 6 | 893 → 812.5 ms | 4,212 → 4,153 ms | 1.40% |
| Warm OCR, labelled click | 5 | 1,137 → 1,120 ms | 5,135 → 5,104 ms | 0.60% |

55 completed cases, 4 provider requests each. Chrome completed 33; Edge completed 22 before case 23 failed to arm or return a usable image. Its remaining cases and the subsequent Windows fixture were not verified in that run. The warm comparison includes 3 Chrome and 2 Edge samples per path. The Chrome warm main interval actually rose from 1,118 to 1,152 ms. These small samples do not establish a speedup on a real provider. [Live harness](test/live/stream-plan.live.ts) · [Opt-in, restrictions and reproduction](docs/computer-resources.md#streaming-preflight-windows-fast-trial)

A separate Edge follow-up completed all 33 cases and the Windows checks. Three passive runs with no input calls also recorded a stationary off-target mousemove before the first plan fragment. The fixture now logs those startup events separately and still checks every move during planning, every target move and every press. This does not identify the cause of the original interruption. The follow-up is not pooled into the V18 numbers.

### V19: replay vs. writing the entire plan again

On one disposable page per browser, each task fills a **new** term, clicks Search, waits for a result and opens Preview. The flow records a template only after every action and result is verified. First learning took 1,451 ms in Chrome and 1,270 ms in Edge, one sample each. Below: medians across 6 trials per strategy and delay (3 Chrome, 3 Edge), real Pi RPC with a **scripted loopback provider**, excluding browser setup, external fixture reset and teardown.

| Per task | Separate turns | Full plan in one script | Reused workflow |
| --- | ---: | ---: | ---: |
| Provider HTTP requests | 4 | 2 | 2 |
| Computer tool calls | 6 | 2 | 1 |
| RPC turn, no added delay | 1,416.5 ms | 1,239.5 ms | 1,171 ms |
| RPC turn, 250 ms added per request | 2,332 ms | 1,784.5 ms | 1,762.5 ms |

With the added delay, reuse reduced the median by **24.42% vs. separate turns**, but only **1.23% vs. the full script**. On Edge alone it was 6.10% slower than the script. The single reuse call still reads the live interface internally. The separate-turn path lacks some of the extra identity checks of the other two. These are not cloud inference timings. [Browser cases](test/live/workflow.live.ts) · [Windows cases](test/live/native-flow.live.ts) · [Workflow contract](docs/computer-resources.md#verified-workflows-windows-fast-trial)

### V20: continuous visual list reading

Real Pi RPC, a scripted local provider and a synthetic English catalogue. Each strategy read 20 rows with 3 fields and made 5 downward scrolls. Medians use complete rotations only: 3 Chrome and 2 Edge runs per strategy. Browser startup, fixture reset and shutdown are excluded. There was no artificial provider delay.

| Per task | Separate turns | Manual loop | Continuous list |
| --- | ---: | ---: | ---: |
| RPC prompt to settlement | 7,692 ms | 7,306 ms | 5,083 ms |
| Provider HTTP requests | 6 | 2 | 2 |
| Explicit computer tool calls | 10 | 10 | 2 |
| Local frames including initial reads | 25 | 25 | 17 |
| Local OCR calls | 40 | 40 | 21 |

Continuous reading reduced the median by **33.92% vs. separate turns** and **30.43% vs. the manual loop**. Both reference paths used the same scanner, limited to one scroll per call; this is not an upstream comparison. The third Edge rotation was interrupted before its continuous run sent a wheel. It returned no text; the unpaired manual run (7,195 ms) is also excluded. A separate calibrated Chrome example read 80/80 fields on 20 mock Chinese job cards in 6,835 ms. This is not accuracy on a real recruitment site. [Test](test/live/visual-list.live.ts) · [Use and limits](docs/computer-resources.md#continuous-visual-lists-windows-fast-trial)

### V21: one request at lower effort

When an image needs a separate, simple decision, the planner can declare the next tool on the read. Only that next eligible request uses `low`. The next ordinary request uses the original effort. No model switch or extra review request. Prefer one local script when the plan is already known.

We tested real Pi RPC with disposable Chrome and Edge windows against a **scripted local provider**, using Chat Completions, Responses and Responses with configuration updates. Across 228 prompts and 612 HTTP requests, all 132 eligible cases with pace enabled showed `max → low → max`. The 72 positive cases included 12 trusted single clicks. None of the 60 negative cases produced a click. The other 96 prompts kept their original settings.

| Same region scan, 18 trials per cell | Pace off | Pace on |
| --- | ---: | ---: |
| Median RPC time with the screenshot | 759.5 ms | 758.0 ms |
| Median RPC time with frame metadata only | 711 ms | 718 ms |
| Requests per scan | 3 | 3 |

**This tests routing, not a cloud speedup.** With screenshots, 15 reads per session accumulated 390 inline image occurrences over 51 requests. Total JSON bodies across 6 sessions were 78,849,063 bytes vs. 9,421,263 with metadata only (8.37×). The scripted planner already knew the layout. Omitting images is not equivalent for a real visual decision. [Test](test/live/pace.live.ts) · [Eligibility and limits](docs/computer-resources.md#one-step-reasoning-pace-windows-fast-trial)

<details>
<summary>Reproduce one V21 run in PowerShell</summary>

After setup, use a fresh shell, an idle Windows desktop and an installed Chrome or Edge. Tested with the npm installation of Pi 1.10.0. This runs only the local fixture; do not use personal pages. Each run tests both pace settings. Repeat separately with `LIVE_PACE_WIRE` set to `completions`, `responses` or `update`; `LIVE_PACE_IMAGES` set to `1` or `0`; and `LIVE_PACE_EDGE` set to `1` for Edge or `0` for Chrome. Stop on intervention.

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

### V22: avoid sending identical old screenshots

This changes **request copies**, not the stored conversation. With `exact`, an earlier identical read points to a retained full image from the same window. The latest view stays full. Sensor reads and reads marked `keep_image:true` are excluded. The optional `compact` mode can also send an old region with its position on a later full image.

Real Pi RPC with a scripted loopback provider. Six paired sessions per setting (Chrome and Edge × three API formats), each with 15 mostly identical reads and 51 requests. The two sensor reads stay intact. Totals below cover all six sessions, not an estimate of billed tokens.

| Repeated chart | Off | Exact |
| --- | ---: | ---: |
| HTTP requests | 306 | 306 |
| Inline image occurrences | 2,340 | 432 |
| JSON request bodies, bytes | 78,849,101 | 22,684,101 |
| Median sum of RPC prompt times per session, including open/close | 14,503 ms | 14,581 ms |

**71.23% less request data, no consistent local speedup.** A separate changing chart used 2 sessions per mode, 8 reads each. Body totals for off / exact / compact: 9,572,251 / 8,030,227 / 6,288,599 bytes. Median scan time: 807.5 / 797.5 / 830.5 ms (16 scans per mode). Compact cost extra local work. Across both charts, all 228 originals matched Pi's in-memory history; the 4 patches in final payloads reconstructed the earlier pixels exactly. This does not establish that a model interprets a crop as well as a full screenshot, or predict network, caching or inference gains.

To reproduce, use the V21 PowerShell setup above. Before the test command, set `$env:LIVE_HISTORY = 'exact'` or `'off'`. For the changing chart add `$env:LIVE_HISTORY_SCENE = '1'` and also test `'compact'`. Each run uses a fresh process. [History policy](docs/computer-resources.md#screenshot-history-windows-fast-trial) · [Wire audit](test/fixtures/history-audit.ts)

### V23: wait locally for a visual result or error

A single `computer_sense` call can now wait for one of several known indicators. It can optionally slow down when quiet and use disposable-page activity to schedule an earlier screenshot. **Only pixels confirm a signal.** It does not click, type, or call the model in the background.

Real Pi RPC, scripted local provider, temporary Chrome and Edge canvas. Medians from 6 runs per strategy (3 per browser; artificial task delays 1,980 / 2,460 / 2,840 ms). The polling script waited 200 ms between status decisions. Sample counts exclude the original read. Return latency is measured from the fixture's local draw report to receipt of the result-bearing HTTP request, not literal display latency.

| Strategy | HTTP requests | Computer tools | Wait samples | Return latency | RPC turn |
| --- | ---: | ---: | ---: | ---: | ---: |
| Scripted status polling | 13 | 13 | 15 | 560.5 ms | 3,042.5 ms |
| V17 start + wait | 2 | 3 | 14.5 | 406 ms | 2,854.5 ms |
| V23 fixed | 2 | 2 | 14.5 | 413.5 ms | 2,885 ms |
| V23 adaptive | 2 | 2 | 9 | 668 ms | 3,099 ms |
| V23 adaptive + page hints | 2 | 2 | 9 | 399 ms | 2,861.5 ms |

V17 already avoided repeated provider calls. With page hints, V23 used **37.93% fewer median samples** than fixed sampling, not a comparable end-to-end speedup. Only 5/6 runs used an early hint; timers still matter. **Backoff alone was slower** and can miss brief changes. Fixed waits remain the default. In a separate Windows form test (6 runs per strategy), median samples fell from 15 to 8. These counts do not measure CPU or cloud inference.

[Contract and example](docs/computer-resources.md#one-shot-visual-wait-windows-fast-trial) · [Loopback test](test/live/wake.live.ts). Reproduce on an idle Windows desktop after setup. Use a fresh PowerShell, repeat with `LIVE_WAKE_EDGE=1` for Edge and stop on intervention.

```powershell
$env:PI_QUICK_CLI = Join-Path (npm.cmd root -g) '@earendil-works/pi-coding-agent/dist/bundle/cli.js'
$env:LIVE_MACHINE = 'local'
$env:LIVE_WAKE = '1'
$env:LIVE_WAKE_FULL = '1'
$env:LIVE_WAKE_EDGE = '0'
npm.cmd run test:live -- test/live/wake.live.ts --maxWorkers=1 --bail=1 --reporter=verbose
```

### V24: check the next control while verifying the current action

For an already approved Safe workflow, lookahead is on by default for eligible chains; set `pipeline:false` inside `workflow` for serial verification. Only the next button's **read-only** conditions can overlap. A new readiness check, a separate pre-dispatch check and both result samples still run. This does not execute partial model output. The option is per run and is not saved in the template. Measurements below used explicit lookahead; the same check is now the default.

Real Pi RPC and a scripted loopback provider; the temporary page accepts one field fill, one Search click and one Preview click after a 160 ms delayed update. The browser comparison alternates order on Chrome and Edge, with 6 trials per cell, excluding launch, fixture reset and cleanup. All strategies used 2 provider requests. Windows uses a separate two-button form with a 340 ms delayed result and 6 trials per strategy; its times include a fresh grounding read but not Pi RPC.

| Median | Serial | Lookahead | Reduction |
| --- | ---: | ---: | ---: |
| Browser, full plan (`once`) | 858.5 ms | 695.5 ms | 18.99% |
| Browser, stored plan (`reuse`) | 821.5 ms | 727.5 ms | 11.44% |
| Browser, equal mix of both, 12 per strategy | 846.5 ms | 706 ms | 16.60% |
| App-reported ready to Preview, same mix | 205.5 ms | 139.5 ms | 32.12% |
| Windows UI Automation, stored plan | 1,125 ms | 1,080.5 ms | 3.96% |

Of 24 possible handoffs in the browser timing cohort, 23 shared a readiness sample. **These are local task measurements, not cloud model speedups.** In a separate frame-counter test, all 6 intended loop vetoes stopped before dispatch; 14 changing-frame clicks and 12 confirmed scrolls passed. An unchanged screen is not proof of no app effect. The veto can conservatively stop intentional repeats; it is not a universal loop detector. [Contract](docs/computer-resources.md#read-only-lookahead-and-visual-loops-windows-fast-trial) · [Workflow test](test/live/workflow.live.ts) · [Progress test](test/live/progress.live.ts)

<details>
<summary>Reproduce on a disposable local fixture</summary>

Use a fresh PowerShell after setup, with the desktop idle. Repeat with `LIVE_WORKFLOW_EDGE=1` for Edge. For the counter test, set `LIVE_PROGRESS=1` and run only `test/live/progress.live.ts` (`LIVE_PROGRESS_EDGE=1` for Edge). For the local Windows form use `LIVE_WORKFLOW_NATIVE=1` with `LIVE_PIPELINE=1` and run only `test/live/native-flow.live.ts`. Stop on intervention.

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

### Three detail panels: model round trips vs. local execution

All three strategies used V14 with real Pi RPC, Codemode, disposable Chrome and local OCR. **The model provider was scripted.** Each strategy ran three times in rotating order. All 9 tasks passed, with 27/27 trusted clicks and corresponding completion events independently verified.

| Metric | Separate turns | Script loop | Batch scan |
| --- | ---: | ---: | ---: |
| Computer tool calls in the main interval | 6 | 6 | **2** |
| Intervening scripted provider requests | 2 | 0 | **0** |
| Local frames including the initial read | 21 | 21 | **17** |
| OCR calls | 12 | 12 | **8** |
| First main tool start to last main tool return | 8.508 s | 8.293 s | **6.623 s** |
| First scripted request to verification, including browser startup | 13.457 s | 13.423 s | **11.839 s** |
| Whole test process, including setup and teardown | 19.268 s | 19.251 s | **18.420 s** |

Batching reduced the main interval by **22.15%** vs. separate turns and **20.13%** vs. a script loop. Compared with separate turns, the reduction was **12.02%** including browser startup and **4.40%** for the whole test process. A script loop also eliminated both intervening requests. These figures do not measure model inference time, billing or the speed of a real office task. [Per-run measurements, failure cases and reproduction steps](docs/benchmarks/v14.md)

## Quick start

This project retains the upstream package name. **`pi install npm:pi-agent-computer-use` installs upstream, not Pi Skydive.** To try this version, install [Pi](https://pi.dev/) and Node.js 24, then run the following in Windows PowerShell. The command loads only one copy of the extension.

```powershell
git clone https://github.com/liuzhihaotina/pi-skydive.git
cd pi-skydive
npm ci --ignore-scripts --no-audit --no-fund
node scripts/fetch-runtime.mjs
$env:PI_COMPUTER_USE_FAST = '1'
pi.cmd --no-session --no-extensions -e builtin:tool-search -e builtin:codemode -e .\src\index.ts --tools +codemode --no-skills --skill .\skills\computer-use\SKILL.md --no-mcp --no-context-files
```

- Check `/computer-mode` before use. Start with `/computer-mode safe` and a disposable window. The fast mode grants no additional rights. When the emergency stop is enabled, press Esc three times within one second to stop input. Safe mode limits window ownership; it is not an OS sandbox.
- In fast mode on local Windows, if the desktop input clock changes during automation, the agent pauses, cancels stale actions and waits. After about 2 seconds with no new desktop input it resumes automatically and asks the agent to read the window again. It cannot replay an interrupted or uncertain action. If idle cannot be confirmed, it stays paused and `/computer-mode` can resume manually. This reads only the Windows last-input timestamp, not keys or pointer history. The Esc triple-press emergency stop remains manual-only.
- `PI_COMPUTER_USE_FAST=1` enables the experimental tools. Turning it off does not revert all underlying fixes. `/computer-stats` reports the last settled run, tool time and gaps between calls. Gaps may include scheduling, network delays, other tools and user pauses.
- **What `PI_COMPUTER_USE_FAST=1` is:** a process-start environment variable, not a Pi slash command and not the YOLO switch. It enables the fast-trial tools; it grants no window permissions and does not change SAFE. Set it in the same PowerShell **before** launching `pi`; it applies only to processes started from that shell. To keep it for the current Windows user, run `[Environment]::SetEnvironmentVariable('PI_COMPUTER_USE_FAST','1','User')`, then quit and reopen Pi. Set it to `'0'` in a terminal to disable it for launches from that terminal. A matching `pi-skydive-dev.json` profile enables fast by default; `PI_COMPUTER_USE_FAST=0` overrides it.
- **New machine or new session:** clone the repository and run the setup commands above. Start a new Pi process with `PI_COMPUTER_USE_FAST=1` in that shell, or set the user variable and reopen Pi. An already running Pi does not pick up a changed environment variable; restart it for environment changes. Pull updates with `git pull --ff-only`, then restart Pi (or use the optional profile's idle reload). No development profile or extra feature flags are needed for the default safe optimizations. Run `/computer-mode` to confirm SAFE; only the user can choose `/computer-mode yolo`.
- In fast mode, recommended non-privileged performance features default on: one-step pace for compatible models, exact screenshot history, workflow lookahead, and visual loop detection. They add no permissions. Set `PI_COMPUTER_USE_PACE=0`, `PI_COMPUTER_USE_HISTORY=0` or `PI_COMPUTER_USE_WORKFLOW=0` before launch to opt out for that process; `/computer-pace off` and `/computer-history off` toggle the first two for this session. Streaming preflight and list scrolling remain explicit opt-in.
- On an existing personal window, `computer_scan` can only read scoped regions with the required permission and claim. Automatic previews are limited to disposable pages opened by this session. Never batch sign-in, sending, payments, approvals or account changes. Check important OCR values against the image.
- With one eligible session-opened window, type `/computer-quick on` in Pi, then send `scroll down`, `a little more`, `previous tab` or `zoom in` as separate messages. Use `/computer-quick off` to leave. This session-only mode is off by default, expires after 120 seconds of inactivity and does not control existing personal windows. Tab switching and temporary viewport magnification are for supported disposable browsers only.
- For a short planning pause, request `computer_read` with `views:["image","sense"]` or `views:["page-image","sense"]` on an eligible session-opened window. `computer_sense` returns events, not new input authority. A fresh read ends the monitor. Do not retry uncertain input.
- Streaming preflight is **off by default**. In a trusted session on non-sensitive test data only, set `$env:PI_COMPUTER_USE_STREAM = '1'` before the launch command above. Local OCR of the already authorized image may start **before** the final tool approval; no early input or result release. Omit this flag if that is inappropriate.
- Workflows are enabled by default in fast mode. Set `$env:PI_COMPUTER_USE_WORKFLOW = '0'` before launch to disable them. They still require Safe mode, an owned session window and fresh per-run authorization. A template is local to this session, window and document. It is not a macro recorder or authorization for sensitive actions. For eligible lookahead, the read-only next-control check is on by default; pass `pipeline:false` inside `workflow` for serial verification.
- Continuous reading is **off by default**. Set `$env:PI_COMPUTER_USE_LIST = '1'` before launch to expose `computer_scan.list`. It never clicks, types or opens details. A pre-existing native window requires a separate, user-only, one-shot rectangle and downward wheel budget for scrolling. That policy was tested with a simulated driver, not a personal account.
- For [one-step reasoning pace](docs/computer-resources.md#one-step-reasoning-pace-windows-fast-trial), use `/computer-pace status`, `/computer-pace on` or `/computer-pace off` while idle. It is on by default in fast mode for compatible models and only a declared simple visual continuation. `PI_COMPUTER_USE_PACE=0` removes the option.
- Use `/computer-history status` to check screenshot handling. In fast mode the default is `exact`; `/computer-history off` disables it for this session. `PI_COMPUTER_USE_HISTORY=0` removes the option; `compact` is explicit. Never use a historical crop or label to target input.
- For a trusted local checkout, the [optional development profile](docs/computer-resources.md#local-development-profile-and-idle-reload) supports type-checked reloads while idle. Use `/skydive status` to see the loaded revision, feature flags and watch state.
- Local validation passed `npm run typecheck` and **2,061 unit tests across 69 relevant files**. The original V18 Chrome regression recorded two unexpected pre-plan moves. A passive control reproduced them without input calls; isolating browser launch from the test page passed all 6 cases. V20 live validation was partial on Edge. This is not the entire CI suite or proof of universal app support. Native Windows background point clicks may still return `unknown`; browser success does not resolve that limitation.

### Permanent daily setup: configure once

For a machine that uses this checkout as its daily Pi package, do this **once** instead of setting `PI_COMPUTER_USE_FAST` for every launch:

1. In `~/.pi/agent/settings.json`, point the Computer Use entry to this checkout and keep **only one** Computer Use copy. Keep your other settings and credentials; do not replace the whole file with this excerpt:

```json
{
  "packages": ["D:/path/to/pi-skydive"],
  "defaultTools": ["+codemode"]
}
```

2. Create `~/.pi/agent/pi-skydive-dev.json` with the absolute path of that checkout:

```json
{
  "root": "D:/path/to/pi-skydive",
  "watch": true,
  "list": true,
  "workflow": true,
  "stream": "serial"
}
```

3. On the next startup, normal `pi` reads that package and profile; fast mode is on automatically and no `PI_COMPUTER_USE_FAST=1` is needed. For an already running Pi process, finish active computer work, then either run `/reload` in an idle interactive session or quit and restart Pi. Pi reloads settings, package sources and this extension; the chat history remains, but temporary window claims, observations and in-memory templates reset. Setting an environment variable in another terminal cannot change an already running process. If the process inherited `PI_COMPUTER_USE_FAST=0`, that explicit value still overrides the profile; restart from a shell where it is unset or `1`. Confirm with `/computer-mode` and `/skydive status`.

---

## Upstream README

The following introduction, demos, package versions, CI badges and installation instructions belong to [Pi Agent Computer Use](https://github.com/alexshpunt/pi-agent-computer-use). They are not release notes for Pi Skydive. To run this version, use the [quick start](#quick-start) above.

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
| `/computer-mode safe\|yolo`      | Switch between Safe and YOLO; also resumes a desktop-activity pause or an Escape stop now |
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
