/**
 * Background tasks TUI — live-tailing split-pane overlay + fallback selector.
 *
 * Opened via Shift+Down, Ctrl+Shift+J, or /bg-list.
 *
 * Uses Pi's `ctx.ui.custom(..., { overlay: true })` when available to render a
 * responsive, live-updating viewer:
 *   - Wide terminals (>= 96 cols): task list on the left, live output / full
 *     prompt preview on the right.
 *   - Narrow terminals (< 96 cols): compact task list on top, preview below.
 *
 * Falls back to `ctx.ui.select()` / `ctx.ui.editor()` when `ctx.ui.custom` is
 * not present (e.g. non-overlay contexts or legacy test stubs).
 */

import { statSync } from "node:fs";
import type {
    Job,
    UiComponent,
    UiContext,
    UiMouseEvent,
    UiTheme,
    UiTui,
} from "./types.ts";
import { isTerminalStatus, OUTPUT_PREVIEW_CHARS, PREVIEW_CHARS } from "./types.ts";
import type { BackgroundRegistry } from "./state.ts";
import { formatCost, formatDuration, formatTokens, jobLabel, oneLine } from "./format.ts";
import { terminateJobSilently } from "./lifecycle.ts";
import { cleanupTerminal, forget, readLogTail, renderSidebar } from "./registry.ts";
import { sanitizeDisplayLine } from "./output.ts";
import {
    detectBufferingHint,
    formatRssKb,
    inspectProcessGroup,
    type LiveProcessInfo,
} from "./proc-info.ts";

const OVERLAY_REFRESH_MS = 500;
const SPLIT_MIN_WIDTH = 96;
const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

type PreviewTab = "output" | "details";

type OverlayExit =
    | { kind: "close" }
    | { kind: "editor"; jobId: string; tab: PreviewTab };

// ─── ANSI-safe width & wrapping primitives ───────────────────────────────

/** Strip ANSI CSI codes for visible-column calculations. */
export function stripAnsi(text: string): string {
    return text.replace(ANSI_RE, "");
}

/**
 * Display width of a single Unicode code point (East Asian Wide / emoji = 2,
 * combining marks = 0, standard glyphs and box-drawing chars = 1).
 */
function codePointWidth(cp: number): number {
    if (cp === 0) return 0;
    if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
    // Combining diacritical marks
    if (
        (cp >= 0x0300 && cp <= 0x036f) ||
        (cp >= 0x1ab0 && cp <= 0x1aff) ||
        (cp >= 0x1dc0 && cp <= 0x1dff) ||
        (cp >= 0x20d0 && cp <= 0x20ff) ||
        (cp >= 0xfe20 && cp <= 0xfe2f) ||
        (cp >= 0xfe00 && cp <= 0xfe0f)
    ) {
        return 0;
    }
    // Wide CJK + emoji ranges
    if (
        (cp >= 0x1100 && cp <= 0x115f) ||
        (cp >= 0x2e80 && cp <= 0x303e) ||
        (cp >= 0x3040 && cp <= 0xa4cf) ||
        (cp >= 0xac00 && cp <= 0xd7a3) ||
        (cp >= 0xf900 && cp <= 0xfaff) ||
        (cp >= 0xfe10 && cp <= 0xfe19) ||
        (cp >= 0xfe30 && cp <= 0xfe6f) ||
        (cp >= 0xff00 && cp <= 0xff60) ||
        (cp >= 0xffe0 && cp <= 0xffe6) ||
        (cp >= 0x1f300 && cp <= 0x1fbff) ||
        (cp >= 0x20000 && cp <= 0x3fffd)
    ) {
        return 2;
    }
    return 1;
}

/** Visible column width of a string (ignoring ANSI escapes). */
export function visibleWidth(text: string): number {
    let w = 0;
    for (const ch of stripAnsi(text)) {
        const cp = ch.codePointAt(0);
        if (cp !== undefined) w += codePointWidth(cp);
    }
    return w;
}

/** Truncate plain (non-ANSI) text to at most `maxCols` display columns. */
export function truncatePlain(text: string, maxCols: number): string {
    if (maxCols <= 0) return "";
    if (visibleWidth(text) <= maxCols) return text;
    if (maxCols === 1) return "…";
    let out = "";
    let cols = 0;
    const limit = maxCols - 1;
    for (const ch of text) {
        const cp = ch.codePointAt(0);
        const w = cp !== undefined ? codePointWidth(cp) : 1;
        if (cols + w > limit) break;
        out += ch;
        cols += w;
    }
    return `${out}…`;
}

/** Truncate an ANSI-styled string to `maxCols` visible columns, resetting SGR if clipped. */
function truncateAnsi(text: string, maxCols: number): string {
    if (maxCols <= 0) return "";
    if (visibleWidth(text) <= maxCols) return text;
    let out = "";
    let cols = 0;
    let i = 0;
    let hasAnsi = false;
    const limit = Math.max(0, maxCols - 1);
    while (i < text.length) {
        if (text.charCodeAt(i) === 0x1b && text[i + 1] === "[") {
            const m = /^\u001b\[[0-9;?]*[ -/]*[@-~]/.exec(text.slice(i));
            if (m) {
                out += m[0];
                i += m[0].length;
                hasAnsi = true;
                continue;
            }
        }
        const cp = text.codePointAt(i)!;
        const ch = String.fromCodePoint(cp);
        const w = codePointWidth(cp);
        if (cols + w > limit) break;
        out += ch;
        cols += w;
        i += ch.length;
    }
    const suffix = maxCols >= 1 ? "…" : "";
    return hasAnsi ? `${out}${suffix}\u001b[0m` : `${out}${suffix}`;
}

/** Fit an ANSI-styled string to exact display width `cols` (truncate or right-pad). */
function fitWidth(text: string, cols: number): string {
    if (cols <= 0) return "";
    const clipped = truncateAnsi(text, cols);
    const pad = cols - visibleWidth(clipped);
    return pad > 0 ? clipped + " ".repeat(pad) : clipped;
}

/** Wrap a single plain text line into visual lines of at most `maxCols` columns. */
export function wrapPlainLine(line: string, maxCols: number): string[] {
    if (maxCols <= 0) return [""];
    if (line.length === 0) return [""];
    if (visibleWidth(line) <= maxCols) return [line];

    const out: string[] = [];
    let current = "";
    let curCols = 0;

    // Split on spaces while preserving indentation / spacing nicely.
    const tokens = line.split(/( +)/);
    for (const token of tokens) {
        if (!token) continue;
        const tokWidth = visibleWidth(token);
        if (curCols + tokWidth <= maxCols) {
            current += token;
            curCols += tokWidth;
            continue;
        }
        // Flush current line if non-empty.
        if (curCols > 0) {
            out.push(current.trimEnd());
            current = "";
            curCols = 0;
            // Skip leading whitespace on wrapped continuation lines.
            if (/^ +$/.test(token)) continue;
        }
        // Token itself is wider than maxCols — hard-break by grapheme/code point.
        if (tokWidth > maxCols) {
            for (const ch of token) {
                const cp = ch.codePointAt(0);
                const w = cp !== undefined ? codePointWidth(cp) : 1;
                if (curCols + w > maxCols && curCols > 0) {
                    out.push(current);
                    current = "";
                    curCols = 0;
                }
                current += ch;
                curCols += w;
            }
        } else {
            current = token;
            curCols = tokWidth;
        }
    }
    if (current.length > 0 || out.length === 0) {
        out.push(current);
    }
    return out;
}

// ─── Data helpers ────────────────────────────────────────────────────────

/** Collect live + recently-terminal jobs (running first, newest first, deduplicated). */
export function getAllOverlayJobs(reg: BackgroundRegistry): Job[] {
    const byId = new Map<string, Job>();
    for (const j of reg.jobs.values()) byId.set(j.id, j);
    for (const j of reg.recentTerminal) {
        if (!byId.has(j.id)) byId.set(j.id, j);
    }
    const all = Array.from(byId.values());
    const running = all
        .filter((j) => !isTerminalStatus(j.status))
        .sort((a, b) => b.startTime - a.startTime);
    const terminal = all
        .filter((j) => isTerminalStatus(j.status))
        .sort((a, b) => b.startTime - a.startTime);
    return [...running, ...terminal];
}

function getJobList(reg: BackgroundRegistry): Job[] {
    const all = Array.from(reg.jobs.values());
    const running = all.filter((j) => j.status === "running").sort((a, b) => b.startTime - a.startTime);
    const terminal = all.filter((j) => j.status !== "running").sort((a, b) => b.startTime - a.startTime);
    return [...running, ...terminal];
}

function statusIcon(job: Job): string {
    switch (job.status) {
        case "pending": return "◌";
        case "running": return job.kind === "monitor" ? "◉" : "▶";
        case "completed": return "✓";
        case "failed": return "✗";
        case "killed": return "✗";
    }
}

function statusColor(job: Job): string {
    switch (job.status) {
        case "running": return "accent";
        case "completed": return "success";
        case "failed": return "error";
        case "killed": return "warning";
        case "pending": return "muted";
    }
}

function kindBadge(job: Job): string {
    switch (job.kind) {
        case "agent": return "agent";
        case "monitor": return "mon";
        default: return "shell";
    }
}

function colorizeOutputLine(line: string, theme: UiTheme): string {
    const trimmed = line.trimStart();
    if (trimmed.startsWith("▸ ")) return theme.fg("accent", line);
    if (trimmed.startsWith("✓ ")) return theme.fg("success", line);
    if (trimmed.startsWith("✗ ")) return theme.fg("error", line);
    if (trimmed.startsWith("↻ ")) return theme.fg("warning", line);
    if (trimmed.startsWith("...[truncated")) return theme.fg("dim", line);
    return line;
}

function applyBg(theme: UiTheme, colour: string, text: string): string {
    return typeof theme.bg === "function" ? theme.bg(colour, text) : text;
}

function applyBold(theme: UiTheme, text: string): string {
    return typeof theme.bold === "function" ? theme.bold(text) : text;
}

/** Highlight case-insensitive occurrences of `query` on a plain line without breaking ANSI. */
function highlightMatches(
    raw: string,
    query: string,
    isCurrentLine: boolean,
    theme: UiTheme
): string {
    if (!query) return colorizeOutputLine(raw, theme);
    const lowerRaw = raw.toLowerCase();
    const lowerQ = query.toLowerCase();
    if (!lowerRaw.includes(lowerQ)) return colorizeOutputLine(raw, theme);

    let out = "";
    let pos = 0;
    while (pos < raw.length) {
        const idx = lowerRaw.indexOf(lowerQ, pos);
        if (idx === -1) {
            out += colorizeOutputLine(raw.slice(pos), theme);
            break;
        }
        if (idx > pos) {
            out += colorizeOutputLine(raw.slice(pos, idx), theme);
        }
        const seg = raw.slice(idx, idx + query.length);
        const hi =
            typeof theme.bg === "function"
                ? theme.bg(
                      isCurrentLine ? "searchMatchBg" : "selectedBg",
                      applyBold(theme, theme.fg(isCurrentLine ? "searchMatchText" : "accent", seg))
                  )
                : applyBold(theme, theme.fg(isCurrentLine ? "warning" : "accent", seg));
        out += hi;
        pos = idx + query.length;
    }
    return out;
}

// ─── Interactive Live Overlay Component ──────────────────────────────────

export class BackgroundTasksOverlay implements UiComponent {
    private selectedId: string | undefined;
    private listScroll = 0;
    private previewScroll = 0;
    private followTail = true;
    private tab: PreviewTab;
    private wrapLines = true;
    private searchMode = false;
    private searchQuery = "";
    private searchMatches: number[] = [];
    private searchMatchIdx = 0;
    private pendingJumpToMatch = false;
    private confirmKillId: string | undefined;
    private notice: string | undefined;
    private lastRenderHeight = 20;
    private lastRefreshKey = "";
    private timer: NodeJS.Timeout | undefined;
    private logCache = new Map<string, { size: number; text: string }>();
    private procCache = new Map<number, { ts: number; procs: LiveProcessInfo[] }>();

    private readonly reg: BackgroundRegistry;
    private readonly ctx: UiContext;
    private readonly tui: UiTui;
    private readonly theme: UiTheme;
    private readonly done: (result: OverlayExit) => void;

    constructor(args: {
        reg: BackgroundRegistry;
        ctx: UiContext;
        tui: UiTui;
        theme: UiTheme;
        done: (result: OverlayExit) => void;
        initialJobId?: string;
        initialTab?: PreviewTab;
    }) {
        this.reg = args.reg;
        this.ctx = args.ctx;
        this.tui = args.tui;
        this.theme = args.theme;
        this.done = args.done;
        this.selectedId = args.initialJobId;
        this.tab = args.initialTab ?? "output";

        this.timer = setInterval(() => this.onTick(), OVERLAY_REFRESH_MS);
        this.timer.unref();
    }

    invalidate(): void {
        this.logCache.clear();
        this.procCache.clear();
    }

    private getLiveProcesses(job: Job): LiveProcessInfo[] {
        if (isTerminalStatus(job.status) || !job.pid) return [];
        const now = Date.now();
        const cached = this.procCache.get(job.pid);
        if (cached && now - cached.ts < 1_000) return cached.procs;
        const procs = inspectProcessGroup(job.pid);
        this.procCache.set(job.pid, { ts: now, procs });
        return procs;
    }

    dispose(): void {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = undefined;
        }
    }

    private onTick(): void {
        const jobs = getAllOverlayJobs(this.reg);
        const sel = this.resolveSelected(jobs);
        let logSize = -1;
        if (sel) {
            try {
                logSize = statSync(sel.logPath).size;
            } catch {
                logSize = -1;
            }
        }
        const sec = Math.floor(Date.now() / 1000);
        const hasRunning = jobs.some((j) => !isTerminalStatus(j.status));
        const key = [
            jobs.map((j) => `${j.id}:${j.status}:${j.turnCount ?? 0}:${j.usage?.totalTokens ?? 0}:${j.liveStatus ?? ""}`).join(","),
            sel?.id ?? "",
            logSize,
            hasRunning ? sec : 0,
        ].join("|");

        if (key !== this.lastRefreshKey) {
            this.lastRefreshKey = key;
            this.tui.requestRender();
        }
    }

    private resolveSelected(jobs: Job[]): Job | undefined {
        if (jobs.length === 0) {
            this.selectedId = undefined;
            return undefined;
        }
        const match = this.selectedId
            ? jobs.find((j) => j.id === this.selectedId)
            : undefined;
        const picked = match ?? jobs[0];
        this.selectedId = picked.id;
        return picked;
    }

    private readCachedLog(job: Job): string {
        let size = -1;
        try {
            size = statSync(job.logPath).size;
        } catch {
            return "";
        }
        const cached = this.logCache.get(job.logPath);
        if (cached && cached.size === size) return cached.text;
        const text = readLogTail(job, OUTPUT_PREVIEW_CHARS);
        const normalized = text === "(no output yet)" ? "" : text;
        this.logCache.set(job.logPath, { size, text: normalized });
        return normalized;
    }

    private buildPreviewLines(job: Job, paneWidth: number): { raw: string; styled: string }[] {
        const lines: { raw: string; styled: string }[] = [];
        const safeW = Math.max(10, paneWidth);

        if (this.tab === "details") {
            const pushHeading = (label: string) => {
                lines.push({ raw: label, styled: applyBold(this.theme, this.theme.fg("accent", label)) });
            };
            const pushBody = (text: string) => {
                for (const rawLine of text.split(/\r?\n/)) {
                    const clean = sanitizeDisplayLine(rawLine);
                    const wrapped = this.wrapLines ? wrapPlainLine(clean, safeW) : [truncatePlain(clean, safeW)];
                    for (const w of wrapped) {
                        lines.push({ raw: w, styled: w });
                    }
                }
            };

            if (job.prompt) {
                pushHeading("Task Prompt");
                pushBody(job.prompt);
                lines.push({ raw: "", styled: "" });
            }

            pushHeading("Command");
            pushBody(job.command);
            lines.push({ raw: "", styled: "" });

            pushHeading("Metadata");
            const meta = [
                `ID:       ${job.id} (${kindBadge(job)})`,
                `Status:   ${statusIcon(job)} ${job.status}${job.exitCode !== undefined ? ` (exit ${job.exitCode})` : ""}`,
                `PID:      ${job.pid}`,
                `Started:  ${new Date(job.startTime).toLocaleString()}`,
                `Elapsed:  ${formatDuration(Date.now() - job.startTime)}`,
                ...(job.turnCount ? [`Turns:    ${job.turnCount}`] : []),
                ...(job.usage
                    ? [
                          `Context:  ${formatTokens(job.usage.contextTokens)} tokens` +
                              (job.usage.totalTokens > 0
                                  ? ` · total ${formatTokens(job.usage.totalTokens)}`
                                  : "") +
                              (job.usage.cacheReadTokens > 0 && job.usage.totalTokens > 0
                                  ? ` (${Math.round((job.usage.cacheReadTokens / job.usage.totalTokens) * 100)}% cached)`
                                  : ""),
                      ]
                    : []),
                ...(job.usage && job.usage.costUsd > 0
                    ? [`Cost:     ${formatCost(job.usage.costUsd)}`]
                    : []),
                ...(job.sessionId ? [`Session:  ${job.sessionId}`] : []),
                ...(job.cwd ? [`Cwd:      ${job.cwd}`] : []),
                ...(job.liveStatus ? [`Activity: ${job.liveStatus}`] : []),
                `Log:      ${job.logPath}`,
            ];
            for (const m of meta) {
                const wrapped = this.wrapLines ? wrapPlainLine(m, safeW) : [truncatePlain(m, safeW)];
                for (const w of wrapped) {
                    lines.push({ raw: w, styled: this.theme.fg("muted", w) });
                }
            }

            const procs = this.getLiveProcesses(job);
            if (procs.length > 0) {
                lines.push({ raw: "", styled: "" });
                pushHeading(`Active Processes (${procs.length})`);
                for (const p of procs) {
                    const mem = formatRssKb(p.rssKb);
                    const tag = mem ? `${p.state} · ${mem}` : p.state;
                    const row = truncatePlain(`${p.state === "R" ? "●" : "○"} ${p.pid} [${tag}] ${p.cmdline}`, safeW);
                    lines.push({
                        raw: row,
                        styled: p.state === "R" ? this.theme.fg("success", row) : this.theme.fg("muted", row),
                    });
                }
            }
            return lines;
        }

        // Output tab — live human-readable log.
        const raw = this.readCachedLog(job);
        if (!raw) {
            const pushWrapped = (text: string, style?: (s: string) => string) => {
                for (const rawLine of text.split(/\r?\n/)) {
                    const clean = sanitizeDisplayLine(rawLine);
                    const wrapped = this.wrapLines ? wrapPlainLine(clean, safeW) : [truncatePlain(clean, safeW)];
                    for (const w of wrapped) {
                        lines.push({ raw: w, styled: style ? style(w) : w });
                    }
                }
            };

            const waiting = job.liveStatus
                ? `Current activity: ${job.liveStatus}`
                : job.status === "running"
                  ? "No output written to log yet (0 bytes so far)."
                  : "(no output captured)";
            pushWrapped(waiting, (s) => this.theme.fg("accent", s));

            if (job.status === "running" && job.kind !== "agent") {
                const bufHint = detectBufferingHint(job.command);
                if (bufHint) {
                    pushWrapped(`Note: ${bufHint}`, (s) => this.theme.fg("warning", s));
                }
            }

            const procs = this.getLiveProcesses(job);
            if (procs.length > 0) {
                lines.push({ raw: "", styled: "" });
                const h = `Active Processes (${procs.length})`;
                lines.push({ raw: h, styled: applyBold(this.theme, this.theme.fg("accent", h)) });
                for (const p of procs) {
                    const mem = formatRssKb(p.rssKb);
                    const tag = mem ? `${p.state} · ${mem}` : p.state;
                    const row = truncatePlain(`${p.state === "R" ? "●" : "○"} ${p.pid} [${tag}] ${p.cmdline}`, safeW);
                    lines.push({
                        raw: row,
                        styled: p.state === "R" ? this.theme.fg("success", row) : this.theme.fg("muted", row),
                    });
                }
            }

            // Always show the task prompt / command so an empty log is never a blank screen.
            const previewBody = job.prompt ?? job.command;
            if (previewBody) {
                lines.push({ raw: "", styled: "" });
                const h = job.prompt ? "Task Prompt" : "Running Command";
                lines.push({ raw: h, styled: applyBold(this.theme, this.theme.fg("muted", h)) });
                pushWrapped(previewBody, (s) => this.theme.fg("muted", s));
            }
            return lines;
        }

        const rawLines = raw.split("\n");
        // Drop a single trailing empty line caused by final `\n`.
        if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
            rawLines.pop();
        }
        for (const r of rawLines) {
            // Collapse CR redraws to the last non-empty segment per line.
            const segs = r.split("\r");
            let picked = "";
            for (let i = segs.length - 1; i >= 0; i--) {
                const s = sanitizeDisplayLine(segs[i]);
                if (s.trim().length > 0 || i === 0) {
                    picked = s;
                    break;
                }
            }
            const visual = this.wrapLines
                ? wrapPlainLine(picked, safeW)
                : [truncatePlain(picked, safeW)];
            for (const v of visual) {
                lines.push({ raw: v, styled: colorizeOutputLine(v, this.theme) });
            }
        }
        return lines;
    }

    handleMouse(event: UiMouseEvent): unknown {
        const delta =
            typeof event.deltaY === "number"
                ? event.deltaY
                : event.button === "wheelUp" || event.type === "wheelUp"
                  ? -3
                  : event.button === "wheelDown" || event.type === "wheelDown"
                    ? 3
                    : 0;
        if (delta !== 0) {
            this.scrollPreviewBy(delta > 0 ? 3 : -3);
            this.tui.requestRender();
            return { handled: true };
        }
        return undefined;
    }

    private scrollPreviewBy(delta: number): void {
        if (delta < 0) {
            this.followTail = false;
            this.previewScroll = Math.max(0, this.previewScroll + delta);
        } else {
            this.previewScroll = Math.max(0, this.previewScroll + delta);
        }
    }

    handleInput(data: string): void {
        const jobs = getAllOverlayJobs(this.reg);
        const sel = this.resolveSelected(jobs);

        // Handle inline kill confirmation first.
        if (this.confirmKillId) {
            if (data === "y" || data === "Y" || data === "\r" || data === "\n") {
                const target = jobs.find((j) => j.id === this.confirmKillId);
                this.confirmKillId = undefined;
                if (target && !isTerminalStatus(target.status)) {
                    terminateJobSilently(this.reg, target);
                    renderSidebar(this.reg, this.ctx);
                    this.notice = `Killed ${truncatePlain(jobLabel(target), 32)}`;
                }
            } else {
                this.confirmKillId = undefined;
                this.notice = "Kill cancelled";
            }
            this.tui.requestRender();
            return;
        }

        // Interactive search input mode (`/`).
        if (this.searchMode) {
            if (data === "\u001b" || data === "\u001b[27u" || data === "\u0003") {
                this.searchMode = false;
                this.searchQuery = "";
                this.searchMatches = [];
                this.searchMatchIdx = 0;
                this.tui.requestRender();
                return;
            }
            if (data === "\r" || data === "\n") {
                this.searchMode = false;
                this.tui.requestRender();
                return;
            }
            if (data === "\u007f" || data === "\u0008") {
                this.searchQuery = this.searchQuery.slice(0, -1);
                this.searchMatchIdx = 0;
                this.pendingJumpToMatch = this.searchQuery.length > 0;
                this.tui.requestRender();
                return;
            }
            if (data === "\u0015") {
                this.searchQuery = "";
                this.searchMatches = [];
                this.searchMatchIdx = 0;
                this.tui.requestRender();
                return;
            }
            // Append printable characters (ignore escape sequences / control keys).
            if (!data.startsWith("\u001b")) {
                const printable = [...data]
                    .filter((ch) => {
                        const cp = ch.codePointAt(0) ?? 0;
                        return cp >= 32 && cp !== 127;
                    })
                    .join("");
                if (printable) {
                    this.searchQuery += printable;
                    this.searchMatchIdx = 0;
                    this.pendingJumpToMatch = true;
                    this.tui.requestRender();
                }
            }
            return;
        }

        this.notice = undefined;

        // Esc clears an active search first; second Esc (or q / Ctrl+C) closes.
        if (data === "\u001b" || data === "\u001b[27u") {
            if (this.searchQuery) {
                this.searchQuery = "";
                this.searchMatches = [];
                this.searchMatchIdx = 0;
                this.tui.requestRender();
                return;
            }
            this.done({ kind: "close" });
            return;
        }
        if (data === "q" || data === "\u0003") {
            this.done({ kind: "close" });
            return;
        }

        if (jobs.length === 0) {
            this.tui.requestRender();
            return;
        }

        const idx = sel ? jobs.findIndex((j) => j.id === sel.id) : 0;

        // Move selection up
        if (data === "\u001b[A" || data === "\u001bOA" || data === "k") {
            const nextIdx = (idx - 1 + jobs.length) % jobs.length;
            this.selectedId = jobs[nextIdx].id;
            this.followTail = true;
            this.previewScroll = 0;
            this.tui.requestRender();
            return;
        }

        // Move selection down
        if (data === "\u001b[B" || data === "\u001bOB" || data === "j") {
            const nextIdx = (idx + 1) % jobs.length;
            this.selectedId = jobs[nextIdx].id;
            this.followTail = true;
            this.previewScroll = 0;
            this.tui.requestRender();
            return;
        }

        // Scroll preview up (PgUp / u / Ctrl+U)
        if (data === "\u001b[5~" || data === "u" || data === "\u0015") {
            const step = Math.max(3, Math.floor(this.lastRenderHeight / 2));
            this.scrollPreviewBy(-step);
            this.tui.requestRender();
            return;
        }

        // Scroll preview down (PgDn / d / Ctrl+D)
        if (data === "\u001b[6~" || data === "d" || data === "\u0004") {
            const step = Math.max(3, Math.floor(this.lastRenderHeight / 2));
            this.scrollPreviewBy(step);
            this.tui.requestRender();
            return;
        }

        // Jump top (Home / g)
        if (data === "\u001b[H" || data === "\u001b[1~" || data === "\u001bOH" || data === "g") {
            this.followTail = false;
            this.previewScroll = 0;
            this.tui.requestRender();
            return;
        }

        // Jump bottom + live follow (End / G / f)
        if (data === "\u001b[F" || data === "\u001b[4~" || data === "\u001bOF" || data === "G" || data === "f") {
            this.followTail = true;
            this.tui.requestRender();
            return;
        }

        // Toggle Output <-> Prompt/Details tab (Tab / p)
        if (data === "\t" || data === "p") {
            this.tab = this.tab === "output" ? "details" : "output";
            this.followTail = this.tab === "output";
            this.previewScroll = 0;
            this.tui.requestRender();
            return;
        }

        // Toggle line wrap (w)
        if (data === "w") {
            this.wrapLines = !this.wrapLines;
            this.tui.requestRender();
            return;
        }

        // Start in-overlay search (/)
        if (data === "/") {
            this.searchMode = true;
            this.searchQuery = "";
            this.searchMatches = [];
            this.searchMatchIdx = 0;
            this.tui.requestRender();
            return;
        }

        // Next / previous search match (n / N)
        if ((data === "n" || data === "N") && this.searchQuery) {
            if (this.searchMatches.length > 0) {
                const delta = data === "n" ? 1 : -1;
                this.searchMatchIdx =
                    (this.searchMatchIdx + delta + this.searchMatches.length) %
                    this.searchMatches.length;
                this.pendingJumpToMatch = true;
            } else {
                this.notice = `No matches for "${this.searchQuery}"`;
            }
            this.tui.requestRender();
            return;
        }

        // One-key Retry (R) for finished/failed/killed jobs
        if (data === "R" && sel) {
            if (!isTerminalStatus(sel.status)) {
                this.notice = "Still running (press x to kill first, then R to retry)";
            } else if (!sel.retry) {
                this.notice = "Retry is not available for this task";
            } else {
                try {
                    const relaunched = sel.retry(this.ctx);
                    this.selectedId = relaunched.id;
                    this.tab = "output";
                    this.followTail = true;
                    this.previewScroll = 0;
                    this.searchQuery = "";
                    this.searchMatches = [];
                    this.notice = `Retried → ${relaunched.id}`;
                } catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    this.notice = `Retry failed: ${truncatePlain(oneLine(msg), 60)}`;
                }
            }
            this.tui.requestRender();
            return;
        }

        // Open selected job in full editor (e / Enter)
        if ((data === "e" || data === "\r" || data === "\n") && sel) {
            this.done({ kind: "editor", jobId: sel.id, tab: this.tab });
            return;
        }

        // Kill selected running job (x) — asks confirmation
        if (data === "x" && sel) {
            if (isTerminalStatus(sel.status)) {
                this.notice = "Already finished (press r to remove)";
            } else {
                this.confirmKillId = sel.id;
            }
            this.tui.requestRender();
            return;
        }

        // Remove selected terminal job (r)
        if (data === "r" && sel) {
            if (!isTerminalStatus(sel.status)) {
                this.notice = "Still running (press x to kill first)";
            } else {
                forget(this.reg, sel);
                const ringIdx = this.reg.recentTerminal.findIndex((j) => j.id === sel.id);
                if (ringIdx !== -1) this.reg.recentTerminal.splice(ringIdx, 1);
                renderSidebar(this.reg, this.ctx);
                this.notice = `Removed ${sel.id}`;
            }
            this.tui.requestRender();
            return;
        }

        // Clear all finished jobs (c)
        if (data === "c") {
            const { purged } = cleanupTerminal(this.reg);
            renderSidebar(this.reg, this.ctx);
            this.notice = purged > 0 ? `Cleared ${purged} finished task${purged === 1 ? "" : "s"}` : "No finished tasks to clear";
            this.tui.requestRender();
        }
    }

    render(width: number): readonly string[] {
        const theme = this.theme;
        const safeWidth = Math.max(16, width);
        const innerWidth = safeWidth - 2;
        const termRows = this.tui.terminal?.rows ?? 32;
        const maxOverlayRows = Math.max(10, Math.min(36, Math.floor(termRows * 0.84)));

        const jobs = getAllOverlayJobs(this.reg);
        const sel = this.resolveSelected(jobs);
        const runningCount = jobs.filter((j) => !isTerminalStatus(j.status)).length;
        const finishedCount = jobs.length - runningCount;

        const border = (s: string) => theme.fg("borderMuted", s);
        const accentBorder = (s: string) => theme.fg("borderAccent", s);

        // Top frame bar
        const summaryParts: string[] = [];
        if (runningCount > 0) summaryParts.push(`${runningCount} running`);
        if (finishedCount > 0) summaryParts.push(`${finishedCount} finished`);
        const summaryStr = summaryParts.length > 0 ? ` (${summaryParts.join(", ")})` : "";
        const titlePlain = ` Background Tasks${summaryStr} `;
        const titleStyled = applyBold(theme, theme.fg("accent", titlePlain));
        const topFill = Math.max(0, innerWidth - 1 - visibleWidth(titlePlain));
        const topLine =
            accentBorder("╭─") + titleStyled + border("─".repeat(topFill) + "╮");

        const bottomLine = border(`╰${"─".repeat(innerWidth)}╯`);
        const buildFooterRow = (): string => {
            let footerContent: string;
            if (this.searchMode) {
                const countInfo = !this.searchQuery
                    ? "type to search · Enter confirm · Esc cancel"
                    : this.searchMatches.length > 0
                      ? `${this.searchMatchIdx + 1}/${this.searchMatches.length} matches · Enter confirm · Esc cancel`
                      : "no matches · Esc cancel";
                footerContent =
                    theme.fg("accent", ` /${this.searchQuery}▌ `) +
                    theme.fg(
                        this.searchQuery && this.searchMatches.length === 0 ? "warning" : "dim",
                        countInfo
                    );
            } else if (this.confirmKillId && sel) {
                footerContent = theme.fg(
                    "warning",
                    ` Kill ${truncatePlain(jobLabel(sel), 30)} (${sel.id})? [y/N]`
                );
            } else if (this.notice) {
                footerContent = theme.fg("accent", ` ${this.notice}`);
            } else if (this.searchQuery) {
                footerContent = theme.fg(
                    "dim",
                    ` Search "/${truncatePlain(this.searchQuery, 20)}": n/N next/prev · / new search · Esc clear`
                );
            } else {
                const helpFull =
                    " ↑/↓ task · / search · u/d scroll · Tab prompt · R retry · x kill · e editor · q close";
                const helpShort = " ↑/↓ task · / search · Tab prompt · R retry · x kill · q close";
                const chosen = visibleWidth(helpFull) <= innerWidth ? helpFull : helpShort;
                footerContent = theme.fg("dim", chosen);
            }
            return border("│") + fitWidth(footerContent, innerWidth) + border("│");
        };

        // Empty state
        if (jobs.length === 0 || !sel) {
            const emptyMsg = theme.fg("muted", "  No background tasks running or recently finished.");
            return [
                topLine,
                border("│") + " ".repeat(innerWidth) + border("│"),
                border("│") + fitWidth(emptyMsg, innerWidth) + border("│"),
                border("│") + " ".repeat(innerWidth) + border("│"),
                border(`├${"─".repeat(innerWidth)}┤`),
                buildFooterRow(),
                bottomLine,
            ];
        }

        const bodyRows = Math.max(8, maxOverlayRows - 4); // top + divider + footer + bottom

        const lines: string[] = [topLine];

        if (safeWidth >= SPLIT_MIN_WIDTH) {
            // ── Wide split-pane layout ──
            const leftWidth = Math.max(28, Math.min(44, Math.floor(innerWidth * 0.35)));
            const rightWidth = innerWidth - leftWidth - 1; // 1 col for middle divider │

            const leftLines = this.renderTaskList(jobs, sel, leftWidth, bodyRows);
            const rightLines = this.renderDetailPane(sel, rightWidth, bodyRows);

            for (let i = 0; i < bodyRows; i++) {
                const l = fitWidth(leftLines[i] ?? "", leftWidth);
                const r = fitWidth(rightLines[i] ?? "", rightWidth);
                lines.push(border("│") + l + border("│") + r + border("│"));
            }
            lines.push(
                border(
                    `├${"─".repeat(leftWidth)}┴${"─".repeat(rightWidth)}┤`
                )
            );
        } else {
            // ── Narrow stacked layout ──
            const listRows = Math.max(3, Math.min(5, jobs.length));
            const previewRows = Math.max(5, bodyRows - listRows - 1);

            const listLines = this.renderTaskList(jobs, sel, innerWidth, listRows);
            const detailLines = this.renderDetailPane(sel, innerWidth, previewRows);

            for (const l of listLines) {
                lines.push(border("│") + fitWidth(l, innerWidth) + border("│"));
            }
            lines.push(border(`├${"─".repeat(innerWidth)}┤`));
            for (const r of detailLines) {
                lines.push(border("│") + fitWidth(r, innerWidth) + border("│"));
            }
            lines.push(border(`├${"─".repeat(innerWidth)}┤`));
        }

        lines.push(buildFooterRow());
        lines.push(bottomLine);
        return lines;
    }

    private renderTaskList(
        jobs: Job[],
        selected: Job,
        paneWidth: number,
        maxRows: number
    ): string[] {
        const theme = this.theme;
        const selIdx = Math.max(0, jobs.findIndex((j) => j.id === selected.id));

        // Keep selected row in view.
        if (selIdx < this.listScroll) this.listScroll = selIdx;
        if (selIdx >= this.listScroll + maxRows) {
            this.listScroll = selIdx - maxRows + 1;
        }
        const maxStart = Math.max(0, jobs.length - maxRows);
        this.listScroll = Math.min(this.listScroll, maxStart);

        const rows: string[] = [];
        const visible = jobs.slice(this.listScroll, this.listScroll + maxRows);

        for (const job of visible) {
            const isSel = job.id === selected.id;
            const icon = statusIcon(job);
            const dur = !isTerminalStatus(job.status)
                ? formatDuration(Date.now() - job.startTime)
                : job.status === "completed"
                  ? "done"
                  : job.status;
            const badge = kindBadge(job);
            const prefixPlain = `${isSel ? "▍" : " "}${icon} `;
            const suffixPlain = ` ${dur} `;
            const tagPlain = `[${badge}] `;
            const availForName = Math.max(
                4,
                paneWidth - visibleWidth(prefixPlain) - visibleWidth(tagPlain) - visibleWidth(suffixPlain)
            );
            const nameText = truncatePlain(oneLine(jobLabel(job)), availForName);
            const padMid = Math.max(
                0,
                paneWidth -
                    visibleWidth(prefixPlain) -
                    visibleWidth(tagPlain) -
                    visibleWidth(nameText) -
                    visibleWidth(suffixPlain)
            );

            const styledIcon = theme.fg(statusColor(job), icon);
            const styledMarker = isSel ? theme.fg("accent", "▍") : " ";
            const styledTag = theme.fg("dim", tagPlain);
            const styledName = isSel ? applyBold(theme, nameText) : nameText;
            const styledDur = theme.fg("muted", suffixPlain);

            const line = `${styledMarker}${styledIcon} ${styledTag}${styledName}${" ".repeat(padMid)}${styledDur}`;
            rows.push(isSel ? applyBg(theme, "selectedBg", fitWidth(line, paneWidth)) : line);
        }

        while (rows.length < maxRows) {
            rows.push("");
        }
        return rows;
    }

    private renderDetailPane(job: Job, paneWidth: number, maxRows: number): string[] {
        const theme = this.theme;
        const innerW = Math.max(12, paneWidth - 2); // 1-col left/right padding
        const pad = (s: string) => ` ${fitWidth(s, innerW)} `;

        // Header line 1: status + duration + turns + live token/cost telemetry + name
        const icon = statusIcon(job);
        const dur = formatDuration(Date.now() - job.startTime);
        const metaParts = [dur];
        if (job.turnCount) metaParts.push(`t${job.turnCount}`);
        if (job.usage?.contextTokens) metaParts.push(`${formatTokens(job.usage.contextTokens)} ctx`);
        if (job.usage && job.usage.costUsd > 0) metaParts.push(formatCost(job.usage.costUsd));
        if (job.exitCode !== undefined) metaParts.push(`exit ${job.exitCode}`);
        const statusStr = `${icon} ${job.status} (${metaParts.join(" · ")})`;
        const titleBudget = Math.max(8, innerW - visibleWidth(statusStr) - 3);
        const shortName = truncatePlain(oneLine(jobLabel(job)), titleBudget);
        const header1 =
            theme.fg(statusColor(job), statusStr) +
            theme.fg("dim", " · ") +
            applyBold(theme, shortName);

        // Header line 2: tabs + live follow/scroll indicator + wrap indicator
        const outTab =
            this.tab === "output"
                ? applyBold(theme, theme.fg("accent", "[Output]"))
                : theme.fg("muted", " Output ");
        const detTab =
            this.tab === "details"
                ? applyBold(theme, theme.fg("accent", "[Prompt / Info]"))
                : theme.fg("muted", " Prompt / Info ");

        const viewportRows = Math.max(2, maxRows - 3); // header1 + tabBar + divider
        this.lastRenderHeight = viewportRows;

        const hasOutput = this.tab === "output" && this.readCachedLog(job).length > 0;
        const allLines = this.buildPreviewLines(job, innerW);

        // Compute search matches across active preview lines.
        const qLower = this.searchQuery.toLowerCase();
        const matches: number[] = [];
        if (qLower) {
            for (let i = 0; i < allLines.length; i++) {
                if (allLines[i].raw.toLowerCase().includes(qLower)) {
                    matches.push(i);
                }
            }
        }
        this.searchMatches = matches;
        if (matches.length === 0) {
            this.searchMatchIdx = 0;
        } else if (this.searchMatchIdx >= matches.length) {
            this.searchMatchIdx = 0;
        }

        const activeMatchLine = matches.length > 0 ? matches[this.searchMatchIdx] : -1;
        const maxScroll = Math.max(0, allLines.length - viewportRows);

        if (this.pendingJumpToMatch && activeMatchLine >= 0) {
            this.pendingJumpToMatch = false;
            this.followTail = false;
            const target = Math.max(0, activeMatchLine - Math.floor(viewportRows / 3));
            this.previewScroll = Math.min(target, maxScroll);
        } else if (this.followTail && hasOutput) {
            this.previewScroll = maxScroll;
        } else {
            this.previewScroll = Math.max(0, Math.min(this.previewScroll, maxScroll));
            if (hasOutput && !qLower && this.previewScroll >= maxScroll && maxScroll > 0) {
                this.followTail = true;
            }
        }

        const searchBadge = qLower
            ? matches.length > 0
                ? theme.fg("accent", `/${truncatePlain(this.searchQuery, 12)} (${this.searchMatchIdx + 1}/${matches.length}) `)
                : theme.fg("warning", `/${truncatePlain(this.searchQuery, 12)} (0) `)
            : "";

        const followBadge =
            this.tab !== "output"
                ? ""
                : this.followTail
                  ? theme.fg("success", "● LIVE")
                  : theme.fg(
                        "warning",
                        `L${this.previewScroll + 1}-${Math.min(allLines.length, this.previewScroll + viewportRows)}/${allLines.length}`
                    );
        const wrapBadge = this.wrapLines ? "" : theme.fg("dim", " nowrap");
        const leftTabs = `${outTab} ${detTab}`;
        const rightBadges = `${searchBadge}${followBadge}${wrapBadge}`;
        const gap = Math.max(1, innerW - visibleWidth(leftTabs) - visibleWidth(rightBadges));
        const header2 = `${leftTabs}${" ".repeat(gap)}${rightBadges}`;

        const divider = theme.fg("borderMuted", "─".repeat(paneWidth));

        const rows: string[] = [pad(header1), pad(header2), divider];
        const slice = allLines.slice(this.previewScroll, this.previewScroll + viewportRows);
        for (let i = 0; i < slice.length; i++) {
            const lineIdx = this.previewScroll + i;
            const item = slice[i];
            const rendered = qLower
                ? highlightMatches(item.raw, this.searchQuery, lineIdx === activeMatchLine, theme)
                : item.styled;
            rows.push(pad(rendered));
        }
        while (rows.length < maxRows) {
            rows.push("");
        }
        return rows;
    }
}

// ─── Public entry point ──────────────────────────────────────────────────

export async function openBgListPanel(
    reg: BackgroundRegistry,
    ctx: UiContext
): Promise<void> {
    if (typeof ctx.ui.custom === "function") {
        let selectedId: string | undefined;
        let currentTab: PreviewTab = "output";

        while (true) {
            const jobs = getAllOverlayJobs(reg);
            if (jobs.length === 0) {
                ctx.ui.notify("No background tasks", "info");
                return;
            }

            const result = await ctx.ui.custom<OverlayExit>(
                (tui, theme, _keybindings, done) =>
                    new BackgroundTasksOverlay({
                        reg,
                        ctx,
                        tui,
                        theme,
                        done,
                        initialJobId: selectedId,
                        initialTab: currentTab,
                    }),
                {
                    overlay: true,
                    overlayOptions: {
                        anchor: "center",
                        width: "92%",
                        minWidth: 64,
                        maxHeight: "88%",
                        margin: 1,
                    },
                }
            );

            if (!result || result.kind === "close") return;
            if (result.kind === "editor") {
                selectedId = result.jobId;
                currentTab = result.tab;
                const job = getAllOverlayJobs(reg).find((j) => j.id === result.jobId);
                if (job) await showOutput(job, ctx);
            }
        }
    }

    // Fallback: select()-based panel when ctx.ui.custom is unavailable.
    await openSelectFallbackPanel(reg, ctx);
}

async function openSelectFallbackPanel(
    reg: BackgroundRegistry,
    ctx: UiContext
): Promise<void> {
    while (true) {
        const jobs = getJobList(reg);
        if (jobs.length === 0) {
            ctx.ui.notify("No background tasks", "info");
            return;
        }

        const items = jobs.map((job) => {
            const icon = statusIcon(job);
            const dur = formatDuration(Date.now() - job.startTime);
            const label = job.name ? `${job.name} (${job.id})` : job.id;
            const statusStr = job.status === "running" ? `running (${dur})` : job.status;
            const cmd = job.command.slice(0, PREVIEW_CHARS.taskList);
            return `${icon} ${label}: ${cmd} · ${statusStr}`;
        });

        const choice = await ctx.ui.select("Background Tasks", items);
        if (choice === undefined) return;

        const idx = items.indexOf(choice);
        const job = jobs[idx];
        if (!job) return;

        const continued = await showJobActions(job, reg, ctx);
        if (!continued) return;
    }
}

async function showJobActions(
    job: Job,
    reg: BackgroundRegistry,
    ctx: UiContext
): Promise<boolean> {
    const name = jobLabel(job);

    if (job.status === "running") {
        const options = ["Show Output", "Kill", "← Back"];
        const action = await ctx.ui.select(
            `▶ ${name} · ${job.command.slice(0, PREVIEW_CHARS.detail)}`,
            options
        );
        if (action === undefined) return false;
        if (action === "Show Output") { await showOutput(job, ctx); return true; }
        if (action === "Kill") {
            terminateJobSilently(reg, job);
            renderSidebar(reg, ctx);
            ctx.ui.notify(`Killed ${name}`, "info");
            return true;
        }
        return true;
    }

    const options = ["Show Output", "Remove", "← Back"];
    const action = await ctx.ui.select(`${statusIcon(job)} ${name} · ${job.status}`, options);
    if (action === undefined) return false;
    if (action === "Show Output") { await showOutput(job, ctx); return true; }
    if (action === "Remove") {
        forget(reg, job);
        renderSidebar(reg, ctx);
        ctx.ui.notify(`Removed ${name}`, "info");
        return true;
    }
    return true;
}

async function showOutput(job: Job, ctx: UiContext): Promise<void> {
    const out = readLogTail(job, OUTPUT_PREVIEW_CHARS);
    const dur = formatDuration(Date.now() - job.startTime);
    const exitLine = job.exitCode !== undefined ? `\nExit code: ${job.exitCode}` : "";
    const promptSection = job.prompt ? `Prompt:\n${job.prompt}\n\n` : "";
    await ctx.ui.editor(
        `${statusIcon(job)} ${jobLabel(job)}`,
        `${promptSection}Command: ${job.command}\n` +
        `PID: ${job.pid} · Started: ${new Date(job.startTime).toLocaleString()}\n` +
        `Duration: ${dur} · Status: ${job.status}${exitLine}\n` +
        `Log: ${job.logPath}\n\n--- OUTPUT ---\n${out}`
    );
}
