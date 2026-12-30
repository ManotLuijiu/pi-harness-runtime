/**
 * Write-Review Blackboard
 *
 * File-based coordination between writer and reviewer agents.
 * Location: {project}/.write-review/status.json
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { WHOLE_TASK_SCOPE } from "./types.js";
const DEFAULT_DIR = ".write-review";
const STATUS_FILE = "status.json";
export class WriteReviewBlackboard {
    projectPath;
    dir;
    status = null;
    constructor(projectPath, dir = DEFAULT_DIR) {
        this.projectPath = projectPath;
        this.dir = join(projectPath, dir);
    }
    /**
     * Initialize a new write-review session
     */
    init() {
        mkdirSync(this.dir, { recursive: true });
        this.status = {
            projectPath: this.projectPath,
            phase: "idle",
            writerDone: false,
            iteration: 0,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
        };
        this.save();
    }
    /**
     * Load status from disk
     */
    load() {
        const path = join(this.dir, STATUS_FILE);
        if (!existsSync(path)) {
            return null;
        }
        try {
            this.status = JSON.parse(readFileSync(path, "utf-8"));
            return this.status;
        }
        catch {
            return null;
        }
    }
    /**
     * Save status to disk
     */
    save() {
        if (!this.status)
            return;
        this.status.updatedAt = new Date().toISOString();
        mkdirSync(this.dir, { recursive: true });
        const path = join(this.dir, STATUS_FILE);
        writeFileSync(path, JSON.stringify(this.status, null, 2));
    }
    /**
     * Get current status
     */
    getStatus() {
        return this.status;
    }
    /**
     * Record the automatic decision that selected or skipped PING-PONG.
     * This is the durable middleware state shared by separate agent terminals.
     */
    recordPingPongDecision(snapshot) {
        if (!this.status)
            this.init();
        this.status.mode = "ping_pong";
        this.status.pingPong = snapshot;
        this.status.writerMessage = snapshot.request;
        if (snapshot.decision === "run_ping_pong") {
            this.status.phase = "writing";
            this.status.writerDone = false;
        }
        else {
            this.status.phase = "idle";
        }
        this.save();
    }
    /**
     * Start a new write session
     */
    startWriting() {
        if (!this.status)
            this.init();
        this.status.phase = "writing";
        this.status.writerDone = false;
        this.status.iteration++;
        this.save();
    }
    /**
     * Mark writer as done
     */
    writerDone(message) {
        if (!this.status)
            return;
        this.status.writerDone = true;
        this.status.writerMessage = message;
        this.status.phase = "pending_review";
        this.save();
    }
    /**
     * Start reviewing
     */
    startReview() {
        if (!this.status)
            return;
        this.status.phase = "reviewing";
        this.status.reviewerStarted = new Date().toISOString();
        this.save();
    }
    /**
     * Record verdict
     *
     * The verdict of the reviewer is copied by the code and never
     * written by the agent: the source, the job of the review and the
     * digest of the code say where the verdict comes from.
     *
     * The verdict and its provenance are written together: a verdict
     * that names no job and no digest has no provenance, and never the
     * provenance of an earlier verdict.
     *
     * A verdict about a part of the task is not the decision of the
     * project. The part was read, the project was not, so the verdict
     * of the part is recorded beside the decision of the project and
     * never replaces it.
     */
    setVerdict(verdict, message, meta) {
        if (!this.status)
            return;
        const scope = meta?.scope;
        if (scope !== undefined && scope !== WHOLE_TASK_SCOPE) {
            this.status.partVerdicts = {
                ...(this.status.partVerdicts ?? {}),
                [scope]: {
                    verdict,
                    ...(message ? { message } : {}),
                    ...(meta?.jobId ? { jobId: meta.jobId } : {}),
                    ...(meta?.digest ? { digest: meta.digest } : {}),
                    at: new Date().toISOString(),
                },
            };
            this.save();
            return;
        }
        this.status.verdict = verdict;
        this.status.verdictMessage = message;
        // The decision of the project covers the parts: the whole task
        // was read, so the verdicts of the parts are answered by it.
        this.status.partVerdicts = undefined;
        this.setProvenance({
            verdictSource: meta?.source,
            verdictJobId: meta?.jobId,
            verdictDigest: meta?.digest,
            verdictScope: scope ?? WHOLE_TASK_SCOPE,
            verdictFiles: meta?.files,
        });
        switch (verdict) {
            case "approved":
                this.status.phase = "approved";
                this.status.approvedAt = new Date().toISOString();
                break;
            case "blocked":
                this.status.phase = "blocked";
                this.status.blockedAt = new Date().toISOString();
                break;
            case "changes_requested":
                this.status.phase = "changes_requested";
                break;
        }
        this.save();
    }
    /**
     * The verdicts of the parts of the task, keyed by their scope.
     */
    getPartVerdicts() {
        return this.status?.partVerdicts ?? {};
    }
    /**
     * Write the provenance of a verdict, and clear what is not there.
     *
     * The fields that the caller leaves out are removed: a verdict
     * without a digest has no digest, and never the digest of an
     * earlier verdict.
     */
    setProvenance(fields) {
        if (!this.status)
            return;
        const status = this.status;
        if (fields.verdictSource === undefined)
            delete status.verdictSource;
        else
            status.verdictSource = fields.verdictSource;
        if (fields.verdictJobId === undefined)
            delete status.verdictJobId;
        else
            status.verdictJobId = fields.verdictJobId;
        if (fields.verdictDigest === undefined)
            delete status.verdictDigest;
        else
            status.verdictDigest = fields.verdictDigest;
        if (fields.verdictScope === undefined)
            delete status.verdictScope;
        else
            status.verdictScope = fields.verdictScope;
        if (fields.verdictFiles === undefined)
            delete status.verdictFiles;
        else
            status.verdictFiles = fields.verdictFiles;
    }
    /**
     * Record a release by the rule of the owner.
     *
     * The release is not a verdict: the reviewer did not approve the
     * code, the owner allowed it after the third round. The phase of the
     * review stays what the reviewer left it at, so that nothing is
     * approved by this call.
     */
    recordOwnerRelease(release) {
        if (!this.status)
            this.init();
        this.status.release = release;
        this.save();
    }
    /**
     * The release by the rule of the owner, when there was one.
     */
    getOwnerRelease() {
        return this.status?.release;
    }
    /**
     * Record code files written
     */
    setCodeFiles(files) {
        if (!this.status)
            return;
        this.status.codeFiles = files;
        this.save();
    }
    /**
     * Record requested changes
     */
    setChangesRequested(changes) {
        if (!this.status)
            return;
        this.status.changesRequested = changes;
        this.save();
    }
    /**
     * Get current phase
     */
    getPhase() {
        return this.status?.phase ?? "idle";
    }
    /**
     * Get iteration number
     */
    getIteration() {
        return this.status?.iteration ?? 0;
    }
    /**
     * Check if build is allowed
     */
    canBuild() {
        return this.status?.phase === "approved";
    }
    /**
     * Get blackboard directory path
     */
    getPath() {
        return this.dir;
    }
    /**
     * Reset to idle
     *
     * The reset clears the decision of the project: the verdict, its
     * provenance, the files it was about, the verdicts of the parts and
     * the release of the owner. A state that keeps them belongs to the
     * work that is done, and the work that starts again has no
     * decision yet.
     */
    reset() {
        if (!this.status)
            return;
        this.status.phase = "idle";
        this.status.writerDone = false;
        this.status.verdict = undefined;
        this.status.verdictMessage = undefined;
        this.status.reviewerStarted = undefined;
        this.status.approvedAt = undefined;
        this.status.blockedAt = undefined;
        this.status.codeFiles = undefined;
        this.status.changesRequested = undefined;
        this.setProvenance({
            verdictSource: undefined,
            verdictJobId: undefined,
            verdictDigest: undefined,
            verdictScope: undefined,
            verdictFiles: undefined,
        });
        this.status.partVerdicts = undefined;
        this.status.release = undefined;
        this.save();
    }
    /**
     * Check if a review session exists for this project
     */
    exists() {
        const path = join(this.dir, STATUS_FILE);
        return existsSync(path);
    }
    /**
     * Export status as markdown for display.
     * Injected into every agent prompt so each agent sees the shared scoreboard.
     * Matches the pi-lens pattern: persistent artifact encountered naturally.
     */
    toMarkdown() {
        if (!this.status)
            return "No active write-review session.";
        const { phase, iteration, verdict, verdictMessage, codeFiles, changesRequested, partVerdicts, } = this.status;
        const verdictIcon = verdict === "approved"
            ? "✅"
            : verdict === "blocked"
                ? "⛔"
                : verdict === "changes_requested"
                    ? "🔄"
                    : "⏳";
        const lines = [
            `## Write-Review Scoreboard`,
            ``,
            `| Field | Value |`,
            `|-------|-------|`,
            `| Phase | ${verdictIcon} ${phase} |`,
            `| Iteration | ${iteration} |`,
            `| Verdict | ${verdict ?? "(none yet)"} |`,
        ];
        if (verdictMessage) {
            lines.push(`| Summary | ${verdictMessage} |`);
        }
        if (codeFiles && codeFiles.length > 0) {
            lines.push(``, `### Code Files Written`);
            for (const file of codeFiles) {
                lines.push(`- ${file}`);
            }
        }
        if (changesRequested && changesRequested.length > 0) {
            lines.push(``, `### Changes Requested (${changesRequested.length})`);
            for (const change of changesRequested) {
                lines.push(`- ${change}`);
            }
        }
        const parts = Object.entries(partVerdicts ?? {});
        if (parts.length > 0) {
            lines.push(``, `### Verdicts of the Parts`);
            lines.push(...this.partVerdictLines(parts));
        }
        return lines.join("\n");
    }
    /**
     * The lines of the verdicts of the parts of the task.
     */
    partVerdictLines(parts) {
        return parts.map(([scope, part]) => `- ${scope}: ${part.verdict}`);
    }
    /**
     * Extract file paths from a fenced code block string.
     * Looks for common patterns: ```path/to/file
     */
    extractFilePaths(code) {
        const files = new Set();
        // Match ```<whitespace>path (with optional language tag)
        const fencedRe = /^```(?:\w+)?\s+([^\n]+)/gm;
        let match;
        while ((match = fencedRe.exec(code)) !== null) {
            const path = match[1].trim();
            // Skip if it looks like a filename with spaces (not a path)
            if (path &&
                !path.includes(" ") &&
                (path.includes("/") ||
                    path.includes("\\") ||
                    path.endsWith(".ts") ||
                    path.endsWith(".js") ||
                    path.endsWith(".tsx") ||
                    path.endsWith(".json") ||
                    path.endsWith(".md"))) {
                files.add(path);
            }
        }
        return [...files];
    }
}
/**
 * Create or get blackboard for project
 */
export function createBlackboard(projectPath, dir) {
    const bb = new WriteReviewBlackboard(projectPath, dir);
    if (bb.exists()) {
        bb.load();
    }
    else {
        bb.init();
    }
    return bb;
}
//# sourceMappingURL=blackboard.js.map