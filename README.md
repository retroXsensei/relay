<div align="center">

# Relay

**A local-first AI CLI orchestrator for Claude Code (`claude`) and Antigravity (`agy`) with drag-to-dock multi-agent collaboration, parallel Git worktree lanes, a Tauri v2 tray shell, and Tailscale remote control.**

[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522-339933?style=flat-square&logo=nodedotjs&logoColor=white)](package.json)
[![React 19](https://img.shields.io/badge/React-19-149eca?style=flat-square&logo=react&logoColor=white)](client/package.json)
[![Tauri v2](https://img.shields.io/badge/Desktop-Tauri_v2-FFC131?style=flat-square&logo=tauri&logoColor=black)](desktop/src-tauri/Cargo.toml)
[![Android](https://img.shields.io/badge/Companion-Kotlin_%2F_Compose-3DDC84?style=flat-square&logo=android&logoColor=white)](android/)
[![Tests](https://img.shields.io/badge/node%3Atest-108_passing-16a34a?style=flat-square)](test/)
[![Platform](https://img.shields.io/badge/Platform-Windows-0078D6?style=flat-square&logo=windows&logoColor=white)](desktop/)

[Overview](#overview) · [Key Features](#key-features) · [Architecture](#architecture) · [Quick Start](#quick-start) · [Workflows & Controls](#workflows-and-controls) · [Project Structure](#project-structure)

</div>

## Overview

Relay runs a persistent local Node.js daemon (`127.0.0.1:4321`) that manages queues, live multi-agent pods, parallel Git worktree races, and interactive terminals for **Claude Code (`claude`)**, **Antigravity (`agy`)**, and shell commands. Closing the browser or desktop window never interrupts running agents, prompts pipe verbatim over UTF-8 `stdin` to eliminate Windows shell-quoting bugs, and every step is guarded by check gates, auto-heal retries, Git rollback snapshots, and opt-in Tailscale phone approvals.

## Key Features

- **Persistent Background Daemon & UTF-8 Stdin Piping:** Prompts flow directly to `claude` and `agy` over UTF-8 `stdin` (`server/runner.mjs`), avoiding Windows `cmd.exe` / PowerShell escaping and argument-length limits while streaming structured `stream-json` activity over SSE.
- **Drag-and-Drop Queue, Auto-Heal & Context Handoff:** Reorder step cards or drop `.txt`/`.md` prompt files onto the queue. Attach verification check gates that trigger **Auto-Heal** retries (feeding the last 120 lines of failure output back to an agent via `--resume` or cross-CLI failover), pass git-diff **Context Handoffs** between steps, handle **Quota Limits** (pause-and-resume or CLI failover), resume interrupted runs via **Continue**, and revert safely with Git snapshots saved under `refs/relay/backup/`.
- **Automatic `SKILL.md` Scanner:** Discovers `SKILL.md` definitions across `.claude/skills`, `.agents/skills`, and `.gemini/skills` (following Windows junctions and user folders, preferring workspace overrides) for one-click per-step injection (`server/skills.mjs`).
- **Drag-to-Dock Multi-Agent Studio & Collaboration Bus:** Snap 2–3 live agent sessions into collaborative pods (`Peer pair`, automated `Builder ↔ Reviewer` approval loop, or `Broadcast`) backed by a shared **Blackboard**, cooperative **file locks**, bounded exchange fuses, an MCP server (`bin/relay-mcp.mjs`, passed via `--mcp-config`), and a universal CLI bus tool (`bin/relay-bus.mjs`).
- **Parallel Git Worktree Lanes:** Race 2–6 agents simultaneously on the same repository in isolated `<repo>/.relay-worktrees/` directories on `relay/<name>` branches—auto-copying gitignored `.env` / `.worktreeinclude` files, comparing diffs and check gates side-by-side, `--no-ff` merging the winner, and preserving discarded attempts under `refs/relay/lanes/`.
- **Claude HTTP Hook Bridge:** Issues per-run authenticated HTTP hooks (`server/hooks.mjs`) to render live subagent cards, surface **Approve / Deny** permission prompts with configurable timeouts, and optionally install hooks into `.claude/settings.local.json` for external terminal sessions.
- **Daemon-Managed PowerShell Terminals:** Up to 8 persistent `node-pty` + `xterm.js` terminals per workspace that survive window closes and are strictly blocked from remote/phone access.
- **Tauri v2 Native Windows Tray Shell (`desktop/`):** Minimal Rust/WebView2 shell (`Relay.exe`) with system tray controls, `Ctrl+Alt+R` global summon/hide hotkey, native Windows toast notifications for approvals and failures, single-instance guard, optional autostart, and an empty Tauri capability surface.
- **Tailscale Pocket Companion & Android App (`android/`):** Opt-in remote monitoring bound strictly to a chosen Tailscale (`100.64.0.0/10`) or LAN interface (or `tailscale serve` HTTPS), paired via single-use 6-digit QR/PIN with brute-force lockouts and SHA-256 hashed bearer tokens. Includes a native Kotlin/Jetpack Compose Android app with background watchdog notifications and biometric-gated **Approve** actions.
- **CLI Telemetry:** Compares `claude` vs. `agy` across pass rate, duration, token/cache usage, cost, and auto-heal counts.

## Architecture

```mermaid
flowchart TB
    subgraph Clients
        Web["React 19 + Vite 8 Web UI<br/>(Queue · Studio · Lanes · Terminal · Telemetry)"]
        Tray["Tauri v2 Windows Tray Shell<br/>(desktop/src-tauri/ · Ctrl+Alt+R · Toasts)"]
        Phone["Pocket Companion Web & Android App<br/>(android/ · Tailscale · Watchdog · Biometric Approve)"]
    end

    subgraph Daemon["Relay Node.js Daemon (127.0.0.1:4321)"]
        HTTP["HTTP + SSE + WebSocket Server<br/>(server/index.mjs · CSP · Origin Guard)"]
        Queue["Queue Runner & Auto-Heal<br/>(runner.mjs · prompt.mjs · limits.mjs)"]
        Studio["Studio & Collab Bus<br/>(sessions.mjs · collabBus.mjs · mcp.mjs)"]
        Lanes["Git Worktree Manager<br/>(worktrees.mjs · git.mjs)"]
        Hooks["HTTP Hook Bridge<br/>(hooks.mjs)"]
        PTY["PTY Terminal Pool<br/>(terminals.mjs · node-pty)"]
        Store["Atomic JSON Store & Telemetry<br/>(data.json · metrics.json · logs/)"]
    end

    subgraph Agents["Local AI CLIs & Tools"]
        Claude["Claude Code (claude)<br/>UTF-8 stdin · stream-json · MCP · HTTP Hooks"]
        Agy["Antigravity (agy)<br/>UTF-8 stdin · stream-json · relay-bus CLI"]
        Shell["Shell / PowerShell Steps & Check Gates"]
    end

    Web <-->|"SSE + REST + WS"| HTTP
    Tray -.->|"Wraps WebView2 + Health/Notice SSE"| HTTP
    Phone <-->|"Tailscale 100.x / HTTPS · PIN + Hashed Bearer"| HTTP
    HTTP --> Queue & Studio & Lanes & Hooks & PTY
    Queue & Studio & Lanes --> Store
    Queue & Studio & Lanes --> Claude & Agy & Shell
    Claude <-->|"--mcp-config & HTTP Hooks"| Studio & Hooks
    Agy <-->|"bin/relay-bus.mjs"| Studio
```

### Tech Stack

| Component | Technology |
|---|---|
| Background Daemon | Node.js ≥22 (ESM), native `http` / SSE, `node-pty`, `ws`, zero external web framework |
| Web Interface | React 19, Vite 8, `@xterm/xterm` + `@xterm/addon-fit`, Geist Mono |
| Agent Collaboration | Model Context Protocol (`bin/relay-mcp.mjs`), CLI bus (`bin/relay-bus.mjs`), Claude HTTP hooks (`bin/relay-hook.mjs`) |
| Desktop Shell | Tauri v2 (Rust 2021), WebView2, `ureq`, `windows-sys` (tray, global shortcut, toasts, autostart) |
| Android Companion | Kotlin, Jetpack Compose, Material 3, Gradle (JDK 21 / Android SDK 35, Android 8+) |
| Tests | Node.js built-in test runner (`node --test`), 14 test suites, 108 passing tests |

## Quick Start

### Prerequisites

- **Core daemon & web UI:** Windows 10/11, Node.js 22+, Git, and at least one supported CLI (`claude` and/or `agy`) on `PATH`
- **Desktop shell (optional):** Rust toolchain + Visual Studio C++ Build Tools
- **Android companion (optional):** JDK 21 + Android SDK (platform 35)

### 1. Install dependencies and build the web UI

```bash
npm run setup
npm run build
```

> `npm run setup` runs `npm ci --ignore-scripts` (using prebuilt Windows `node-pty` binaries) and installs `client/` dependencies.

### 2. Start Relay

```bash
# Option A: Start the daemon directly
npm start

# Option B: Launch daemon + open browser window
npm run launch

# Option C (Windows): Start with console or hidden window
launch.bat       # console output (--no-window for daemon only)
Relay.vbs        # hidden startup (ideal for a Windows shortcut)
stop.bat         # aborts active steps and shuts down the daemon
```

Open `http://127.0.0.1:4321` (set `RELAY_PORT` to override the port).

### 3. Run the test suite

```bash
npm test
```

### 4. Build native companions (optional)

```bash
# Windows Tauri v2 tray app (outputs to dist/Relay.exe + NSIS installer)
npm run desktop:build

# Android Pocket Companion APK (requires android/local.properties + signing keystore)
cd android
gradlew.bat testDebugUnitTest assembleRelease
```

> Release binaries (`dist/Relay.exe`, `dist/Relay-Pocket.apk`) and Android signing credentials (`android/relay-release.jks`, `android/keystore.properties`) are git-ignored by design.

## Workflows and Controls

### Keyboard Shortcuts

| Shortcut | Action |
|---|---|
| `Ctrl+Alt+R` | Global hotkey (Tauri tray shell): summon or hide the Relay window |
| `Ctrl+K` | Command palette (run, pause, abort, commit, switch workspace, jump to step) |
| `Ctrl+Shift+L` | Cycle views: Queue, Board, Studio, Lanes, Terminal |
| `Ctrl+Enter` | Save the step currently being edited |
| `←` / `→` | Switch output tabs or resize the inspector panel |

### Default CLI Flags

Configurable per workspace in **Space settings**:

| CLI | Default Flags |
|---|---|
| `claude` | `-p --permission-mode auto --output-format stream-json --verbose --include-partial-messages` |
| `agy` | `--dangerously-skip-permissions --print-timeout 25m --output-format stream-json` |

### Pocket Companion Security Model

- Off by default; binds only to the single Tailscale (`100.64.0.0/10`) or LAN IP you select (never `0.0.0.0`), or sits behind `tailscale serve --bg 4321` for automatic HTTPS.
- Pairing PINs are single-use (10-minute TTL) with per-IP (5 tries / 15-minute lockout) and global (10 tries) brute-force protection.
- Paired browsers receive an `HttpOnly`, `SameSite=Strict` signed cookie; Android devices receive a bearer token stored server-side only as a hash (30-day inactivity expiry).
- Remote clients can view live status/output, resolve permission requests, message Studio pods, and start/pause/continue/abort queues—they **cannot** view raw prompts, edit steps/settings, merge lanes, trigger rollbacks, or access terminals.

<details>
<summary>Mobile Companion HTTP Endpoints</summary>

| Endpoint | Purpose |
|---|---|
| `POST /api/mobile/pair` | Exchanges `{ pin, deviceName }` for `{ ok, token, deviceId, hostName }` |
| `GET /api/mobile/summary` | Compact (<2 KB) current run status, pending approvals, and recent notices |
| `POST /api/mobile/hooks/:id/resolve` | Resolves a pending permission request (`{ decision: "allow" \| "deny" }`) |
| `POST /api/mobile/queue/action` | Controls queue execution (`{ action: "pause" \| "abort" \| "start", workspaceId }`) |
| `GET /api/events?topics=notice` | Lightweight SSE stream for watchdog notifications |

</details>

## Project Structure

```text
relay/
├── server/               # Persistent Node.js daemon (index, runner, sessions, collabBus, worktrees, hooks, companion, terminals, skills, metrics)
├── bin/                  # Agent helpers: relay-mcp.mjs (MCP server), relay-bus.mjs (CLI bus), relay-hook.mjs (hook forwarder)
├── client/               # React 19 + Vite 8 web UI (Queue, Studio, Lanes, Terminal, Telemetry, Pocket Companion view)
├── desktop/              # Tauri v2 Windows tray shell & icon generator
├── android/              # Native Kotlin / Jetpack Compose Relay Pocket companion app
├── test/                 # 14 node:test integration & unit suites (108 tests) + mock-agent harness
├── launch.bat            # Windows daemon & browser launcher
├── Relay.vbs             # Windowless Windows launcher
└── stop.bat              # Graceful daemon shutdown script
```

### Local Runtime Files (Git-Ignored)

- `data.json` — Workspaces, queued steps, Studio pods, lanes, and paired device token hashes
- `metrics.json` — Rolling CLI telemetry history (up to 5,000 runs)
- `logs/` — Full transcripts of runs, unlinked Studio pod notes, and `daemon.log`
