import { tr } from "../../shared/i18n";

export type SwarmWakeReason =
    | "all_done"
    | "any_blocked"
    | "mentions"
    | "window_ms"
    | "timeout"
    | "ask_resolved"
    | "manual_wake";

export type SwarmWakeEvent = {
    reason: SwarmWakeReason;
    boardSeq?: number;
};

// Matches canonical Host wait bell delivery in core/host/src/swarm/waits.rs:
// "Swarm {reason}. Read board through sequence {boardSeq} and check the team state."
const CANONICAL_WAIT_WAKE_RE =
    /^Swarm (all_done|any_blocked|mentions|window_ms|timeout|ask_resolved)\. Read board through sequence (\d+) and check the team state\.$/;

// Matches default manual wake prompt in core/host/src/swarm.rs ("swarm.member.control" wake action).
const CANONICAL_MANUAL_WAKE_TEXT = "Read the Swarm board for updates.";

export type ParseSwarmWakeOptions = {
    isSwarmThread?: boolean;
    hasAttachments?: boolean;
    isOptimistic?: boolean;
};

export function parseSwarmWakeEvent(
    text: string,
    options?: ParseSwarmWakeOptions,
): SwarmWakeEvent | undefined {
    // Fail closed: ordinary non-Swarm threads MUST never rewrite human messages into system dividers.
    if (!options?.isSwarmThread || options.hasAttachments || options.isOptimistic) return undefined;
    const trimmed = text.trim();
    if (!trimmed || trimmed.includes("\n") || trimmed.includes("\r")) return undefined;

    const match = CANONICAL_WAIT_WAKE_RE.exec(trimmed);
    if (match) {
        const boardSeq = Number.parseInt(match[2], 10);
        return {
            reason: match[1] as Exclude<SwarmWakeReason, "manual_wake">,
            boardSeq: Number.isFinite(boardSeq) ? boardSeq : undefined,
        };
    }

    if (trimmed === CANONICAL_MANUAL_WAKE_TEXT) {
        return { reason: "manual_wake" };
    }

    return undefined;
}

export function formatSwarmWakeLabel(event: SwarmWakeEvent): string {
    let summary: string;
    switch (event.reason) {
        case "all_done":
            summary = tr("Swarm update · All members finished");
            break;
        case "any_blocked":
            summary = tr("Swarm update · Member needs attention");
            break;
        case "mentions":
            summary = tr("Swarm update · New board mention");
            break;
        case "window_ms":
            summary = tr("Swarm update · Wait window elapsed");
            break;
        case "timeout":
            summary = tr("Swarm update · Wait timed out");
            break;
        case "ask_resolved":
            summary = tr("Swarm update · Question resolved");
            break;
        case "manual_wake":
            summary = tr("Swarm update · Check board");
            break;
    }
    if (event.boardSeq !== undefined) {
        return `${summary} · #${event.boardSeq}`;
    }
    return summary;
}
