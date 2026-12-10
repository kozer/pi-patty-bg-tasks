/**
 * Human-readable live translator for `agent_bg` (`pi -p --mode json`) streams.
 *
 * `pi -p --mode text` stays silent until exit, leaving background agent logs
 * empty for the entire run. Running `--mode json` streams every turn, tool
 * call, and text delta live — this module tails the raw JSONL event file and
 * writes clean, readable progress + assistant text into `job.logPath` so raw
 * JSON is never shown in the sidebar, overlay, or `jobs output`.
 */

import {
    appendFileSync,
    closeSync,
    fstatSync,
    openSync,
    readSync,
} from "node:fs";
import { oneLine } from "./format.ts";
import { sanitizeDisplayLine } from "./output.ts";
import type { Job, JobUsage } from "./types.ts";

const AGENT_POLL_MS = 250;
const MAX_READ_CHUNK_BYTES = 64 * 1024;
const TOOL_ARG_MAX_CHARS = 120;
const ERROR_PREVIEW_MAX_CHARS = 160;
const LIVE_STATUS_MAX_CHARS = 120;

interface TurnUsageSample {
    contextTokens: number;
    totalTokens: number;
    cacheReadTokens: number;
    costUsd: number;
}

export interface AgentStreamState {
    turnCount: number;
    liveStatus: string;
    sessionId?: string;
    /** Cumulative usage from completed assistant messages. */
    completedTotalTokens: number;
    completedCacheRead: number;
    completedCostUsd: number;
    /** Latest context size seen across turns. */
    latestContextTokens: number;
    /** Live usage from the currently streaming assistant message (not yet committed). */
    activeTurnUsage?: TurnUsageSample;
    /** True while assistant `text_delta` has written characters without a trailing `\n`. */
    inTextLine: boolean;
    /** True if the current assistant message already emitted text via `text_delta`. */
    streamedTextInMessage: boolean;
    /** Accumulates the current line of streamed assistant text for `liveStatus`. */
    currentTextLine: string;
    /** True after at least one line has been written to the clean log. */
    wroteAnything: boolean;
    /** True if the previous block written was a tool status line (adds spacing before prose). */
    lastWasStep: boolean;
}

export function createAgentStreamState(): AgentStreamState {
    return {
        turnCount: 0,
        liveStatus: "",
        completedTotalTokens: 0,
        completedCacheRead: 0,
        completedCostUsd: 0,
        latestContextTokens: 0,
        inTextLine: false,
        streamedTextInMessage: false,
        currentTextLine: "",
        wroteAnything: false,
        lastWasStep: false,
    };
}

function parseUsageSample(raw: unknown): TurnUsageSample | undefined {
    if (!raw || typeof raw !== "object") return undefined;
    const u = raw as Record<string, unknown>;
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
    const input = num(u.input);
    const output = num(u.output);
    const cacheRead = num(u.cacheRead);
    const cacheWrite = num(u.cacheWrite);
    const total = num(u.totalTokens) || (input + output + cacheRead + cacheWrite);
    const ctx = input + cacheRead + cacheWrite;
    const costObj = u.cost && typeof u.cost === "object" ? (u.cost as Record<string, unknown>) : undefined;
    const costUsd = costObj ? num(costObj.total) : 0;
    if (total === 0 && ctx === 0 && costUsd === 0) return undefined;
    return {
        contextTokens: ctx || total,
        totalTokens: total,
        cacheReadTokens: cacheRead,
        costUsd,
    };
}

/** Build a live snapshot of JobUsage from current stream state (undefined if no usage seen yet). */
export function snapshotAgentUsage(state: AgentStreamState): JobUsage | undefined {
    const active = state.activeTurnUsage;
    const contextTokens = active?.contextTokens || state.latestContextTokens;
    const totalTokens = state.completedTotalTokens + (active?.totalTokens ?? 0);
    const cacheReadTokens = state.completedCacheRead + (active?.cacheReadTokens ?? 0);
    const costUsd = state.completedCostUsd + (active?.costUsd ?? 0);
    if (contextTokens === 0 && totalTokens === 0 && costUsd === 0) return undefined;
    return { contextTokens, totalTokens, cacheReadTokens, costUsd };
}

/** Format milliseconds into a concise human duration ("420ms", "1.8s", "2m10s"). */
function formatStepDuration(ms: unknown): string {
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "";
    if (ms < 1_000) return `${Math.round(ms)}ms`;
    if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;
    const totalSecs = Math.round(ms / 1_000);
    const mins = Math.floor(totalSecs / 60);
    const secs = totalSecs % 60;
    return `${mins}m${secs}s`;
}

function clip(text: string, max: number): string {
    const clean = oneLine(sanitizeDisplayLine(text));
    if (clean.length <= max) return clean;
    return `${clean.slice(0, Math.max(1, max - 1))}…`;
}

const PREFERRED_ARG_KEYS = [
    "command",
    "cmd",
    "path",
    "file_path",
    "filePath",
    "pattern",
    "query",
    "url",
    "prompt",
    "action",
    "name",
    "message",
    "target",
];

/** Turn a tool name + args object into a concise, human-readable 1-line summary. */
export function summarizeToolCall(toolName: string, args: unknown): string {
    const name = sanitizeDisplayLine(toolName || "tool").trim() || "tool";
    if (!args || typeof args !== "object" || Array.isArray(args)) {
        return name;
    }
    const rec = args as Record<string, unknown>;

    // Special-case grep/find/search with pattern + path for clarity.
    if (typeof rec.pattern === "string" && rec.pattern.trim()) {
        const where =
            typeof rec.path === "string" && rec.path.trim()
                ? ` in ${rec.path.trim()}`
                : "";
        return `${name}: ${clip(rec.pattern + where, TOOL_ARG_MAX_CHARS)}`;
    }

    for (const key of PREFERRED_ARG_KEYS) {
        const val = rec[key];
        if (typeof val === "string" && val.trim().length > 0) {
            return `${name}: ${clip(val, TOOL_ARG_MAX_CHARS)}`;
        }
    }

    // Fallback: first non-empty string field.
    for (const val of Object.values(rec)) {
        if (typeof val === "string" && val.trim().length > 0) {
            return `${name}: ${clip(val, TOOL_ARG_MAX_CHARS)}`;
        }
    }

    return name;
}

/** Extract the first clean text line from a tool result or error payload. */
function extractResultSnippet(result: unknown): string {
    if (typeof result === "string") return clip(result, ERROR_PREVIEW_MAX_CHARS);
    if (!result || typeof result !== "object") return "";
    const rec = result as Record<string, unknown>;
    if (typeof rec.message === "string" && rec.message.trim()) {
        return clip(rec.message, ERROR_PREVIEW_MAX_CHARS);
    }
    if (Array.isArray(rec.content)) {
        for (const block of rec.content) {
            if (
                block &&
                typeof block === "object" &&
                (block as Record<string, unknown>).type === "text" &&
                typeof (block as Record<string, unknown>).text === "string"
            ) {
                const first = (block as { text: string }).text
                    .split(/\r?\n/)
                    .map((l) => l.trim())
                    .find((l) => l.length > 0);
                if (first) return clip(first, ERROR_PREVIEW_MAX_CHARS);
            }
        }
    }
    return "";
}

/**
 * Clean up plain/stderr lines that may contain an HTTP status + JSON body,
 * e.g. `503: {"code":"model_loading","message":"The model is still loading."}`.
 */
export function formatPlainAgentLine(line: string): string {
    const trimmed = sanitizeDisplayLine(line).trim();
    if (!trimmed) return "";

    const httpJson = /^(\d{3})\s*:\s*(\{.*\})$/.exec(trimmed);
    if (httpJson) {
        try {
            const parsed = JSON.parse(httpJson[2]) as Record<string, unknown>;
            const msg =
                typeof parsed.message === "string"
                    ? parsed.message
                    : typeof parsed.error === "string"
                      ? parsed.error
                      : undefined;
            if (msg) return `✗ ${httpJson[1]}: ${clip(msg, ERROR_PREVIEW_MAX_CHARS)}`;
        } catch {
            // Fall through to plain output.
        }
    }

    return trimmed;
}

function appendStepLine(state: AgentStreamState, step: string): string {
    let prefix = "";
    if (state.inTextLine) {
        prefix = "\n";
        state.inTextLine = false;
        state.currentTextLine = "";
    }
    state.wroteAnything = true;
    state.lastWasStep = true;
    state.liveStatus = clip(step, LIVE_STATUS_MAX_CHARS);
    return `${prefix}${step}\n`;
}

function appendProse(state: AgentStreamState, delta: string): string {
    if (!delta) return "";
    let prefix = "";
    if (!state.inTextLine && state.lastWasStep && state.wroteAnything) {
        prefix = "\n";
    }
    state.wroteAnything = true;
    state.lastWasStep = false;

    // Update liveStatus with the latest non-empty line of streamed text.
    const combined = state.currentTextLine + delta;
    const parts = combined.split(/\r?\n/);
    for (let i = parts.length - 1; i >= 0; i--) {
        const cleaned = clip(parts[i], LIVE_STATUS_MAX_CHARS);
        if (cleaned) {
            state.liveStatus = cleaned;
            break;
        }
    }
    state.currentTextLine = parts[parts.length - 1] ?? "";
    state.inTextLine = !delta.endsWith("\n");

    return `${prefix}${delta}`;
}

function extractAssistantText(message: Record<string, unknown>): string {
    if (!Array.isArray(message.content)) return "";
    return message.content
        .filter(
            (b): b is { type: "text"; text: string } =>
                typeof b === "object" &&
                b !== null &&
                (b as Record<string, unknown>).type === "text" &&
                typeof (b as Record<string, unknown>).text === "string"
        )
        .map((b) => b.text)
        .join("");
}

/**
 * Translate one raw line from `pi -p --mode json` (stdout or stderr) into a
 * clean human-readable output chunk (possibly empty) while mutating `state`.
 */
export function translateAgentLine(rawLine: string, state: AgentStreamState): string {
    const trimmed = rawLine.trim();
    if (!trimmed) return "";

    if (trimmed.startsWith("{")) {
        let obj: Record<string, unknown>;
        try {
            const parsed: unknown = JSON.parse(trimmed);
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                return "";
            }
            obj = parsed as Record<string, unknown>;
        } catch {
            const plain = formatPlainAgentLine(rawLine);
            return plain ? appendStepLine(state, plain) : "";
        }

        const type = typeof obj.type === "string" ? obj.type : "";
        switch (type) {
            case "session": {
                if (typeof obj.id === "string" && obj.id.trim()) {
                    state.sessionId = obj.id.trim();
                }
                return "";
            }
            case "agent_start":
            case "turn_end":
                return "";

            case "turn_start":
                state.turnCount++;
                state.streamedTextInMessage = false;
                if (!state.liveStatus) {
                    state.liveStatus = `turn ${state.turnCount}…`;
                }
                return "";

            case "message_start": {
                const msg = obj.message as Record<string, unknown> | undefined;
                if (msg?.role === "assistant") {
                    state.streamedTextInMessage = false;
                }
                return "";
            }

            case "message_update": {
                const liveSample = parseUsageSample(obj.usage);
                if (liveSample) {
                    state.activeTurnUsage = liveSample;
                    if (liveSample.contextTokens > 0) {
                        state.latestContextTokens = liveSample.contextTokens;
                    }
                }
                const ev = obj.assistantMessageEvent as
                    | Record<string, unknown>
                    | undefined;
                if (!ev || typeof ev.type !== "string") return "";

                switch (ev.type) {
                    case "thinking_start":
                    case "thinking_delta":
                        state.liveStatus = "thinking…";
                        return "";

                    case "toolcall_start": {
                        const toolName =
                            typeof ev.toolName === "string" ? ev.toolName : "tool";
                        state.liveStatus = `preparing ${toolName}…`;
                        return "";
                    }

                    case "text_delta": {
                        const delta = typeof ev.delta === "string" ? ev.delta : "";
                        if (!delta) return "";
                        state.streamedTextInMessage = true;
                        return appendProse(state, delta);
                    }

                    case "error": {
                        const reason =
                            typeof ev.reason === "string"
                                ? ev.reason
                                : extractResultSnippet(ev.error);
                        return appendStepLine(
                            state,
                            `✗ Error: ${clip(reason || "request failed", ERROR_PREVIEW_MAX_CHARS)}`
                        );
                    }

                    default:
                        return "";
                }
            }

            case "tool_execution_start": {
                const toolName =
                    typeof obj.toolName === "string" ? obj.toolName : "tool";
                const summary = summarizeToolCall(toolName, obj.args);
                return appendStepLine(state, `▸ ${summary}`);
            }

            case "tool_execution_end": {
                const toolName =
                    typeof obj.toolName === "string" ? obj.toolName : "tool";
                const dur = formatStepDuration(obj.durationMs);
                const durSuffix = dur ? ` (${dur})` : "";
                if (obj.isError) {
                    const snippet = extractResultSnippet(obj.result);
                    const detail = snippet ? `: ${snippet}` : "";
                    return appendStepLine(state, `✗ ${toolName}${durSuffix}${detail}`);
                }
                return appendStepLine(state, `✓ ${toolName}${durSuffix}`);
            }

            case "tool_execution_update": {
                const snippet = extractResultSnippet(obj.partialResult);
                if (snippet) {
                    const toolName =
                        typeof obj.toolName === "string" ? obj.toolName : "tool";
                    state.liveStatus = clip(`▸ ${toolName}: ${snippet}`, LIVE_STATUS_MAX_CHARS);
                }
                return "";
            }

            case "message_end": {
                const msg = obj.message as Record<string, unknown> | undefined;
                if (!msg || msg.role !== "assistant") return "";
                const finalSample = parseUsageSample(msg.usage) ?? state.activeTurnUsage;
                if (finalSample) {
                    state.completedTotalTokens += finalSample.totalTokens;
                    state.completedCacheRead += finalSample.cacheReadTokens;
                    state.completedCostUsd += finalSample.costUsd;
                    if (finalSample.contextTokens > 0) {
                        state.latestContextTokens = finalSample.contextTokens;
                    }
                }
                state.activeTurnUsage = undefined;
                const stopReason =
                    typeof msg.stopReason === "string" ? msg.stopReason : "";
                if (stopReason === "error" || stopReason === "aborted") {
                    const errMsg =
                        typeof msg.errorMessage === "string" && msg.errorMessage.trim()
                            ? msg.errorMessage
                            : `Request ${stopReason}`;
                    return appendStepLine(
                        state,
                        `✗ ${clip(errMsg, ERROR_PREVIEW_MAX_CHARS)}`
                    );
                }
                // Fallback if the provider/session delivered final text without text_delta events.
                if (!state.streamedTextInMessage) {
                    const text = extractAssistantText(msg);
                    if (text) {
                        const out = appendProse(state, text);
                        if (state.inTextLine) {
                            state.inTextLine = false;
                            state.currentTextLine = "";
                            return `${out}\n`;
                        }
                        return out;
                    }
                }
                if (state.inTextLine) {
                    state.inTextLine = false;
                    state.currentTextLine = "";
                    return "\n";
                }
                return "";
            }

            case "auto_compaction_start":
                return appendStepLine(state, "↻ compacting context…");

            case "auto_compaction_end":
                return appendStepLine(state, "✓ context compacted");

            case "auto_retry_start": {
                const attempt = typeof obj.attempt === "number" ? obj.attempt : undefined;
                const msg = typeof obj.errorMessage === "string" ? obj.errorMessage : "";
                const label = attempt ? `↻ retry #${attempt}` : "↻ retrying";
                return appendStepLine(
                    state,
                    msg ? `${label}: ${clip(msg, ERROR_PREVIEW_MAX_CHARS)}` : `${label}…`
                );
            }

            case "agent_end":
                if (state.inTextLine) {
                    state.inTextLine = false;
                    state.currentTextLine = "";
                    return "\n";
                }
                return "";

            default:
                // Never dump unknown JSON event payloads into the human-readable log.
                if (type) return "";
                // Non-event JSON object (e.g. raw API error JSON): extract message if present.
                if (typeof obj.message === "string" && obj.message.trim()) {
                    return appendStepLine(
                        state,
                        `✗ ${clip(obj.message, ERROR_PREVIEW_MAX_CHARS)}`
                    );
                }
                return "";
        }
    }

    // Plain stderr / text output (non-JSON).
    const plain = formatPlainAgentLine(rawLine);
    return plain ? appendStepLine(state, plain) : "";
}

/**
 * Incrementally tails a background agent's raw JSONL stream file (`rawLogPath`)
 * and appends clean human-readable output to `job.logPath` while keeping
 * `job.liveStatus` and `job.turnCount` updated in real time.
 */
export class AgentLogTranslator {
    private offset = 0;
    private carry = Buffer.alloc(0);
    private state = createAgentStreamState();
    private timer: NodeJS.Timeout | undefined;
    private stopped = false;

    private readonly rawLogPath: string;
    private readonly job: Job;
    private readonly onChange?: () => void;

    constructor(args: { rawLogPath: string; job: Job; onChange?: () => void }) {
        this.rawLogPath = args.rawLogPath;
        this.job = args.job;
        this.onChange = args.onChange;
    }

    start(intervalMs = AGENT_POLL_MS): void {
        if (this.timer || this.stopped) return;
        this.timer = setInterval(() => {
            this.poll();
        }, intervalMs);
        this.timer.unref();
    }

    /** Drain any newly written complete lines from `rawLogPath`. */
    poll(): boolean {
        return this.drain(false);
    }

    /** Final synchronous drain (including any trailing partial line without `\n`). */
    flush(): boolean {
        return this.drain(true);
    }

    stop(): void {
        this.stopped = true;
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = undefined;
        }
    }

    private drain(flushTail: boolean): boolean {
        let fd: number;
        try {
            fd = openSync(this.rawLogPath, "r");
        } catch {
            return false;
        }

        const prevStatus = this.job.liveStatus;
        const prevTurns = this.job.turnCount;
        const prevTokens = this.job.usage?.totalTokens ?? 0;
        let outChunks = "";

        try {
            const { size } = fstatSync(fd);
            while (this.offset < size) {
                const toRead = Math.min(size - this.offset, MAX_READ_CHUNK_BYTES);
                const buf = Buffer.alloc(toRead);
                const bytesRead = readSync(fd, buf, 0, toRead, this.offset);
                if (bytesRead <= 0) break;
                this.offset += bytesRead;

                const slice = bytesRead === toRead ? buf : buf.subarray(0, bytesRead);
                this.carry = this.carry.length > 0 ? Buffer.concat([this.carry, slice]) : slice;

                let nlIdx = this.carry.indexOf(0x0a);
                while (nlIdx !== -1) {
                    const lineBuf = this.carry.subarray(0, nlIdx);
                    this.carry = this.carry.subarray(nlIdx + 1);
                    outChunks += translateAgentLine(lineBuf.toString("utf-8"), this.state);
                    nlIdx = this.carry.indexOf(0x0a);
                }
            }

            if (flushTail && this.carry.length > 0) {
                const rest = this.carry.toString("utf-8");
                this.carry = Buffer.alloc(0);
                outChunks += translateAgentLine(rest, this.state);
            }
            if (flushTail && this.state.inTextLine) {
                this.state.inTextLine = false;
                this.state.currentTextLine = "";
                outChunks += "\n";
            }
        } finally {
            closeSync(fd);
        }

        if (outChunks.length > 0) {
            try {
                appendFileSync(this.job.logPath, outChunks, "utf-8");
            } catch {
                // Best-effort — log dir may have been swept.
            }
        }

        if (this.state.liveStatus) {
            this.job.liveStatus = this.state.liveStatus;
        }
        if (this.state.turnCount > 0) {
            this.job.turnCount = this.state.turnCount;
        }
        if (this.state.sessionId && !this.job.sessionId) {
            this.job.sessionId = this.state.sessionId;
        }
        const usage = snapshotAgentUsage(this.state);
        if (usage) {
            this.job.usage = usage;
        }

        const changed =
            outChunks.length > 0 ||
            this.job.liveStatus !== prevStatus ||
            this.job.turnCount !== prevTurns ||
            (this.job.usage?.totalTokens ?? 0) !== prevTokens;

        if (changed) {
            this.onChange?.();
        }
        return changed;
    }
}
