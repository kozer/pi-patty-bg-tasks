import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    AgentLogTranslator,
    createAgentStreamState,
    formatPlainAgentLine,
    summarizeToolCall,
    translateAgentLine,
} from "../agent-stream.ts";
import { createRunningJob } from "../registry.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-agent-stream-"));

after(() => {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
});

void describe("agent-stream — human-readable translation (never raw JSON)", () => {
    void it("summarizes tool calls cleanly without dumping JSON", () => {
        assert.equal(
            summarizeToolCall("bash", { command: "curl -s https://example.com\n| head -n 5" }),
            "bash: curl -s https://example.com | head -n 5"
        );
        assert.equal(
            summarizeToolCall("grep", { pattern: "spotify", path: "src/" }),
            "grep: spotify in src/"
        );
        assert.equal(
            summarizeToolCall("read", { file_path: "/tmp/notes.md" }),
            "read: /tmp/notes.md"
        );
        assert.equal(summarizeToolCall("custom_tool", { count: 42 }), "custom_tool");
    });

    void it("cleans up HTTP status + JSON stderr errors", () => {
        const line = '503: {"code":"model_loading","message":"The model is still loading. Retry shortly.","param":null}';
        assert.equal(
            formatPlainAgentLine(line),
            "✗ 503: The model is still loading. Retry shortly."
        );
    });

    void it("translates a full pi --mode json session into readable progress + prose", () => {
        const state = createAgentStreamState();
        const events = [
            JSON.stringify({ type: "session", version: 3, id: "abc", cwd: "/tmp" }),
            JSON.stringify({ type: "agent_start" }),
            JSON.stringify({ type: "turn_start" }),
            JSON.stringify({ type: "message_start", message: { role: "user", content: "secret raw prompt" } }),
            JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "thinking_start" } }),
            JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", toolName: "bash" } }),
            JSON.stringify({
                type: "tool_execution_start",
                toolCallId: "c1",
                toolName: "bash",
                args: { command: "rg -n 'bot' docs/" },
            }),
            JSON.stringify({
                type: "tool_execution_end",
                toolCallId: "c1",
                toolName: "bash",
                result: { content: [{ type: "text", text: "ok" }] },
                isError: false,
                durationMs: 1420,
            }),
            JSON.stringify({
                type: "tool_execution_start",
                toolCallId: "c2",
                toolName: "bash",
                args: { command: "false" },
            }),
            JSON.stringify({
                type: "tool_execution_end",
                toolCallId: "c2",
                toolName: "bash",
                result: { content: [{ type: "text", text: "Command exited with code 1\nstack..." }] },
                isError: true,
                durationMs: 210,
            }),
            JSON.stringify({
                type: "message_update",
                assistantMessageEvent: { type: "text_delta", delta: "Found 3 strong bots.\n" },
            }),
            JSON.stringify({
                type: "message_update",
                assistantMessageEvent: { type: "text_delta", delta: "Saved report to report.md." },
            }),
            JSON.stringify({
                type: "message_end",
                message: {
                    role: "assistant",
                    stopReason: "stop",
                    content: [{ type: "text", text: "Found 3 strong bots.\nSaved report to report.md." }],
                },
            }),
            JSON.stringify({ type: "agent_end", messages: [] }),
        ];

        const out = events.map((e) => translateAgentLine(e, state)).join("");
        assert.equal(state.turnCount, 1);
        assert.match(out, /▸ bash: rg -n 'bot' docs\//);
        assert.match(out, /✓ bash \(1\.4s\)/);
        assert.match(out, /✗ bash \(210ms\): Command exited with code 1/);
        assert.match(out, /Found 3 strong bots\.\nSaved report to report\.md\./);
        // Must not duplicate text streamed via text_delta when message_end arrives.
        assert.equal(out.split("Found 3 strong bots.").length - 1, 1);
        // Must never leak raw JSON events.
        assert.doesNotMatch(out, /"type":/);
        assert.doesNotMatch(out, /secret raw prompt/);
    });

    void it("tails incremental split JSONL chunks and flushes cleanly", () => {
        const rawPath = join(dir, "raw.events.jsonl");
        const cleanPath = join(dir, "clean.log");
        writeFileSync(rawPath, "");
        writeFileSync(cleanPath, "");

        const job = createRunningJob({
            id: "a12345678",
            name: "Research task",
            command: "pi -p (background agent)",
            prompt: "Research YouTube bots in depth",
            pid: 999,
            logPath: cleanPath,
            rawLogPath: rawPath,
            toolCallId: "tc1",
            kind: "agent",
        });

        let changeCount = 0;
        const translator = new AgentLogTranslator({
            rawLogPath: rawPath,
            job,
            onChange: () => { changeCount++; },
        });

        // Write first half of a JSON line (incomplete — should buffer, not fail).
        const ev1 = JSON.stringify({
            type: "tool_execution_start",
            toolCallId: "t1",
            toolName: "bash",
            args: { command: "echo hello" },
        });
        appendFileSync(rawPath, ev1.slice(0, 20));
        assert.equal(translator.poll(), false);
        assert.equal(readFileSync(cleanPath, "utf-8"), "");

        // Complete the line + add thinking update.
        appendFileSync(
            rawPath,
            ev1.slice(20) + "\n" + JSON.stringify({ type: "turn_start" }) + "\n"
        );
        assert.equal(translator.poll(), true);
        assert.equal(job.turnCount, 1);
        assert.equal(job.liveStatus, "▸ bash: echo hello");
        assert.match(readFileSync(cleanPath, "utf-8"), /▸ bash: echo hello/);
        assert.ok(changeCount >= 1);

        // Append trailing line without newline and verify flush() drains it.
        appendFileSync(
            rawPath,
            '503: {"code":"model_loading","message":"Still loading"}'
        );
        translator.flush();
        translator.stop();
        const finalLog = readFileSync(cleanPath, "utf-8");
        assert.match(finalLog, /✗ 503: Still loading/);
        assert.doesNotMatch(finalLog, /"code":"model_loading"/);
    });
});

import { snapshotAgentUsage } from "../agent-stream.ts";

void describe("agent-stream — live & cumulative token/cost telemetry + sessionId", () => {
    void it("tracks live mid-turn usage and commits cumulative totals across turns without double-counting", () => {
        const state = createAgentStreamState();

        translateAgentLine(
            JSON.stringify({ type: "session", version: 3, id: "sess-xyz-123", cwd: "/tmp" }),
            state
        );
        assert.equal(state.sessionId, "sess-xyz-123");

        // Turn 1 live update
        translateAgentLine(JSON.stringify({ type: "turn_start" }), state);
        translateAgentLine(
            JSON.stringify({
                type: "message_update",
                usage: {
                    input: 1200,
                    output: 300,
                    cacheRead: 10000,
                    cacheWrite: 0,
                    totalTokens: 11500,
                    cost: { total: 0.004 },
                },
                assistantMessageEvent: { type: "text_delta", delta: "Step 1" },
            }),
            state
        );
        const mid1 = snapshotAgentUsage(state)!;
        assert.equal(mid1.contextTokens, 11200);
        assert.equal(mid1.totalTokens, 11500);
        assert.equal(mid1.costUsd, 0.004);

        // Turn 1 finalized (slightly more output tokens — must NOT double-count mid1)
        translateAgentLine(
            JSON.stringify({
                type: "message_end",
                message: {
                    role: "assistant",
                    stopReason: "toolUse",
                    content: [],
                    usage: {
                        input: 1200,
                        output: 500,
                        cacheRead: 10000,
                        cacheWrite: 0,
                        totalTokens: 11700,
                        cost: { total: 0.005 },
                    },
                },
            }),
            state
        );
        const after1 = snapshotAgentUsage(state)!;
        assert.equal(after1.totalTokens, 11700);
        assert.equal(after1.costUsd, 0.005);

        // Turn 2 finalized — accumulates onto turn 1 and updates contextTokens to turn 2's ctx
        translateAgentLine(JSON.stringify({ type: "turn_start" }), state);
        translateAgentLine(
            JSON.stringify({
                type: "message_end",
                message: {
                    role: "assistant",
                    stopReason: "stop",
                    content: [{ type: "text", text: "Done" }],
                    usage: {
                        input: 1500,
                        output: 600,
                        cacheRead: 25000,
                        cacheWrite: 0,
                        totalTokens: 27100,
                        cost: { total: 0.012 },
                    },
                },
            }),
            state
        );
        const after2 = snapshotAgentUsage(state)!;
        assert.equal(after2.contextTokens, 26500);
        assert.equal(after2.totalTokens, 11700 + 27100);
        assert.equal(after2.cacheReadTokens, 35000);
        assert.ok(Math.abs(after2.costUsd - 0.017) < 1e-9);
    });
});
