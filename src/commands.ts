/**
 * Slash command registration.
 *
 *   - /bg: same as Ctrl+Shift+B — background the foreground process
 *   - /bg-list: open the interactive live background task preview overlay
 *   - /bg-expand: toggle expanded inline previews in the above-editor widget
 *   - /bg-version: show the loaded extension version/path
 */

import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type {
    ExtensionAPI,
    ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import type { BackgroundRegistry } from "./state.ts";
import { takeControl, type ControlContext } from "./lifecycle.ts";
import { toggleSidebarExpanded } from "./registry.ts";
import { openBgListPanel } from "./ui.ts";
import type { UiContext } from "./types.ts";

const packageJsonPath = fileURLToPath(new URL("../package.json", import.meta.url));
const packageRoot = dirname(packageJsonPath);

/** Register all slash commands. */
export function registerCommands(
    pi: ExtensionAPI,
    reg: BackgroundRegistry
): void {
    pi.registerCommand("bg", {
        description: "Background the current process and hand control to the agent",
        handler: async (_args, ctx) => {
            takeControl(reg, ctx as unknown as ControlContext);
        },
    });

    pi.registerCommand("bg-list", {
        description: "Open the interactive live background task preview overlay",
        handler: async (_args, ctx: ExtensionCommandContext) => {
            await openBgListPanel(reg, ctx as unknown as UiContext);
        },
    });

    pi.registerCommand("bg-expand", {
        description: "Toggle expanded inline previews for running background tasks",
        handler: async (_args, ctx: ExtensionCommandContext) => {
            const expanded = toggleSidebarExpanded(reg, ctx as unknown as UiContext);
            ctx.ui.notify(
                expanded
                    ? "Background task previews expanded"
                    : "Background task previews collapsed",
                "info"
            );
        },
    });

    pi.registerCommand("bg-version", {
        description: "Show the loaded background tasks extension version",
        handler: async (_args, ctx) => {
            const pkg = JSON.parse(readFileSync(packageJsonPath, "utf-8")) as {
                name?: string;
                version?: string;
            };
            ctx.ui.notify(
                `${pkg.name ?? "pi-patty-bg-tasks"}@${pkg.version ?? "unknown"} loaded from ${packageRoot}`,
                "info"
            );
        },
    });
}
