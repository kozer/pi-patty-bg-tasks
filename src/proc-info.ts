/**
 * Lightweight Linux `/proc` process-group inspector and buffering detector.
 *
 * Used by the background task preview UI when a running job has produced no
 * stdout yet (e.g. a Python script or `... | tail -20` pipeline buffering
 * output until exit) so the user can still see what is actively executing.
 */

import { readdirSync, readFileSync } from "node:fs";
import { oneLine } from "./format.ts";
import { sanitizeDisplayLine } from "./output.ts";

export interface LiveProcessInfo {
    pid: number;
    ppid: number;
    pgrp: number;
    state: string;
    rssKb: number;
    cmdline: string;
}

/**
 * Inspect live processes belonging to `rootPid`'s process group (or direct
 * children of `rootPid`) via Linux `/proc`. Returns [] on non-Linux or error.
 */
export function inspectProcessGroup(rootPid: number): LiveProcessInfo[] {
    if (process.platform !== "linux" || !Number.isInteger(rootPid) || rootPid <= 0) {
        return [];
    }

    let entries: string[];
    try {
        entries = readdirSync("/proc");
    } catch {
        return [];
    }

    const found: LiveProcessInfo[] = [];
    for (const name of entries) {
        if (!/^\d+$/.test(name)) continue;
        const pid = Number.parseInt(name, 10);
        try {
            const stat = readFileSync(`/proc/${pid}/stat`, "utf-8");
            const closeParen = stat.lastIndexOf(")");
            if (closeParen === -1) continue;
            const fields = stat.slice(closeParen + 2).trim().split(" ");
            const state = fields[0] ?? "?";
            const ppid = Number.parseInt(fields[1] ?? "0", 10);
            const pgrp = Number.parseInt(fields[2] ?? "0", 10);

            if (pid !== rootPid && pgrp !== rootPid && ppid !== rootPid) continue;

            let cmdline = "";
            try {
                cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf-8")
                    .replace(/\0+/g, " ")
                    .trim();
            } catch {
                /* permission or exited */
            }
            if (!cmdline) {
                const openParen = stat.indexOf("(");
                if (openParen !== -1 && closeParen > openParen) {
                    cmdline = stat.slice(openParen + 1, closeParen);
                }
            }

            let rssKb = 0;
            try {
                const status = readFileSync(`/proc/${pid}/status`, "utf-8");
                const m = /^VmRSS:\s+(\d+)\s+kB/m.exec(status);
                if (m) rssKb = Number.parseInt(m[1], 10);
            } catch {
                /* optional */
            }

            found.push({
                pid,
                ppid,
                pgrp,
                state,
                rssKb,
                cmdline: oneLine(sanitizeDisplayLine(cmdline)),
            });
        } catch {
            // Process exited between readdir and readFile — ignore.
        }
    }

    // Sort root first, then child PIDs ascending.
    found.sort((a, b) => {
        if (a.pid === rootPid) return -1;
        if (b.pid === rootPid) return 1;
        return a.pid - b.pid;
    });
    return found;
}

/** Human-readable memory size from kilobytes ("142 MB", "820 KB"). */
export function formatRssKb(rssKb: number): string {
    if (!Number.isFinite(rssKb) || rssKb <= 0) return "";
    if (rssKb >= 1024 * 1024) return `${(rssKb / (1024 * 1024)).toFixed(1)} GB`;
    if (rssKb >= 1024) return `${Math.round(rssKb / 1024)} MB`;
    return `${rssKb} KB`;
}

/**
 * Explain common shell patterns that hold stdout at 0 bytes until exit
 * (e.g. `| tail -20`, `| sort`, `| jq`, or redirecting stdout to a file).
 */
export function detectBufferingHint(command: string): string | undefined {
    const tailMatch = /\|\s*(tail|sort|wc|tac|rev)\b([^\n|;]*)/.exec(command);
    if (tailMatch) {
        const pipeStage = oneLine(`| ${tailMatch[1]}${tailMatch[2] ?? ""}`).slice(0, 40);
        return `Command ends with "${pipeStage}", which buffers output until the upstream command exits.`;
    }
    if (/\bpython3?\b/.test(command) && !/\bPYTHONUNBUFFERED=1\b/.test(command) && !/\bpython3?\s+[^\n]*-u\b/.test(command)) {
        return "Python buffers stdout when writing to a log file unless run with PYTHONUNBUFFERED=1 or -u.";
    }
    if (/(?:^|[^2&])>\s*[^\s&|;]+/.test(command) && !/2>&1\s*\|/.test(command)) {
        return "Command redirects stdout to a file instead of the job log.";
    }
    return undefined;
}
