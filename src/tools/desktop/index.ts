// The tools that drive the native apps of this Mac.
import { z } from "zod";
import type * as Desktop from "../../media/desktop.ts";
import type * as Discord from "../../media/discord-desktop.ts";
import { def, STR, type NeutralTool } from "../../threads/tool-def.ts";
import { ToolParts } from "../../threads/tool-result.ts";

type Apps = { desktop(): Promise<Pick<typeof Desktop, "cuaCall" | "cuaTools">>; discord(): Promise<Pick<typeof Discord, "discordScan">> };

export const desktopTools = ({ desktop, discord }: Apps): NeutralTool[] => [
  def("cua", "Computer use on this Mac through the user's CuaDriver (trycua cua-driver, already installed and granted Screen Recording and Accessibility): for native apps a browser tool cannot reach (the Discord desktop app, Finder, system dialogs). It drives apps in the background without moving the user's cursor. tool: a CuaDriver MCP tool name, args: its arguments; call with tool \"list\" first in a session to get the tool signatures (list_apps, get_window_state for an app's accessibility tree plus screenshot, click, type, etc.). Returns CuaDriver's text and images as they are.", { tool: STR, args: z.record(z.string(), z.unknown()).optional() }, async ({ tool, args }) => {
    const d = await desktop();
    if (tool === "list") return d.cuaTools();
    const res = await d.cuaCall(tool, args ?? {});
    if (res.isError) throw new Error(res.parts.map((p) => (p.type === "text" ? p.text : "")).join("\n") || `${tool} failed`);
    return new ToolParts(res.parts);
  }),
  def("discord_desktop_read", "Read channels of the Discord desktop app in ONE call, through CuaDriver, without spending a tool call per step: it checks the screen lock (returns {locked: true} and touches nothing when locked), moves the window to a virtual display, opens each channel with the Quick Switcher, reads from the first unread message (where Discord opens it) down to the newest (and back up to the after key when Discord opened below it), looks a second time at a channel that showed nothing new, then goes back to the channel the window showed and puts the window and display back. channels: [{query (channel name typed in the switcher, e.g. \"announcement\"), match (text the switcher option and window title must also contain, e.g. the server name), after (a message key from the last run's `last`; only newer messages come back)}]. Returns per channel {title, messages [{key, text}], last, more (the after key was not found within the page limit: older new messages may be missing, read by hand with cua), rest (stopped at the page limit before the newest message), markSent, error}. mark_read: true also marks each channel read in the user's account (Discord's Escape shortcut), except one with more, rest or error; markSent says the key was sent, not that Discord took it. Use it for routine polling; use cua for anything it does not cover.", { channels: z.array(z.object({ query: STR, match: STR.optional(), after: STR.optional() })).min(1).max(12), mark_read: z.boolean().optional() }, async ({ channels, mark_read }) => (await discord()).discordScan(channels, undefined, undefined, mark_read)),
];
