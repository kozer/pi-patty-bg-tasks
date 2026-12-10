import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BackgroundRegistry } from "../state.ts";
import {
    add,
    createRunningJob,
    forget,
    renderSidebar,
    stopSidebarTicker,
    toggleSidebarExpanded,
} from "../registry.ts";
import {
    BackgroundTasksOverlay,
    openBgListPanel,
    stripAnsi,
    visibleWidth,
} from "../ui.ts";
import type { UiContext, UiTheme, UiTui } from "../types.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-ui-preview-"));

after(() => {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
});

function tmpLog(name: string, content: string): string {
    const p = join(dir, name);
    writeFileSync(p, content);
    return p;
}

const plainTheme: UiTheme = {
    fg: (_c, t) => t,
    bg: (_c, t) => t,
    bold: (t) => t,
};

function makeCtx() {
    let widget: string[] | undefined;
    const notices: string[] = [];
    const ctx: UiContext = {
        ui: {
            notify: (m) => notices.push(m),
            setWidget: (_n, c) => { widget = c; },
            setStatus: () => {},
            theme: plainTheme,
            select: async () => undefined,
            editor: async () => undefined,
        },
    };
    return { ctx, getWidget: () => widget, notices };
}

void describe("renderSidebar — agent pills & inline expand toggle", () => {
    void it("renders clean agent pills without repeating 'pi -p (background agent)'", () => {
        const reg = new BackgroundRegistry();
        const logPath = tmpLog("agent1.log", "▸ bash: curl -s https://api.example.com\n");
        const job = createRunningJob({
            id: "a11111111",
            name: "WEB RESEARCH ONLY (no code). Write findings to /mnt/BACKUP/yt-bot/report.md",
            command: "pi -p (background agent)",
            prompt: "WEB RESEARCH ONLY (no code). Write findings to /mnt/BACKUP/yt-bot/report.md",
            pid: 101,
            logPath,
            toolCallId: "tc1",
            kind: "agent",
        });
        job.liveStatus = "▸ bash: curl -s https://api.example.com";
        job.turnCount = 3;
        add(reg, job);

        const { ctx, getWidget } = makeCtx();
        renderSidebar(reg, ctx);
        const collapsed = getWidget() ?? [];
        assert.match(collapsed[0], /\[agent t3\]/);
        assert.match(collapsed[0], /▸ bash: curl -s https:\/\/api\.example\.com/);
        assert.doesNotMatch(collapsed[0], /pi -p \(background agent\)/);
        assert.match(collapsed[collapsed.length - 1], /ctrl\+shift\+e expand/);

        // Expand inline preview.
        writeFileSync(
            logPath,
            "▸ bash: step 1\n✓ bash (0.4s)\n▸ bash: step 2\nFound 7 matching bots\n"
        );
        const expandedState = toggleSidebarExpanded(reg, ctx);
        assert.equal(expandedState, true);
        const expanded = getWidget() ?? [];
        assert.ok(expanded.length >= 6, `expected pill + 4 preview lines + hint, got ${expanded.length}`);
        assert.ok(expanded.some((l) => l.includes("│ ▸ bash: step 1")));
        assert.ok(expanded.some((l) => l.includes("│ Found 7 matching bots")));
        assert.match(expanded[expanded.length - 1], /ctrl\+shift\+e collapse/);

        // Collapse again.
        assert.equal(toggleSidebarExpanded(reg, ctx), false);
        const collapsedAgain = getWidget() ?? [];
        assert.equal(collapsedAgain.length, 2);
        stopSidebarTicker(reg);
    });
});

void describe("BackgroundTasksOverlay — live split-pane UI", () => {
    function setupRegistry() {
        const reg = new BackgroundRegistry();
        const log1 = tmpLog(
            "ov-agent.log",
            Array.from({ length: 40 }, (_, i) => `Line ${i + 1}: researching candidate #${i + 1}`).join("\n") + "\n"
        );
        const job1 = createRunningJob({
            id: "a10000001",
            name: "Research YouTube bots",
            command: "pi -p (background agent)",
            prompt: "WEB RESEARCH ONLY: compare open-source YouTube and Spotify playback bots and summarize architecture.",
            pid: 999991,
            logPath: log1,
            toolCallId: "t1",
            kind: "agent",
        });
        job1.turnCount = 2;
        job1.startTime = Date.now() - 65_000;
        add(reg, job1);

        const log2 = tmpLog("ov-shell.log", "build started\ncompiling 42 files\n✓ done\n");
        const job2 = createRunningJob({
            id: "b20000002",
            name: "cargo build",
            command: "cargo build --release",
            pid: 999992,
            logPath: log2,
            toolCallId: "t2",
            kind: "shell",
        });
        job2.startTime = Date.now() - 120_000;
        add(reg, job2);
        job2.status = "completed";
        job2.exitCode = 0;
        forget(reg, job2); // lives in recentTerminal — should still be inspectable!

        return { reg, job1, job2 };
    }

    void it("renders cleanly within exact column width in both split and stacked modes", () => {
        const { reg } = setupRegistry();
        const { ctx } = makeCtx();
        const tui: UiTui = { requestRender() {}, terminal: { columns: 120, rows: 30 } };
        const overlay = new BackgroundTasksOverlay({
            reg,
            ctx,
            tui,
            theme: plainTheme,
            done: () => {},
        });

        for (const width of [120, 96, 72]) {
            const lines = overlay.render(width);
            assert.ok(lines.length >= 10, `expected frame at width ${width}`);
            for (const line of lines) {
                assert.ok(
                    visibleWidth(line) <= width,
                    `line exceeded width ${width} (got ${visibleWidth(line)}): ${stripAnsi(line)}`
                );
            }
            const joined = lines.map(stripAnsi).join("\n");
            assert.match(joined, /Background Tasks \(1 running, 1 finished\)/);
            assert.match(joined, /Research YouTube bots/);
            assert.match(joined, /cargo build/);
            assert.match(joined, /● LIVE/);
            assert.match(joined, /Line 40: researching candidate #40/);
        }

        overlay.dispose();
    });

    void it("navigates tasks, switches to Prompt/Info tab, scrolls, and handles kill confirmation", () => {
        const { reg, job1 } = setupRegistry();
        const { ctx } = makeCtx();
        let closed: unknown;
        let renders = 0;
        const tui: UiTui = {
            requestRender() { renders++; },
            terminal: { columns: 110, rows: 24 },
        };
        const overlay = new BackgroundTasksOverlay({
            reg,
            ctx,
            tui,
            theme: plainTheme,
            done: (r) => { closed = r; },
        });

        // Initial render populates lastRenderHeight.
        overlay.render(110);

        // Toggle to Prompt / Info tab — full untruncated prompt appears.
        overlay.handleInput("\t");
        const detailsText = overlay.render(110).map(stripAnsi).join("\n");
        assert.match(detailsText, /Task Prompt/);
        assert.match(detailsText, /compare open-source YouTube and Spotify playback/);
        assert.match(detailsText, /bots and summarize architecture\./);

        // Toggle back to Output tab and scroll up to pause LIVE follow.
        overlay.handleInput("p");
        overlay.handleInput("u");
        const scrolledText = overlay.render(110).map(stripAnsi).join("\n");
        assert.doesNotMatch(scrolledText, /● LIVE/);
        assert.match(scrolledText, /L\d+-\d+\/40/);

        // Press G to jump back to LIVE bottom.
        overlay.handleInput("G");
        assert.match(overlay.render(110).map(stripAnsi).join("\n"), /● LIVE/);

        // Move down to the completed shell job (in recentTerminal) and verify its output shows.
        overlay.handleInput("j");
        const secondText = overlay.render(110).map(stripAnsi).join("\n");
        assert.match(secondText, /compiling 42 files/);
        assert.match(secondText, /✓ done/);

        // Move back up to running job, trigger kill confirm, cancel with 'n'.
        overlay.handleInput("k");
        overlay.handleInput("x");
        assert.match(overlay.render(110).map(stripAnsi).join("\n"), /Kill Research YouTube bots.*\[y\/N\]/);
        overlay.handleInput("n");
        assert.equal(job1.status, "running");

        // Press 'e' to request opening in full editor.
        overlay.handleInput("e");
        assert.deepEqual(closed, { kind: "editor", jobId: job1.id, tab: "output" });
        assert.ok(renders > 0);

        overlay.dispose();
    });

    void it("openBgListPanel invokes ctx.ui.custom overlay when available", async () => {
        const { reg } = setupRegistry();
        const { ctx } = makeCtx();
        let usedCustom = false;
        ctx.ui.custom = async (factory) => {
            usedCustom = true;
            let result: unknown;
            const comp = await factory(
                { requestRender() {}, terminal: { columns: 100, rows: 26 } },
                plainTheme,
                {},
                (r) => { result = r; }
            );
            comp.render(100);
            comp.handleInput?.("q");
            comp.dispose?.();
            return result as never;
        };

        await openBgListPanel(reg, ctx);
        assert.equal(usedCustom, true);
    });
});

import { detectBufferingHint, inspectProcessGroup } from "../proc-info.ts";

void describe("proc-info & empty-log preview fallback", () => {
    void it("detects buffering shell pipelines like | tail -20", () => {
        const hint = detectBufferingHint("python3 /tmp/run.py 2>&1 | tail -20");
        assert.ok(hint, "expected buffering hint");
        assert.match(hint, /\| tail -20/);

        const pyHint = detectBufferingHint("python3 /tmp/run.py");
        assert.ok(pyHint);
        assert.match(pyHint, /PYTHONUNBUFFERED/);

        assert.equal(detectBufferingHint("echo hi"), undefined);
    });

    void it("inspects live process group on Linux", () => {
        const procs = inspectProcessGroup(process.pid);
        if (process.platform === "linux") {
            assert.ok(procs.length >= 1);
            assert.equal(procs[0].pid, process.pid);
            assert.ok(procs[0].cmdline.length > 0);
        }
    });

    void it("shows buffering note, active processes, and running command when log is 0 bytes", () => {
        const reg = new BackgroundRegistry();
        const emptyLog = tmpLog("empty-buffered.log", "");
        const job = createRunningJob({
            id: "b99999999",
            name: "Seed diverse accepting playlists",
            command: "python3 /tmp/ac10_seed_walk.py 2>&1 | tail -20",
            pid: process.pid,
            logPath: emptyLog,
            toolCallId: "t-empty",
            kind: "shell",
        });
        add(reg, job);

        const { ctx } = makeCtx();
        const tui: UiTui = { requestRender() {}, terminal: { columns: 115, rows: 28 } };
        const overlay = new BackgroundTasksOverlay({
            reg,
            ctx,
            tui,
            theme: plainTheme,
            done: () => {},
        });

        const text = overlay.render(115).map(stripAnsi).join("\n");
        assert.match(text, /0 bytes so far/);
        assert.match(text, /\| tail -20/);
        assert.match(text, /Running Command/);
        assert.match(text, /ac10_seed_walk\.py/);
        if (process.platform === "linux") {
            assert.match(text, /Active Processes/);
        }
        overlay.dispose();
    });
});
