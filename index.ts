/**
 * pi-harness-runtime — Codex-style /usage status for pi.
 *
 * Slash commands:
 *   /usage         — show full status (model, local tracking, provider mirror)
 *   /usage today   — focused: this 5h + today (UTC)
 *   /usage week    — focused: this week + lifetime
 *   /usage reset   — clear mirror (forces a fresh auto fetch)
 *
 * Auto-tracks every assistant message via the message_end event.
 * Stores data in ~/.pi/usage-status/  (override with PI_USAGE_DIR for testing).
 *
 * Runs directly from Bun.
 */

import type {
	CompactOptions,
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { DEFAULT_COMPACTION_SETTINGS } from "@earendil-works/pi-coding-agent";
import { HarnessStartupStatus, harnessStatusMarker, type HarnessStatus } from "./harness-startup-status.ts";
import {
	auditKeyFiles,
	displayKeysDir,
	fallbackKeyFileFixes,
	formatExposedKeyFileFixes,
	formatKeyFileFixes,
	formatKeyPermissionFixes,
	formatUnrepairableKeyFix,
	keyFileReplacementOffer,
	selectKeyFileFixes,
	secureKeyTree,
	type KeyFileAuditResult,
	type KeyFileReplacementOffer,
} from "./harness/key-file-audit.ts";
import { renderDetailLines } from "./harness/startup-lines.ts";
import { createCodexAutosetupChildRunner, createCodexAutosetupScheduler } from "./harness/codex-autosetup-startup.ts";
import {
	startPlanHandoffRegistration,
	type PlanHandoffAgent,
} from "./harness/plan-handoff-registration.ts";
import { deliverPlanToWorkspace } from "./harness/plan-handoff-delivery.ts";
import {
	planHandoffBlackboard,
	planHandoffDeploymentMailboxes,
	planHandoffMailbox,
	planHandoffReceipts,
	planHandoffRegistry,
	planHandoffReplies,
	planHandoffRetained,
} from "./harness/plan-handoff-bridge.ts";
import {
	planDeliveryText,
	planWaitingReason,
	startPlanReceiver,
	type PlanReceiver,
} from "./harness/plan-handoff-receiver.ts";
import { handoffAlreadyRecorded } from "./harness/plan-handoff-todo-link.ts";
import {
	findTodoForHandoff,
	type HandoffTodoLike,
} from "./harness/plan-handoff-todo-link.ts";
import { PlanIntakeRegistry } from "./harness/plan-handoff-intake.ts";
import type { PlanIntakeGate } from "./harness/plan-handoff-intake.ts";
import { registerPlanHandoffIntakeTool } from "./harness/plan-handoff-intake-tool.ts";
import type { HandoffLifecycleTodo } from "./harness/plan-handoff-completion.ts";
import { rebindRetainedHandoffs } from "./harness/plan-handoff-rebind.ts";
import { HandoffAnswerTracker, spokenText } from "./harness/plan-handoff-answer.ts";
import { reclaimOrphanedWork } from "./harness/plan-handoff-reclaim.ts";
import {
	acknowledgementOf,
	blockerOfReplies,
	handoffStatus,
	handoffStatusLine,
	type HandoffStatusState,
} from "./harness/plan-handoff-status.ts";
import { watchHandoffLifecycles } from "./harness/plan-handoff-lifecycle-watcher.ts";
import {
	offerRecipientSelection,
	resolveRecipientSelection,
} from "./harness/plan-handoff-recipient-selection.ts";
import { ExplorationGuardRuntime } from "./harness/exploration-guard-runtime.ts";
import { WorkspaceDiskSampler } from "./harness/workspace-disk-sampler.ts";
import {
	jevDecisionOutcome,
	jevDecisionStatus,
	notifyJevHumanRequired,
	type JevApplicationState,
} from "./harness/jev-decision-feedback.ts";
import {
	createJevDecisionStore,
	jevDecisionRecordLabel,
	type JevChoiceProvenance,
	type JevDecisionRecord,
} from "./harness/jev-decision-record.ts";
import {
	buildJevApprovalContinuation,
	decideApprovalResume,
	JevRejectionEscalationRuntime,
} from "./harness/jev-rejection-escalation.ts";
import { DelegatedApprovalRuntime } from "./harness/delegated-approval-runtime.ts";
import { coveredBuildForm } from "./harness/build-authorization.ts";
import { DelegationStore } from "./harness/delegation-store.ts";
import { DecisionRuntime, judgeQuestionOf } from "./harness/decision-runtime.ts";
import { DecisionBundleStore } from "./harness/decision-bundle-store.ts";
import {
	decisionStatusLine,
	decisionStatusOf,
} from "./harness/decision-status.ts";
import {
	applyDelegationCommand,
	parseDelegationCommand,
} from "./harness/delegation-command.ts";
import { ApprovalDecisionStore } from "./harness/approval-decision-store.ts";
import {
	canonicalWorkspace,
	registerAgentCommunication,
} from "./harness/agent-communication/registration.ts";
import { registerAgentCommunicationTools } from "./harness/agent-communication/tools.ts";
import {
	familyOfProvider,
} from "./harness/agent-communication/review/authorship.ts";
import { SessionFamilyRecorder } from "./harness/agent-communication/review/session-family.ts";
import { registerAgentReviewTool } from "./harness/agent-communication/review/tools.ts";
import { writeThroughWorker } from "./harness/agent-communication/write-lane.ts";
import {
	detectWorkers,
	presenceLine,
} from "./harness/agent-communication/detect.ts";
import {
	operationKindFor,
	questionScope,
} from "./harness/delegated-approval-types.ts";
import type { NotificationResult } from "./packages/notification/src/types.ts";
import { registerExplorationCheckpointTool } from "./harness/exploration-checkpoint-tool.ts";
import { registerFrappeLifecycleTool } from "./harness/frappe-lifecycle-tool.ts";
import { FrappeCountdownDispatcher } from "./harness/frappe-countdown.ts";
import { readFrappePolicyConfig } from "./harness/frappe-policy-config.ts";
import { findBench } from "./harness/frappe-bench.ts";
import { registerTaskMemoryReminders } from "./harness/task-memory-reminder.ts";
import {
	stepsOfRequest,
	uncoveredSteps,
	type CaptureTodo,
} from "./harness/request-capture.ts";
import {
	classifyControlDirective,
	isPureControlDirective,
	ownerIntentOf,
} from "./harness/resume-control.ts";
import {
	captureRequestWork,
	dropRecordedIntakeAdvisories,
	filterObsoleteIntakeAdvisories,
	sendIntakeAdvisory,
} from "./harness/intake-capture.ts";
import {
	readIntakeOwner,
	writeIntakeOwner,
} from "./harness/intake-ownership.ts";
import type { TaskIntakeCoverage } from "./packages/jev-judge/dist/task-intake.js";
import type { ReconciliationValidation } from "./packages/jev-judge/dist/todo-reconciliation.js";
import {
	RECONCILIATION_INSTRUCTION_MARKER,
	reconciliationStatusText,
} from "./packages/jev-judge/dist/todo-reconciliation.js";
import {
	CONTEXT_TIER_COMPACT,
	contextFillNotice,
	contextFillPercent,
	contextTierOf,
} from "./harness/context-usage.ts";
import {
	describeCandidates,
	type AgentRegistration,
} from "./packages/plan-handoff/dist/index.js";
import {
	isQuestionOpen,
	isRejection,
	mayContinue,
	userReplyEffect,
} from "./harness/pending-question-state.ts";
import {
	createMessageProvenance,
	harnessMessageText,
} from "./harness/harness-message.ts";
import {
	assessReviewFallback,
	reviewClosureSteer,
	reviewContinuationSteer,
	reviewFallbackStatusLabel,
	type ReviewFallbackAssessment,
	type ReviewFallbackFacts,
	type ReviewFallbackRecommendation,
	type ReviewRiskFacts,
} from "./packages/jev-judge/dist/review-fallback.js";
import {
	gatherReviewFallbackFacts,
	type TodoValidationState,
	validationStateOfTodo,
} from "./harness/review-fallback-context.ts";
import {
	compareFallbackOwnership,
	type ReviewFallbackOwnership,
} from "./harness/review-fallback-ownership.ts";
import {
	clearObsoleteWait,
	isObsoleteQuestion,
	jevWaitEligibility,
	jevWaitRegistration,
	jevWorkContext,
	ownsQuestion,
	questionRelevance,
	type JevQuestionRelevance,
	type JevWorkState,
	type TodoStateLike,
} from "./harness/jev-wait-eligibility.ts";
import {
	itemsOfRequest,
	type RequestTodoLike,
	RequestScopeTracker,
} from "./harness/jev-request-scope.ts";
import {
	TaskTrackingStatusController,
	type TaskTrackingTodo,
	todoReadFailure,
} from "./harness/task-tracking-status.ts";
import { describeInboundAccess, getAllowedUserIds } from "./harness/telegram-auth.ts";
import { buildTelegramCallbackUpdate, buildTelegramMessageUpdate } from "./harness/telegram-update.ts";
import { installConsoleGuard } from "./harness/console-guard.ts";
import {
	beadsReport,
	exposedKeyFilesReport,
	jevMissingKeyReport,
	lineConfigurationReport,
	oneLineError,
	relayEndpointReport,
	relayShouldBeReported,
} from "./harness/startup-report.ts";
import {
	findOnPath,
	readToolVersion,
	versionNumber,
} from "./harness/tool-availability.ts";
import { localSkillsReport, skillsReport } from "./harness/skills-startup.ts";
import {
	PendingQuestionCountdown,
	type CountdownView,
} from "./harness/pending-countdown.ts";
import {
	createPendingActionRegistry,
	createPendingActionTicker,
} from "./harness/pending-actions.ts";
import { classifyProviderFailure, usesBoundedRecovery } from "./harness/provider-failure.ts";
import {
	buildQuotaExhaustionMessage,
	compactionQuotaFailure,
} from "./harness/quota-exhaustion-message.ts";
import { watchHonchoMcpTools as watchHonchoMcpToolsModule } from "./harness/honcho-mcp-watcher.ts";
import {
	piRetryOutcome,
	readPiRetrySettings,
} from "./harness/pi-retry-policy.ts";
import { ProviderRecoveryRuntime } from "./harness/provider-recovery-runtime.ts";
import { pendingQuestionIdentity } from "./harness/provider-recovery-runtime.ts";
import type {
	ProviderRecoveryDispatchResult,
	ProviderRecoveryPendingQuestion,
} from "./harness/provider-recovery-runtime.ts";
import { confirmedQuotaReset } from "./harness/provider-quota-reset.ts";
import {
	capturedQuotaReset,
	isCaptureSource,
} from "./harness/quota-capture-exhaustion.ts";
import { mergeMirrorRecord } from "./harness/mirror-record-merge.ts";
import {
	contextWaitNotice,
	headroomVerdict,
	measureRecoveryHeadroom,
	resolveCompactionReserveTokens,
	type CompactionReserveSettings,
	type RecoveryHeadroomMeasurement,
} from "./harness/recovery-headroom.ts";
import { onOptionalEvent } from "./harness/optional-event.ts";
import { registerExplorationContext } from "./harness/exploration-context.ts";
import {
	providerDisplayName,
	weeklyExhaustionMessage,
	weeklyQuotaExhausted,
	type WeeklyQuotaExhaustion,
} from "./harness/weekly-quota-exhaustion.ts";
import {
	buildWeeklyRequestId,
	WeeklyExhaustionRegistry,
	type WeeklyDecision,
} from "./harness/weekly-exhaustion-registry.ts";
import { resetEpochFromDuration } from "./harness/quota-reset-duration.ts";
import { QuotaCaptureController } from "./harness/quota-capture.ts";
import { QuotaLowRemainingTracker } from "./harness/quota-low-remaining.ts";
import { remainingPctFromUsedPct } from "./harness/quota-threshold.ts";
import {
	decideResumeScope,
	RESUME_SCOPE_RULE,
	type ResumeWorkState,
} from "./harness/resume-scope.ts";
import {
	classifyRunStop,
	textDeltaOf,
	type ContextMessage,
} from "./harness/repetition-guard.ts";
import {
	clearInternalControlTurnStop,
	markInternalControlTurnStop,
	readInternalControlTurnStop,
} from "./harness/run-stop.ts";
import {
	attributeRunStop,
	clearRunStopAttribution,
	readRunStopAttribution,
	settleRunStop,
	type RunStopCause,
} from "./harness/run-stop-attribution.ts";
import {
	appendProviderObservation,
	observeHarnessTurn,
	providerObservationFile,
} from "./harness/provider-observation.ts";
import { reviewPendingOf as reviewPendingOfPhase } from "./harness/review-pending.ts";
import { RepetitionGuardRuntime } from "./harness/repetition-guard-runtime.ts";
import { decideRepetitionRecovery } from "./harness/repetition-recovery.ts";
import {
	MalformedFramingGuard,
	MALFORMED_FRAMING_REASON,
	MALFORMED_FRAMING_RESUME_PROMPT,
	decideMalformedFramingRecovery,
	detectMalformedFraming,
	withoutStreamedInvocation,
	framingRequestMatches,
} from "./harness/malformed-framing.ts";
import { DeliveredRequestTracker } from "./harness/delivered-request.ts";
import {
	buildAutoResumeMessage,
	autoResumeDetails,
	findAutoResumeIndex,
	isAutoResumeMessage,
	NEUTRALIZED_RESUME_TEXT,
	NEUTRALIZED_STALE_RESUME_TEXT,
	NEUTRALIZED_UNKNOWN_WORK_TEXT,
} from "./harness/auto-resume-marker.ts";
import { consumeObsoleteContinuation } from "./harness/obsolete-continuation.ts";
import {
	RequestLifecycleController,
	continuationMessageFor,
	readRequestWork,
	type ContinuationDecision,
	type LifecycleTodo,
	type RequestWorkSnapshot,
} from "./harness/request-lifecycle.ts";
import { RequestProgress, pathOfCall } from "./harness/request-progress.ts";
import {
	applyToolCallBudgetForTool,
	resolveScopeFacts,
} from "./harness/tool-budget-wiring.ts";
import {
	TOOL_BUDGET_STATUS_KEY,
	registerToolLifecycle,
} from "./harness/tool-lifecycle-wiring.ts";
import { getNotificationCenter } from "./harness/notification-center.ts";
import {
	fileObservation,
	WorkspaceObserver,
} from "./harness/workspace-fingerprint.ts";
import {
	REQUEST_RECOVERY_COMMAND_NAME,
	RequestStallHost,
} from "./harness/request-stall.ts";
import {
	BdDiscovery,
	selectRelevantIssues,
	type BdIssue,
	type BdScanResult,
} from "./harness/bd-discovery.ts";
import {
	RequestIssueTracker,
	reconcileRequestIssues,
	type RequestIssueTodo,
} from "./harness/bd-request-issues.ts";
import {
	buildLocalRefusalMessage,
	LOCAL_REFUSAL_ANSWER,
} from "./harness/local-refusal-marker.ts";
import {
	ScopeExpansionRuntime,
	type HumanScopeOutcome,
} from "./harness/scope-expansion-runtime.ts";
import {
	MAX_SCOPE_CANDIDATES,
	SCOPE_EXPANSION_WINDOW_MS,
	scopeProposalMessage,
	type ScopeCandidate,
	type ScopeDecision,
	type ScopeProposal,
} from "./harness/scope-expansion.ts";
import {
	BdHandoffSession,
	formatBdHandoffStatus,
} from "./harness/bd-handoff-session.ts";
import type { BdHandoffDelivery } from "./harness/bd-handoff-runtime.ts";
import type { BdHandoffIssue } from "./harness/bd-handoff-reader.ts";
import { BdHandoffContext } from "./harness/bd-handoff-todo.ts";
import {
	BD_HANDOFF_TODO_TOOL,
	registerBdHandoffTodoTool,
} from "./harness/bd-handoff-todo-tool.ts";
import {
	linksOfTodos,
	type BdClosureDecision,
	type BdHandoffIdentity,
	type BdTodoLink,
} from "./harness/bd-handoff-link.ts";
import {
	handoffLinkOfRequest,
	handoffWorkGeneration,
	openHandoffsOfRequest,
	todoToolOf,
} from "./harness/bd-handoff-request.ts";
import {
	HandoffLeaseStore,
	HANDOFF_LEASE_RENEW_MS,
	handoffLeaseKeys,
	handoffLeaseOwner,
} from "./harness/handoff-lease.ts";
import { PaperclipSession } from "./harness/paperclip-session.ts";
import type { ProviderFailure } from "./harness/provider-failure.ts";
import {
	createProviderRecoveryController,
	MAX_RECOVERY_ATTEMPTS,
	type RecoveryResetEvidence,
} from "./harness/provider-recovery.ts";
import {
	HARNESS_ACTIONS_STATUS_KEY,
	HARNESS_BD_HANDOFF_STATUS_KEY,
} from "./packages/tui/dist/harness-footer.js";
import { endPendingWait, releaseWait } from "./harness/pending-wait.ts";
import { isChannelDisabled, setChannelDisabled } from "./harness/notification-settings.ts";
import {
	createMcpConnector,
	type McpClientLibrary,
	type McpConnector,
	type McpConnectorApi,
} from "./harness/mcp-connector.ts";
// The scope of the servers of Pi. The decision belongs to Pi alone: the
// configuration of another client is never read and never written here.
import {
	resolveMcpScopePolicy,
	type McpScopePolicy,
} from "./harness/mcp-scope-policy.ts";
// The filter of the surface of REA at the boundary where the provider reads
// the transcript.
import { filterReaMessages } from "./harness/mcp-scope-filter.ts";
// The Honcho contract lives with the Honcho integration. A type-only import
// is erased at runtime, so the startup keeps loading the module lazily.
import type {
	HonchoInitResult,
	HonchoMcpRegistrar,
	HonchoMcpReport,
	HonchoMcpState,
} from "./harness/honcho-init.ts";
import { UsageTracker } from "./tracker.ts";
import { MirrorStore, type MirrorRecord } from "./mirror.ts";
import { MiniMaxQuotaScraper } from "./harness/e2e/minimax-quota-scraper.js";
import { OpenAIQuotaScraper } from "./harness/e2e/openai-quota-scraper.js";
import { GLMQuotaScraper } from "./harness/e2e/glm-quota-scraper.js";
import { parseMiniMaxQuotaText } from "./harness/e2e/minimax-quota-parser.js";
import {
	CookieWatcher,
	DEFAULT_DROP_DIR as COOKIE_DROP_DIR,
	atomicWriteFileSync,
	inspectCookieSource,
} from "./packages/cookie-sanitizer/src/index.ts";
import {
	QuotaRefreshCoordinator,
	type QuotaRefreshOutcome,
} from "./harness/quota-refresh-coordinator.ts";
import { handleCookieWatcherEvent } from "./harness/cookie-import-refresh.ts";
import { chooseQuotaCredential } from "./harness/quota-credential-choice.ts";
import {
	providerFromModelId,
	type ProviderId,
} from "./packages/providers/src/provider-id.ts";
import {
	TUIUsageMonitor,
	type TUIUsageSignal,
} from "./packages/quota-manager/src/tui-usage-monitor.ts";
import { QuotaManager } from "./packages/quota-manager/src/quota-manager.ts";
import { buildFooterStatusValue } from "./footer-status.ts";
import type { FooterQuotaSource } from "./footer-status.ts";
import { getProviderLabel } from "./packages/types/src/ai-providers.ts";
import { registerGithubLoginCommand } from "./packages/clipboard/dist/src/github-login.js";
import {
	MAX_PROACTIVE_COMPACT_FAILURES,
	OUTPUT_LIMIT_RESUME_PROMPT,
	PROVIDER_OVERLOAD_AUTO_RESUME_LIMIT,
	PROVIDER_OVERLOAD_RESUME_PROMPT,
	getProviderOverloadResumeDelayMs,
	PROACTIVE_COMPACT_COOLDOWN_MS,
	shouldQueueOutputLimitResume,
	shouldQueueProviderOverloadResume,
	isProviderRetryFailedReport,
	shouldQueuePostCompactionResume,
	shouldTriggerProactiveCompact,
	isProviderOverloadText,
	createStopReasonTracker,
	decideSettledRecovery,
	humanInputAnnouncesRun,
	isTerminalTruncationFailure,
} from "./proactive-compact.ts";
import { aggregateWindows } from "./windows.ts";

// Relay client for streaming callbacks (t3code-style two-way communication)
import { RelayClient } from "./packages/relay/dist/client.js";
import type { CallbackPayload } from "./packages/relay/src/types.js";
import { describeRelayEndpoint, resolveRelayEndpoint } from "./packages/relay/dist/relay-endpoint.js";
import { renderStatus } from "./renderer.ts";
import {
	JobStateMachine,
	FileCheckpointManager,
	type CheckpointManager,
} from "./harness/job-state-machine.ts";
import { TaskGraphManager } from "./harness/task-graph.js";
import { MasterPlanner } from "./harness/master-planner.ts";
import { RepairEngine } from "./harness/repair-engine.ts";
import {
	type SharedBlackboard,
	createBlackboard,
} from "./harness/blackboard.ts";
import { scheduleAutoResume, cancelAutoResume, getGLMQuotaCountdown } from "./harness/index.js";
import { initWiki, getWikiInstruction } from "./harness/wiki-integration.js";
import { startWatcher, classifyMessage, detectReviewMarker } from "./packages/codex-watcher/dist/src/index.js";
import {
	getPaperclipConfig,
	hasPaperclipConfig,
	PaperclipWatcher,
} from "./packages/paperclip-integration/dist/index.js";
// Centralized application logging: R2 (durable archive) + webhook (live),
// with a local spool as the fallback. Optional - without credentials the
// logs simply stay local.
import { centralInfo, initCentralLogging, redactText } from "./packages/logging/dist/index.js";
// The trace of the session: the chain of the decision of Jev, from the
// detected question to the outcome of the dispatch. The runtime owns the
// recorder and the policy; the harness only writes the facts.
import {
	disposeSessionDiagnostics,
	exportSessionDiagnostics,
	inspectSessionDiagnostics,
	recordHarnessFailureDiagnostic,
	recordProviderFailureDiagnostic,
	recordSessionDiagnostic,
	sessionDiagnosticsStatus,
	setSessionDiagnosticsDeliveryListener,
} from "./harness/session-diagnostics.js";
import {
	sessionDiagnosticsChainLines,
	sessionDiagnosticsStatusLines,
} from "./harness/session-diagnostics-report.js";
import {
	SESSION_DIAGNOSTICS_LABEL,
	sessionDiagnosticsRow,
} from "./harness/session-diagnostics-startup.js";
import {
	SESSION_DIAGNOSTIC_EVENTS,
	type SessionDiagnosticEventName,
	type SessionDiagnosticFields,
} from "./packages/logging/dist/index.js";

// --- Jev Auto-Continue: Agent autonomous decision-making --------------------
// Lazy import - only loads when packages/jev-judge exists and API key available


/**
 * Read the backlog of the issue tracker.
 *
 * The read is complete: the limit of the CLI is raised, so a backlog that
 * does not fit into the default page is still read. A read that fails is
 * reported as unavailable, never as an empty backlog.
 */
async function readBacklog(): Promise<BdScanResult> {
	try {
		const { execSync } = await import("node:child_process");
		// The statuses are explicit: a closed issue is not work, and a
		// deferred or a blocked issue is not work either.
		const output = execSync(
			"bd list --json --limit 0 --status open,in_progress,blocked,deferred 2>/dev/null",
			{ encoding: "utf8", timeout: 5000 },
		);
		const parsed = JSON.parse(output) as Array<Record<string, unknown>>;
		const issues: BdIssue[] = [];
		for (const task of parsed ?? []) {
			const id = typeof task.id === "string" ? task.id : "";
			const title = typeof task.title === "string" ? task.title : "";
			if (!id || !title) continue;
			issues.push({
				id,
				title,
				status: typeof task.status === "string" ? task.status : undefined,
				priority:
					typeof task.priority === "number" ? task.priority : undefined,
				issueType:
					typeof task.issue_type === "string" ? task.issue_type : undefined,
				assignee:
					typeof task.assignee === "string" ? task.assignee : undefined,
				description:
					typeof task.description === "string" ? task.description : undefined,
				notes: typeof task.notes === "string" ? task.notes : undefined,
			});
		}
		return { available: true, issues, scannedAt: Date.now() };
	} catch (error) {
		return {
			available: false,
			issues: [],
			reason: oneLineError(error),
			scannedAt: Date.now(),
		};
	}
}

/**
 * The bounded discovery of the backlog.
 *
 * The read happens at meaningful boundaries only, one read is in flight at
 * a time, and the read of a request is reused inside the cooldown. A scan
 * never starts a turn of the agent.
 */
const bdDiscovery = new BdDiscovery({
	read: readBacklog,
	generation: () => requestScopeTracker.generation,
	ttlMs: 30_000,
});

/**
 * The issues of the backlog that the requests authorize.
 *
 * An issue is work of a request only when the request authorizes it: the
 * approval of a scope proposal authorizes its issues, and the request that
 * starts there owns them. The issues of a request are forgotten when the
 * request is over.
 */
const requestIssues = new RequestIssueTracker();

/**
 * Get tasks from bd (beads) for Jev decision context.
 * Returns { completed, remaining } arrays of task descriptions.
 */
/**
 * One issue of the backlog, with the exact id.
 *
 * The exact id is what a proposal names. A title is not an identity: two
 * issues can carry the same title, and only the id tells them apart.
 */
interface BacklogIssue {
	id: string;
	title: string;
	status?: string;
}

async function getTaskContext(): Promise<{
	completed: string[];
	remaining: string[];
	total: number;
	issues: BacklogIssue[];
	/** Was the backlog readable at all? */
	available: boolean;
	/** Why the backlog is not readable, when it is not. */
	reason?: string;
}> {
	const scan = await bdDiscovery.scan();
	if (!scan.available) {
		// The backlog could not be read. That is not an empty backlog: the
		// difference is what tells the user "nothing is relevant" from
		// "nothing was read".
		logToFile(
			"[bd-discovery]",
			`The backlog was not read: ${scan.reason ?? "unknown reason"}`,
		);
		return {
			completed: [],
			remaining: [],
			total: 0,
			issues: [],
			available: false,
			reason: scan.reason,
		};
	}

	const completed: string[] = [];
	const remaining: string[] = [];
	const issues: BacklogIssue[] = [];

	for (const issue of scan.issues) {
		if (!issue.title) continue;
		if (issue.status === "closed" || issue.status === "done") {
			completed.push(issue.title);
		} else {
			remaining.push(issue.title);
			// An issue without an id cannot be proposed: a proposal
			// names exact ids.
			if (typeof issue.id === "string" && issue.id) {
				issues.push({ id: issue.id, title: issue.title, status: issue.status });
			}
		}
	}

	return {
		completed,
		remaining,
		total: completed.length + remaining.length,
		issues,
		available: true,
	};
}

// --- Harness Startup Widget Messages (used by init functions) -----------------
const startupStatus = new HarnessStartupStatus();
const harnessMessages = startupStatus.messages;
const addHarnessMessage = startupStatus.update.bind(startupStatus);

// --- Key file audit ---------------------------------------------------------
// The startup summary must tell the user HOW to fix a missing key file, not
// only that a credential is missing. The audit scans ~/.pi-harness-runtime/keys
// once per session; the fix commands are attached to the startup line of the
// feature that needs the credential.
let keyFileAudit: KeyFileAuditResult | null = null;
let keyFileAuditDone = false;
/**
 * What happened to the LINE channel in this run?
 *
 * The extension is initialised once per load - a session that starts after
 * the user created the LINE key files still has no LINE channel, so the
 * startup line must not claim a green "configured".
 */
let lineChannelState: "started" | "failed" | "not-started" = "not-started";
/**
 * Why the LINE channel did not start (from the adapter).
 *
 * The adapter knows the difference between an invalid or revoked token
 * (401/403), a LINE API failure and a network failure - the startup
 * summary shows it so the user knows what to fix. It never contains a
 * credential.
 */
let lineChannelDiagnostic: string | null = null;
let telegramChannelState: "started" | "failed" | "not-started" = "not-started";
/** Did the relay client connect at least once in this extension load? */
let relayStreamConnected = false;

function harnessKeysDir(): string {
	return join(homedir(), ".pi-harness-runtime", "keys");
}

function getKeyFileAudit(): KeyFileAuditResult | null {
	if (keyFileAuditDone) return keyFileAudit;
	keyFileAuditDone = true;
	try {
		keyFileAudit = auditKeyFiles({ keysDir: harnessKeysDir() });
	} catch {
		keyFileAudit = null;
	}
	return keyFileAudit;
}

/**
 * Report the key files that other users on this machine can read.
 *
 * A key file is a secret. The harness reads its own key files, so a file
 * that the group or the others can read works perfectly - and is published
 * to every account on the machine. No other line notices, so this is the
 * only place where the fact can surface.
 *
 * The line shows ONE command for the whole key tree: one command per file
 * is a list nobody runs. The command is never executed here.
 */
function reportExposedKeyFiles(): void {
	let audit = getKeyFileAudit();
	let exposed = audit?.exposed ?? [];
	let exposedDirectories = audit?.exposedDirectories ?? [];
	if (exposed.length === 0 && exposedDirectories.length === 0) return;

	// Key files belong to this app and are private by design. Repair unsafe
	// Unix permissions automatically; keep the actionable warning only when
	// the platform cannot express the repair or a path cannot be changed.
	const repair = secureKeyTree(harnessKeysDir());
	if (repair.supported) {
		try {
			audit = auditKeyFiles({ keysDir: harnessKeysDir() });
			keyFileAudit = audit;
		} catch {
			// Preserve the original findings if the verification scan fails.
		}
		exposed = audit?.exposed ?? exposed;
		exposedDirectories = audit?.exposedDirectories ?? exposedDirectories;
		if (exposed.length === 0 && exposedDirectories.length === 0) {
			addHarnessMessage(
				"Keys",
				`permissions secured automatically (${repair.securedFiles} files, ${repair.securedDirectories} directories)`,
				"ok",
			);
			return;
		}
	}

	// The entries the harness could not repair are only reported when they
	// are the exposed ones: an entry that is already private needs nothing.
	const exposedPaths = new Set<string>();
	for (const entry of exposed) exposedPaths.add(join(harnessKeysDir(), entry.file));
	for (const entry of exposedDirectories) {
		exposedPaths.add(join(harnessKeysDir(), entry.name));
	}
	const unrepairable = repair.failures
		.filter((failure) => exposedPaths.has(failure.path))
		.map((failure) => ({
			path: displayKeysDir(failure.path),
			command: formatUnrepairableKeyFix(failure),
			reason: failure.reason,
		}));

	// A file of another account can be replaced with a private copy of
	// itself when the key directory belongs to the user: the rename needs
	// no root. The offer is shown next to the sudo command, never run.
	const replacements: KeyFileReplacementOffer[] = [];
	for (const failure of repair.failures) {
		const offer = keyFileReplacementOffer({
			failure,
			keysDir: harnessKeysDir(),
		});
		if (offer) replacements.push(offer);
	}

	const report = exposedKeyFilesReport({
		exposed,
		exposedDirectories,
		fixes: formatKeyPermissionFixes({ keysDir: harnessKeysDir() }),
		fileFixes: formatExposedKeyFileFixes(exposed, harnessKeysDir()),
		unrepairable,
		replacements,
	});
	if (!report) return;
	addHarnessMessage(report.label, report.text, report.status, report.details);
}

/**
 * Report the issue tracker of the session.
 *
 * The harness keeps its issues with bd (beads): the loop of the session
 * closes an issue with it, and the checklist before a commit asks for the
 * open ones. A user without bd gets a session where a part of the harness
 * is silently missing, so the notice names the dependency and the way to
 * install it.
 *
 * The notice is shown when the tracker is there as well: a dependency the
 * user cannot see is a dependency the user cannot install.
 */
async function reportBeadsTracker(): Promise<void> {
	const path = findOnPath("bd", {
		path: process.env.PATH ?? process.env.Path ?? "",
		pathext: process.env.PATHEXT,
	});
	const version = path ? versionNumber(await readToolVersion("bd")) : undefined;
	const report = beadsReport({ available: Boolean(path), version });
	addHarnessMessage(report.label, report.text, report.status, report.details);
}

/**
 * The `echo` commands that create the missing key files of one feature.
 *
 * `labels` narrows the result to specific credentials (e.g. only the bot token
 * and the chat id for a Telegram that is not configured yet).
 */
function keyFileFixes(feature: string, labels?: string[]): string[] {
	const selected = selectKeyFileFixes(getKeyFileAudit(), feature, labels);
	return formatKeyFileFixes(selected, harnessKeysDir());
}

/**
 * The fix commands for a credential the runtime has already found missing.
 *
 * The audit can disagree with the runtime - a key file that exists but holds
 * a value the reader rejects (too short) counts as present for the audit
 * while the feature stays unconfigured. In that case the command is shown
 * anyway, so a warning line never appears without a way to fix it.
 */
function keyFileFixesOrFallback(feature: string, labels: string[]): string[] {
	const fixes = keyFileFixes(feature, labels);
	if (fixes.length > 0) return fixes;
	return fallbackKeyFileFixes(feature, labels, harnessKeysDir());
}

/**
 * The pending automatic actions of the session.
 *
 * The registry is the shared view of the automatic actions: every executor
 * registers the deadline it scheduled, the rows are drawn from the
 * registry, and nothing here dispatches an action. A row never claims a
 * deadline that does not exist - an action without one shows its real state
 * (queued, running, blocked).
 */
const pendingActions = createPendingActionRegistry();

/**
 * The session of the Pi runtime. The pending actions belong to it.
 */
let activeSessionId = "";

/**
 * The identity of the task of the session.
 *
 * The ledger of the runs is shared by every session of the machine, and
 * the ids of the items are session-local: the run 42 of one session and
 * the run 42 of another session are two different runs. The identity
 * says which run belongs to the work of this task.
 */
function currentTaskIdentity():
	| { workspace: string; sessionId: string; workflowId: string }
	| undefined {
	const runtime = sharedState.twoPhaseRuntime as
		| { getState?: () => { taskId: string; workflowId?: string } }
		| null
		| undefined;
	const state = runtime?.getState?.();
	const workflowId = state?.workflowId ?? state?.taskId;
	const workspace = canonicalWorkspace(activeExtensionContext?.cwd ?? process.cwd());
	const sessionId = activeSessionId || "";
	if (!workspace || !sessionId || !workflowId) return undefined;
	return { workspace, sessionId, workflowId };
}

/**
 * Publish the identity of the task of the session.
 *
 * The recorder of the runs runs in the shell of the agent, and the shell
 * knows nothing about the session that runs it. The published identity is
 * how a run names the task it belongs to.
 */
function publishTaskIdentity(): void {
	const identity = currentTaskIdentity();
	if (!identity) return;
	try {
		writeTaskIdentity(identity);
	} catch (error) {
		logToFile(
			"[agent-communication]",
			"the identity of the task could not be published:",
			oneLineError(error),
		);
	}
}

/**
 * Has the trace of the session already seen its start?
 *
 * The first session of the process is a start, and every session after it
 * is a resume: the process continues in another session, and the trace
 * continues with it.
 */
let sessionLifecycleStarted = false;

/**
 * Publishes the rows of the pending actions in the footer.
 *
 * The rows go into their own status key, so the harness footer renders them
 * on their own row: a blocked provider stays visible next to the other
 * statuses.
 */
let setPendingActionsStatus: ((value: string | undefined) => void) | null = null;

/**
 * The ticker of the rows of the pending actions.
 *
 * The ticker draws the rows once per second while an action is pending and
 * stops itself when there is nothing to draw. A tick never dispatches an
 * action, never sends a message and never notifies a channel.
 */
const pendingActionTicker = createPendingActionTicker({
	registry: pendingActions,
	render: (rows) => {
		setPendingActionsStatus?.(rows.join("\n"));
	},
});

/** The identity of the pending action of the provider overload resume. */
const PROVIDER_OVERLOAD_ACTION_ID = "provider-overload-resume";

/** The identity of the pending action of the bounded provider recovery. */
const PROVIDER_RECOVERY_ACTION_ID = "provider-recovery";

/** The identity of the pending action of a provider that cannot be retried. */
const PROVIDER_BLOCKED_ACTION_ID = "provider-blocked";

/**
 * The runtime of the automatic resumes after a provider failure.
 *
 * The runtime owns the sequence of a failure: it waits for the settled
 * boundary, and it checks that a scheduled resume still owns the session
 * before it dispatches. The Jev scope uses it to cancel the pending
 * resumes when the user pauses the work.
 */
let providerRecoveryRuntime: ProviderRecoveryRuntime | null = null;
/**
 * The decisions of the judge.
 *
 * The row of the footer is transient: it says what runs now and it is
 * cleared when the run settles. The record is what stays: it keeps the
 * decision, its reason and what happened to the action of the decision, so
 * the claim of a row is never the only fact about it.
 */
const jevDecisions = createJevDecisionStore({
	// Every transition of a record is logged. The record is the source of
	// truth about what the judge decided and what happened to the action
	// of the decision, so the transitions of that record belong in the log:
	// without them a decision that was never handed to the host and a
	// decision whose action ran look the same from the outside.
	onTransition: (transition) => {
		logToFile(
			"[jev-decision]",
			`${transition.record.outcome} ${transition.from} -> ${transition.to}`,
			`request ${transition.record.requestId || "unknown"}`,
			`reason: ${logReasoning(transition.record.reason, 160)}`,
			// The recommendation of the fallback of an unanswered review is
			// kept beside the decision: a reader has to see what was decided
			// and what was concluded about the silence.
			...(transition.record.recommendation
				? [`recommendation: ${transition.record.recommendation}`]
				: []),
		);
	},
});
/**
 * The consultation of the session.
 *
 * It is nothing when the consultation is switched off, and the write lane
 * of the human is then nothing too.
 */
let agentCommunication:
	| {
			runtime: import("./harness/agent-communication/runtime.ts").AgentCommunicationRuntime;
			sender: () => import("./harness/agent-communication/types.ts").ConsultSender;
			/**
			 * The registry of the authorship.
			 *
			 * The write lane records the files that a worker of another
			 * vendor wrote into it, so a review of those files knows
			 * that the worker may not review its own work.
			 */
			authors?: import("./harness/agent-communication/review/authorship.ts").AuthorshipRegistry;
	  }
	| null = null;

/**
 * The decisions of the human about an empty weekly allowance.
 *
 * The weekly window of a provider lasts days, and the work stays paused
 * until the human decides: the harness counts down to the reset of the
 * week, or the human deals with the account itself. The registry holds the
 * decisions - the first answer wins - and it never asks the judge.
 */
const weeklyExhaustions = new WeeklyExhaustionRegistry();

/**
 * The decision of the human about the weekly allowance.
 *
 * One resolver for every channel: the first answer wins, and the button
 * of an old message is stale. Only the count down schedules anything -
 * the human handling the account leaves the work paused.
 *
 * The resolver lives at the top level of the extension: the click of
 * Telegram and the postback of LINE arrive in different places of the
 * harness, and both of them have to reach the same decision.
 */
async function resolveWeeklyDecision(
	requestId: string,
	decision: WeeklyDecision,
	channel: "telegram" | "line",
): Promise<{ ok: boolean; message: string }> {
	const claim = weeklyExhaustions.claim(
		requestId,
		decision,
		channel,
		Date.now(),
	);
	if (!claim.ok) {
		const reason = claim.reason ?? "the decision was refused";
		logToFile("[pi-harness]", `Weekly decision (${channel}): stale - ${reason}`);
		return { ok: false, message: `Stale button - ${reason}` };
	}
	const record = claim.record;
	if (!record) {
		return { ok: false, message: "Stale button - the decision is unknown" };
	}
	if (decision === "countdown") {
		const scheduled =
			providerRecoveryRuntime?.scheduleWeeklyReset(
				record.resetAt,
				record.provider,
			) ?? false;
		logToFile(
			"[pi-harness]",
			`Weekly decision (${channel}): count down to ${new Date(record.resetAt).toISOString()} (scheduled=${scheduled})`,
		);
		return {
			ok: true,
			message: scheduled
				? "Counting down to the reset of the week."
				: "The reset of the week cannot be scheduled.",
		};
	}
	// The human deals with the account: the work stays paused until the
	// human says otherwise.
	logToFile(
		"[pi-harness]",
		`Weekly decision (${channel}): the user handles the account, the work stays paused`,
	);
	return {
		ok: true,
		message: "Understood - the work stays paused until you say otherwise.",
	};
}

/**
 * The owner of a pause of the work.
 *
 * The vocabulary lives in the package of the judge: the harness reads the
 * state of a pause through the compiled artifact, never through a second
 * definition of its own.
 */
type PauseOwnerName = import("./packages/jev-judge/dist/continuation-controller.js").PauseOwner;
/**
 * The continuation controller of the todos.
 *
 * The runtime reads the pause state of the user through this handle: the
 * injected resume is a resume, and a resume that ignores a pause overrides
 * the decision of the user.
 */
let todoContinuationHandle: {
	isExplicitlyPaused(): boolean;
	/**
	 * The owner of the current pause.
	 *
	 * The owner says who asked for the pause. A pause of the human stops
	 * the work, a wait for an answer only delays it, and a refusal waits
	 * for the approval of the human. The recovery of a provider reads the
	 * owner before it dispatches a resume.
	 */
	pauseOwner?: () => PauseOwnerName | null;
} | null = null;
/**
 * The pause that the current question owns.
 *
 * A question that waits for an answer pauses the work. The answer of that
 * question releases exactly that pause: a pause that came later belongs to
 * somebody else - the human may stop the work while the question is open -
 * and it stays.
 */
let questionPause: { requestId: string; epoch: number } | null = null;
/**
 * Pause the work and remember who owns the pause.
 *
 * The owner says who asked for the pause, and the owner decides who may
 * release it:
 *
 * - A pause of the human is never released automatically. Only an explicit
 *   resume of the human clears it.
 * - A pause of a question is released by the answer of that question, and
 *   by nothing else.
 * - A pause of a refusal waits for the approval of the human.
 *
 * The epoch of the pause is remembered when a question owns it, so that
 * the answer of that question releases exactly that pause and a pause that
 * came later keeps its own epoch.
 */
function pauseWork(owner: PauseOwnerName, requestId?: string): number | undefined {
	const controller = sharedState.todoContinuationController as {
		explicitPause?: (owner?: PauseOwnerName) => number;
		pauseOwner?: () => PauseOwnerName | null;
	} | null;
	const epoch = controller?.explicitPause?.(owner);
	if (typeof epoch !== "number") return undefined;
	// A pause that is stronger than the requested one keeps its owner and
	// its epoch: the epoch that is returned then belongs to that pause and
	// not to this request.
	if (owner === "question" && requestId !== undefined && controller?.pauseOwner?.() === "question") {
		questionPause = { requestId, epoch };
	} else {
		questionPause = null;
	}
	return epoch;
}
/**
 * Release the pause that a question owned.
 *
 * The release is scoped twice over: the owner has to be the question, and
 * the epoch has to be the epoch of that question. A pause of the human is
 * never released here, and a pause that came later keeps its own epoch.
 *
 * The request is named when the release belongs to an answer of that
 * question. A release without a request releases the pause of the current
 * question, which is the pause of a resume that continues the work.
 */
function releaseQuestionPause(requestId?: string): boolean {
	const held = questionPause;
	if (!held) return false;
	if (requestId !== undefined && held.requestId !== requestId) return false;
	const controller = sharedState.todoContinuationController as {
		releaseOwnedPause?: (owner: PauseOwnerName, epoch?: number) => boolean;
	} | null;
	const released = controller?.releaseOwnedPause?.("question", held.epoch) === true;
	if (released) questionPause = null;
	return released;
}

/**
 * The context of the running extension.
 *
 * The context knows whether messages wait in the queue. A resume that
 * injects itself while the user is typing competes with the user.
 */
let activeExtensionContext: ExtensionContext | null = null;

/**
 * The id of the session of the runtime.
 *
 * The id belongs to the module and not to the initializer: a reload emits
 * the session that starts before the initializer of the extension is done,
 * and the session that runs must know its own id.
 */
let _piSessionId = "";

/**
 * The end of the wait of a session that ended.
 *
 * The hook belongs to the module, because the scope of a session is
 * captured by the module and not only by the initializer. The initializer
 * sets the hook as soon as it runs; before it runs, no wait of a session
 * can be open, because a wait belongs to a session that started.
 */
let endWaitOfSession: ((reason: string) => void) | null = null;

/**
 * The registration of this instance in the plan handoff store.
 *
 * The instance registers itself, so a sender can find the recipient of a
 * plan in this workspace. The registration proves that the instance is
 * alive, never that it may start a task.
 */
let planHandoffAgent: PlanHandoffAgent | null = null;

/**
 * The receiver of the plans of this instance.
 *
 * The receiver reads the mailbox of this instance and hands a plan that is
 * addressed to it to the session. Without it a plan that was routed to
 * this instance would stay in the mailbox, and the instance that sent the
 * plan would execute it instead.
 */
let planReceiver: PlanReceiver | null = null;

/**
 * The guard of the exploration of the running request.
 *
 * The guard watches the reads of the agent, keeps the record of what was
 * already read, and asks for a checkpoint when the exploration passes the
 * budget that the deployment chose.
 *
 * The guard never authorises anything: it never commits, never pushes,
 * never builds, never answers a question of the human and never touches a
 * countdown of the provider. It says what it saw, and the agent decides.
 */
let explorationGuard: ExplorationGuardRuntime | null = null;

/**
 * The sampler of the disk of the workspace.
 *
 * The sampler belongs to the session: it starts with the session and stops
 * with it. The measurement is asynchronous and cached, so the row of the
 * workspace never waits for the filesystem, and a filesystem that is slow
 * or gone never blocks the startup of Pi.
 */
let workspaceDiskSampler: WorkspaceDiskSampler | null = null;

/**
 * The setter that published the row of the workspace last.
 *
 * The row is published again when a new measurement of the disk arrives,
 * so the free space of the workspace stays visible without waiting for the
 * next event of the session.
 */
let workspaceEnvStatusSetter: ((key: string, value: string) => void) | null = null;

/**
 * The watcher of the handoffs of the issue tracker.
 *
 * The watcher belongs to the session: it starts with the session and stops
 * with it. A watcher that outlives its session would deliver a handoff
 * into a session that does not exist, and a replaced session would keep
 * the reader of the workspace that is gone.
 *
 * The watcher itself lives in its own module. This variable is only the
 * handle of the session that owns it.
 */
let bdHandoffSession: BdHandoffSession | null = null;

/**
 * The row of the watcher in the footer.
 *
 * The setter is resolved when the session starts and dropped when it ends.
 * A setter of an ended session would write into a footer that belongs to
 * another session, and the setter of a session without a user interface
 * drops the row without a word.
 */
let bdHandoffStatusSetter: ((text: string | undefined) => void) | null = null;

/**
 * A check of the watcher is running.
 *
 * The runtime reads the store once for two checks that overlap, but both
 * of them deliver the queue they found. One check at a time keeps a
 * handoff from arriving twice.
 */
let bdHandoffCheckRunning = false;

/**
 * Look at the store of the handoffs and deliver what waits.
 *
 * The check is a safe boundary on its own: the runtime keeps a handoff in
 * the queue while the session is busy, paused or busy with a question of
 * the human. A watcher that interrupts a running tool call would steer a
 * request that is not finished.
 */
function runBdHandoffCheck(): void {
	if (bdHandoffCheckRunning) return;
	const session = bdHandoffSession;
	if (!session) return;
	bdHandoffCheckRunning = true;
	void session
		.check()
		.catch((error) => logToFile("[bd-handoff]", "the check failed:", oneLineError(error)))
		.finally(() => {
			bdHandoffCheckRunning = false;
		});
}

/**
 * The handoffs that this session received.
 *
 * The context holds the links of the handoffs that the watcher delivered
 * into the running request. The todos of that work are linked to them:
 * the context is what says which handoff a todo belongs to, so the todo
 * of one handoff never gets the link of another one.
 */
const bdHandoffContext = new BdHandoffContext();

/**
 * The plans that were handed to this session.
 *
 * The registry is the evidence of the deliveries: the tool of the intake
 * records a plan only when this session received it, so a plan of another
 * session is never recorded here.
 */
const planIntakeRegistry = new PlanIntakeRegistry();

/**
 * The answers of this session to the handoffs it received.
 *
 * The sender of a handoff reads the words of the answer in the reply, and
 * not only that the work is done.
 */
const planHandoffAnswers = new HandoffAnswerTracker();

/**
 * The gate of an assignment, as the state of the handover names it.
 *
 * An accepted handover has no gate: the work of the plan was handed over
 * and the session may carry it out. Every other state holds the work back
 * and says who can clear it.
 */
function planIntakeGateOfState(state: HandoffStatusState): PlanIntakeGate | null {
	switch (state) {
		case "accepted":
		case "completed":
			return null;
		case "blocked":
			return {
				reason: "the handover of the plan was refused",
				whoCanClear: "the sender of the plan",
				nextAction: "decide whether the plan is handed over again",
			};
		case "cancelled":
			return {
				reason: "the handover of the plan was cancelled",
				whoCanClear: "the sender of the plan",
				nextAction: "decide whether the plan is handed over again",
			};
		case "needs_review":
			return {
				reason: "the handover of the plan waits for an answer",
				whoCanClear: "the human",
				nextAction: "answer the question of the handover",
			};
		default:
			return {
				reason: "the handover of the plan is not settled yet",
				whoCanClear: "the session that delivers the plan",
				nextAction: "wait until the plan is claimed and delivered",
			};
	}
}

/**
 * The gate of the assignment of a handoff, as this session sees it.
 *
 * The handover of a plan is settled when this session took it: the entry
 * of the mailbox is claimed or delivered, or the exchange carries the
 * reply of the intake, which is written after the delivery settled. A
 * plan whose handover is not settled is work that may not start, so the
 * item of the list waits for it.
 *
 * A state that cannot be read holds the work back: a handover that is
 * unknown is not a handover that happened.
 */
function planIntakeGateOf(handoffId: string): PlanIntakeGate | null {
	const message = planIntakeRegistry.get(handoffId);
	if (!message) return null;
	const correlationId =
		typeof message.correlationId === "string" ? message.correlationId : "";
	try {
		const replies = correlationId ? planHandoffReplies().read(correlationId) : [];
		// The acknowledgement of the delivery has exactly one meaning, so
		// the gate of the assignment follows that meaning and nothing else.
		const meaning = acknowledgementOf(replies);
		if (meaning === "accepted") return null;
		if (meaning === "queued") {
			// The plan waits in this session, and the exchange names what
			// waits it.
			const blocker = blockerOfReplies(replies);
			return {
				reason: blocker ?? "the handover of the plan is not settled yet",
				whoCanClear: "the session that delivers the plan",
				nextAction: "wait until the plan is claimed and delivered",
			};
		}
		if (meaning === "refused" || meaning === "failed") {
			const blocker = blockerOfReplies(replies);
			return {
				reason: blocker ?? "the handover of the plan did not happen",
				whoCanClear: "the sender of the plan",
				nextAction: "decide whether the plan is handed over again",
			};
		}
		// No acknowledgement yet: the entry of the mailbox decides.
		const agentId = planHandoffAgent?.registration.agentId;
		if (!agentId) return planIntakeGateOfState("unknown");
		const entries = planHandoffMailbox(agentId).entries();
		const entry = entries.find((row) => row.message?.id === handoffId);
		if (!entry) return planIntakeGateOfState("unknown");
		if (entry.state === "delivered") return null;
		if (entry.state === "refused") return planIntakeGateOfState("blocked");
		if (entry.state === "cancelled") return planIntakeGateOfState("cancelled");
		// A claimed plan is on its way, but the work did not start yet.
		return planIntakeGateOfState("pending");
	} catch {
		return {
			reason: "the state of the handover could not be read",
			whoCanClear: "the session that holds the handover",
			nextAction: "read the state of the handover again",
		};
	}
}

/**
 * The root of the state of the harness.
 *
 * Every part of the harness that keeps a durable state keeps it here:
 * the leases of the handoffs, the records of the handoffs, the logs.
 * The root is named once, so two parts of the harness cannot write to
 * two different places.
 */
const HARNESS_ROOT_DIR = join(homedir(), ".pi-harness-runtime");

/**
 * The durable lease of the handoffs.
 *
 * The lease is taken before a handoff is delivered and it is held while
 * the work runs. The live path of the plan handoff and the path of the
 * issue tracker lease the same handoff, so the two paths cannot execute
 * one handoff at once.
 */
const handoffLeaseStore = new HandoffLeaseStore(HARNESS_ROOT_DIR);

/**
 * The leases that this session holds.
 *
 * Every name is kept with the owner that took it, and the owner is part
 * of the key: the two paths of a session have an owner each, and the
 * release of one path must not give back the lease of the other path.
 * A lease that is given back by the wrong owner is a lease that the
 * other path believes it holds, and the work of the handoff runs twice.
 */
const heldHandoffLeases = new Map<string, string>();

/**
 * The owners of the leases of the live path, by the id of the plan.
 *
 * The owner is resolved once per claim: the release of the lease gives
 * it back under the owner that took it, even when the session of the
 * plan changed in the meantime.
 *
 * The names that the claim created are kept with it: a name that the
 * owner held already belongs to a work that runs already, and giving it
 * back would let the other path run the same handoff at the same time.
 */
const planLeaseClaims = new Map<string, { owner: string; created: string[] }>();

/**
 * The key of a held lease.
 *
 * The owner is part of the key: the two paths of a session have an owner
 * each, and the release of one path must not give back the lease of the
 * other path.
 */
function leaseMapKey(owner: string, key: string): string {
	return `${owner}\u0000${key}`;
}

/**
 * The owner of the leases of this session.
 *
 * The owner is resolved once per claim and it is the owner that gives
 * the lease back: the session id may change while a delivery is in
 * flight, and a lease that is given back under a new owner is a lease
 * that nobody gives back.
 */
function leaseOwnerOf(path: "store" | "plan"): string {
	return handoffLeaseOwner(activeSessionId, path);
}

/**
 * Take the lease of the handoffs of a delivery.
 *
 * The lease is taken before the delivery: the work of a handoff runs
 * once, whichever path delivers it. Every name of the handoff is leased,
 * so the two paths meet on the same lease.
 */
function claimHandoffLease(handoffs: readonly BdHandoffIssue[]): {
	ok: boolean;
	reason?: string;
	keys: string[];
	/**
	 * The names that this claim created.
	 *
	 * A name that the owner held already belongs to a work that runs
	 * already: it is not given back when a delivery fails, because the
	 * other path would be free to run the same handoff while the first
	 * work is still running.
	 */
	created: string[];
	owner: string;
} {
	const keys = [
		...new Set(
			handoffs.flatMap((handoff) =>
				handoffLeaseKeys({
					handoffId: handoff.envelope.handoffId,
					correlationId: handoff.envelope.correlationId,
					// The name of the message is the name of the live
					// message of the work. The envelope names it as the live
					// job of the handoff, and the live path knows the same
					// message under its own id: the two paths meet on this
					// name when the producer wrote the id of that message
					// into the envelope. An envelope that names no live job
					// falls back to the id of the handoff, so the two paths
					// meet when the producer gave both the same id.
					messageId: handoff.envelope.liveJobId ?? handoff.envelope.handoffId,
				}),
			),
		),
	];
	const owner = leaseOwnerOf("store");
	if (keys.length === 0) return { ok: true, keys, created: [], owner };
	const claim = handoffLeaseStore.claim({
		keys,
		owner,
	});
	if (claim.ok === false) {
		return {
			ok: false,
			reason: `the handoff is leased by ${claim.holder || "another session"}`,
			keys,
			created: [],
			owner,
		};
	}
	for (const key of keys) heldHandoffLeases.set(leaseMapKey(owner, key), key);
	return { ok: true, keys, created: claim.created, owner };
}

/**
 * Take the lease of the handoff of a plan of the live path.
 *
 * The live path and the path of the store lease the same handoff: they
 * meet on the correlation of the request. A plan whose handoff runs in
 * the other path waits in the mailbox.
 */
function claimPlanHandoffLease(message: {
	id: string;
	correlationId: string;
}): string | null {
	const keys = handoffLeaseKeys({
		correlationId: message.correlationId,
		// The name of the message is the id of the live message itself:
		// the path of the tracker knows the same message as the live job
		// of the envelope of the handoff.
		messageId: message.id,
	});
	const owner = leaseOwnerOf("plan");
	if (keys.length === 0) return owner;
	const claim = handoffLeaseStore.claim({ keys, owner });
	if (claim.ok === false) {
		logToFile(
			"[plan-handoff]",
			`the handoff of the plan ${message.id} is leased by ${
				claim.holder || "another session"
			}, so the plan waits.`,
		);
		return null;
	}
	for (const key of keys) heldHandoffLeases.set(leaseMapKey(owner, key), key);
	// The owner of the lease is kept with the message: the release gives
	// the lease back under the owner that took it, even when the session
	// of the plan changed in the meantime. The names that the claim
	// created are kept with it: a name that the owner held already
	// belongs to a work that runs already.
	planLeaseClaims.set(message.id, { owner, created: claim.created });
	return owner;
}

/**
 * Give the lease of the handoff of a plan back.
 *
 * The lease is given back when the plan was not handed over: nobody runs
 * the work, so the other path may run it.
 *
 * Only the names that the claim created are given back: a name that the
 * owner held already belongs to a work that runs already, and giving it
 * back would let the other path run the same handoff at the same time.
 */
function releasePlanHandoffLease(message: {
	id: string;
	correlationId: string;
}): void {
	const claim = planLeaseClaims.get(message.id);
	if (claim === undefined) return;
	planLeaseClaims.delete(message.id);
	releaseHandoffLease(claim.created, claim.owner);
}

/**
 * Does the text of a request name the issue of a handoff?
 *
 * The name of the issue is looked for in the text of the request. A
 * request that names no issue is a request that is not about a handoff.
 */
/**
 * The handoffs whose work the running request has still to record.
 *
 * The selection is the one of the whole session: the intake, the
 * reminder and the checkpoint ask the same question, and they get the
 * same answer. A request that names the plain tool while the advisory of
 * the same request names the tool of the handoff would leave the choice
 * to the agent, and the todo of the work of the handoff would be written
 * without its link.
 *
 * A handoff whose todo is in the list is work that the list holds: it
 * needs no instruction any more.
 */
function openHandoffsOfRunningRequest(
	context: BdHandoffContext,
	text: string,
): BdHandoffIdentity[] {
	return openHandoffsOfRequest(
		context,
		text,
		handoffGenerationOfRunningRequest(),
	);
}

/**
 * The generation of the request that the work of a handoff runs in.
 *
 * The selection of the handoff of a request asks the question the
 * delivery asked: the work of a handoff that arrives after the agent
 * answered runs in the request that follows. A selection that asked the
 * generation of the answered request would not see that handoff, and the
 * intake would name the plain tool while the advisory of the same turn
 * names the tool of the handoff.
 */
function handoffGenerationOfRunningRequest(): number {
	return handoffWorkGeneration({
		generation: requestScopeTracker.generation,
		requestBegan: humanRequestBegan,
		requestAnswered: humanRequestAnswered,
	});
}

/**
 * The instruction that tells the agent how to record the work of a
 * handoff.
 *
 * The agent names the issue of the handoff and the harness writes the
 * link into the todo, so the todo of the work names the issue it belongs
 * to.
 */
function handoffTodoInstruction(links: readonly BdHandoffIdentity[]): string {
	if (links.length === 0) return "";
	const ids = links
		.map((link) => link.bdIssueId)
		.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
		.join(", ");
	if (ids.length === 0) return "";
	return `Record the work of a handoff in the task list with the tool ${BD_HANDOFF_TODO_TOOL}, and give it the exact issue id of the handoff (${ids}). The tool adds the identifiers of the handoff to the todo, so the todo stays linked to the issue.`;
}

/**
 * Give a lease of a handoff back.
 *
 * The lease is given back by the owner that took it: a name that another
 * path holds is not this path's to give back. The owner is named by the
 * caller, because the owner is resolved once per claim and the session
 * may have changed since then.
 */
function releaseHandoffLease(
	keys: readonly string[],
	owner: string,
): void {
	if (keys.length === 0) return;
	for (const key of keys) {
		const held = heldHandoffLeases.get(leaseMapKey(owner, key));
		if (held === undefined) continue;
		handoffLeaseStore.release({ keys: [key], owner });
		heldHandoffLeases.delete(leaseMapKey(owner, key));
	}
}

/**
 * Give every lease of this session back.
 *
 * The session ends: the work that held the lease is over, and nobody
 * may wait for it any more. The lease of a handoff is not given back at
 * the boundary of a request: a handoff arrives between two requests, and
 * the work of it runs in the request that follows.
 */
function releaseHandoffLeases(): void {
	const owners = new Set<string>();
	for (const [held, key] of heldHandoffLeases.entries()) {
		const owner = held.slice(0, held.indexOf("\u0000"));
		owners.add(owner);
		handoffLeaseStore.release({ keys: [key], owner });
	}
	heldHandoffLeases.clear();
	planLeaseClaims.clear();
	// The memory of the session is not the truth: the store is. A lease
	// that this session took before a restart of the extension is not in
	// the map any more, and it would hold its handoff until it runs out.
	// Every lease of the owners of this session is given back.
	for (const path of ["store", "plan"] as const) {
		owners.add(leaseOwnerOf(path));
	}
	for (const owner of owners) {
		for (const lease of handoffLeaseStore.leasesOf(owner)) {
			handoffLeaseStore.release({ keys: [lease.key], owner });
		}
	}
}

/**
 * Extend the leases of this session.
 *
 * The work of a handoff can run longer than the bound of a lease. The
 * lease is extended while the session works on the handoff, so the other
 * path cannot start the same work while this one is running it.
 *
 * The leases are extended by their owner: a lease of another owner is
 * never touched, and a lease that ran out is not extended. It is free
 * again, and the owner has to take it again.
 */
function renewHandoffLeases(): void {
	if (heldHandoffLeases.size === 0) return;
	const byOwner = new Map<string, string[]>();
	for (const [held, key] of heldHandoffLeases.entries()) {
		const owner = held.slice(0, held.indexOf("\u0000"));
		const keys = byOwner.get(owner);
		if (keys) keys.push(key);
		else byOwner.set(owner, [key]);
	}
	for (const [owner, keys] of byOwner.entries()) {
		handoffLeaseStore.renew({
			keys,
			owner,
			leaseMs: HANDOFF_LEASE_RENEW_MS,
		});
	}
}

/**
 * The links of the todos of the running request.
 *
 * The todos of the running request are the evidence of its work: a todo
 * that names a handoff says which handoff the request works on, even
 * when the todo was linked in an earlier request.
 */
async function linksOfRunningRequest(): Promise<BdTodoLink[]> {
	const read = await requestScopeTracker.read();
	const items = read.items ? itemsOfRequest(read.items, read.scope) : [];
	return linksOfTodos(
		items
			.filter(
				(item): item is RequestTodoLike & { id: number } =>
					typeof item.id === "number",
			)
			.map((item) => ({
				id: item.id,
				status: item.status,
				metadata: item.metadata,
			})),
	);
}

/**
 * The closure of the work that the running request points at.
 *
 * A handoff whose issue was closed by somebody else is finished: a
 * pending resume of that work must not start it again. An issue that
 * could not be read is unknown and not closed, so the work waits for a
 * read that works. A request that points at no issue of the store is not
 * a request of a handoff, and its work goes on.
 */
async function currentHandoffClosure(): Promise<BdClosureDecision> {
	const runtime = bdHandoffSession?.runtime;
	if (!runtime) {
		return {
			action: "continue",
			reason: "the watcher of the handoffs is not running",
		};
	}
	const links = await linksOfRunningRequest();
	// A todo that was linked to a handoff during the running request is
	// work of that request, even when the link was the only thing that
	// changed about it: the scope of a request is decided by the status
	// and the subject of its todos, and the link is the evidence that the
	// todo belongs to a handoff.
	const generation = requestScopeTracker.generation;
	links.push(...bdHandoffContext.linksOfGeneration(generation));
	if (links.length === 0) {
		return {
			action: "continue",
			reason: "the request points at no issue of the store",
		};
	}
	return runtime.closureOf(links);
}

/**
 * The phase of the request that is running, as the guard names it.
 *
 * The phase is the phase of the three-phase workflow when it is known, and
 * "other" when it is not: an unknown phase is never guessed.
 */
function explorationPhase(): "implementation" | "review" | "review_fixes" | "test" | "other" {
	try {
		const runtime = sharedState.twoPhaseRuntime as
			| { getPhase?: () => string }
			| null
			| undefined;
		const phase = runtime?.getPhase?.();
		if (phase === "review" || phase === "review_fixes") return phase;
		if (phase === "implementation") return "implementation";
		if (phase === "test_pending" || phase === "test") return "test";
	} catch {
		// The phase is not known: the guard falls back to "other".
	}
	return "other";
}

/**
 * The guard of the exploration, created when the session begins.
 */
function startExplorationGuard(sessionId: string): void {
	try {
		explorationGuard = new ExplorationGuardRuntime({
			identity: {
				workspace: () => _piSessionCwd || process.cwd(),
				sessionId: () => sessionId,
				generation: () => String(requestScopeTracker.generation),
				phase: () => explorationPhase(),
			},
		});
	} catch (error) {
		explorationGuard = null;
		logToFile(
			"[exploration-guard]",
			"the guard could not be started:",
			oneLineError(error),
		);
	}
}

/**
 * Offer the user the choice of the recipient of a plan.
 *
 * Several Pi instances can run in the workspace of a plan. The plan is not
 * broadcast: the user chooses the instance that receives it. The offer names
 * the identity of every candidate, because the model label is not an
 * identity.
 */
async function offerPlanRecipient(options: {
	workspace: string;
	candidates: AgentRegistration[];
	planPath?: string;
	summary?: string;
	senderSessionId?: string;
}): Promise<void> {
	const selection = offerRecipientSelection({
		workspace: options.workspace,
		candidates: options.candidates,
		...(options.planPath ? { planPath: options.planPath } : {}),
		...(options.summary ? { summary: options.summary } : {}),
		...(options.senderSessionId
			? { senderSessionId: options.senderSessionId }
			: {}),
	});

	const candidates = describeCandidates(options.candidates);
	const lines = candidates.map(
		(candidate, index) => `${index + 1}. ${candidate}`,
	);
	const message = [
		`Several Pi instances run in ${options.workspace}.`,
		"The plan is not broadcast: choose the instance that receives it.",
		"",
		...lines,
	].join("\n");

	const buttons = selection.offers.map((offer, index) => ({
		text: `${index + 1}. ${offer.agentId.slice(0, 8)}`,
		action: "planpick",
		targetId: offer.token,
	}));

	logToFile(
		"[plan-handoff]",
		`Offering ${options.candidates.length} recipients for the workspace of the plan`,
	);

	try {
		await _nc?.notifyWithButtons?.(
			"PlanRecipientSelection",
			{ requirement: message, jobId: "plan-handoff" },
			buttons,
		);
	} catch (error) {
		logToFile("[plan-handoff]", "The offer of the recipients failed:", String(error));
	}
}

/**
 * Apply the choice of the user about the recipient of a plan.
 *
 * The choice names one candidate of an offer. The first answer wins, and the
 * choice becomes the pairing of the workspace, so the next plan of the same
 * workspace goes to the same instance without asking again.
 */
async function resolvePlanRecipient(
	offerToken: string,
	channel: "telegram" | "line",
): Promise<{ ok: boolean; message: string }> {
	const result = resolveRecipientSelection(offerToken, Date.now());
	if (!result.ok || !result.selection || !result.recipient) {
		logToFile(
			"[plan-handoff]",
			`The choice of the recipient (${channel}) was refused: ${result.reason}`,
		);
		return { ok: false, message: `Stale button - ${result.reason}` };
	}

	const selection = result.selection;
	const recipient = result.recipient;

	// The plan goes to the instance the user chose. The routing runs again
	// with the pairing that the choice has just written, so the plan is
	// delivered to the chosen instance and to no other.
	const delivery = deliverPlanToWorkspace({
		workspace: selection.workspace,
		sender: {
			agentId: "codex",
			sessionId: selection.senderSessionId ?? "unknown",
		},
		summary: selection.summary ?? `Codex finished a plan: ${selection.planPath ?? ""}`,
		...(selection.planPath ? { reference: selection.planPath } : {}),
	});

	if (delivery.decision !== "queued") {
		logToFile(
			"[plan-handoff]",
			`The chosen recipient could not be reached: ${delivery.reason}`,
		);
		return {
			ok: false,
			message: "The chosen instance cannot be reached right now.",
		};
	}

	logToFile(
		"[plan-handoff]",
		`The plan goes to the chosen instance: ${recipient.agentId}`,
	);
	return {
		ok: true,
		message: `The plan goes to the chosen instance (${recipient.agentId.slice(0, 8)}).`,
	};
}

/**
 * The controller of the bounded recovery cycles.
 *
 * The controller decides the deadlines of the attempts; the executor that
 * owns the resume stays the only owner of the execution.
 */
const providerRecovery = createProviderRecoveryController();

/**
 * The counter of the failures that carry no identity.
 *
 * A failure without a response id still needs its own identity, so a copy
 * of it cannot be mistaken for a later attempt.
 */
let providerFailureCounter = 0;

/**
 * The counter of the compactions of the run.
 *
 * The failure of a compaction needs an identity of its own: two
 * compactions of one session can fail with the same exhaustion of the
 * plan, and only the number tells the harness that the second one is
 * a later failure and not a copy of the first one. The count grows
 * when a compaction starts, so a copy of one failure keeps its number.
 */
let compactionOccurrence = 0;

/**
 * The number of provider failures of the current run.
 *
 * Pi retries a failed turn internally. Every attempt of that retry
 * produces another failed message, so the counter tells the harness
 * whether Pi made a retry attempt after the failure that it holds.
 */
let providerFailureAttemptsInRun = 0;

/**
 * The abort signal of the run that is going.
 *
 * The signal of the context is the signal of the active run. The user
 * aborts a run with Escape, and the aborted signal is the way the harness
 * learns about it: the installed core does not carry an abort flag on the
 * settled event.
 */
let activeRunAbortSignal: AbortSignal | undefined;

/**
 * The identity of the pending action of the decision of the judge.
 *
 * The request is part of the identity: a question that replaces another one
 * has its own row, and the row of the replaced question is not cleared by
 * the stop of the new countdown.
 */
function jevDecisionActionId(requestId: string): string {
	return `jev-decision:${requestId}`;
}

/**
 * The identity of the pending action of a refused action.
 *
 * The row of a refusal that nobody received is the local sign that the
 * work is blocked: it names the request, so a second refusal of another
 * request has its own row.
 */
function jevEscalationActionId(originalRequestId: string): string {
	return `jev-escalation:${originalRequestId}`;
}

/**
 * The row of a refusal that nobody received.
 *
 * The work of a refused action that no human knows about stays visibly
 * blocked: the row names the channels that refused the message, so the
 * human sees that the question is waiting for an answer in the session.
 * The row has one id per request, so a second refusal of another request
 * has its own row.
 */
function registerBlockedEscalation(
	originalRequestId: string,
	channels: string[],
): void {
	pendingActions.register({
		id: jevEscalationActionId(originalRequestId),
		sessionId: activeSessionId,
		owner: "jev",
		kind: "jev-decision",
		state: "blocked",
		reason: `the refusal of the judge could not be delivered (${channels.join(", ")}) - the action stays blocked until you answer in the session`,
	});
}

/**
 * The identity of the pending action of the resume of a job.
 *
 * The job is part of the identity: two jobs have two resumes.
 */
function jobQuotaResumeActionId(jobId: string): string {
	return `job-quota-resume:${jobId}`;
}

/**
 * The identity of the pending action of the countdown of the GLM quota.
 */
function glmQuotaActionId(jobId: string): string {
	return `glm-quota:${jobId}`;
}

/**
 * The identity of the row of a consultation.
 *
 * The row belongs to the job: it is there while the worker answers and it
 * is gone when the job is over.
 */
function agentConsultActionId(jobId: string): string {
	return `agent-consult:${jobId}`;
}

/**
 * The identities of the continuations that have no scheduled deadline.
 *
 * The output limit and the compaction continue the work right away, so
 * there is no countdown to show for them.
 */
const OUTPUT_LIMIT_CONTINUATION_ID = "continuation:output-limit";
const POST_COMPACTION_CONTINUATION_ID = "continuation:post-compaction";

/**
 * How often the approval of the human is tried again when the guards of
 * the dispatch refused it.
 *
 * A dispatch that is on the wire blocks the next one. The approval must
 * reach the agent: a refusal of the guard because of a running dispatch
 * is a moment, not a decision. A pause of the user is not a moment: it
 * does not pass on its own, and the attempt is not repeated.
 */
const APPROVAL_DELIVERY_ATTEMPTS = 5;
const APPROVAL_DELIVERY_DELAY_MS = 1_500;

/**
 * Register a continuation that runs right away.
 *
 * The row says that the continuation is queued. It never shows a
 * countdown, because there is no deadline: a continuation that runs
 * immediately has no deadline to wait for.
 */
function registerQueuedContinuation(id: string, reason: string): void {
	pendingActions.register({
		id,
		sessionId: activeSessionId,
		owner: "continuation",
		kind: "resume",
		state: "queued",
		reason,
	});
}

// The countdown of the GLM quota owns the deadline of the reset, so the
// row shows the reset it really waits for. The row leaves when the
// countdown ends, so it never stays at 00:00.
getGLMQuotaCountdown().onTick((event) => {
	const countdown = getGLMQuotaCountdown().getCountdown(event.jobId);
	const resetAtEpoch =
		countdown?.resetAtEpoch ?? Date.now() + event.remainingSeconds * 1000;
	pendingActions.register({
		id: glmQuotaActionId(event.jobId),
		sessionId: activeSessionId,
		owner: "glm-quota",
		kind: "quota-check",
		state: "scheduled",
		dueAt: resetAtEpoch,
		provider: "GLM",
		reason: "the quota of GLM is exhausted",
	});
});
getGLMQuotaCountdown().onEnd((jobId) => {
	pendingActions.remove(glmQuotaActionId(jobId));
});

/**
 * The observer of the scheduled job resumes.
 *
 * The job resume registers the deadline it really schedules, so the row
 * shows the moment the resume runs and not the reset of the quota.
 */
const quotaResumeObserver = {
	scheduled(jobId: string, provider: string, resumeAt: number): void {
		pendingActions.register({
			id: jobQuotaResumeActionId(jobId),
			sessionId: activeSessionId,
			owner: "job-quota",
			kind: "resume",
			state: "scheduled",
			dueAt: resumeAt,
			provider,
			reason: "the quota of the job is exhausted",
		});
	},
	ended(jobId: string, _provider: string): void {
		pendingActions.remove(jobQuotaResumeActionId(jobId));
	},
};

// Shared state for callback handlers (accessible across init functions)
const sharedState = {
	/**
	 * Release the wait of the lifecycle controller.
	 *
	 * The controller owns the wait: a question that was answered must
	 * release it, so a late evaluation of that question cannot change
	 * anything.
	 */
	cancelWait: null as null | (() => void),
	todoContinuationController: null as unknown,
	// The ledger of the validation runs. The three-phase workflow reads it to
	// know whether the final tier of a test item passed.
	validationLedger: null as unknown,
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	updateAutoContinueStatus: null as any,
	// The live countdown of the pending question. The channels stop it when
	// a human answer arrives.
	pendingCountdown: null as PendingQuestionCountdown | null,
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	pqController: null as any,
	/**
	 * The runtime of the decisions of the session.
	 *
	 * A message that mixes work and decisions carries more than one
	 * decision, and every one of them is authorized on its own. The runtime
	 * holds the plan of the decisions, so that the countdown, the dispatch
	 * and the status read the same state.
	 */
	decisionRuntime: null as DecisionRuntime | null,
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	delegationHarness: null as any,
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	workspaceEnvMessage: null as string | null,
	// The runtime of the three-phase workflow. The guard of the exploration
	// reads its phase, so the exploration budget follows the phase of the
	// work: a review reads differently than an implementation.
	twoPhaseRuntime: null as unknown,
	/**
	 * Reads the task list of the session.
	 *
	 * The reminder that asks the agent to record its work reads the same
	 * list that the phase of the work reads.
	 */
	todoReader: null as null | ((ctx: unknown) => Promise<TwoPhaseTodoLike[] | undefined>),
	/**
	 * Reads the task list of the request that is running.
	 *
	 * The list is filtered through the scope of the request, so an item
	 * of an earlier request is not the work of this one. A request that
	 * has no scope has no work of its own: the reader reads nothing then,
	 * and the reminder stays away instead of blaming the request for the
	 * work of an earlier one.
	 */
	todoScopeReader: null as null | ((ctx: unknown) => Promise<TwoPhaseTodoLike[] | undefined>),
	/**
	 * Reads the state of the required validations of the work.
	 *
	 * The ledger is the source; the row of the footer only names what it
	 * observed.
	 */
	validationReader: null as null | ((todos: TwoPhaseTodoLike[]) => Promise<{ pending: boolean; failed: boolean }>),
	// The state of the work of the request that is running. The automatic
	// resume reads it to know whether the work of the request remains.
	workContext: null as unknown,
	// The runtime of the scope expansion: the backlog that could follow a
	// finished request is proposed, and only the approved issues start.
	scopeRuntime: null as ScopeExpansionRuntime | null,
	/**
	 * The request the backlog was proposed for.
	 *
	 * The proposal of a request happens once: the generation of the request
	 * is its identity, and a second proposal of the same request would ask
	 * the human twice about the same backlog.
	 */
	scopeProposedFor: null as number | null,
	/**
	 * The runtime of the escalation of a refusal of the judge.
	 *
	 * A refusal of the judge is asked of the human with working buttons,
	 * so the work stays blocked until the human answers.
	 */
	jevRejectionEscalation: null as JevRejectionEscalationRuntime | null,
	/**
	 * The runtime of the delegated timeout.
	 *
	 * The deadline of a question is not an answer: the work continues only
	 * when the user delegated that outcome in advance.
	 */
	delegatedApproval: null as DelegatedApprovalRuntime | null,
	/**
	 * The resume of the delegated timeout.
	 *
	 * It is set where the executor of the automatic resumes lives, so the
	 * runtime does not depend on the order of the setup.
	 */
	delegatedResume: null as null | (() => void),
};

/**
 * Was the suppressed resume of this request already reported?
 *
 * The report happens once per request: a suppressed resume is not an event
 * the user has to read again and again.
 */
let suppressedResumeReported = false;

/**
 * The origin of the messages that reach Pi.
 *
 * A message of the harness reaches the handler of the user messages like
 * a request of the human would. The work of a request is read from its
 * text, so the text of a message of the harness must not be read as the
 * work of a request.
 *
 * The origin of a message is decided where the message is sent: the
 * message that Pi delivers carries no marker of its own, and the input
 * event of Pi cannot tell a message of the harness from a message that a
 * channel relayed. The two seams below are the places where the origin
 * is known.
 */
const messageProvenance = createMessageProvenance();

/**
 * The host that sends the messages of the session.
 *
 * The seams only need the method that sends a message, so the type of
 * the host is small and a seam works with any host of Pi.
 */
interface MessageHost {
	sendUserMessage(
		content: unknown,
		options?: { deliverAs?: "steer" | "followUp" },
	): void | Promise<void>;
	/**
	 * Send a custom message to the session.
	 *
	 * Pi offers the path for the messages of an extension that are not a
	 * request of the human: a custom message of the session.
	 */
	sendMessage(
		message: {
			customType: string;
			content: string;
			display: boolean;
			details?: unknown;
		},
		options?: {
			triggerTurn?: boolean;
			deliverAs?: "steer" | "followUp" | "nextTurn";
		},
	): void | Promise<void>;
}

/**
 * Send a message of the harness and remember that it is one.
 *
 * The message of the harness is not an answer of the human: it must not
 * close a pending question, it must not end a wait and it must not count
 * as the activity of the human.
 */
function sendHarnessMessage(
	pi: MessageHost,
	content: unknown,
	options?: { deliverAs?: "steer" | "followUp" },
): void | Promise<void> {
	messageProvenance.noteHarness(harnessMessageText(content));
	noteQueuedMessage(content, options?.deliverAs);
	return pi.sendUserMessage(content, options);
}

/**
 * Remember the message that the harness queues.
 *
 * The harness knows the words of the message before it queues it, so the
 * request that waits for its message takes them here: the message of a
 * request that the harness starts is written after the request began, and
 * this is the place where those words arrive.
 *
 * A message that no request waits for carries no request: it is recorded
 * as it is, so that its delivery names no request and does not take the
 * message of another request.
 */
function noteQueuedMessage(
	content: unknown,
	deliverAs?: "steer" | "followUp",
): void {
	deliveredRequestTracker.noteQueuedMessage(
		harnessMessageText(content),
		deliverAs === "followUp" ? "followUp" : "steer",
		requestScopeTracker.generation,
	);
}

/**
 * Send the words of the human that a channel relays.
 *
 * A message of Telegram, of LINE or the answer of a button of a question
 * reaches Pi through the harness, but it is the word of the human: it
 * closes the question of the agent and it ends the wait. The seam
 * remembers such a message as a message of the human, so the words of
 * the human keep their precedence.
 */
function sendHumanMessage(
	pi: MessageHost,
	content: unknown,
	options?: { deliverAs?: "steer" | "followUp" },
): void | Promise<void> {
	messageProvenance.noteHuman(harnessMessageText(content));
	noteQueuedMessage(content, options?.deliverAs);
	return pi.sendUserMessage(content, options);
}

/**
 * The text of the request that is running.
 *
 * The text is what the reminder of the task list names, and the steps of
 * the request are read from it. A request that has no text yet has no
 * known steps, and the list alone decides then.
 */
let currentRequestText = "";

/**
 * Did a request of the human begin in this session?
 *
 * The state decides where the work of a handoff runs: the advisory of a
 * handoff continues the request that is running, and a handoff that
 * arrives after the agent answered belongs to the request that follows.
 */
let humanRequestBegan = false;

/**
 * Did the agent answer the request that is running?
 *
 * The run of the agent settles when the work of the request is over: no
 * retry, no compaction and no queued continuation will follow. The
 * advisory of a handoff that arrives after that point starts a turn of
 * its own, and the work of that handoff runs in the request that follows.
 */
let humanRequestAnswered = false;

/** The number of the resumes that the harness queued in this session. */
let resumeNonceCounter = 0;

/**
 * A nonce that tells one resume from another.
 *
 * The nonce is part of the marker of the resume, so a log line names the
 * exact resume that was queued.
 */
function nextResumeNonce(): string {
	resumeNonceCounter += 1;
	return `${Date.now().toString(36)}-${resumeNonceCounter}`;
}

/**
 * Report that an automatic resume was suppressed.
 *
 * The work of the request is complete, so the resume is not sent and the
 * agent is not told to look for other work. The user learns about it once.
 */
function reportSuppressedResume(report: string | undefined): void {
	if (!report || suppressedResumeReported) return;
	suppressedResumeReported = true;
	logToFile("[resume-scope]", report);
	void nc("Info", {
		jobId: "resume-scope-complete",
		requirement: report,
	});
}

/**
 * The state of the work of the request that is running.
 *
 * An automatic resume continues the request that is running, so it has to
 * know whether that request still has work. An unknown state is not a
 * completion: the uncertainty is preserved and the resume goes on.
 */
async function currentRequestWorkState(): Promise<ResumeWorkState> {
	const accessor = sharedState.workContext as
		| null
		| (() => Promise<{ work: ResumeWorkState; scope: string[] }>);
	if (typeof accessor !== "function") return "unknown";
	try {
		const context = await accessor();
		return context.work;
	} catch {
		return "unknown";
	}
}

/**
 * The work of the request that is running, read from the task list.
 *
 * The list is the only source. A list that could not be read says
 * nothing: an unreadable list is not an empty list, and an empty list is
 * not a finished request.
 *
 * The list is filtered through the scope of the request, so a todo of an
 * earlier request does not keep the request of the human awake. The open
 * todos of the other requests are reported as deferred work: they are
 * candidates, not work of this request.
 */
async function readRequestWorkSnapshot(): Promise<RequestWorkSnapshot> {
	try {
		const read = await requestScopeTracker.read();
		if (read.items === null) {
			return {
				available: false,
				items: null,
				reason: "the task list of the session could not be read",
			};
		}
		// SAFETY: the items of the request carry the fields of a todo (the id, the subject and the status) that the lifecycle of the session reads.
		const items = read.items as unknown as LifecycleTodo[];
		// SAFETY: the filter of the request returns the items of the request, and those items are the todos of the lifecycle.
		const own = itemsOfRequest(
			// SAFETY: the items of the request carry the fields of a request todo that the filter of the request reads.
			read.items as unknown as RequestTodoLike[],
			read.scope,
		) as unknown as LifecycleTodo[];
		const ledger = sharedState.validationLedger as
			| {
					isFinalTierPending?: (item: unknown) => boolean;
					stateFor?: (
						item: unknown,
					) => import("./packages/jev-judge/dist/validation-plan.js").ValidationState;
			  }
			| null
			| undefined;
		// The ledger is the source of the truth about the final tier. A
		// ledger that is absent is an unknown state, and an unknown state
		// is never a passed validation.
		const validationAvailability: "available" | "unknown" =
			typeof ledger?.isFinalTierPending === "function" ? "available" : "unknown";
		// The state of the validation of every item of the list. The
		// classifier reads it to tell a proven item from an item whose
		// check never ran: a ledger that throws is a ledger that cannot be
		// read, and the state of that item stays unknown.
		const validationState = (
			item: LifecycleTodo,
		): ReconciliationValidation | undefined => {
			if (typeof ledger?.stateFor !== "function") return undefined;
			try {
				return validationStateOfTodo(
					ledger.stateFor(
						// SAFETY: the item of the request is a todo of the provider (its id and the scope of its request).
						item as unknown as import("./packages/jev-judge/dist/todo-provider.js").TodoItem,
					),
				);
			} catch {
				return undefined;
			}
		};
		// The issues of the backlog that the request authorizes are work of
		// the request: an authorized issue that no todo carries is still
		// outstanding work.
		const generation = requestScopeTracker.generation;
		const authorized = requestIssues.authorizedFor(generation);
		// The backlog is read through the bounded discovery: the read of a
		// request is reused inside the cooldown and one read is in flight.
		const scan = await bdDiscovery.scan();
		const reconciliation = reconcileRequestIssues({
			authorizedIds: authorized,
			// SAFETY: the items of the request carry the fields of an issue that the reconciliation of the request reads.
			items: own as unknown as RequestIssueTodo[],
			scan,
		});
		return {
			available: true,
			items,
			ownItems: own,
			validationPending: (item) =>
				Boolean(ledger?.isFinalTierPending?.(item)),
			validationAvailability,
			validationState,
			reviewPending: reviewPendingOf(own),
			authorizedIssues: authorized,
			authorizedOutstanding: reconciliation.outstanding,
			authorizedAvailability: reconciliation.available
				? "available"
				: "unknown",
		};
	} catch (error) {
		return {
			available: false,
			items: null,
			reason: oneLineError(error),
		};
	}
}

/**
 * Is the review work of the request still to come?
 *
 * The phase of the workflow of the session decides it, and the task list
 * proves it: while the review todos of the request are not on the list,
 * the review work is still to come.
 */
function reviewPendingOf(items: readonly LifecycleTodo[]): boolean {
	try {
		const runtime = sharedState.twoPhaseRuntime as
			| { getPhase?: () => string }
			| null
			| undefined;
		if (!runtime?.getPhase) return false;
		return reviewPendingOfPhase(runtime.getPhase(), items);
	} catch {
		// The phase is not known: the request is not held back by a phase
		// that nobody can read.
		return false;
	}
}

/**
 * The source of the advisory that continues the work of the request.
 *
 * The advisory of the request is a hidden harness message: it continues the
 * request that is running and it is never a request of the human.
 */
const ADVISORY_SOURCE_REQUEST_WORK = "request-work";

/**
 * The continuation of the request was delivered.
 *
 * The run that carries the continuation of the request happened: the queue
 * entry of the continuation is consumed, and the work of the request may be
 * continued again. The generation of the message decides which request the
 * acknowledgement belongs to.
 */
function acknowledgeRequestContinuation(message: {
	details?: { requestGeneration?: unknown } | null;
}): void {
	const raw = message.details?.requestGeneration;
	const generation = typeof raw === "number" ? raw : Number(raw);
	if (!Number.isFinite(generation)) return;
	requestLifecycle?.acknowledgeDelivery(generation);
}

/**
 * The lifecycle of the request that is running.
 *
 * Every producer of a continuation asks this controller, so the request
 * ends once and it never spins. The controller is created when the
 * extension starts, because the dispatch of a continuation needs the
 * executor of the resume.
 */
let requestLifecycle: RequestLifecycleController | null = null;

/**
 * The observers of the state of the workspace.
 *
 * The observer keeps the manifest of the paths it has seen, so a call
 * reads the content of the files that changed and not the content of the
 * whole workspace. Every path of the workspace stays in the manifest, so
 * no file can become invisible by standing behind another one.
 *
 * The observer belongs to the root of the workspace: a session that works
 * in another root gets another observer.
 */
const workspaceObservers = new Map<string, WorkspaceObserver>();

/**
 * The observer of the state of the workspace of a root.
 */
function workspaceObserver(root: string): WorkspaceObserver {
	const known = workspaceObservers.get(root);
	if (known) return known;
	const observer = new WorkspaceObserver(root);
	workspaceObservers.set(root, observer);
	return observer;
}

/**
 * The progress of the request that is running.
 *
 * The counter counts the calls that changed a file. It is the bounded
 * evidence that a chunk which edits files is working, even when the todo
 * list of the request does not change.
 */
const requestProgress = new RequestProgress({
	// The observation of the state that a call may change. A call that names
	// its file is observed on that file alone, a shell call on the state of
	// the workspace. The observation says whether the state changed, never
	// what the state is, and it says how much of the workspace it covered.
	fingerprint: (toolName, input) => {
		const root = _piSessionCwd || process.cwd();
		const file = pathOfCall(toolName, input);
		if (file) return fileObservation(root, file);
		return workspaceObserver(root).observe();
	},
});

/**
 * The row of the footer that names the pause of the request.
 */
const REQUEST_STALL_STATUS_KEY = "harness-request-stall";

/**
 * The row of the footer that names the wait of a recovery that has no room.
 *
 * The row says why the recovery stopped, how much room is left and what the
 * work does now. The work of the request stays open: a recovery that waits
 * is not a failure of the request.
 */
const CONTEXT_WAIT_STATUS_KEY = "harness-context-wait";

/**
 * The scope of the servers of Pi.
 *
 * The scope belongs to Pi alone: REA stays out of Pi by default, while Codex
 * and Claude Code keep their own registration untouched. The opt-in is
 * deliberate: the environment variable PI_MCP_ALLOWED_SERVERS names the
 * servers that Pi may connect to in addition to the default set.
 */
const mcpScopePolicy: McpScopePolicy = resolveMcpScopePolicy(process.env);

/**
 * The setter of the row of the wait.
 *
 * The row belongs to the session, so it is bound when the session starts
 * and it is gone when the session ends.
 */
let setContextWaitStatus: ((text: string) => void) | null = null;

/**
 * The setter of the row of the pause.
 *
 * The row belongs to the session, so it is bound when the session starts
 * and it is gone when the session ends.
 */
let setRequestStallStatus: ((text: string) => void) | null = null;

/**
 * The notice of the pause of a request.
 *
 * The notice needs the interface of the session, which only exists while
 * the session runs.
 */
let notifyRequestStall: ((message: string, level: "info" | "warning" | "error") => void) | null =
	null;

/**
 * The host of the pause of a request.
 *
 * The host owns what the human sees: the reason in the row of the footer
 * and a notice once. The recovery lifts the pause of the request that is
 * running - it never resets it - and the continuation goes through the
 * guarded path of the todos, so the pause of the session, a question of
 * the human and an exhausted quota still stop it.
 */
const requestStallHost = new RequestStallHost({
	read: () => ({
		stalled: requestLifecycle?.stalled ?? false,
		reason: requestLifecycle?.stalledReason,
		terminal: requestLifecycle?.terminal ?? false,
	}),
	setStatus: (text) => {
		setRequestStallStatus?.(text);
	},
	notify: (message, level) => {
		notifyRequestStall?.(message, level);
	},
	resume: () => requestLifecycle?.resumeStalled() ?? false,
	continue: () => continueRequestWork(),
});

/**
 * The continuation of the work of the request.
 *
 * The decision is taken on the state of the work, never on the wording of
 * the assistant: the todo widget of the interface is not the text of the
 * answer, and a text that mentions no todo says nothing about the work
 * that is open.
 *
 * The continuation is a message of the harness. It carries the marker, so
 * the guard of a late resume recognizes it, and it names the request it
 * belongs to.
 *
 * The answer tells whether the request continued: the recovery of a paused
 * request has to know it, and the row of the footer has to show a pause
 * as soon as there is one.
 */
async function continueRequestWork(): Promise<boolean> {
	if (!requestLifecycle) return false;
	try {
		const decision = await requestLifecycle.settle();
		requestStallHost.sync();
		if (decision.action !== "continue") {
			logToFile(
				"[request-work]",
				`No continuation of the request: ${decision.reason}`,
			);
			return false;
		}
		logToFile("[request-work]", `The request continues: ${decision.reason}`);
		return true;
	} catch (error) {
		logToFile(
			"[request-work]",
			"the state of the work could not be read:",
			oneLineError(error),
		);
		return false;
	}
}

/**
 * The reminder of the reconciliation belongs to the request.
 *
 * The harness and the Jev package are one reminder system: they share
 * the classifier, the counts and the fingerprint of the state. When the
 * agent was already told about the state of the items of this request, the
 * checkpoint of the package stands down, and the agent is not told twice
 * about the same state.
 *
 * The fingerprint is the state: the wording of an item is not part of it,
 * and a blocker, a dependency, a status, a result of the validation or the
 * relevant metadata that moved is a new state.
 */
async function reconciliationReminderOwned(): Promise<boolean> {
	if (!requestLifecycle) return false;
	const told = requestLifecycle.reconciledFingerprint();
	if (!told) return false;
	const snapshot = await readRequestWorkSnapshot();
	if (!snapshot.available) return false;
	const current = readRequestWork(snapshot).reconciliation?.fingerprint ?? "";
	return current !== "" && current === told;
}

/**
 * The status of the task list of the session.
 *
 * The row names the work that is open and says that a completion is
 * unverified when nothing proves it. It never restarts the agent, never
 * creates a task and never announces a completion.
 */
const taskTracking = new TaskTrackingStatusController();

/**
 * Read the todos of the current request and keep them for the status.
 *
 * A list that cannot be read is not an empty list: the status says that
 * the todos are unavailable instead of pretending that there is no work.
 */
async function refreshTaskTracking(): Promise<void> {
	// The read happens inside the controller: a read that arrives after a
	// newer event is dropped, so a slow read of an old request cannot
	// replace the row of the current one.
	await taskTracking.refresh(async () => {
		try {
			const snapshot = await readRequestWorkSnapshot();
			if (!snapshot.available || snapshot.items === null) {
				return { todos: undefined };
			}
			const own = snapshot.ownItems ?? snapshot.items;
			const todos: TaskTrackingTodo[] = own.map((item) => ({
				subject: item.subject,
				status: item.status,
			}));
			// SAFETY: the items of the request carry the fields of a todo of the two phases that the validation of the task reads.
			const validation = await readTaskValidation(own as unknown as TwoPhaseTodoLike[]);
			// The reconciliation is the reason of a stop: the row names the
			// blocker that leads the open items and the counts beside it.
			// The text comes from the shared classifier, so the footer and
			// the reminder of the reconciliation say the same thing.
			const report = readRequestWork(snapshot).reconciliation;
			const reconciliation =
				report && report.blocked.length > 0
					? {
							text: reconciliationStatusText(report),
							blocked: report.blocked.length,
						}
					: undefined;
			return {
				todos,
				validationPending: validation.pending,
				validationFailed: validation.failed,
				reconciliation,
			};
		} catch (error) {
			logToFile(
				"[task-tracking]",
				"the task list could not be read:",
				oneLineError(error),
			);
			return { todos: undefined };
		}
	});
}

/**
 * Read the state of the required validations of the work.
 *
 * The ledger is the only mechanical source for "did the final tier
 * pass?". A test item whose validation has not passed yet is not a
 * finished item, and the row must say so.
 */
async function readTaskValidation(
	todos: TwoPhaseTodoLike[],
): Promise<{ pending: boolean; failed: boolean }> {
	const reader = sharedState.validationReader;
	if (!reader) return { pending: false, failed: false };
	try {
		return await reader(todos);
	} catch {
		// The state of the validation is unknown: the row says nothing
		// about it rather than guessing.
		return { pending: false, failed: false };
	}
}

/**
 * The checks that the work of a handoff required.
 *
 * The report of a completion comes from the task result and its required
 * checks, so the checks are read before the work is reported as done:
 *
 * - a work that declares no validation has no required check, and nothing
 *   blocks its report,
 * - a work that declares one is reported only when the ledger says that
 *   the tier passed,
 * - a ledger that cannot be read leaves the work uncertain: the report
 *   says that the checks are unknown instead of claiming a completion.
 */
async function handoffChecks(
	handoffId: string,
	items: TwoPhaseTodoLike[],
): Promise<{ passed: boolean; detail?: string } | undefined> {
	const todo = findTodoForHandoff(
		// SAFETY: the items are the todos of the handoff, and they carry the id and the phase that the lookup reads.
		items as unknown as HandoffTodoLike[],
		handoffId,
	);
	if (!todo) return undefined;
	const plan = todo.metadata?.validationPlan;
	if (!plan) {
		// The work requires no check: there is nothing that could block
		// the report.
		return { passed: true };
	}
	const reader = sharedState.validationReader;
	if (!reader) {
		return {
			passed: false,
			detail: "the validation of the work could not be read",
		};
	}
	let state: { pending: boolean; failed: boolean };
	try {
		// The reader of the validation reads the metadata of the item:
		// a metadata that is null carries no plan, and an absent metadata
		// carries no plan either.
		state = await reader([
			{
				id: todo.id,
				subject: todo.subject,
				status: todo.status,
				metadata: todo.metadata ?? undefined,
			},
		]);
	} catch {
		return {
			passed: false,
			detail: "the validation of the work could not be read",
		};
	}
	if (state.failed) {
		return {
			passed: false,
			detail: "the final tier of the work failed",
		};
	}
	if (state.pending) {
		return {
			passed: false,
			detail: "the final tier of the work is still pending",
		};
	}
	return { passed: true };
}

/**
 * The scope of the request that is running.
 *
 * The task list is the history of the session: the todos of a request that
 * was finished stay in it. A new request therefore inherits a list that is
 * already complete, and the completion of the old request says nothing
 * about the new one.
 *
 * The tracker remembers the list as it was when the request started, so the
 * work of the request is told apart from the work that was done before it.
 * Nothing is deleted: the history stays a record of what happened.
 */
const requestScopeTracker = new RequestScopeTracker({
	readTodos: async () => {
		const controller = sharedState.todoContinuationController as {
			getSnapshot?: () => Promise<{ items?: TodoStateLike[] }>;
			lastError?: string | null;
		} | null;
		if (!controller || typeof controller.getSnapshot !== "function") {
			return null;
		}
		const snapshot = await controller.getSnapshot();
		// A read that failed answers with an empty list, so the failure is
		// the only evidence that the list is unknown rather than empty.
		if (todoReadFailure(controller.lastError)) return null;
		return snapshot?.items ?? null;
	},
	readHistory: async () => {
		// The history says what a change touched, also when the todo is
		// back in the state it had before: a todo that the request
		// reopened and finished again is work of the request that did it.
		const controller = sharedState.todoContinuationController as {
			getHistory?: () => Promise<
				{ items: TodoStateLike[] }[]
			>;
		} | null;
		if (!controller || typeof controller.getHistory !== "function") {
			return null;
		}
		const history = await controller.getHistory();
		return Array.isArray(history) ? history : null;
	},
});

/**
 * The identity of the request that is running.
 *
 * The generation is the identity of the request, and the session is the
 * identity of the place where it runs. A capture that is sent after the
 * request was replaced, or after the session changed, is a capture of work
 * that nobody asked for any more.
 */
function identityOfRequest(): {
	generation: number | undefined;
	session: string | undefined;
	request: string | undefined;
} {
	return {
		generation: requestScopeTracker.generation,
		session: activeSessionId || undefined,
		request: requestScopeTracker.request || undefined,
	};
}

/**
 * The owner of the request that is running now.
 *
 * The owner is the session, the token of the request and the number of
 * the request. The token is the part of the identity that no counter of
 * another process can repeat, so it is what tells a resumed session from
 * a new one.
 */
function currentIntakeOwner(): {
	session?: string | undefined;
	request?: string | undefined;
	generation: number;
} {
	return requestScopeTracker.owner(activeSessionId || undefined);
}

/**
 * The coverage of the request that is running.
 *
 * The request owns its own work: the scope tracker knows which items
 * belong to it, and the matcher knows which of its steps have no item yet.
 * A completed item of the request is an item, so it proves that the work
 * was recorded, and a completed item of an earlier request is nothing.
 *
 * `undefined` is an unknown coverage: the list could not be read, or the
 * scope of the request is unknown. An unknown coverage is neither a
 * recorded work nor a missing one.
 */
async function coverageOfRequest(
	message: string,
): Promise<TaskIntakeCoverage | undefined> {
	const reader = sharedState.todoScopeReader;
	if (!reader) return undefined;
	const todos = await reader(undefined);
	if (!todos) return undefined;
	const list = todos as CaptureTodo[];
	const steps = stepsOfRequest(message);
	const missing = uncoveredSteps(steps, list, { scope: list });
	return {
		missingSteps: missing,
		itemIds: todos
			.map((todo) => todo.id)
			.filter((id): id is number => typeof id === "number"),
	};
}

/**
 * Is the work of a set of steps recorded already?
 *
 * The list is the scoped list of the request that runs now: the steps of
 * an advisory of that request are covered by the items of that request.
 * An unknown list keeps the advisory: unknown stays unknown.
 */
async function stepsAreRecorded(steps: string[]): Promise<boolean> {
	if (steps.length === 0) return false;
	const reader = sharedState.todoScopeReader;
	if (!reader) return false;
	const todos = await reader(undefined);
	if (!todos) return false;
	const list = todos as CaptureTodo[];
	return uncoveredSteps(steps, list, { scope: list }).length === 0;
}

/**
 * The configuration of the policy of the Frappe operations.
 *
 * The rule of the project and the permission that stands come from the
 * owner of the workspace. Without them the policy asks the human for
 * every operation that changes a site.
 */
const frappePolicyConfig = readFrappePolicyConfig(process.env);

/**
 * The dispatch of a message of the Frappe countdown.
 *
 * The dispatch is the guarded path of the session: it refuses when the
 * session is busy or paused, and a countdown never forces a turn.
 */
async function dispatchFrappeCountdown(message: string): Promise<{
	dispatched: boolean;
	reason?: string;
}> {
	const controller = sharedState.todoContinuationController as {
		dispatchAdvisory?: (
			message: string,
			options?: { meta?: { reason?: string; requestGeneration?: string } },
		) => Promise<{ dispatched: boolean; reason?: string }>;
	} | null;
	if (!controller?.dispatchAdvisory) {
		return { dispatched: false, reason: "the guarded path is not available" };
	}
	return controller.dispatchAdvisory(message, {
		meta: {
			reason: "the confirmation of a Frappe operation expired",
			requestGeneration: String(requestScopeTracker.generation),
		},
	});
}

/**
 * The owner of the countdowns of the Frappe operations.
 *
 * The countdown is the confirmation of the human that expires. The expiry
 * is not an answer: the operation runs only when the permission that
 * stands still covers it, and the check before the dispatch pins the
 * proposal that was assessed.
 */
const frappeCountdown = new FrappeCountdownDispatcher({
	pending: pendingActions,
	state: () => ({
		requestGeneration: requestScopeTracker.generation,
		...(frappePolicyConfig.standingGrant
			? { authorization: frappePolicyConfig.standingGrant }
			: {}),
	}),
	dispatch: (message) => dispatchFrappeCountdown(message),
	log: (message) => logToFile("[frappe]", message),
});

/**
 * The guard of an output that repeats itself.
 *
 * The guard belongs to the session: a new session starts with a clean
 * guard, and the state of the run that repeated itself does not leak into
 * it. The identity of the run is read when the guard needs it, so a
 * request that replaces another one is told apart from the run it
 * replaced.
 */
const repetitionGuard = new RepetitionGuardRuntime({
	identity: {
		sessionId: () => activeSessionId,
		requestGeneration: () => requestScopeTracker.generation,
	},
});

/**
 * The guard of an answer that carries a malformed provider framing.
 *
 * A provider may deliver the frame of its own tool invocation as text. The
 * turn then ends without an error, so nothing fails and no failure path can
 * recover the run: the work of the request is stranded behind a garbage
 * answer. The guard marks the answer and gives the request one bounded
 * continuation at the boundary of the run.
 */
const malformedFramingGuard = new MalformedFramingGuard();

/**
 * The requests that wait for their message.
 *
 * Pi reports the input of the human before the message arrives, and a
 * message that is queued while a run goes is drained inside that run: the
 * message of a request arrives later than the request itself. The tracker
 * holds the requests that wait, so the delivery of a message knows the
 * request that the message carries and not the request that the human
 * wrote later.
 */
const deliveredRequestTracker = new DeliveredRequestTracker();

function stoppedByOutputGuard(): boolean {
	return repetitionGuard.stoppedByGuard() || malformedFramingGuard.stoppedStream();
}

/**
 * The identity of the row of the guard of the repetition.
 *
 * The row names the request the repetition belongs to: two requests of one
 * session have two rows, and the row of a request that is over leaves
 * with it.
 */
function repetitionGuardActionId(generation: number): string {
	return `repetition-guard:${activeSessionId}:${generation}`;
}

/**
 * The text of the recovery of a repetition.
 *
 * The text asks the agent to continue the request. It does not tell the
 * agent to repeat the answer that repeated itself, and it authorises
 * nothing.
 */
const REPETITION_RESUME_PROMPT =
	"resume\n\nThe output of the request repeated itself and the run was stopped. Continue the request from where it stopped, and do not repeat the answer that repeated itself.";

/**
 * The open work that the request owns.
 *
 * The live list of the todos is the source: a list that cannot be read says
 * nothing, and an empty list says that the request owns no work. The items
 * are the todos of the request, so a todo of an earlier request is not the
 * work of this one.
 *
 * A recovery continues an item of the request, so the items are the
 * candidates of that continuation: the guarded path names the one that may
 * run.
 */
async function repetitionOwnedWork(): Promise<{
	readable: boolean;
	open: LifecycleTodo[];
}> {
	try {
		const snapshot = await readRequestWorkSnapshot();
		if (!snapshot.available || snapshot.items === null) {
			return { readable: false, open: [] };
		}
		const own = snapshot.ownItems ?? snapshot.items;
		return {
			readable: true,
			open: own.filter((item) => {
				const status = String(item.status ?? "");
				return status === "pending" || status === "in_progress";
			}),
		};
	} catch {
		// A list that cannot be read is not an empty list.
		return { readable: false, open: [] };
	}
}

/**
 * Is the budget of the work of the request spent?
 *
 * Only a declared budget counts: the harness never invents a budget,
 * because an invented budget could stop work that is allowed to run. The
 * budget of an item is the one its plan declares.
 *
 * A list or a budget that cannot be read says nothing: the work is not
 * stopped for a budget that nobody could read.
 */
async function repetitionBudgetSpent(): Promise<boolean> {
	// The budget belongs to the controller of the todos: the controller of
	// the questions of the notification does not know it.
	const controller = sharedState.todoContinuationController as {
		budgetStatusOfItem?: (
			itemId: number,
		) => Promise<{ exhausted?: boolean } | undefined>;
	} | null;
	if (!controller?.budgetStatusOfItem) return false;
	let todos: TwoPhaseTodoLike[] | undefined;
	try {
		todos = await sharedState.todoReader?.(undefined);
	} catch {
		return false;
	}
	for (const todo of todos ?? []) {
		if (todo.id === undefined) continue;
		if (todo.status === "completed") continue;
		try {
			const budget = await controller.budgetStatusOfItem(todo.id);
			if (budget?.exhausted === true) return true;
		} catch {
			continue;
		}
	}
	return false;
}

/**
 * A request of the human begins.
 *
 * Every path that carries the words or the decision of the human into Pi
 * is a boundary of a request. The interactive input event is one. A
 * message of a channel is another, because it reaches Pi as a message of
 * the harness and the input event cannot tell it apart from the traffic
 * of the harness itself.
 *
 * A path that forwards the human without this boundary leaves the scope of
 * the previous request in place, and the new request inherits the
 * completion of the old one: a question of the new request is then a
 * question about work that was already done, and it is dropped.
 *
 * The messages of the harness itself begin nothing. They continue the work
 * of the request that is running.
 */
function beginHumanRequest(): void {
	requestScopeTracker.begin();
	// The message that carries the request arrives later: the tracker
	// remembers the request, so the delivery of a message knows the
	// request that the message carries and not the request that the human
	// wrote later.
	deliveredRequestTracker.accept(requestScopeTracker.generation);
	persistIntakeOwner();
	// The lifecycle of the request starts with it.
	requestLifecycle?.beginRequest(requestScopeTracker.generation);
	// A request of the human began: the work of a handoff that arrives
	// now belongs to this request, until the agent answers it.
	humanRequestBegan = true;
	humanRequestAnswered = false;
	// The text of the new request is not known yet. The reminder asks the
	// agent to record the work of the request, and the steps of a request
	// are read from its text.
	currentRequestText = "";
	// The row of the footer belongs to the request that is running. The
	// work of the request that ended is history, and a row that names it
	// would tell the human about a request that is not the one in front
	// of them.
	taskTracking.reset();
	// A new request of the human has its own report: the completion of the
	// previous one was already reported.
	suppressedResumeReported = false;
	resetGuardsOfNewRequest();
}

/**
 * Keep the owner of the request with the session.
 *
 * A session that is resumed restores the owner of the request that was
 * running, instead of inferring it from a counter that starts again at
 * zero in every process.
 */
function persistIntakeOwner(): void {
	writeIntakeOwner(requestScopeTracker.owner(activeSessionId || undefined));
}

/**
 * Start the guards of a new request again.
 *
 * The state of the new request is its own: the counters of the old
 * request do not carry over.
 */
function resetGuardsOfNewRequest(): void {
	// The guard of the exploration is active again.
	explorationGuard?.activate();
	// The guard of a repeated output starts with the new request as well: a
	// run that repeated itself belongs to the request that is over. The
	// noise of that run stays in the transcript, and it stays out of the
	// context of the next call of the model.
	repetitionGuard.resetRun();
	// The guard of a malformed framing starts with the new request as well:
	// an answer that carried the framing belongs to the request that is
	// over, and its continuation belongs to it too.
	malformedFramingGuard.resetRun();
}

/**
 * The handoffs of the session that ended.
 *
 * The leases are given back: the work that held them is over, and a
 * handoff that waits for another session must not stay leased by this
 * one. The links are forgotten: they belong to the work of this
 * session, and the todos of another session are not linked to them.
 */
function endHandoffSession(): void {
	releaseHandoffLeases();
	bdHandoffContext.clear();
	// The leases that ran out hold nothing, and the files that were kept
	// aside are rubbish: the directory of the leases does not grow for
	// ever.
	handoffLeaseStore.cleanup();
}

/**
 * Did a notification reach a channel?
 *
 * A skipped channel - a disabled one - is not a delivery: the human was not
 * told, and work that the human was not told about must not start.
 */
function deliveryOf(results: unknown): { delivered: boolean; failures: string[] } {
	if (!Array.isArray(results)) {
		return { delivered: false, failures: ["the notification returned no result"] };
	}
	const rows = results as Array<{
		success?: boolean;
		channel?: string;
		error?: string;
		skipped?: boolean;
	}>;
	const reached = rows.filter((row) => row.success && !row.skipped);
	const failures = rows
		.filter((row) => !row.success || row.skipped)
		.map((row) =>
			row.skipped
				? `${row.channel ?? "channel"}: skipped`
				: `${row.channel ?? "channel"}: ${row.error ?? "not delivered"}`,
		);
	if (reached.length === 0 && failures.length === 0) {
		// No channel was reached and no channel reported why: the result
		// names no channel, and the log has to say so.
		failures.push("no channel was reached");
	}
	return { delivered: reached.length > 0, failures };
}

/**
 * Propose the backlog that could follow a finished request.
 *
 * The proposal names exact ids, and the decision of the human - or of Jev,
 * when the five minutes are over without an answer - decides what starts.
 * Nothing of the backlog starts without that decision.
 */
async function proposeScopeExpansion(): Promise<void> {
	const runtime = sharedState.scopeRuntime;
	if (!runtime) return;
	// One proposal waits for an answer: a second one would ask the same
	// human twice about the same backlog.
	if (runtime.open.length > 0) return;
	const generation = requestScopeTracker.generation;
	// The proposal of a request happens once. The generation of the request
	// is its identity: a request that finished twice does not ask twice.
	if (sharedState.scopeProposedFor === generation) return;
	const context = await getTaskContext().catch(() => null);
	if (!context || context.issues.length === 0) return;
	// The relevance is decided before the cap: a small batch of candidates
	// must not hide the relevant issue behind the unrelated ones.
	const scan = await bdDiscovery.scan();
	const selection = selectRelevantIssues(
		scan,
		{
			requestText: currentRequestText,
			actor: process.env.BEADS_ACTOR ?? "",
		},
		MAX_SCOPE_CANDIDATES,
	);
	if (!selection.available) {
		logToFile(
			"[bd-discovery]",
			`The backlog was not read, so no scope is proposed: ${selection.reason ?? "unknown reason"}`,
		);
		return;
	}
	const candidates: ScopeCandidate[] = selection.relevant.map((entry) => ({
		id: entry.issue.id,
		title: entry.issue.title,
	}));
	if (candidates.length === 0) return;
	const proposal = await runtime.propose({
		requestId: `request-${generation}`,
		workspace: _piSessionCwd || process.cwd(),
		generation,
		candidates,
		scope: `work on ${candidates.length} issue(s) of the backlog of the session`,
		validation: "the tests of the repository and the closing of every named issue",
		risks: ["the work was not asked for"],
		choices: ["run the named issues", "keep the backlog closed"],
	});
	if (proposal) {
		sharedState.scopeProposedFor = generation;
	}
}

/**
 * Apply an approval decision from a channel to the pending question.
 *
 * Telegram and LINE share this one resolver: the canonical request ID
 * decides, the channel only records where the answer came from. A stale,
 * duplicated or unauthorized click resolves nothing and leaves the running
 * wait untouched.
 */
function applyChannelApproval(
	action: string,
	requestId: string,
	channel: "telegram" | "line",
): boolean {
	const controller = sharedState.pqController;
	if (!controller?.applyApproval) {
		logToFile("[Approval]", "No pending question controller - click ignored");
		return false;
	}

	// An escalation of a refusal of the judge is not a question of the
	// work either: the answer decides the action that the judge refused.
	// The work stays blocked until the human answers, so the answer does
	// not steer a message into the conversation.
	const escalation = sharedState.jevRejectionEscalation?.forQuestion(requestId);
	if (escalation) {
		const outcome = action === "approve" ? ("yes" as const) : ("no" as const);
		const result = controller.applyApproval(action, requestId, channel, {
			notifyUser: false,
		});
		if (!result?.applied) {
			logToFile(
				"[Approval]",
				`Stale or duplicate ${channel} click for ${requestId}: ${result?.reason ?? "ignored"}`,
			);
			return false;
		}
		logToFile("[Approval]", `${channel} decision '${action}' applied to ${requestId}`);
		logQuestionTransition(requestId, "answered", `${channel}:${action}`);
		// The question is answered, so the wait is over. The state of the
		// session says so, and the countdown of the question is over with
		// it.
		sharedState.cancelWait?.();
		sharedState.updateAutoContinueStatus?.("IDLE");
		sharedState.pendingCountdown?.stop();
		if (!sharedState.jevRejectionEscalation?.answer(requestId, outcome)) {
			logToFile(
				"[Approval]",
				`The escalation ${requestId} was answered already - the answer is stale`,
			);
			// The human acted: the row of the refusal is over, whatever the
			// state of the escalation was. A row that stays would say that
			// the work is blocked while the human already answered.
			pendingActions.remove(
				jevEscalationActionId(
					sharedState.jevRejectionEscalation?.forQuestion(requestId)
						?.context.originalRequestId ?? requestId,
				),
			);
			return false;
		}
		return true;
	}

	// A question of a scope proposal is not a question of the work of the
	// request: it asks whether the backlog may follow. The answer decides
	// the proposal, and the work of the request stays what it was.
	//
	// The proposal is recognized before the shared question is resolved: an
	// answer of a proposal must not clear the wait of the request and must
	// not steer an answer into the conversation.
	const scopeProposal = sharedState.scopeRuntime?.proposalForQuestion(requestId);
	if (scopeProposal) {
		const outcome: HumanScopeOutcome = action === "approve" ? "approve" : "reject";
		const scopeResult = controller.applyApproval(action, requestId, channel, {
			notifyUser: false,
		});
		if (!scopeResult?.applied) {
			logToFile(
				"[Approval]",
				`Stale or duplicate ${channel} click for ${requestId}: ${scopeResult?.reason ?? "ignored"}`,
			);
			return false;
		}
		logToFile("[Approval]", `${channel} decision '${action}' applied to ${requestId}`);
		logQuestionTransition(requestId, "answered", `${channel}:${action}`);
		void sharedState.scopeRuntime
			?.answerByQuestion(requestId, outcome, `${channel}:${action}`)
			.then((executed) => {
				logToFile(
					"[scope-expansion]",
					`The proposal ${scopeProposal.id} was answered (${outcome}): started=${executed.started}`,
				);
			})
			.catch((error) => {
				logToFile("[scope-expansion]", "The answer of the proposal failed:", String(error));
			});
		return true;
	}

	// A delegated question has exactly one decision. The answer of the
	// human wins over the timeout, and a decision that was made already -
	// the deadline - makes a late answer stale. The claim comes before
	// the resolution: a late click must not resolve the question and steer
	// an answer that the decision of the deadline already settled.
	const delegated = sharedState.delegatedApproval?.get(requestId);
	if (delegated) {
		const decided = sharedState.delegatedApproval?.answer(
			requestId,
			action === "approve" ? "yes" : "no",
		);
		if (decided && decided.source !== "human") {
			logToFile(
				"[Approval]",
				`The decision of ${requestId} was made already - the answer of the human is stale`,
			);
			return false;
		}
	}

	const result = controller.applyApproval(action, requestId, channel);
	if (!result?.applied) {
		logToFile(
			"[Approval]",
			`Stale or duplicate ${channel} click for ${requestId}: ${result?.reason ?? "ignored"}`,
		);
		return false;
	}

	logToFile("[Approval]", `${channel} decision '${action}' applied to ${requestId}`);
	logQuestionTransition(requestId, "answered", `${channel}:${action}`);

	// The one path of a decision: the wait ends, the countdown is over and
	// the work continues or pauses.
	settlePendingDecision(
		requestId,
		result.resolution === "yes" ? "yes" : "no",
		`${channel}:${action}`,
	);

	return true;
}

/**
 * The one path of a decision about a pending question.
 *
 * The answer of the human and the deadline of a delegation are two ways
 * into this path: the wait of the judge ends, the countdown of the
 * question is over, and the work continues or pauses. Two paths would let
 * the two disagree about the state of the work.
 */
function settlePendingDecision(
	requestId: string,
	outcome: "yes" | "no",
	source: string,
): void {
	// The wait state belongs to the question that is current. A decision
	// about a question that is gone must not clear the wait of the
	// question that waits now, and it must not resume or pause the work
	// on the strength of a stale decision.
	if (!waitBelongsToRequest(requestId)) {
		logToFile(
			"[Approval]",
			`The decision of ${source} for ${requestId} belongs to a question that is gone - the wait of the current question is kept`,
		);
		return;
	}
	// The question is answered, so the wait is over. The wait state is only
	// cleared after a successful resolution.
	// The controller owns the wait: the answer ends it, and an evaluation
	// that is still running is invalidated with it.
	sharedState.cancelWait?.();
	sharedState.updateAutoContinueStatus?.("IDLE");
	// The countdown of the answered question is over with it.
	sharedState.pendingCountdown?.stop();
	logToFile(
		"[Approval]",
		`The decision of ${source} for ${requestId} is applied: ${
			outcome === "yes" ? "the work continues" : "the work stays blocked"
		}`,
	);
	if (outcome === "yes") {
		// The answer releases the pause that its own question set. A pause
		// that came later belongs to somebody else - the human may stop
		// the work while the question is open - and it stays.
		const released = releaseQuestionPause(requestId);
		if (!released) {
			const owner = (
				sharedState.todoContinuationController as {
					pauseOwner?: () => PauseOwnerName | null;
				} | null
			)?.pauseOwner?.();
			if (owner === null || owner === undefined) {
				// Nothing paused the work: the answer only continues it.
				(sharedState.todoContinuationController as any)?.resume?.();
			}
		}
	} else {
		// The work stays blocked until it is resumed explicitly. That is a
		// hold of the human and not a wait for an answer: only an explicit
		// resume of the human clears it, and a recovery of the provider
		// does not continue the work behind a decline.
		pauseWork("user");
	}
	// The question is answered: a recovery that waited for the answer may
	// go out now.
	void providerRecoveryRuntime?.reconsiderDeferredQuota();
}

/**
 * Does the shared wait state still belong to the captured request?
 *
 * A newer question can become active while Jev is evaluating the captured
 * one. Clearing the shared wait state then would stop the Jev checks of
 * the new question, so the state is only cleared when it still belongs to
 * the captured request.
 */
function waitBelongsToRequest(requestId: string | undefined): boolean {
	if (!requestId) return true;
	const active = sharedState.pqController?.getCurrentQuestion?.()?.requestId;
	if (!active) return true;
	return active === requestId;
}

/**
 * The chain of the decision, as the trace of the session names it.
 *
 * The names describe what was OBSERVED, not what was decided: the state
 * string of the transition is the state of the machine. A state that the
 * chain does not know is not recorded at all: an unknown link would look
 * like a link and would make the chain unreconstructable.
 */
const DIAGNOSTIC_TRANSITIONS: Record<string, SessionDiagnosticEventName> = {
	detected: SESSION_DIAGNOSTIC_EVENTS.questionDetected,
	options: SESSION_DIAGNOSTIC_EVENTS.questionOptions,
	answered: SESSION_DIAGNOSTIC_EVENTS.questionAnswered,
	refused: SESSION_DIAGNOSTIC_EVENTS.questionRefused,
	"wait-scheduled": SESSION_DIAGNOSTIC_EVENTS.countdownScheduled,
	"deadline-reached": SESSION_DIAGNOSTIC_EVENTS.countdownExpired,
	"wait-cancelled": SESSION_DIAGNOSTIC_EVENTS.countdownCancelled,
	"evaluation-started": SESSION_DIAGNOSTIC_EVENTS.evaluationStarted,
	"evaluation-result": SESSION_DIAGNOSTIC_EVENTS.evaluationResult,
	"evaluation-error": SESSION_DIAGNOSTIC_EVENTS.evaluationError,
	"policy-override": SESSION_DIAGNOSTIC_EVENTS.policyOverride,
	"dispatch-queued": SESSION_DIAGNOSTIC_EVENTS.dispatchQueued,
	"dispatch-sent": SESSION_DIAGNOSTIC_EVENTS.dispatchSent,
	"dispatch-failed": SESSION_DIAGNOSTIC_EVENTS.dispatchFailed,
	applied: SESSION_DIAGNOSTIC_EVENTS.workResumed,
	settled: SESSION_DIAGNOSTIC_EVENTS.workSettled,
	"approval-wait": SESSION_DIAGNOSTIC_EVENTS.approvalWait,
	cancelled: SESSION_DIAGNOSTIC_EVENTS.cancelled,
};

/**
 * Record one link of the lifecycle of the session.
 *
 * The chain of a session starts with the session itself: a session without
 * a decision still has a start and an end, and a reader of the trace can
 * tell a quiet session from a session that never ran.
 *
 * Nothing here ever throws: a failure of the diagnostics must never break
 * the work of the agent.
 */
function recordSessionLifecycle(
	event: SessionDiagnosticEventName,
): void {
	try {
		recordSessionDiagnostic(event, {
			// The chain belongs to the session of the runtime.
			sessionId: activeSessionId || `pi-${process.pid}`,
		});
	} catch {
		// The trace is best effort: the work of the agent goes first.
	}
}

/**
 * Record the component that stopped a run.
 *
 * The record of a run that ends in an abort says only that the run was
 * aborted. The component that stopped it belongs to the record too: the
 * guard of a repetition, the harness itself and the Escape of the human
 * are three different things, and only the last one is a decision of the
 * human.
 *
 * The cause is a code and not a sentence, and the record belongs to the
 * run: it is written once, and the next run of the model does not inherit
 * it. Nothing here ever throws: a failure of the diagnostics must never
 * break the work of the agent.
 */
function recordRunStop(cause: RunStopCause): void {
	try {
		recordSessionDiagnostic(SESSION_DIAGNOSTIC_EVENTS.runStopped, {
			// The record belongs to the session of the runtime.
			sessionId: activeSessionId || `pi-${process.pid}`,
			fields: { stopCause: cause },
		});
	} catch {
		// The trace is best effort: the work of the agent goes first.
	}
}

/**
 * Write the record of the component that stopped the run that is over.
 *
 * The record belongs to the run: it is written once, at the end of the
 * run, and the next run of the model does not inherit it. A run that was
 * not stopped leaves no record of a stop it never had.
 */
function recordSettledRunStop(aborted: boolean): void {
	const cause = settleRunStop({
		aborted,
		stoppedByGuard: stoppedByOutputGuard(),
		stoppedInternally: readInternalControlTurnStop(),
	});
	if (cause) recordRunStop(cause);
}

/**
 * Record one link of the chain of the decision.
 *
 * The facts travel with the event; the reason of the local log line is
 * not the reason of the event: a local reason may be a sentence, and the
 * trace carries codes. Nothing here ever throws: a failure of the
 * diagnostics must never break the work of the agent.
 */
function recordDecisionChain(
	state: string,
	options: {
		requestId?: string;
		questionId?: string;
		actionId?: string;
		fields?: SessionDiagnosticFields;
	} = {},
): void {
	try {
		const event = DIAGNOSTIC_TRANSITIONS[state];
		if (!event) return;
		recordSessionDiagnostic(event, {
			// The chain belongs to the session of the runtime: the session
			// that asked the question is the session that answers it.
			sessionId: activeSessionId || `pi-${process.pid}`,
			requestId: options.requestId,
			questionId: options.questionId,
			actionId: options.actionId,
			fields: options.fields,
		});
	} catch {
		// The trace is best effort: the work of the agent goes first.
	}
}

/**
 * The facts of the options of a question.
 *
 * The helper keeps the fields of the link flat and bounded: the trace is
 * a set of facts, not a copy of the question.
 */
function optionFacts(options: {
	askType?: string;
	askKind?: string;
	alternatives?: string[];
}): SessionDiagnosticFields {
	return {
		askType: options.askType,
		askKind: options.askKind,
		optionCount: options.alternatives?.length ?? 0,
		optionIds: options.alternatives?.map((_, index) => `option_${index}`),
		optionDescriptions: options.alternatives?.map((alternative) =>
			alternative.slice(0, 120),
		),
	};
}

/**
 * The facts of the result of an evaluation.
 *
 * The recommendation of the source, the rule of the code and the outcome
 * of the decision stay apart: they are three different judgments, and a
 * reader has to be able to tell them.
 */
function evaluationFacts(decision: {
	outcome?: string;
	action?: string;
	selectedOption?: string;
	scope?: string;
	optionRecommendation?: { kind?: string; condition?: string };
	confidence?: string;
	probability?: number;
	preferenceApplied?: string;
}): SessionDiagnosticFields {
	return {
		outcome: decision.outcome ?? decision.action,
		selectedOption: decision.selectedOption,
		scope: decision.scope,
		recommendationKind: decision.optionRecommendation?.kind,
		recommendationCondition: decision.optionRecommendation?.condition,
		confidence: decision.confidence,
		probability: decision.probability,
		reason: decision.preferenceApplied,
	};
}

/**
 * The facts of a dispatch.
 *
 * The three links of a dispatch - queued, sent, failed - share the shape
 * so that a reader can compare them.
 */
function dispatchFacts(
	applicationOutcome: "dispatched" | "failed",
	reason?: string,
	blocker?: string,
): SessionDiagnosticFields {
	return {
		applicationOutcome,
		reason,
		blocker: blocker ? blocker.slice(0, 200) : undefined,
	};
}

/**
 * Log a state transition of a pending question.
 *
 * The transitions make the decision observable: "no action yet" has to be
 * distinguishable from a stuck timer. Only the request ID and a safe
 * reason code are logged - never the question itself.
 *
 * The transition is also a link of the chain of the decision, so it is
 * recorded in the trace of the session. The reason of the local line is
 * NOT the reason of the event: the local reason may be a sentence (the
 * word of a human, for instance), and the trace carries codes.
 */
function logQuestionTransition(
	requestId: string | undefined,
	state: string,
	reason?: string,
): void {
	if (!requestId) return;
	logToFile(
		"[PendingQuestion]",
		`${requestId} ${state}${reason ? ` (${reason})` : ""}`,
	);
	recordDecisionChain(state, { requestId });
}

// --- tooling-preference: the Biome proposal ---------------------------------
//
// The proposal ("use Biome.js instead of ESLint and Prettier") is a decision
// of its own. It never travels through the task-approval path: a "No" here
// must not pause the work and a "Yes" must not resume a pending question.

/** The proposals of this session - the first answer wins. */
interface ToolingProposalRequest {
	requestId: string;
	workspaceRoot: string;
	userKey: string;
}

interface ToolingProposalRegistry {
	register(request: ToolingProposalRequest): boolean;
	claim(
		requestId: string,
		choice: "yes" | "no",
		channel?: string,
	): {
		request: ToolingProposalRequest;
		resolution: {
			choice: "yes" | "no";
			preference: "prefer_biome" | "use_project_tools";
			channel?: string;
		};
	} | null;
}

interface ToolingProposalStore {
	read(
		userKey: string,
		workspaceRoot: string,
	): { decision?: "prefer_biome" | "use_project_tools"; askedAt?: string } | undefined;
	markAsked(userKey: string, workspaceRoot: string, requestId: string): void;
	recordDecision(
		userKey: string,
		workspaceRoot: string,
		decision: "prefer_biome" | "use_project_tools",
		requestId: string,
		channel?: string,
	): void;
}

let _toolingRegistry: ToolingProposalRegistry | null = null;
let _toolingStore: ToolingProposalStore | null = null;
/** The identity of the person the notifications reach (never logged). */
let _toolingIdentity = "";
/**
 * The identity of the person the notifications reach.
 *
 * It is read from the channel key files, so a LINE-only setup is recognized
 * too. The value is hashed before it is stored and never reaches a log.
 */
function readToolingIdentity(): string {
	if (_toolingIdentity) return _toolingIdentity;
	const home = process.env.HOME || process.env.USERPROFILE || "";
	if (!home) return "";
	const keysDir = `${home}/.pi-harness-runtime/keys`;
	for (const name of ["telegram-chat-id.txt", "line-user-id.txt"]) {
		try {
			const value = readFileSync(`${keysDir}/${name}`, "utf8").trim();
			if (value) {
				_toolingIdentity = value;
				return value;
			}
		} catch {
			// The key file is optional - the channel may not be configured.
		}
	}
	return "";
}
/** The running extension API - the relay path has no `pi` of its own. */
let _extensionApi: ExtensionAPI | null = null;
/** How long an unanswered proposal stays quiet before it is offered again. */
const TOOLING_PROPOSAL_COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000;

// --- multi-phase-review: implementation, review, then validation -----

/** The package of the three-phase workflow. */
type TwoPhaseModule = typeof import("./packages/multi-phase-review/dist/index.js");

/** The todo shape the workflow needs. */
type TwoPhaseTodoLike = import("./packages/multi-phase-review/dist/index.js").TodoLike;

/**
 * Load the two-phase review package.
 */
async function loadTwoPhaseModule(): Promise<TwoPhaseModule | null> {
	try {
		return await import("./packages/multi-phase-review/dist/index.js");
	} catch (error) {
		logToFile("[TwoPhase]", `package unavailable: ${oneLineError(error)}`);
		return null;
	}
}

/**
 * Measure the scope of a request in the workspace.
 *
 * The measurement is the only source of the numbers the delegation
 * assessment uses: the request names the files, or the session changed
 * them. When nothing can be measured the result is null, and the caller
 * says that instead of inventing a scope.
 */
async function measureDelegationScope(
	userMessage: string,
): Promise<import("./packages/jev-judge/dist/delegation-harness.js").ScopeFacts | null> {
	try {
		const scope = await import("./packages/jev-judge/dist/delegation-scope.js");
		const harness = await import("./packages/jev-judge/dist/delegation-harness.js");
		const measurement = scope.measureScope({
			workspacePath: _piSessionCwd || process.cwd(),
			hints: scope.scopeHintsFromText(userMessage),
		});
		if (measurement.files.length === 0) return null;
		return harness.scopeFactsFromMeasurement(measurement);
	} catch (error) {
		logToFile("[Delegation]", "Scope measurement failed:", oneLineError(error));
		return null;
	}
}

/**
 * The decision of the delegation assessment, as the harness returns it.
 */
type DelegationDecisionLike = {
	strategy: string;
	reason: string;
	workGroups?: { id: string; files: string[] }[];
	dispatched?: boolean;
	dispatchTool?: string;
};

/**
 * Register the three-phase workflow in the session.
 *
 * The wiring itself lives in the package (it is tested there). The session
 * only provides the todo list of the session and the workspace.
 */
async function initTwoPhaseReview(pi: ExtensionAPI): Promise<void> {
	const mod = await loadTwoPhaseModule();
	if (!mod) return;

	/** Read the todo list of the session (the local one, never bd). */
	const readTodos = async (ctx: unknown): Promise<{
		available: boolean;
		todos: TwoPhaseTodoLike[];
		reason?: string;
	}> => {
		try {
			const jev = await import("./packages/jev-judge/dist/index.js");
			const provider = jev.createTodoProvider(ctx as never);
			const availability = await provider.availability();
			if (!availability.available) {
				return {
					available: false,
					todos: [],
					reason: availability.error ?? "the todo provider is not available",
				};
			}
			const snapshot = await provider.getSnapshot();
			// The provider answers with an empty list when it could not
			// read the list, and names the failure in its last error. An
			// empty list that is really a failure must not look like a
			// list without work.
			const failure = todoReadFailure(provider.lastError);
			if (failure) {
				return { available: false, todos: [], reason: failure };
			}
			return { available: true, todos: (snapshot.items ?? []) as TwoPhaseTodoLike[] };
		} catch (error) {
			return { available: false, todos: [], reason: oneLineError(error) };
		}
	};

	/**
	 * Read the validation state of the test items of the session.
	 *
	 * The ledger is the only mechanical source for "did the final tier
	 * pass?". The workflow never runs a test itself, it only reads what the
	 * ledger recorded.
	 */
	const readValidation = async (todos: TwoPhaseTodoLike[]) => {
		const ledger = sharedState.validationLedger as
			| import("./packages/jev-judge/dist/validation-ledger.js").ValidationLedger
			| null
			| undefined;
		if (!ledger) {
			return {
				available: false,
				pendingFinalTier: 0,
				failedFinalTier: 0,
				incompletePlan: 0,
				missingPilot: 0,
				reason: "the validation ledger is not initialized",
			};
		}
		let pendingFinalTier = 0;
		let failedFinalTier = 0;
		let incompletePlan = 0;
		let missingPilot = 0;
		for (const todo of todos) {
			if (todo.id === undefined) continue;
			if (mod.classifyTodo(todo) !== "test") continue;
			const state = ledger.stateFor(todo as never);
			if (state.planIncomplete) {
				// A plan that declares a large job without a pilot is a
				// different defect than a plan without a final tier, and
				// the two need different repairs.
				if (state.missingPilot) {
					missingPilot += 1;
				} else {
					incompletePlan += 1;
				}
				continue;
			}
			if (!state.finalTierRequired) continue;
			const status = state.full.status;
			if (status === "passed") continue;
			if (status === "failed" || status === "timeout" || status === "error") {
				failedFinalTier += 1;
			} else {
				pendingFinalTier += 1;
			}
		}
		return { available: true, pendingFinalTier, failedFinalTier, incompletePlan, missingPilot };
	};

	/**
	 * The delegation state of the session.
	 *
	 * The numbers are the observed ones: the children that really ran and
	 * the groups the harness measured. A plan that was never dispatched
	 * shows zero dispatched children.
	 */
	const readDelegation = () => {
		const harness = sharedState.delegationHarness as
			| import("./packages/jev-judge/dist/delegation-harness.js").DelegationHarness
			| null
			| undefined;
		if (!harness) return undefined;
		try {
			const receipt = harness.getReceipt();
			const groups = receipt?.decision.workGroups?.length ?? 0;
			const dispatched = harness.getChildren().length;
			return { groups, dispatched };
		} catch {
			return undefined;
		}
	};

	try {
		await mod.initTwoPhaseReview({
			pi,
			readTodos,
			readValidation,
			readDelegation,
			workspaceRoot: () => {
				try {
					return realpathSync(process.cwd());
				} catch {
					return process.cwd();
				}
			},
			log: (message: string) => logToFile("[TwoPhase]", message),
		}).then((runtime) => {
			// The guard of the exploration reads the phase of the workflow.
			sharedState.twoPhaseRuntime = runtime;
		});

	// The reminder that asks the agent to record its work reads the same
	// list. A session whose list cannot be read gets no reminder: an
	// agent that cannot add a task cannot act on the nudge.
	//
	// The list is filtered through the scope of the running request. A
	// todo of an earlier request says nothing about the work of this
	// one, and an old open task must not silence the reminder about a
	// request that has no task of its own.
	sharedState.todoReader = async (_ctx: unknown) => {
		// The scope and the list come from one read, so the reminder and
		// the row of the footer see the same moment of the same list. A
		// read that failed is not an empty list: the scope of the request
		// is unknown then, and the reminder stays away.
		const read = await requestScopeTracker.read();
		if (read.items === null) return undefined;
		// SAFETY: the filter of the request returns the items of the request, and those items are the todos of the two phases.
		return itemsOfRequest(
			// SAFETY: the items of the request carry the fields of a request todo that the filter of the request reads.
			read.items as unknown as RequestTodoLike[],
			read.scope,
		) as unknown as TwoPhaseTodoLike[];
	};

	// The reminder asks about the work of the request that is running,
	// and not about the list of the session. The scope of the request is
	// the snapshot of the tracker: the items that the request created or
	// changed. A request without a scope has no work of its own, so the
	// reader reads nothing then: an item of an earlier request must not
	// cover a step of this one.
	sharedState.todoScopeReader = async (_ctx: unknown) => {
		const read = await requestScopeTracker.read();
		if (read.items === null || read.scope === null) return undefined;
		// SAFETY: the filter of the request returns the items of the request, and those items are the todos of the two phases.
		return itemsOfRequest(
			// SAFETY: the items of the request carry the fields of a request todo that the filter of the request reads.
			read.items as unknown as RequestTodoLike[],
			read.scope,
		) as unknown as TwoPhaseTodoLike[];
	};

	// The row of the footer names the validation of the work that has not
	// passed yet. The ledger is the only source of that fact.
	sharedState.validationReader = async (todos: TwoPhaseTodoLike[]) => {
		const state = await readValidation(todos);
		return {
			pending:
				state.pendingFinalTier > 0 ||
				state.incompletePlan > 0 ||
				state.missingPilot > 0,
			failed: state.failedFinalTier > 0,
		};
	};
	} catch (error) {
		logToFile("[TwoPhase]", `runtime not registered: ${oneLineError(error)}`);
	}
}

/**
 * Load the tooling preference package and watch for the session start.
 *
 * The proposal is offered once per workspace: the answer is stored, and a
 * workspace that already uses Biome is never asked at all.
 */
async function initToolingPreference(pi: ExtensionAPI): Promise<void> {
	try {
		const mod = await import("./packages/tooling-preference/dist/index.js");
		_toolingRegistry = new mod.ToolingRequestRegistry();
		_toolingStore = new mod.ToolingPreferenceStore(
			mod.ToolingPreferenceStore.defaultFilePath(),
		);
	} catch (error) {
		logToFile("[ToolingPreference]", `package unavailable: ${oneLineError(error)}`);
		return;
	}

	pi.on("session_start", () => {
		void offerToolingPreference();
	});
}

/**
 * Offer the tooling proposal for the workspace of this session.
 *
 * The proposal never blocks: it is a message with two buttons, and the work
 * continues while the user decides.
 */
async function offerToolingPreference(): Promise<void> {
	const registry = _toolingRegistry;
	const store = _toolingStore;
	const center = _nc?.center as NcCenter | undefined;
	if (!registry || !store || !center?.notifyWithButtons) return;

	let workspaceRoot: string;
	try {
		workspaceRoot = realpathSync(process.cwd());
	} catch {
		return;
	}

	try {
		const mod = await import("./packages/tooling-preference/dist/index.js");
		const userKey = mod.buildToolingUserKey(readToolingIdentity());
		const record = store.read(userKey, workspaceRoot);
		if (!mod.shouldAskAgain(record, TOOLING_PROPOSAL_COOLDOWN_MS)) return;

		const context = mod.detectToolingContext(workspaceRoot);
		const eligibility = mod.evaluateBiomeProposalEligibility(context);
		if (!eligibility.eligible) {
			logToFile("[ToolingPreference]", `no proposal: ${eligibility.reason}`);
			return;
		}

		const requestId = mod.buildToolingRequestId(userKey, workspaceRoot);
		if (!registry.register({ requestId, workspaceRoot, userKey })) return;

		await center.notifyWithButtons(
			"ToolingPreferenceProposal",
			{
				jobId: requestId,
				questionId: requestId,
				requirement: mod.buildToolingProposalMessage(context),
				taskTitle: "Biome.js proposal",
			},
			mod.buildToolingButtons(requestId),
			{ additionalDetails: { _actionPrompt: "Use Biome.js in this workspace?" } },
		);
		store.markAsked(userKey, workspaceRoot, requestId);
		logToFile("[ToolingPreference]", `proposal sent (${requestId})`);
	} catch (error) {
		logToFile("[ToolingPreference]", `proposal failed: ${oneLineError(error)}`);
	}
}

/**
 * Apply the answer of the user to the tooling proposal.
 *
 * The first answer wins: a second click finds nothing and changes nothing.
 */
async function resolveToolingPreference(
	targetId: string,
	channel: "telegram" | "line",
	pi: ExtensionAPI | null,
): Promise<{ applied: boolean; reason: string }> {
	const registry = _toolingRegistry;
	const store = _toolingStore;
	if (!registry || !store) {
		return { applied: false, reason: "no proposal is open" };
	}

	let target: { choice: "yes" | "no"; requestId: string } | null = null;
	try {
		const mod = await import("./packages/tooling-preference/dist/index.js");
		target = mod.parseToolingTarget(targetId);
	} catch (error) {
		logToFile("[ToolingPreference]", `package unavailable: ${oneLineError(error)}`);
		return { applied: false, reason: "the proposal cannot be read" };
	}
	if (!target) {
		return { applied: false, reason: "the button does not belong to a proposal" };
	}

	const claimed = registry.claim(target.requestId, target.choice, channel);
	if (!claimed) {
		return { applied: false, reason: "the proposal was already answered" };
	}

	store.recordDecision(
		claimed.request.userKey,
		claimed.request.workspaceRoot,
		claimed.resolution.preference,
		target.requestId,
		channel,
	);
	logToFile(
		"[ToolingPreference]",
		`${channel} answered the proposal: ${claimed.resolution.preference}`,
	);

	if (claimed.resolution.choice === "yes" && pi) {
		await startBiomeImplementation(claimed.request.workspaceRoot, channel, pi);
	}
	return {
		applied: true,
		reason:
			claimed.resolution.choice === "yes"
				? "Biome.js will be implemented"
				: "the current tools stay",
	};
}

/**
 * Start the Biome implementation after a "Yes".
 *
 * The harness does not change the repository itself: the agent does the
 * work, so the change stays reviewable in the session.
 */
async function startBiomeImplementation(
	workspaceRoot: string,
	channel: string,
	pi: ExtensionAPI,
): Promise<void> {
	try {
		const mod = await import("./packages/tooling-preference/dist/index.js");
		const context = mod.detectToolingContext(workspaceRoot);
		// The decision of the human starts new work: it begins a request.
		// The prompt reaches Pi as a message of the harness, so the input
		// event cannot begin the scope of the request.
		beginHumanRequest();
		const tooling = mod.buildToolingImplementationPrompt(
			context,
			workspaceRoot,
		);
		await sendHarnessMessage(pi, tooling, { deliverAs: "steer" });
		logToFile("[ToolingPreference]", `agent asked to implement Biome (${channel})`);
	} catch (error) {
		logToFile("[ToolingPreference]", `steer failed: ${oneLineError(error)}`);
	}
}

/** The last time a quality check ran - the check is not repeated in a loop. */
let _toolingCheckAt = 0;
/** Is a quality check running right now? */
let _toolingCheckRunning = false;
/** The shortest time between two quality checks. */
const TOOLING_CHECK_INTERVAL_MS = 15_000;

/**
 * Run the post-change quality check of the workspace.
 *
 * The check honors the saved preference: Biome when the user asked for it,
 * the project's own script otherwise. It never writes, it never blocks the
 * session and it never runs without a decision of the user.
 */
async function maybeRunToolingCheck(ctx: ExtensionContext): Promise<void> {
	const store = _toolingStore;
	if (!store || _toolingCheckRunning) return;
	const now = Date.now();
	if (now - _toolingCheckAt < TOOLING_CHECK_INTERVAL_MS) return;

	let workspaceRoot: string;
	try {
		workspaceRoot = realpathSync(process.cwd());
	} catch {
		return;
	}

	try {
		const mod = await import("./packages/tooling-preference/dist/index.js");
		const userKey = mod.buildToolingUserKey(readToolingIdentity());
		const record = store.read(userKey, workspaceRoot);
		// Without a decision of the user no tool is selected, so nothing runs.
		if (!record?.decision) return;

		const changed = mod.detectChangedJsTsFiles(workspaceRoot);
		if (!changed.detected || changed.files.length === 0) return;

		const context = mod.detectToolingContext(workspaceRoot);
		const plan = mod.selectQualityCheck({
			context,
			preference: record.decision,
			files: changed.files,
		});
		if (plan.tool === "none") return;

		_toolingCheckRunning = true;
		_toolingCheckAt = now;
		try {
			const result = mod.runQualityCheck(plan, {
				cwd: workspaceRoot,
				timeoutMs: 60_000,
			});
			const line = mod.formatQualityCheckStatus(result);
			logToFile("[ToolingCheck]", line);
			// The status line names the tool and says whether the check ran.
			ctx.ui.setStatus("harness-tooling", line);
		} finally {
			_toolingCheckRunning = false;
		}
	} catch (error) {
		logToFile("[ToolingCheck]", `check failed: ${oneLineError(error)}`);
	}
}

/**
 * The session that owns the plan handoff of this instance.
 *
 * The lifecycle of the handoff is bound with the extension and not with
 * the initializer of the harness: a reload re-evaluates the module and
 * emits its session_start before the initializer is done, so a lifecycle
 * that waits for the initializer loses the registration of the instance
 * and every plan that waits for it.
 */
let planHandoffSessionId = "";

/**
 * The binding of the lifecycle of the plan handoff.
 *
 * The lifecycle belongs to this module, and the module is evaluated once
 * per activation: a second binding would own the registration of the
 * instance twice.
 */
let planHandoffLifecycleBound = false;

/**
 * The id of the session of a context.
 *
 * The id belongs to the session that runs, so a handler of a session that
 * ended reads nothing and changes nothing.
 */
function sessionIdOf(ctx: ExtensionContext): string | undefined {
	const sessionId = (
		ctx as { sessionManager?: { getSessionId?: () => string | undefined } }
	).sessionManager?.getSessionId?.();
	return typeof sessionId === "string" && sessionId ? sessionId : undefined;
}

/**
 * Capture the scope of the session that starts.
 *
 * The scope belongs to the session: the context of the extension, the id of
 * the session and the owner of the request that runs in it. The capture
 * belongs to the module and not to an initializer, because a reload emits
 * the session that starts before the initializer of the extension is done,
 * and a session whose scope was never captured runs with the scope of the
 * session before it.
 *
 * The capture is idempotent: the binding of the module and the initializer
 * of the extension capture the scope of the same session.
 */
function captureSessionScope(ctx: ExtensionContext, sessionId: string): void {
	activeExtensionContext = ctx;
	// The session changed: the wait of the old session is over with it. The
	// question is closed and the wait state is cleared, so the judge is not
	// asked about a question that nobody can answer any more.
	if (_piSessionId && _piSessionId !== sessionId) {
		endWaitOfSession?.("session-switched");
	}
	_piSessionId = sessionId;
	activeSessionId = sessionId;
	// The identity of the task is published for the recorder of the runs:
	// a run names the task it belongs to.
	publishTaskIdentity();
	// The owner of the request that was running in this session is
	// restored: a session that is resumed continues the request that was
	// running in it, and an advisory that waits in the queue of that
	// session belongs to that request. A session that carries no owner owns
	// nothing of an old request: it begins with a request of its own.
	const restoredOwner = readIntakeOwner(sessionId);
	if (restoredOwner) {
		requestScopeTracker.restore(restoredOwner);
	} else {
		requestScopeTracker.reset();
	}
}

/**
 * Bind the lifecycle of the plan handoff with the extension.
 *
 * The binding happens while the extension activates, so the handlers of
 * the lifecycle exist before Pi can emit the session that starts.
 */
function bindPlanHandoffLifecycle(pi: ExtensionAPI): void {
	if (planHandoffLifecycleBound) return;
	planHandoffLifecycleBound = true;
	pi.on("session_start", (_event, ctx) => {
		// The scope of the session is captured before the lifecycle starts:
		// the lifecycle belongs to the session, and a session whose scope
		// was never captured runs with the scope of the session before it.
		const sessionId = sessionIdOf(ctx);
		if (sessionId) captureSessionScope(ctx, sessionId);
		startPlanHandoffLifecycle(pi, ctx);
	});
	pi.on("session_shutdown", () => {
		stopPlanHandoffLifecycle();
	});
	// The words of the session travel back to the sender of a handoff.
	pi.on("message_end", (event) => {
		const { role } = event.message;
		if (role !== "user" && role !== "assistant") return;
		const text = spokenText(event.message.content);
		planHandoffAnswers.noteMessage({
			role,
			text,
			fromHarness: role === "user" && messageProvenance.isHarnessText(text),
		});
	});
	pi.on("agent_settled", () => {
		planHandoffAnswers.noteSettled();
	});
}

/**
 * Start the lifecycle of the plan handoff of a session.
 *
 * The instance registers itself in its workspace, so a sender can find the
 * recipient of a plan here. The registration proves that the instance is
 * alive, never that it may start a task.
 */
function startPlanHandoffLifecycle(pi: ExtensionAPI, ctx: ExtensionContext): void {
	const sessionId = sessionIdOf(ctx);
	if (!sessionId) return;
	// One registration per session: a second start would leave the mailbox
	// of the previous agent behind, and a plan that waits in it would wait
	// for an agent that no longer runs.
	if (planHandoffSessionId === sessionId && planHandoffAgent && planReceiver) {
		return;
	}
	// The registration of the previous session leaves the store of the
	// agents: a sender must not find an instance that runs no more.
	stopPlanHandoffLifecycle();
	// The owner of the handoffs follows the session: the lease of a handoff
	// is claimed by the owner of the active session, so the owner is known
	// before the receiver of this instance starts.
	activeSessionId = sessionId;
	planHandoffSessionId = sessionId;
	startExplorationGuard(sessionId);
	try {
		planHandoffAgent = startPlanHandoffRegistration({
			sessionId,
			modelLabel: ctx.model?.id,
		});
		// The registration of this instance is read once: the receiver
		// and the row of the session address the same mailbox, and the
		// stop of the instance does not change that identity.
		const handoffRegistration = planHandoffAgent.registration;
		// The receiver reads the mailbox of this instance: a plan
		// that was routed to this instance is handed to this
		// session, and to no other session.
		planReceiver = startPlanReceiver({
			registration: handoffRegistration,
			deliver: async (message) => {
				// The plan is remembered before the session
				// sees it: the tool of the intake records a
				// plan only when this session received it.
				planIntakeRegistry.add(message);
				const text = planDeliveryText(message);
				planHandoffAnswers.noteDelivery(message.id, text);
				try {
					await sendHarnessMessage(pi, text, { deliverAs: "steer" });
				} catch (error) {
					planHandoffAnswers.forgetDelivery(text);
					throw error;
				}
			},
			// In manual mode the human decides: the plan waits in
			// the mailbox instead of being handed over.
			hold: (message) =>
				process.env.CODEX_MANUAL_MODE === "true" &&
				message.sender.agentId === "codex",
			// The session takes the plan when it is free. A paused
			// session does not act on it, and a session that is
			// busy on other work receives it when it is idle
			// again. The plan waits in the mailbox until then.
			defer: () => {
				// The reason names what waits the plan, so the
				// sender learns why the handover did not happen.
				const reason = planWaitingReason({
					paused: () =>
						(sharedState.todoContinuationController as any)
							?.isExplicitlyPaused?.() === true,
					busy: () => !ctx.isIdle(),
					pendingMessages: () => ctx.hasPendingMessages(),
				});
				return reason ?? false;
			},
			// The handoffs that wait for this instance are claimed
			// by it and published into its mailbox, so a plan
			// that was published while no instance ran in the
			// workspace reaches the session that registers there.
			rebind: () => {
				// The mailboxes of the whole deployment are
				// handed over: a copy that waits in the
				// mailbox of an agent that runs no more is
				// checked before the work is claimed, so the
				// work is never handed over a second time over
				// a state that is unknown.
				const deployment = planHandoffDeploymentMailboxes();
				// The work of an agent that runs no more is
				// reclaimed before the rebind: a copy that
				// waits in the mailbox of a departed agent
				// is moved into the store of the retained
				// handoffs, so the rebind that follows hands
				// it over to the instance that runs in the
				// workspace.
				reclaimOrphanedWork({
					retained: planHandoffRetained(),
					registrations: planHandoffRegistry().live(),
					mailbox: planHandoffMailbox,
					mailboxes: deployment.mailboxes,
					mailboxEnumerationError: deployment.error,
					workspace:
						handoffRegistration.workspace,
				});
				rebindRetainedHandoffs({
					retained: planHandoffRetained(),
					registrations: planHandoffRegistry().live(),
					mailbox: planHandoffMailbox,
					mailboxes: deployment.mailboxes,
					mailboxEnumerationError: deployment.error,
					workspace: handoffRegistration.workspace,
				});
			},
			// The result of the handoffs is reported back to the
			// sender: the work that is recorded in the local Todo
			// list becomes a durable reply of the exchange, so
			// the sender can read the result even when it exited
			// in between.
			reportLifecycle: async () => {
				const controller = sharedState.todoContinuationController as {
					getSnapshot?: () => Promise<{ items?: unknown[] }>;
					lastError?: string | null;
				} | null;
				if (!controller?.getSnapshot) return;
				let items: unknown[];
				try {
					items = (await controller.getSnapshot())?.items ?? [];
				} catch {
					// The list could not be read: the result of the
					// work is unknown, so nothing is reported.
					return;
				}
				if (todoReadFailure(controller.lastError)) return;
				await watchHandoffLifecycles({
					mailbox: planHandoffMailbox(
						handoffRegistration.agentId,
					),
					replies: planHandoffReplies(),
					// The board holds what the lifecycle verified,
					// so a session that starts again reads the
					// checkpoint of the work and what happens next.
					blackboard: planHandoffBlackboard(),
					// SAFETY: the items are the todos of the handoff, and they carry the fields that the lifecycle of the handoff reads.
					readTodos: () =>
						items as unknown as readonly HandoffLifecycleTodo[],
					// SAFETY: the items are the todos of the handoff, and they carry the phase that the checks of the handoff read.
					checksOf: (handoffId) =>
						handoffChecks(
							handoffId,
							// SAFETY: the items are the todos of the handoff, and they carry the phase that the checks read.
							items as unknown as TwoPhaseTodoLike[],
						),
					answerOf: (handoffId) => planHandoffAnswers.answerOf(handoffId),
					log: (message) =>
						logToFile("[plan-handoff]", message),
				});
			},
			// The compact status of the handoffs is published as a
			// row of the session: the identity of the handoffs
			// that wait, their state and the blocker a human can
			// act on, without a notification of its own.
			publishStatus: () => {
				const rows = handoffStatus({
					mailboxes: [planHandoffMailbox(handoffRegistration.agentId)],
					replies: planHandoffReplies(),
					retained: planHandoffRetained(),
					workspace: handoffRegistration.workspace,
					held: (candidate) =>
						process.env.CODEX_MANUAL_MODE === "true" &&
						candidate.sender.agentId === "codex",
				});
				const line = handoffStatusLine(rows);
				ctx.ui.setStatus?.("harness-handoff", line);
			},
			// The work of a handoff that is already recorded in the
			// list of the session is not started again: the plan is
			// acknowledged, so a retry of a delivery or a crash
			// between the delivery and the acknowledgement
			// reconciles instead of duplicating the work. A list
			// that could not be read is not an answer.
			alreadyRecorded: async (message) => {
				// The receipt of a write survives the session that
				// wrote it: after a crash the list of the new
				// session does not hold the todo any more, but the
				// receipt proves that the work was written.
				if (planHandoffReceipts().read(message.id)) return true;
				const controller = sharedState.todoContinuationController as {
					getSnapshot?: () => Promise<{ items?: unknown[] }>;
					lastError?: string | null;
				} | null;
				if (!controller?.getSnapshot) return false;
				let snapshot: { items?: unknown[] };
				try {
					snapshot = await controller.getSnapshot();
				} catch {
					return false;
				}
				if (todoReadFailure(controller.lastError)) return false;
				return handoffAlreadyRecorded(
					(snapshot?.items ?? []) as HandoffTodoLike[],
					message.id,
				);
			},
			// The lease of the handoff is shared with the path of
			// the store: the work of one handoff runs once, and
			// the two paths meet on the correlation of the
			// request.
			lease: {
				claim: (message) => claimPlanHandoffLease(message) !== null,
				release: (message) => releasePlanHandoffLease(message),
			},
		});
		planReceiver.start();
	} catch (error) {
		logToFile(
			"[plan-handoff]",
			"the registration of the instance failed:",
			error instanceof Error ? error.message : String(error),
		);
	}
}

/**
 * Stop the lifecycle of the plan handoff of this instance.
 *
 * The instance leaves the plan handoff store: a sender must not find an
 * instance that is no longer running.
 */
function stopPlanHandoffLifecycle(): void {
	if (planHandoffAgent) {
		planHandoffAgent.stop();
		planHandoffAgent = null;
	}
	if (planReceiver) {
		planReceiver.stop();
		planReceiver = null;
	}
	planHandoffSessionId = "";
}
async function initAutoContinue(pi: ExtensionAPI): Promise<void> {
	addHarnessMessage("Jev", "initializing", "wait");
	try {
		// Check if Jev API key is available (env var or keys file)
		const home = process.env.HOME || process.env.USERPROFILE || homedir();
		const keysDir = `${home}/.pi-harness-runtime/keys`;
		const { existsSync, mkdirSync } = await import("fs");

		// Auto-create directory if doesn't exist. The directory holds
		// secrets, so it is created private: the mode of a new directory
		// depends on the umask of the shell, and a world readable key
		// directory publishes the name of every key on the machine.
		if (!existsSync(keysDir)) {
			mkdirSync(keysDir, { recursive: true, mode: 0o700 });
		}

		// Resolve the provider chain. Every credential stays bound to its own
		// provider: a TypeSafe key is never sent to OpenRouter and an OpenRouter
		// key is never sent to the TypeSafe API.
		const { resolveJevProviders, classifyQuestionRisk, extractProposedAction, extractQuestionAction } = await import("./packages/jev-judge/dist/index.js");
		const jevProviders = resolveJevProviders({ keysDir });

		// Create pending question controller - works independently of Jev
		const { createPendingQuestionController, classifyTemporaryDeletionRequest } = await import("./packages/notification/dist/index.js");
		const pqController = createPendingQuestionController();
		sharedState.pqController = pqController;

		// Initialize delegation harness for large refactor assessment
		const { createDelegationHarness } = await import("./packages/jev-judge/dist/delegation-harness.js");
		sharedState.delegationHarness = createDelegationHarness(pi, {
			minFiles: 10,
			minCallSites: 50,
			minComponents: 2,
		});
		logStartup("[pi-harness] Delegation harness initialized");

		// The lifecycle of a continuation the harness started itself: the
		// status stays "RUN" until the turn settles.
		const { ContinuationGate } = await import(
			"./packages/jev-judge/dist/continuation-status.js"
		);

		// The Jev key is missing: the fix commands must survive every later
		// message with the same label - `HarnessStartupStatus.update` replaces
		// a message by label, so a later "verifying API..." line would drop
		// them.
		const jevKeyMissing = jevProviders.length === 0;
		if (jevKeyMissing) {
			const report = jevMissingKeyReport(keyFileFixesOrFallback("Jev", ["API key"]));
			addHarnessMessage(report.label, report.text, report.status, report.details);
			logToFile("[auto-continue]", "No Jev API key found, but question detection is active. Set TYPESAFE_API_KEY or write the key to ~/.pi-harness-runtime/keys/typesafe-api-key.txt");
			// Don't return - question handling still works without Jev
		}

		// The dist build is used on purpose: it is the published build output
		// of the package. The source tree is not shipped as compiled
		// JavaScript, so importing "src/auto-continue.js" would depend on
		// build artifacts that are not part of the package.
		const mod = await import("./packages/jev-judge/dist/auto-continue.js");
		// The lifecycle of the wait for a human answer.
		//
		// The controller owns the question that is waiting, the moment it
		// was asked, the countdown and the decision. The runtime reads the
		// state of the wait; it does not keep a second copy of it, so the
		// countdown, the evaluation and the log always measure the same
		// wait.
		const { WaitLifecycleController } = await import(
			"./packages/jev-judge/dist/wait-lifecycle.js"
		);
		// The instruction of an autonomous decision: it names the selected
		// option, the scope and the reasoning of the decision.
		const autonomy = await import("./packages/jev-judge/dist/autonomy-instruction.js");

		let lastUserMessage: Date | null = null;
		let autoContinueTimer: NodeJS.Timeout | null = null;
		let _inferenceInProgress = false; // Track for overlap prevention
		// The timing of the wait. The countdown in the status row and the
		// decision of the judge use the same constants, so the displayed
		// deadline and the decision can never drift apart.
		const AUTO_CONTINUE_INTERVAL_MS = 60 * 1000; // Fallback poll: every minute
		const MIN_WAIT_MINUTES = 5; // The question is decided once, after this wait
		// The lifecycle of the wait.
		//
		// The controller owns the request the wait belongs to, the moment
		// the question was asked, the countdown and the evaluation. It runs
		// the evaluation exactly once: a decision to wait ends the automatic
		// attempt, and a provider failure is an error, not a decision.
		const waitLifecycle = new WaitLifecycleController({
			waitMinutes: MIN_WAIT_MINUTES,
			countdown: {
				get active() {
					return pendingCountdown.active;
				},
				start: (requestId: string, startedAt: number) => {
					_countdownSessionId = _piSessionId;
					pendingCountdown.start(requestId, startedAt);
				},
				stop: () => pendingCountdown.stop(),
			},
			currentSessionId: () => _sessionId,
			evaluate: (request, waitedMs) => evaluatePendingQuestion(request, waitedMs),
			eligibility: () => currentWaitEligibility(),
			onState: (state, detail) => {
				logToFile("[auto-continue]", `The wait is ${state}: ${detail.reason}`);
			},
			onError: (error) => {
				logToFile("[auto-continue]", "The wait lifecycle failed:", oneLineError(error));
				// The boundary of the harness owns its error, so the stack
				// exists here and the record may name the component that
				// failed.
				recordHarnessFailureDiagnostic({
					sessionId: activeSessionId || `pi-${process.pid}`,
					error,
				});
			},
		});

		/**
		 * Is the harness waiting for an answer of a human?
		 *
		 * The controller owns that state: the runtime only asks.
		 */
		function isWaitingForUser(): boolean {
			return (
				waitLifecycle.currentState === "waiting" ||
				waitLifecycle.currentState === "evaluating"
			);
		}

		/**
		 * Ask the agent to reconcile its open items with the work.
		 *
		 * The harness never closes a todo: the agent does that with the real
		 * todo tool, after it compared every item with the work and the
		 * validation that already happened. The checkpoint is bookkeeping and
		 * nothing else:
		 *
		 *   - it never closes an item,
		 *   - it never dispatches the work of a blocked item,
		 *   - it never consumes the attempt budget of a task,
		 *   - it never clears a question or a wait timer.
		 *
		 * It is skipped while the judge wait of the fallback is running: a
		 * followUp turn behind that wait is a turn nobody asked for. A
		 * request that waits for a DECISION of the human still gets its
		 * bookkeeping: that handback is exactly the case the checkpoint
		 * serves.
		 */
		async function runReconciliationCheckpoint(): Promise<void> {
			if (!todoContinuationController) return;
			if (isWaitingForUser()) return;
			// The request already told the agent about this state of its
			// items: one reminder system, one reminder.
			if (await reconciliationReminderOwned()) return;
			try {
				const checkpoint = await todoContinuationController.requestReconciliation();
				if (checkpoint.dispatched) {
					logToFile(
						"[auto-continue]",
						`Reconciliation checkpoint dispatched: ${checkpoint.counts?.open ?? 0} open, ${checkpoint.counts?.blocked ?? 0} blocked`,
					);
				} else if (checkpoint.unknown) {
					logToFile("[auto-continue]", `Reconciliation checkpoint skipped: ${checkpoint.reason}`);
				}
			} catch (error) {
				// The checkpoint is bookkeeping: a failure of it never breaks
				// the request.
				logToFile("[auto-continue]", "Reconciliation checkpoint failed:", String(error));
			}
		}

		/**
		 * Is the question of this session still open?
		 *
		 * The wait can be over while the question is not: after the decision
		 * of Jev asked a human, and after an evaluation that failed, the
		 * question stays open so the human can still answer it. Its buttons
		 * stay valid with it, so a later click would inject a second answer.
		 */
		function hasOpenQuestion(): boolean {
			return isQuestionOpen(sharedState.pqController?.getCurrentQuestion?.());
		}

		/**
		 * The last state of the work that was read.
		 *
		 * The countdown asks synchronously, so it reads the state that is
		 * known instead of waiting for a new one.
		 */
		let _lastWorkState: JevWorkState = "unknown";

		/**
		 * The state of the work of the current request and the scope that
		 * was requested.
		 *
		 * The task list is the only source. A list that could not be read
		 * says nothing: an unreadable list is never an empty list, and an
		 * empty list is never a finished request.
		 *
		 * The scope is the work that was asked for: the subjects of the
		 * todos. A question that names the same work is a question about
		 * the request, and a question that names something else proposes
		 * work that was never asked for.
		 */
		async function currentWorkContext(): Promise<{
			work: JevWorkState;
			scope: string[];
		}> {
			const controller = todoContinuationController;
			if (!controller) return { work: "unknown", scope: [] };
			try {
				// The scope of the request delimits the work that belongs to
				// it: the todos of an earlier request are history, and their
				// completion is not the completion of this one. The list and
				// the scope are read together, so they belong to the same
				// request.
				const read = await requestScopeTracker.read();
				if (!read.items) return { work: "unknown", scope: [] };
				// A todo that is marked complete while its final tier has not
				// passed is not done: the required validation is work that
				// remains, so the request is not finished.
				const validationPending = (item: TodoStateLike) =>
					Boolean(
						validationLedger?.isFinalTierPending(
							// SAFETY: the item of the request is a todo of the provider (its id names the item of the ledger).
							item as unknown as import("./packages/jev-judge/dist/todo-provider.js").TodoItem,
						),
					);
				return jevWorkContext(read.items, {
					scope: read.scope,
					validationPending,
				});
			} catch {
				return { work: "unknown", scope: [] };
			}
		}

		// The automatic resume reads the state of the work from here: the
		// guard belongs to the code, not to the judge.
		sharedState.workContext = currentWorkContext;

		/**
		 * The state of the work of the current request.
		 */
		async function currentWorkState(): Promise<JevWorkState> {
			return (await currentWorkContext()).work;
		}

		/**
		 * May the current question be decided automatically?
		 *
		 * One decision, shared by the creation of the wait, the
		 * reconciliation with the finished work, the evaluation at the
		 * deadline and the application of the result.
		 */
		async function currentWaitEligibility(): Promise<{
			eligible: boolean;
			reason: string;
		}> {
			const question = sharedState.pqController?.getCurrentQuestion?.();
			if (!question) {
				return { eligible: false, reason: "there is no question" };
			}
			const relevance =
				(question.relevance as JevQuestionRelevance | undefined) ??
				"current-request";
			const work = await currentWorkState();
			_lastWorkState = work;
			return jevWaitEligibility({ relevance, work });
		}

		/**
		 * Cancel a question whose work is done.
		 *
		 * The question was asked while the work of the request remained.
		 * That work is done now, so the question is obsolete: it blocks
		 * nothing, and it keeps no countdown.
		 *
		 * Only the Jev owner is touched. A countdown of another owner keeps
		 * its deadline and its state.
		 */
		async function reconcileObsoleteQuestion(): Promise<void> {
			const question = sharedState.pqController?.getCurrentQuestion?.();
			if (!question || !isQuestionOpen(question)) return;
			// The identity of the question is kept: the state of the work is
			// read with an await, and a question that replaces this one in
			// the meantime must not be closed by the check of the old one.
			const requestId = question.requestId;
			const relevance =
				(question.relevance as JevQuestionRelevance | undefined) ??
				"current-request";
			const work = await currentWorkState();
			_lastWorkState = work;
			// The question that waits now must be the question that was
			// checked: a replaced question is not closed by the check of the
			// one it replaced.
			const current = sharedState.pqController?.getCurrentQuestion?.();
			if (!ownsQuestion(current, requestId) || !isQuestionOpen(current)) {
				logToFile(
					"[auto-continue]",
					"The question was replaced while the work was read - the check is stale",
				);
				return;
			}
			const obsolete = isObsoleteQuestion({ relevance, work });
			if (!obsolete.obsolete) return;
			logToFile(
				"[auto-continue]",
				"The work of the question is done - the question is obsolete:",
				requestId,
			);
			// The question is closed without an answer: nobody clicked
			// anything, so no answer is injected. Only the Jev owner is
			// touched: a countdown of another owner keeps its deadline.
			clearObsoleteWait({
				requestId,
				cancelQuestion: (reason) => {
					// The question that is closed is the one that was checked:
					// the cancel of the controller acts on the current
					// question, so it runs only while that is the same one.
					const still = sharedState.pqController?.getCurrentQuestion?.();
					if (!ownsQuestion(still, requestId)) return;
					sharedState.pqController?.cancel(reason);
				},
				cancelWait: () => {
					waitLifecycle.cancel();
				},
				removeRow: (id) => {
					pendingActions.remove(jevDecisionActionId(id));
				},
			});
			updateAutoContinueStatus("IDLE");
		}

		// A continuation was dispatched and its turn has not settled yet.
		// The gate owns that state: the status stays "RUN" until the turn
		// settles, and no timer may clear it in the meantime.
		const _continuation = new ContinuationGate();
		// The measured scope that was already handed to the agent. The
		// plan is sent once per scope, not once per message.
		let _lastDelegationPlanFingerprint: string | null = null;

		/**
		 * Hand the measured delegation plan to the agent.
		 *
		 * The harness measured the scope; the agent is the one that sends
		 * the groups to the sub-agent tool. The message says so, and the
		 * plan is not repeated for a scope the agent already knows.
		 */
		async function handDelegationPlanToAgent(
			decision: DelegationDecisionLike | null,
			fingerprint: string,
		): Promise<void> {
			if (!decision) return;
			if (_lastDelegationPlanFingerprint === fingerprint) return;
			let message: string | null = null;
			try {
				const harness = await import("./packages/jev-judge/dist/delegation-harness.js");
				message = harness.buildDelegationSteer(decision);
			} catch (error) {
				logToFile("[Delegation]", "The delegation plan could not be built:", oneLineError(error));
				return;
			}
			if (!message) return;
			_lastDelegationPlanFingerprint = fingerprint;
			try {
				await sendHarnessMessage(pi, message, { deliverAs: "steer" });
				logToFile("[Delegation]", "The measured delegation plan was handed to the agent");
			} catch (error) {
				logToFile("[Delegation]", "The delegation steer failed:", oneLineError(error));
			}
		}

		// The children of a delegation are observed, not assumed. The
		// harness does not dispatch anything: the agent sends the measured
		// groups to the sub-agent tool, and the tool events are the proof
		// that a child really ran.
		pi.on("tool_execution_start", (event) => {
			try {
				const toolEvent = event as {
					toolCallId?: string;
					toolName?: string;
					args?: unknown;
				};
				const child = sharedState.delegationHarness?.observeToolStart?.({
					toolCallId: String(toolEvent.toolCallId ?? ""),
					toolName: String(toolEvent.toolName ?? ""),
					args: toolEvent.args,
				});
				if (child) {
					logToFile(
						"[Delegation]",
						`A child was dispatched: ${child.toolName} (${child.groupId ?? "no group"})`,
					);
				}
			} catch (error) {
				logToFile("[Delegation]", "The child could not be recorded:", oneLineError(error));
			}
		});

		// The guard of the exploration remembers the call, so the result can be
		// paired with it. Nothing is observed here: a call that fails read
		// nothing, and only the result says what was read.
		pi.on("tool_call", (event) => {
			try {
				const toolEvent = event as {
					toolCallId?: string;
					toolName?: string;
					input?: unknown;
				};
				explorationGuard?.toolCall(String(toolEvent.toolCallId ?? ""), {
					toolName: String(toolEvent.toolName ?? ""),
					input: toolEvent.input,
				});
				// The state before the call is read now, so the difference to
				// the state after the call is the change of the call. The
				// text of the call is not the proof, the state is.
				const toolCallId = String(toolEvent.toolCallId ?? "");
				if (toolCallId) {
					requestProgress.beginCall(
						toolCallId,
						String(toolEvent.toolName ?? ""),
						toolEvent.input,
					);
				}
			} catch (error) {
				logToFile(
					"[exploration-guard]",
					"the call could not be remembered:",
					oneLineError(error),
				);
			}
		});

		pi.on("tool_execution_end", (event) => {
			try {
				const toolEvent = event as {
					toolCallId?: string;
					toolName?: string;
					result?: unknown;
					isError?: boolean;
					durationMs?: number;
				};
				// A call that changed the state is the progress of the
				// request. A call that failed changed nothing that can be
				// shown, and a call that left the state as it was is not
				// progress either.
				requestProgress.endCall(
					String(toolEvent.toolCallId ?? ""),
					toolEvent.isError === true,
				);
				// The guard of the exploration observes the read and the search.
				// It speaks at a safe boundary and it never authorises anything.
				try {
					explorationGuard?.toolCallEnd(String(toolEvent.toolCallId ?? ""), {
										toolName: String(toolEvent.toolName ?? ""),
										isError: toolEvent.isError === true,
										result: toolEvent.result,
										durationMs: toolEvent.durationMs,
					});
				} catch (error) {
					logToFile(
										"[exploration-guard]",
										"the observation failed:",
										oneLineError(error),
					);
				}
				const child = sharedState.delegationHarness?.observeToolEnd?.({
					toolCallId: String(toolEvent.toolCallId ?? ""),
					toolName: String(toolEvent.toolName ?? ""),
					result: toolEvent.result,
					isError: toolEvent.isError === true,
				});
				if (child) {
					logToFile(
						"[Delegation]",
						`The child ended: ${child.toolName} (${child.status})${child.model ? `, model ${child.model}` : ""}`,
					);
				}
			} catch (error) {
				logToFile("[Delegation]", "The child could not be closed:", oneLineError(error));
			}
		});
		let _sessionId = Date.now().toString(36); // Track session for cancellation
		// The session of the Pi runtime. A countdown belongs to the session
		// that asked the question.
		// The session id itself belongs to the module: the scope of a
		// session is captured by the module, so a reload that misses this
		// initializer still knows the session it runs in.
		// The session the running countdown belongs to. A countdown of a
		// session that is gone must not draw its status any more.
		let _countdownSessionId = "";
		// The request the row of the footer belongs to. A countdown that
		// stops must not clear the row of a newer question.
		let _countdownRowRequestId: string | null = null;
		// True while the countdown owns the dedicated row of the footer.
		//
		// The countdown clears its row when it stops, and nothing else
		// does. A decision of the judge that replaced the row owns it from
		// then on, so the cleanup of the countdown must not erase that
		// feedback - not even when the feedback waits for a human.
		let _countdownStatusOwned = false;
		let _lastNotifiedQuestion = ""; // Track last question to prevent repeat notifications
		let _completedNotifiedFor: string | null = null; // Track completion notification deduplication

		// UI status for auto-continue (captured from session_start ctx)
		let _setAutoContinueStatus: ((text: string | undefined) => void) | null = null;
		let _currentAutoContinueState = ""; // Track current state for deduplication

		// Auto-continue state labels
		const AC_STATE = {
			IDLE: "",
			WAITING: "WAIT",
			CHECKING: "CHECK",
			CONTINUING: "RUN",
			ERROR: "WARN",
		} as const;

		// Status message for each state
		const AC_STATE_MESSAGES = {
			IDLE: "",
			WAITING: "Awaiting your response",
			CHECKING: "Evaluating continuation",
			CONTINUING: "Continuing autonomously",
			ERROR: "Auto-continue unavailable",
		} as const;

		// The live countdown of the pending question.
		//
		// It owns the deadline of the wait: it shows the remaining time in
		// the status row once per second and starts the decision of the
		// judge exactly at the deadline. The fallback poll only takes over
		// when there is no countdown, so a decision is never started twice.
		const pendingCountdown = new PendingQuestionCountdown({
			// The one policy of the wait belongs to the countdown, so the
			// displayed deadline and the deadline of the judge cannot drift
			// apart.
			waitMinutes: MIN_WAIT_MINUTES,
			render: (view: CountdownView) => {
				_countdownRowRequestId = view.requestId;
				// The countdown owns the deadline of the decision, so the row
				// of the pending action shows the same deadline. The request
				// is part of the identity of the action: a question that
				// replaces another one has its own row.
				pendingActions.register({
					id: jevDecisionActionId(view.requestId),
					sessionId: _piSessionId,
					owner: "jev-decision",
					kind: "jev-decision",
					state: "scheduled",
					dueAt: Date.now() + view.remainingMs,
					reason: "the decision of the judge",
				});
				// The shared row of the pending actions owns the countdown
				// text: the dedicated row keeps the waiting visible, without
				// a second copy of the same remaining time.
				showCountdownWaiting(view.requestId.slice(0, 8));
			},
			onDeadline: (requestId: string) => {
				logToFile("[auto-continue]", "The decision deadline was reached:", requestId);
				// A delegated question is decided by the delegation, not by
				// the judge: the deadline continues the work under the
				// configured default of the user, and the judge is not
				// asked a question that already has its answer.
				const delegated = sharedState.delegatedApproval?.get(requestId);
				if (delegated && delegated.state === "pending") {
					logToFile(
						"[auto-continue]",
						"The deadline of the delegated question was reached:",
						requestId,
					);
					// The decision is claimed once, and the request is settled
					// before the continuation is queued: the question of the
					// request is resolved and the wait of the judge ends.
					sharedState.delegatedApproval?.expire(requestId);
					return;
				}
				if (delegated) {
					// The delegated question was decided already, or nobody
					// was told about it. The judge must not ask a question
					// that already has its answer, and a question that was
					// never delivered is not a question of the judge
					// either: the fallback poll decides it.
					logToFile(
						"[auto-continue]",
						`The delegated question ${requestId} is ${delegated.state} - the judge is not asked about it`,
					);
					if (delegated.state === "claimed" || delegated.state === "answered") {
						return;
					}
				}
				checkAndAutoContinue("countdown")
					.then(() => {
						// The decision did not start: another one was still in
						// flight, or the wait was gone before it ran. The
						// deadline is not lost: the fallback poll takes the
						// decision over, because the lifecycle evaluates a
						// request exactly once.
						if (pendingCountdown.fired && pendingCountdown.requestId === requestId) {
							logToFile(
								"[auto-continue]",
								"The decision did not start - the fallback poll takes over:",
								requestId,
							);
						}
					})
					.catch((error) => {
						logToFile("[auto-continue]", "The decision failed:", oneLineError(error));
						// The decision did not run: the countdown releases the
						// wait, so the fallback poll can take over again.
						pendingCountdown.stop();
					});
			},
			isPending: (requestId: string) => {
				// The wait must still belong to the request: a late tick of
				// an answered or replaced question must not draw its status
				// and must not trigger a decision.
				if (!isWaitingForUser()) return false;
				if (_countdownSessionId !== _piSessionId) return false;
				const current = sharedState.pqController?.getCurrentQuestion?.();
				if (!current) return false;
				// A wait that is no longer eligible draws no row: an
				// obsolete question must not keep a countdown on the screen.
				const relevance =
					(current.relevance as JevQuestionRelevance | undefined) ??
					"current-request";
				if (!jevWaitEligibility({ relevance, work: _lastWorkState }).eligible) {
					return false;
				}
				return (
					current.requestId === requestId &&
					(current.state === "pending" || current.state === "evaluating")
				);
			},
			onStop: (requestId: string | null) => {
				// The countdown is over: the row is cleared with it, so no
				// row claims a decision that is not due any more. Only the row
				// of that countdown is cleared: a row of another state - the
				// judge continues, for example - belongs to that state, and
				// the row of a newer question belongs to that question.
				if (requestId) {
					pendingActions.remove(jevDecisionActionId(requestId));
				}
				if (_countdownRowRequestId && requestId && _countdownRowRequestId !== requestId) {
					return;
				}
				_countdownRowRequestId = null;
				// The countdown clears the dedicated row only while it owns
				// it. A decision of the judge that replaced the row owns it
				// from then on, so the feedback of the judge survives the
				// cleanup - including a feedback that waits for a human.
				if (_countdownStatusOwned) {
					_countdownStatusOwned = false;
					_currentAutoContinueState = "";
					_setAutoContinueStatus?.(undefined);
				}
			},
			onError: (error: unknown) => {
				logToFile("[auto-continue]", "The countdown failed:", oneLineError(error));
				// The boundary of the harness owns its error, so the stack
				// exists here and the record may name the component that
				// failed.
				recordHarnessFailureDiagnostic({
					sessionId: activeSessionId || `pi-${process.pid}`,
					error,
				});
			},
		});
		sharedState.pendingCountdown = pendingCountdown;

		// The escalation of a refusal of the judge: the human is asked with
		// working [Yes] / [No] buttons, and the work stays blocked until
		// the human decides.
		sharedState.jevRejectionEscalation = new JevRejectionEscalationRuntime({
			registerQuestion: (context, text) => {
				const question = pqController.createQuestion({
					text,
					sessionId: _sessionId,
					workspacePath: _piSessionCwd || "/",
					jobId: context.originalRequestId,
					kind: "approval",
					askType: "approval",
					contextText: text,
					// The escalation is asked after the judge refused: it
					// waits for the human and not for a decision of the
					// request.
					relevance: "final-request",
					risk: {
						requiresExplicitAuthorization: true,
						destructive: false,
						reversible: true,
						external: false,
					},
				});
				return question.requestId;
			},
			deliver: async (questionId, text) => {
				const results = await _nc?.notifyWithApproval(
					"JevRejectedAction",
					{
						jobId: questionId,
						questionId,
						questionKind: "approval",
						requirement: text,
					},
					// The buttons answer the action proposal, not the
					// recommendation of the judge.
					{ approveLabel: "Yes", rejectLabel: "No" },
				);
				return ((results ?? []) as NotificationResult[]).map((result) => ({
					success: result.success,
					channel: result.channel,
					error: result.error,
				}));
			},
			onApproved: (state) => {
				logToFile(
					"[Approval]",
					`The human approved the action of ${state.questionId} - the work resumes once`,
				);
				// The row of a refusal that nobody received is over: the
				// human answered it.
				pendingActions.remove(jevEscalationActionId(state.context.originalRequestId));
				const controller = sharedState.todoContinuationController as {
					resume?: () => void;
					isExplicitlyPaused?: () => boolean;
					pauseEpoch?: () => number;
					pauseOwner?: () => PauseOwnerName | null;
					pauseState?: () => {
						paused: boolean;
						pauseEpoch: number;
						owner?: PauseOwnerName | null;
					};
					releaseApprovedPause?: (epoch?: number) => boolean;
					dispatchAdvisory?: (
						message: string,
						options?: { meta?: { reason?: string } },
					) => Promise<{ dispatched: boolean; reason?: string }>;
				} | null;
				// A pause of the user is not the pause of the refusal: the
				// approval releases the action, but it does not clear a
				// pause the user set with a "stop". Only an explicit resume
				// of the human clears that one.
				//
				// The pause may also come after the refusal: the user may
				// stop the work while the question is open. The epoch of
				// the pause tells the two apart - the refusal remembers
				// the epoch it set, and a pause with another epoch belongs
				// to somebody else.
				const pause =
					controller?.pauseState?.() ?? {
						paused: controller?.isExplicitlyPaused?.() === true,
						pauseEpoch: controller?.pauseEpoch?.(),
						owner: controller?.pauseOwner?.() ?? null,
					};
				const decision = decideApprovalResume(state.context, pause);
				if (!decision.resume) {
					logToFile(
						"[Approval]",
						`The work stays paused: ${decision.reason}`,
					);
				} else {
					// The approval releases the refusal of the judge, and only
					// that pause: the release is scoped to the epoch of the
					// refusal, and a pause of the human that came later keeps
					// its own epoch and stays.
					const released =
						controller?.releaseApprovedPause?.(state.context.pauseEpoch) ?? false;
					if (!released) {
						logToFile(
							"[Approval]",
							"The pause of the refusal was not released: the work stays paused",
						);
					}
				}
				// The refusal is gone: a recovery that waited for it may go
				// out now.
				void providerRecoveryRuntime?.reconsiderDeferredQuota();
				// The agent has to learn about the approval: a resume alone
				// leaves the session idle, and the work stays blocked
				// without the approval that released it. One guarded
				// continuation carries the scope of the approval.
				const message = buildJevApprovalContinuation(
					state.context,
					state.questionId,
				);
				// The dispatch is wrapped: a throw of the controller must not
				// undo the resume of the work, and the refusal of the
				// dispatch is a fact the harness reports. A dispatch that
				// the guards refused because another dispatch was on the
				// wire is tried again: the approval must reach the agent.
				void (async () => {
					for (let attempt = 1; attempt <= APPROVAL_DELIVERY_ATTEMPTS; attempt++) {
						try {
							const result = await controller?.dispatchAdvisory?.(message, {
								meta: { reason: "human-approval" },
							});
							if (result?.dispatched) return;
							const reason = result?.reason ?? "the dispatch was refused";
							if (attempt === APPROVAL_DELIVERY_ATTEMPTS) {
								logToFile(
									"[Approval]",
									"The approval did not reach the agent:",
									reason,
								);
								return;
							}
							// A pause of the user does not pass on its own:
							// the attempt would be refused the same way.
							if (/paused/i.test(reason)) {
								logToFile(
									"[Approval]",
									"The approval did not reach the agent:",
									reason,
								);
								return;
							}
							logToFile(
								"[Approval]",
								`The approval did not reach the agent yet (${reason}) - the attempt ${attempt + 1} of ${APPROVAL_DELIVERY_ATTEMPTS} follows.`,
							);
						} catch (error) {
							logToFile(
								"[Approval]",
								"The approval could not be delivered:",
								oneLineError(error),
							);
							return;
						}
						await new Promise((resolve) =>
							setTimeout(resolve, APPROVAL_DELIVERY_DELAY_MS),
						);
					}
				})();
			},
			onRejected: (state) => {
				logToFile(
					"[Approval]",
					`The human rejected the action of ${state.questionId} - the action stays blocked`,
				);
				// The row of a refusal that nobody received is over: the
				// human answered it.
				pendingActions.remove(jevEscalationActionId(state.context.originalRequestId));
				// The escalation is answered and the action stays blocked.
				// The pause belongs to that question: the work of the
				// request may continue, the blocked action does not.
				pauseWork("question");
			},
			log: (message) => logToFile("[auto-continue]", message),
		});

		// The delegations of the user: the deadline of a question is not an
		// answer. The work continues at the deadline only when the user
		// delegated that outcome in advance, and only for the kinds of
		// operation the delegation names.
		const delegationStore = new DelegationStore(
			join(homedir(), ".pi-harness-runtime"),
		);
		// The runtime of the decisions of the session: a message that mixes
		// work and decisions carries more than one decision, and every one
		// of them is authorized on its own. The delegations of the user are
		// read here, so a delegation of the workspace covers the decision
		// it names.
		sharedState.decisionRuntime = new DecisionRuntime({
			workspace: delegationWorkspace(),
			delegations: () => delegationStore.list(delegationWorkspace()),
			now: () => Date.now(),
			// The state of the decisions is kept between two runs: a
			// decision that was dispatched is never dispatched again and
			// the window of the owner does not start again after a reload.
			persistence: new DecisionBundleStore(
				join(homedir(), ".pi-harness-runtime"),
			),
		});
		sharedState.delegatedApproval = new DelegatedApprovalRuntime({
			now: () => Date.now(),
			delegations: delegationStore,
			decisions: new ApprovalDecisionStore(
				join(homedir(), ".pi-harness-runtime"),
			),
			deliver: async () => ({ delivered: true, failures: [] }),
			onDecided: (request, decision) => {
				// The question of the request is closed as a timeout: the
				// deadline is not an answer of the human, so the callback
				// of the user answer must not fire and the agent must not
				// receive a "yes" that nobody sent. The one continuation of
				// the timeout is the one the runtime queues.
				const controller = sharedState.pqController;
				const expired = controller?.expireByTimeout?.(
					request.requestId,
					`delegated-timeout:${decision.outcome}`,
				);
				if (!expired) {
					logToFile(
						"[Approval]",
						`The deadline of ${request.requestId} was stale: the question is not the current one`,
					);
					return;
				}
				logQuestionTransition(request.requestId, "answered", "delegated-timeout");
				// The one path of the decision: the wait of the judge ends,
				// the countdown of the question is over, and the work
				// continues or pauses. It runs before the resume is queued.
				settlePendingDecision(
					request.requestId,
					decision.outcome,
					"delegated-timeout",
				);
			},
			resume: (request, decision) => {
				logToFile(
					"[auto-continue]",
					`The deadline of ${request.requestId} passed under the delegation ${
						decision.delegationId ?? "unknown"
					} - one resume is queued`,
				);
				// The user is told that the automatic continuation used the
				// configured default: a silent continuation would look
				// like a decision of the judge.
				void _nc
					?.notify("Info", {
						jobId: `delegated-timeout-${request.requestId}`,
						requirement: `The wait ended. The automatic continuation used your configured default (${
							decision.delegationId ?? "delegation"
						}): ${request.operation}.`,
					})
					.catch(() => {
						// The report is best effort: the continuation itself
						// does not depend on it.
					});
				sharedState.delegatedResume?.();
			},
			active: (request) => {
				const current = sharedState.pqController?.getCurrentQuestion?.();
				if (!current) return false;
				if (current.requestId !== request.requestId) return false;
				return current.state === "pending" || current.state === "evaluating";
			},
			paused: () =>
				(sharedState.todoContinuationController as any)?.isExplicitlyPaused?.() ===
				true,
			log: (message) => logToFile("[auto-continue]", message),
		});

		// Wire shared state for callback handlers
		sharedState.cancelWait = () => {
			waitLifecycle.cancel();
		};
		sharedState.updateAutoContinueStatus = updateAutoContinueStatus;

		// Update auto-continue status in TUI footer
		function showJevDecision(
			evaluation: import("./packages/jev-judge/dist/wait-lifecycle.js").WaitEvaluation,
			application?: JevApplicationState,
		): void {
			// The feedback of the judge owns the row from now on: the
			// countdown must not clear it when it stops.
			_countdownStatusOwned = false;
			_currentAutoContinueState = jevDecisionStatus(evaluation, application);
			_setAutoContinueStatus?.(_currentAutoContinueState);
			// The decisions of the message have their own line beside the
			// row of the judge: the row belongs to the judge, and the line
			// says what happened with every decision.
			showDecisionStatus();
		}

		/**
		 * Show the state of the decisions of the message.
		 *
		 * The line of the decisions is added to the row of the judge and
		 * never takes it away: the judge owns the row, and the decisions
		 * are told beside it.
		 */
		function showDecisionStatus(): void {
			const runtime = sharedState.decisionRuntime;
			if (!runtime) return;
			const line = decisionStatusLine(
				decisionStatusOf(runtime.current(), Date.now()),
			);
			if (!line) return;
			const base = _currentAutoContinueState
				? `${_currentAutoContinueState} | `
				: "";
			const statusText = `${base}${line}`;
			if (statusText === _currentAutoContinueState) return;
			_currentAutoContinueState = statusText;
			_setAutoContinueStatus?.(statusText);
		}

		/**
		 * The decision of the bundle that the judge answered.
		 *
		 * The question of the judge carries the id of the decision it is
		 * about, so the dispatch is recorded against the decision and not
		 * against the text of the question. The plan of the session is the
		 * fallback when the question is already gone.
		 */
		function decisionIdOfJudgeQuestion(
			requestId: string | undefined,
		): string | undefined {
			if (!requestId) return undefined;
			const question = sharedState.pqController?.getQuestion?.(requestId) as
				| { decisionId?: string }
				| undefined;
			if (question?.decisionId) return question.decisionId;
			return sharedState.decisionRuntime?.current()?.dispatch?.unitId;
		}

		/**
		 * Record the decision of the judge and show it.
		 *
		 * The record keeps three things apart: what the judge decided, why,
		 * and what happened to the action of the decision. The row of the
		 * footer shows the record; it is not the record.
		 */
		function recordJevDecision(
			evaluation: import("./packages/jev-judge/dist/wait-lifecycle.js").WaitEvaluation,
			application: JevApplicationState,
			options?: {
				requestId?: string;
				action?: string;
				detail?: string;
				/**
				 * The recommendation of the fallback of an unanswered
				 * review. It is kept beside the decision of the judge.
				 */
				recommendation?: ReviewFallbackRecommendation;
			},
		): JevDecisionRecord {
			const record = jevDecisions.record({
				requestId: options?.requestId ?? evaluation.requestId,
				outcome: jevDecisionOutcome(evaluation),
				reason:
					evaluation.error?.message ||
					evaluation.reasoning ||
					evaluation.policyApplied,
				action: options?.action ?? evaluation.selectedOption,
				recommendation: options?.recommendation,
				// The provenance of the option is a judgment of its own:
				// it says what the source recommended about the option
				// that was selected, which is not the recommendation of
				// the fallback about a missing answer.
				choice: jevChoiceProvenance(evaluation),
				application,
				detail: options?.detail,
			});
			showJevDecision(evaluation, application);
			return record;
		}

		/**
		 * The provenance of the option that a decision selected.
		 *
		 * It is empty when the decision selected no option, so the
		 * record of such a decision stays what it was.
		 */
		function jevChoiceProvenance(
			evaluation: import("./packages/jev-judge/dist/wait-lifecycle.js").WaitEvaluation,
		): JevChoiceProvenance | undefined {
			const option = evaluation.selectedOption;
			const kind = evaluation.optionRecommendation?.kind;
			if (!option && !kind) return undefined;
			return {
				option,
				index: evaluation.selectedOptionIndex,
				kind,
				condition: evaluation.optionRecommendation?.condition,
				preferenceApplied: evaluation.preferenceApplied,
			};
		}

		function updateAutoContinueStatus(
			state: keyof typeof AC_STATE_MESSAGES,
			requestId?: string,
			detail?: string,
		): void {
			const message = AC_STATE_MESSAGES[state];
			if (state === "IDLE") {
				// Only the row is cleared here: the countdown belongs to the
				// wait, not to the row. A settled continuation must not stop
				// the countdown of a question that the agent asked in the
				// same turn, and it must not blank its row either.
				if (!pendingCountdown.active) {
					_currentAutoContinueState = "";
					_setAutoContinueStatus?.(undefined);
				}
				return;
			}

			// Every row that this function sets belongs to its own state:
			// the countdown loses the ownership of the row, so its cleanup
			// does not clear a row that belongs to something else.
			_countdownStatusOwned = false;

			const parts = [`[${AC_STATE[state]}] ${message}`];
			if (requestId) parts.push(requestId);
			if (detail) parts.push(detail);
			const statusText = parts.join(" | ");

			// Only update if state changed (prevent flicker). The state is
			// kept even without a UI binding: a session that starts without
			// a TUI shows the current state as soon as the UI is there.
			if (statusText !== _currentAutoContinueState) {
				_currentAutoContinueState = statusText;
				_setAutoContinueStatus?.(statusText);
			}
		}

		/**
		 * Show the waiting state of the countdown in the dedicated row.
		 *
		 * The countdown owns the row while it waits: its cleanup clears
		 * the row, and a decision of the judge that replaces the row keeps
		 * it.
		 *
		 * The row names the request, not the remaining time: the shared
		 * row of the pending actions owns the countdown text.
		 */
		function showCountdownWaiting(requestId: string): void {
			updateAutoContinueStatus("WAITING", requestId);
			_countdownStatusOwned = true;
		}

		/**
		 * Clear the state of a wait.
		 *
		 * The moment the wait began and the marker of the question that
		 * was notified belong to the wait: a question that is closed must
		 * not keep the harness from noticing the same question again.
		 */
		function clearWaitState(): void {
			// The controller owns the wait: it releases the request, the
			// countdown and the timestamp in one move.
			waitLifecycle.cancel();
			_lastNotifiedQuestion = "";
		}

		/**
		 * Release a wait whose question is closed already.
		 *
		 * The state of the wait and the countdown of the wait die
		 * together: a live countdown without a wait draws a row for a
		 * question that is not waiting any more.
		 */
		function clearWait(): void {
			releaseWait({
				clearWaitState,
				stopCountdown: () => pendingCountdown.stop(),
			});
		}

		/**
		 * End the wait for a pending question.
		 *
		 * The countdown, the wait state and the pending question belong
		 * together: when one of them ends, the others end with it. A wait
		 * that outlives its question would let the judge decide about a
		 * question of a session that is gone.
		 */
		function endWait(reason: string): void {
			endPendingWait(reason, {
				currentQuestion: () => sharedState.pqController?.getCurrentQuestion?.(),
				expireQuestion: (requestId: string, why: string) =>
					sharedState.pqController?.expireByTimeout?.(requestId, why) === true,
				clearWaitState,
				stopCountdown: () => pendingCountdown.stop(),
				clearStatus: () => updateAutoContinueStatus("IDLE"),
				logTransition: (requestId: string, outcome: string, why: string) =>
					logQuestionTransition(requestId, outcome, why),
			});
		}
		// The module ends the wait of a session that ended, so the scope of
		// a session can be captured before this initializer ran.
		endWaitOfSession = endWait;

		// Capture UI context from session_start
		let settlementSession: object | undefined = {};
		pi.on("session_start", (_event, ctx) => {
			settlementSession = {};
			// The session of the runtime: the countdown of a question belongs
			// to the session that asked it.
			const sessionId = sessionIdOf(ctx);
			if (sessionId) {
				// The scope is captured by the module, so a reload that
				// misses the initializer of the extension still runs in the
				// scope of the session that starts.
				captureSessionScope(ctx, sessionId);
			} else {
				activeExtensionContext = ctx;
			}
			// The lifecycle of the handoff is owned by the module: the binding
			// of the extension starts it, and the delegation covers the case
			// that the binding did not run yet.
			startPlanHandoffLifecycle(pi, ctx);
			if (ctx.hasUI && ctx.ui) {
				_setAutoContinueStatus = ctx.ui.setStatus.bind(ctx.ui, "harness-auto-continue");
				// The pending actions of the session get their own row of the
				// footer: a blocked provider stays visible next to the other
				// statuses.
				setPendingActionsStatus = ctx.ui.setStatus.bind(
					ctx.ui,
					HARNESS_ACTIONS_STATUS_KEY,
				);
				// The pause of a request gets its own row too: a request that
				// did not progress has to be visible, with the reason and
				// the way out.
				setRequestStallStatus = ctx.ui.setStatus.bind(
					ctx.ui,
					REQUEST_STALL_STATUS_KEY,
				);
				// The wait of a recovery that has no room gets its own row:
				// a stopped recovery has to stay visible next to the other
				// statuses.
				setContextWaitStatus = ctx.ui.setStatus.bind(
					ctx.ui,
					CONTEXT_WAIT_STATUS_KEY,
				);
				// The notice of the pause needs the interface of the
				// session, which only exists while it runs.
				notifyRequestStall = ctx.ui.notify.bind(ctx.ui);
				pendingActionTicker.start();
				// A session without a TUI collected the state already: it is
				// shown as soon as the UI is there.
				if (_currentAutoContinueState) {
					_setAutoContinueStatus(_currentAutoContinueState);
				}
				// The row of the pause follows the state of the request that
				// is running.
				requestStallHost.sync();
			}

			// The chain of the trace starts with the session: a session
			// without a decision still has a start.
			recordSessionLifecycle(
				sessionLifecycleStarted
					? SESSION_DIAGNOSTIC_EVENTS.sessionResume
					: SESSION_DIAGNOSTIC_EVENTS.sessionStart,
			);
			sessionLifecycleStarted = true;
		});

			// Clear status and cancel background work on session shutdown
			pi.on("session_shutdown", () => {
				settlementSession = undefined;
				// The lifecycle of the handoff stops with the extension: the
				// delegation covers the case that the binding did not run.
				stopPlanHandoffLifecycle();

				// Cancel the auto-continue interval
				if (autoContinueTimer) {
					clearInterval(autoContinueTimer);
					autoContinueTimer = null;
				}

			// A restart does not survive in memory: the wait state and the
			// pending question are gone with the process. The question is
			// therefore closed explicitly, so the buttons of that request
			// do not stay open and look like a request that is still
			// waiting.
			endWait("session-ended");

			// Clear UI binding and status
			if (_setAutoContinueStatus) {
				_setAutoContinueStatus(undefined);
				_setAutoContinueStatus = null;
			}
			_currentAutoContinueState = "";

			// The pending actions die with the session: a restart does not
			// inherit a countdown or a blocked provider.
			pendingActionTicker.stop();
			pendingActions.clear();
			providerRecovery.clear();
			// The decisions die with the session: a restart does not inherit
			// a decision of another session.
			jevDecisions.clear();
			// The pending resumes die with the session: a restart does not
			// inherit a countdown, a blocked provider, or a resume that would
			// inject itself into the new session.
			providerRecoveryRuntime?.reset();
			setPendingActionsStatus?.(undefined);
			setPendingActionsStatus = null;
			// The chain of the trace ends with the session.
			recordSessionLifecycle(SESSION_DIAGNOSTIC_EVENTS.sessionEnd);
			activeSessionId = "";
			// The automatic retry of the diagnostics does not outlive the
			// session: the queue stays on the disk and the next process
			// continues it.
			disposeSessionDiagnostics();

			// Reset state
			_inferenceInProgress = false;
		});

		// Extract assistant message text and detect actual confirmation requests
		function extractAssistantText(msg: { role?: string; content?: string | Array<{ type?: string; text?: string }> } | undefined): string {
			if (!msg) return "";
			let content = "";
			if (typeof msg.content === "string") {
				content = msg.content;
			} else if (Array.isArray(msg.content)) {
				content = msg.content
					.filter((block): block is { type: "text"; text: string } =>
						block.type === "text" && typeof block.text === "string"
					)
					.map(block => block.text)
					.join("\n");
			}
			return content;
		}

		// Set up pending question callback to dispatch answers to Pi
		pqController.onUserAnswer((question, answer) => {
			logToFile("[PendingQuestion]", `User answered: ${answer} for question ${question.requestId}`);
			logQuestionTransition(question.requestId, "answered", answer);
			// The question is answered, so the wait is over. The wait state
			// is cleared here, after a successful resolution: a stale click
			// must never clear a valid pending wait. The wait and the
			// countdown of the wait are over with it.
			clearWait();
			updateAutoContinueStatus("IDLE");
			// Dispatch answer to Pi. The answer is the word of the human:
			// it reaches Pi through the harness, and the seam that sends it
			// remembers that it carries the words of the human.
			const message = answer === "yes" ? "yes" : "not yet";
			sendHumanMessage(pi, message, { deliverAs: "steer" });
		});

		/**
		 * Refuse a narrowly scoped deletion of a temporary path.
		 *
		 * The refusal is a local decision of the harness: the question is
		 * closed with the answer "No", the judge is never asked, and no
		 * human is interrupted. The agent is told the answer with a marked
		 * message of the harness, so the transcript shows a decision of the
		 * harness and not an answer of the human.
		 *
		 * A refusal is not a continuation: the unfinished work waits for an
		 * explicit resume of the human, exactly like the refusal of a
		 * human that answered "not yet".
		 */
		function refuseTemporaryDeletion(
			result: {
				questionText?: string;
				askType?:
					| "approval"
					| "choice"
					| "clarification"
					| "explicit_authorization"
					| "routine";
				alternatives?: string[];
				contextText?: string;
			},
			questionKind:
				| "routine"
				| "approval"
				| "choice"
				| "clarification"
				| "explicit",
		): void {
			const controller = sharedState.pqController;
			const question = controller?.createQuestion?.({
				text: result.questionText ?? "",
				sessionId: _sessionId,
				workspacePath: _piSessionCwd || "/",
				kind: questionKind,
				askType: result.askType,
				alternatives: result.alternatives,
				contextText: result.contextText,
				relevance: "temporary-path-deletion",
			});
			if (!question) {
				logToFile("[PendingQuestion]", "The local refusal has no question to close");
				return;
			}
			const closed = controller?.resolveLocally?.(
				question.requestId,
				"no",
				"temporary-path-deletion-refusal",
			);
			if (!closed) {
				logToFile(
					"[PendingQuestion]",
					"The local refusal did not close the question",
				);
				return;
			}
			// The question is answered, so the wait is over before it began.
			_lastNotifiedQuestion = result.questionText ?? "";
			logQuestionTransition(question.requestId, "refused", "temporary-path-deletion");
			clearWait();
			updateAutoContinueStatus("IDLE");
			sharedState.pendingCountdown?.stop();
			// A refusal never continues the work on its own. The refusal is
			// not a stop of the human: it waits for the approval of the
			// human, and a recovery of the provider waits with it.
			pauseWork("refusal");
			// The agent is told the answer: it must not delete anything.
			pi.sendMessage(
				buildLocalRefusalMessage({
					content: LOCAL_REFUSAL_ANSWER,
					reason: "temporary-path-deletion",
					rule: "temporary-path-deletion-refusal",
				}),
				{ deliverAs: "steer", triggerTurn: true },
			);
		}

		// Detect when agent asks for continuation
		pi.on("message_end", async (event) => {
			const msg = event.message as { role?: string; content?: string | Array<{ type?: string; text?: string }> } | undefined;
			if (!msg || msg.role !== "assistant") return;

			const content = extractAssistantText(msg);
			
			// Detect new work cycle: check if message contains tool usage
			// Tool calls indicate actual work being done, not just status replies
			const hasToolUsage = Array.isArray(msg.content) && 
				msg.content.some(
					(block) => block.type === "toolCall" || block.type === "tool_use",
				);

			// Leaked tool framing cannot ask the owner a question. A wait
			// created from it would block recovery of the same response.
			if (
				stoppedByOutputGuard() ||
				detectMalformedFraming({ text: content, hadToolCall: hasToolUsage }).detected
			) {
				return;
			}
			
			// Only reset completion deduplication when new work is detected
			// This prevents repeated notifications after informational replies
			if (hasToolUsage) {
				_completedNotifiedFor = null;
			}

			// The complete message is the context of the question: the
			// sentence that carries the question often leaves out what the
			// agent is really waiting for ("I need your OK before ...").
			const result = pqController.detectQuestion(content, { contextText: content });

			// The decisions of the message are planned beside the question:
			// a message that mixes work and decisions carries more than one
			// decision, and every one of them is authorized on its own. The
			// plan decides what happens with every decision, so a decision
			// that the request already authorizes never reaches the judge
			// and a blocked decision never holds the other decisions.
			const decisionRuntime = sharedState.decisionRuntime;
			if (decisionRuntime) {
				// The work spoke after a dispatch of the judge: the decision
				// was taken, and the next decision of the message may run.
				// The acknowledgement is what makes a dispatch a progress.
				const pending = decisionRuntime.pendingDispatch();
				if (pending) {
					decisionRuntime.acknowledge(pending.unitId);
					logToFile(
						"[jev-decision]",
						`The work acknowledged the decision ${pending.unitId}`,
					);
				}
				const decisions = pqController.detectDecisions(content, {
					contextText: content,
				});
				decisionRuntime.planOf({
					sessionId: _sessionId,
					generation: requestScopeTracker.generation,
					units: decisions.units,
					requestText: currentRequestText,
				});
				// The state of the decisions is visible beside the row of
				// the judge.
				showDecisionStatus();
			}

			// Only trigger if: we found a question AND it's different from last notification
			// Skip routine continuation questions - let Jev/todo controller decide
			// The question that the judge answers.
			//
			// A message that mixes work and decisions carries more than one
			// decision, and the single question of the controller is the
			// question of one of them. The judge answers the decision that
			// may run now: the decision of the question of the message when
			// the judge may answer it, and the decision that the bundle
			// dispatched otherwise. A decision that waits for the human never
			// becomes the question of the judge.
			const judgeQuestion = judgeQuestionOf(
				result.questionText,
				decisionRuntime ?? undefined,
			);
			// The question that is asked: the question of the message when it
			// is the question of the judge, and the text of the decision
			// otherwise.
			const questionText = judgeQuestion?.text ?? result.questionText;
			// The question of the message is asked once, and a decision is
			// dispatched once: the guard of the repetition sees the text of
			// the question that is asked.
			const questionIsTheDecision =
				judgeQuestion !== undefined &&
				judgeQuestion.text === result.questionText;
			if (
				(result.detected || judgeQuestion !== undefined) &&
				questionText &&
				questionText !== _lastNotifiedQuestion &&
				!isWaitingForUser()
			) {
				// Skip routine continuation - don't block automatic continuation
				if (
					result.isRoutine &&
					(judgeQuestion === undefined || questionIsTheDecision)
				) {
					logToFile("[auto-continue]", "Routine continuation detected, not blocking");
					return;
				}
				
				// Create question in controller
				const questionKind = judgeQuestion?.kind ?? result.kind ?? "approval";
				// A narrowly scoped deletion of a temporary path is refused
				// by the harness itself: the answer is always "No", so
				// neither the judge nor the human is asked. The deletion of
				// a temporary file is a chore of the human, not a decision
				// of the session.
				const temporaryDeletion = classifyTemporaryDeletionRequest(
					questionText,
				);
				if (temporaryDeletion.applies) {
					logToFile(
						"[PendingQuestion]",
						"The question asks for the deletion of a temporary path: it is refused locally",
					);
					refuseTemporaryDeletion(result, questionKind);
					return;
				}
				// A decision that nobody has to answer never reaches the
				// judge: when the question of the message carries a decision
				// that the request already authorizes, the work continues
				// through the ordinary path and nobody is asked.
				const suppressed = decisionRuntime?.suppressedBy(result.questionText);
				if (suppressed) {
					logToFile(
						"[PendingQuestion]",
						`The question carries a decision that nobody has to answer: ${suppressed.unitId}`,
					);
					return;
				}
				// A decision that waits for the human never reaches the judge
				// either: it stays open and visible in the status of the
				// decisions, and it never holds the decisions that may run.
				const decisionEntry = decisionRuntime?.entryFor(result.questionText);
				if (decisionEntry && decisionEntry.answer === "human") {
					logToFile(
						"[PendingQuestion]",
						`The question carries a decision that waits for the human: ${decisionEntry.unitId}`,
					);
					// The decision that may run now is still asked: a decision
					// that waits for the human never holds it.
					if (!judgeQuestion) return;
				}
				// The risk is about the action that is proposed, not about the
				// whole message: a message that talks about many things
				// carries words that have nothing to do with the action that
				// is proposed. The action is extracted from the message, and
				// a prohibition ("do not delete anything") does not count as
				// a proposal.
				const proposedAction = extractProposedAction(
					result.contextText,
					questionText,
				);
				// The action of the question is assessed on its own text: a
				// long message around it cannot push it out of the
				// assessment, and a negation of the message cannot govern
				// it.
				const questionAction = extractQuestionAction(questionText);
				const riskFacts = classifyQuestionRisk({
					kind: questionKind,
					askType: judgeQuestion?.askType ?? result.askType,
					text: questionText,
					proposedAction,
					questionAction,
				});
				// The state of the work decides whether the question belongs
				// to the request. It is read before the wait starts, because
				// the wait is the thing that must not start for a question
				// that nobody may answer by silence.
				//
				// The scope that was requested decides whether the question
				// is about that work: the wording of a question is not a
				// fact about what was asked for.
				const workContext = await currentWorkContext();
				const workState = workContext.work;
				_lastWorkState = workState;
				const relevance = questionRelevance({
					text: questionText,
					work: workState,
					scope: workContext.scope,
					action: questionAction,
					kind: questionKind,
				});
				// Keeping the question open and letting the judge answer it
				// are two decisions. The question stays open while the
				// request runs: it holds the continuation and the human can
				// answer it.
				const registration = jevWaitRegistration({
					relevance,
					work: workState,
				});
				if (!registration.register) {
					logToFile(
						"[auto-continue]",
						"The question is not registered:",
						registration.reason,
					);
					return;
				}
				const question = pqController.createQuestion({
					text: questionText,
					sessionId: _sessionId,
					workspacePath: _piSessionCwd || "/",
					kind: questionKind,
					askType: judgeQuestion?.askType ?? result.askType,
					alternatives: judgeQuestion?.alternatives ?? result.alternatives,
					contextText: result.contextText,
					relevance,
					// The countdown of the question is the countdown of the
					// decision it carries: the window of the owner ends
					// when the deadline of the decision ends.
					dueAt:
						judgeQuestion?.decision.deadlineAt === undefined
							? undefined
							: new Date(judgeQuestion.decision.deadlineAt),
					decisionId: judgeQuestion?.decision.unitId,
					risk: {
						requiresExplicitAuthorization: riskFacts.requiresExplicitAuthorization,
						destructive: riskFacts.destructive,
						reversible: riskFacts.reversible,
						external: riskFacts.external,
						signals: riskFacts.signals,
					},
				});
				
				logToFile("[PendingQuestion]", `Question created: ${question.requestId} - ${questionText?.slice(0, 50)}`);
				logQuestionTransition(question.requestId, "detected", judgeQuestion?.askType ?? result.askType ?? questionKind);
				// The alternatives are a separate link of the chain: the
				// question and the options it offers are two facts, and a
				// reader has to see both to know what was on the table.
				recordDecisionChain("options", {
					requestId: question.requestId,
					questionId: question.requestId,
					fields: optionFacts({
						askType: judgeQuestion?.askType ?? result.askType,
						askKind: questionKind,
						alternatives: judgeQuestion?.alternatives ?? result.alternatives,
					}),
				});

					_lastNotifiedQuestion = questionText;

					// Use question.requestId as the jobId for callback matching
					const questionJobId = question.requestId;

				// The wait starts here. The controller owns the question,
				// the moment it was asked and the countdown, so the
				// deadline of the decision and the deadline of the
				// countdown are the same moment. A question that replaces
				// this one invalidates the evaluation of this one.
				//
				// The wait counts down only when the judge may answer the
				// question: a question that offers work that was not asked
				// for stays open, but its silence decides nothing.
				const eligibility = jevWaitEligibility({
					relevance,
					work: workState,
				});
				if (eligibility.eligible) {
					waitLifecycle.begin({
						requestId: questionJobId,
						sessionId: _sessionId,
						kind: questionKind,
						askType: result.askType,
						text: result.questionText,
						contextText: result.contextText,
						alternatives: result.alternatives,
						relevance,
					});
					// The wait is scheduled: the deadline of the wait is
					// the deadline of the decision, and the trace names
					// the one canonical moment.
					recordDecisionChain("wait-scheduled", {
						requestId: questionJobId,
						questionId: questionJobId,
						fields: {
							deadlineAt: new Date(
								Date.now() + MIN_WAIT_MINUTES * 60_000,
							).toISOString(),
							elapsedMs: 0,
							reason: eligibility.eligible ? "eligible" : undefined,
						},
					});
				} else {
					logToFile(
						"[auto-continue]",
						"The question does not wait for an automatic decision:",
						eligibility.reason,
					);
				}

				// Get task context for additional info
				const taskContext = await getTaskContext().catch(() => ({ total: 0, completed: 0, remaining: [] as string[] }));

				// Build rich context message
				const waitMinutes = Math.round(waitLifecycle.waitedMinutes());
				const taskInfo = taskContext.total > 0
					? `Tasks: ${taskContext.completed}/${taskContext.total} done`
					: "No active tasks";
				const contextInfo = eligibility.eligible
					? `Waiting: ${waitMinutes}m | ${taskInfo}`
					: `Waiting for your answer | ${taskInfo}`;

				// Emit WaitingForUserInput to Telegram and LINE with the same
				// Yes/No actions. The canonical request ID is the correlation
				// key of the callback: a prefixed jobId would never match the
				// pending question and every click would be reported stale.
				// A choice question shows its alternatives: the human has to
				// see what the agent is choosing between.
				const options = result.alternatives && result.alternatives.length >= 2
					? `${result.questionText}\n\nOptions:\n${result.alternatives.map((alternative, index) => `${index + 1}. ${alternative}`).join("\n")}`
					: result.questionText;
				// A delegation of the user may cover the operation of this
				// question. The human is then told what happens without an
				// answer, and the deadline is watched for that decision.
				//
				// The delegation is checked against every operation the
				// question proposes: a question that asks for a commit and
				// a push is not covered by a delegation for a commit.
				//
				// The scope is the complete question. The action that is
				// extracted is shortened for the display, and a question
				// that is longer than that bound still proposes every
				// operation it names: classifying the shortened text would
				// drop the operations that lie behind the bound.
				const delegatedOperation = result.questionText ?? "";
				const delegatedKinds = questionScope(delegatedOperation);
				const delegatedKind =
					delegatedKinds.length > 0
						? operationKindFor(delegatedOperation)
						: undefined;
				const delegation = delegatedKinds.length > 0
					? sharedState.delegatedApproval?.delegationFor({
							kinds: delegatedKinds,
							workspace: delegationWorkspace(),
							// The operation is read with the scope: a
							// build is covered only when the workspace
							// really has that build.
							operation: delegatedOperation,
						})
					: undefined;
				// A build names the build that continues: the human is
				// told which build runs without their answer.
				const delegatedBuild =
					delegatedKinds.includes("build") && delegation
						? coveredBuildForm(delegatedOperation, delegationWorkspace())
						: undefined;
				const delegatedNotice = delegation
					? `If you do not answer within ${MIN_WAIT_MINUTES} minutes, I will continue under your configured authorization (${delegation.id}${delegatedBuild ? `: ${delegatedBuild}` : ""}).`
					: undefined;
				const requirement = delegatedNotice
					? `${options}\n\n${delegatedNotice}`
					: options;
				const notified = _nc?.notifyWithApproval("WaitingForUserInput", {
					jobId: questionJobId,
					questionId: questionJobId,
					questionKind: question.kind,
					requirement,
				}, {
					approveLabel: "Continue",
					rejectLabel: "Not yet",
				});
				if (delegation && delegatedKind) {
					// The window of a delegated question starts with the
					// delivery: a question that nobody was told about must
					// not consume the opportunity of the human to answer.
					const delivery = ((await notified?.catch((e) => {
						logToFile("[Notification]", "notifyWithApproval failed:", String(e));
						return [] as NotificationResult[];
					})) ?? []) as NotificationResult[];
					// The deadline is the one of the delivery: the human had
					// the window from the moment the message reached them.
					// The countdown of the question is moved to it, so the
					// row of the countdown and the decision of the
					// delegation cannot drift apart.
					const deadlineAt = Date.now() + MIN_WAIT_MINUTES * 60_000;
					pendingCountdown.rebase(questionJobId, deadlineAt);
					// The operation of the delegation is the action of the
					// question, and the text of the question when it names no
					// action: the delegation covers a named operation.
					const delegatedOperationText =
						questionAction ?? result.questionText ?? "";
					await sharedState.delegatedApproval?.open(
						{
							requestId: questionJobId,
							workspace: delegationWorkspace(),
							sessionId: _sessionId,
							generation: requestScopeTracker.generation,
							kind: delegatedKind,
							kinds: delegatedKinds,
							operation: delegatedOperationText,
							blocked: [delegatedOperationText],
							deadlineAt,
						},
						{
							delivered: delivery.some((entry) => entry.success),
							failures: delivery
								.filter((entry) => !entry.success)
								.map((entry) => entry.channel),
						},
					);
				} else {
					void notified?.catch((e) =>
						logToFile("[Notification]", "notifyWithApproval failed:", String(e)),
					);
				}
				logQuestionTransition(questionJobId, "notified", "waiting-for-user");

				// Also send context info as a follow-up message (not in error field)
				_nc?.notify("Info", {
					jobId: `info-${questionJobId}`,
					requirement: contextInfo,
				}).catch((e) => logToFile("[Notification]", "Info notification failed:", String(e)));
			}
		});

	// Track pending user prompts with debounce for queue-based task capture
	let pendingUserPromptCount = 0;
	let lastPromptTime = 0;
	let intakeTimer: ReturnType<typeof setTimeout> | null = null;
	let pendingPromptContents: string[] = []; // Accumulate batch prompt contents
	const PROMPT_WINDOW_MS = 2000; // 2 second debounce window

	// Capture our Pi session's cwd on session_start
	pi.on("session_start", async () => {
		try {
			_piSessionCwd = realpathSync(process.cwd());
			logToFile("[codex-trigger]", "Pi session cwd captured:", _piSessionCwd);

			// The automatic setup of the Codex bridge runs in the background:
			// it is the fallback for a machine whose Codex was missing at the
			// install time, and the session never waits for it.
			codexAutosetup.schedule();

			// --- Detect workspace environment ---
			try {
				const { formatEnvForAgent } = await import("./packages/contracts/dist/workspace-env.js");
				const envMessage = formatEnvForAgent(_piSessionCwd);
				logToFile("[WorkspaceEnv]", envMessage);
				sharedState.workspaceEnvMessage = envMessage;
			} catch (e) {
				logToFile("[WorkspaceEnv]", "Detection failed:", String(e));
			}

			// --- Measure the disk of the workspace ---
			// The measurement runs in the background: the startup of the
			// session never waits for the filesystem.
			startWorkspaceDiskSampler();

			// --- Drain pending greeting when Pi becomes active ---
			if (codexSessionState.pendingGreeting) {
				const pg = codexSessionState.pendingGreeting;
				// Check expiry (5 minutes)
				if (Date.now() - pg.timestamp > 5 * 60 * 1000) {
					logToFile("[codex-greeting]", "Pending greeting expired");
					codexSessionState.pendingGreeting = null;
				} else if (_piSessionCwd === pg.projectRoot) {
					// Roots match - send greeting with followUp mode
					const greetKey = `${_piSessionCwd}:${pg.sessionId}`;
					if (!codexSessionState.greetedSessions.has(greetKey)) {
						logToFile("[codex-greeting]", "Delivering pending greeting for:", pg.sessionId);
						try {
							await sendHarnessMessage(pi,
								`Codex opened in this workspace (session ${pg.sessionId.slice(0, 8)}...). Say hello briefly, then wait for the user's next instruction.`,
								{ deliverAs: "followUp" }
							);
							codexSessionState.greetedSessions.add(greetKey);
								} catch (err) {
									logToFile("[codex-greeting]", "Failed to deliver greeting:", String(err));
									// Keep pendingGreeting for retry - don't clear on failure
									return;
								}
							}
						codexSessionState.pendingGreeting = null;
						}
				}
			} catch {
				logToFile("[codex-greeting]", "Error in session_start greeting drain");
		}
	});

	// Detect user responses - track prompts for debounced task capture
		pi.on("message_start", async (event) => {
			const msg = event.message as { role?: string } | undefined;
			if (msg?.role === "user") {
				// Normalize content to string (handle array of text blocks)
				let content = "";
				const rawContent = (msg as { content?: string | Array<{ text?: string }> } | undefined)?.content;
				if (Array.isArray(rawContent)) {
					content = rawContent.map((c) => c.text ?? "").join("\n");
				} else if (typeof rawContent === "string") {
					content = rawContent;
				}

				// Skip harness-generated follow-ups (not real user prompts).
				// A message of the harness is not a request of the human,
				// and the work of a request is read from its text.
				const fromHarness = messageProvenance.originOf(content) === "harness";
				if (!fromHarness) {
					// The intent of the owner is the work to record. The
					// harness appends its own instructions to the text it
					// receives, and those instructions are not work of the
					// owner: the block of the harness is consumed and the
					// text around it is kept.
					const intent = ownerIntentOf(content).text;
					// A message with no intent of the owner carries no work:
					// it is empty, or it is a block of the harness. It is
					// consumed here, so it never enters the batch of the
					// intake and never asks for an item of the task list.
					if (intent.length === 0) {
						logToFile("[auto-continue]", "A message with no intent of the owner arrived and was consumed");
						return;
					}
					// A directive that carries nothing else is no new work:
					// it continues the request that runs. It is consumed
					// here, so it never enters the batch of the intake and
					// never asks for an item of the task list.
					if (isPureControlDirective(intent)) {
						logToFile("[auto-continue]", "A control directive arrived, the work of the request continues");
						return;
					}
					// The text of the request is what the reminder names,
					// and the steps of the request are read from it. The
					// request of the human is the work to record; a
					// message of the harness is not.
					currentRequestText = intent;
					const now = Date.now();
					// Reset batch if window expired
					if (now - lastPromptTime > PROMPT_WINDOW_MS) {
						pendingUserPromptCount = 0;
						pendingPromptContents = [];
					}
					pendingUserPromptCount++;
					pendingPromptContents.push(intent);
					lastPromptTime = now;
					logToFile("[auto-continue]", "User prompt arrived, pending count:", String(pendingUserPromptCount));

					// Clear any pending timer
					if (intakeTimer) {
						clearTimeout(intakeTimer);
						intakeTimer = null;
					}

					// Set debounce timer - evaluate after window expires
					if (taskIntakeController && todoContinuationController) {
						const intake = taskIntakeController;
						const controller = todoContinuationController;
						const capturedCount = pendingUserPromptCount;
						const capturedContents = [...pendingPromptContents];
						// The identity of the request is captured with the
						// scheduling: a request that is replaced while the
						// judge thinks is not the request of this judgment.
						const capturedIdentity = identityOfRequest();

						intakeTimer = setTimeout(async () => {
							// The capture happens for a batch of prompts and for
							// a single request that names more than one step.
							// The work of a request is more than one prompt:
							// a request that asks for two things asks for two
							// items of the task list.
							const steps = stepsOfRequest(
								capturedContents.join("\n"),
							);
							if (capturedCount > 1 || steps.length > 1) {
								pendingUserPromptCount = 0;
								pendingPromptContents = [];
								logToFile("[auto-continue]", "Multiple prompts in queue, evaluating for task capture");
								try {
									const combinedContent = capturedContents.join("\n---\n");
									const outcome = await captureRequestWork({
										controller: intake,
										coverage: coverageOfRequest,
										identity: capturedIdentity,
										currentIdentity: identityOfRequest,
										message: combinedContent,
										snapshot: () => controller.getSnapshot(),
									});
									if (outcome.sent) {
										logToFile("[auto-continue]", "Task capture sent:", outcome.reason);
									} else {
										logToFile("[auto-continue]", "Task capture skipped:", outcome.reason);
									}
								} catch (err) {
										logToFile("[auto-continue]", "Task intake error:", String(err));
									}
								}
							}, PROMPT_WINDOW_MS);
						}
					}
				// A message of the harness is not the activity of the human.
				// The judge reads the activity of the human to know whether the
				// human is there, and a reminder of the harness says nothing
				// about that.
				if (!fromHarness) {
					lastUserMessage = new Date();
				}
				const replyEffect = userReplyEffect({
					waiting: isWaitingForUser(),
					questionOpen: hasOpenQuestion(),
					fromHarness,
				});
				if (replyEffect !== "none") {
					// The user answered in Pi: the wait and the countdown of
					// the wait are over with it, and the question is closed
					// so that its buttons cannot inject a second answer.
					clearWait();
					updateAutoContinueStatus("IDLE");
					// Cancel pending question on user response
					// (User answered via Pi instead of button)
					sharedState.pqController?.cancel("User responded via Pi");
					if (isRejection(content)) {
						// The reply declines the proposal. The work must not
						// continue behind a decline: the pause is explicit,
						// so nothing but an explicit resume directive clears
						// it.
						pauseWork("user");
						// The user took over: a pending resume of the provider
						// would inject itself against the decline.
						providerRecoveryRuntime?.cancel();
						logToFile(
							"[auto-continue]",
							"The reply declined the proposal; the work is paused",
						);
					} else if (replyEffect === "cancelled-question") {
						// Closing the question is not an authorization: the
						// work that waits for an answer stays paused, also
						// when the reply declines the proposal. Only an
						// explicit resume directive continues the work - an
						// acknowledgment ("okay", "yes") never does.
						logToFile(
							"[auto-continue]",
							"The reply closed the question; the work stays paused until it is resumed explicitly",
						);
					} else {
						logToFile(
							"[auto-continue]",
							"The reply closed the question and ended the wait",
						);
					}
				}
			}
		});

		// Periodic check for auto-continue decision

		/**
		 * The evaluation of the pending question.
		 *
		 * The controller owns the lifecycle of the wait; this function is
		 * the evaluation itself: it asks the judge once and returns the
		 * result. The application of the outcome happens in the caller, so
		 * a result that belongs to a question that is gone never reaches
		 * the work.
		 */
		const evaluatePendingQuestion = async (
			request: {
				requestId: string;
				sessionId: string;
				kind?: string;
				askType?: string;
				text?: string;
				contextText?: string;
				alternatives?: string[];
			},
			waitedMs: number,
		): Promise<import("./packages/jev-judge/dist/wait-lifecycle.js").WaitEvaluation> => {
			// The one elapsed time: the wait that the controller measured
			// from the moment the question was asked.
			const waitMinutes = waitedMs / 60000;
			// Use same hash algorithm as detection
			const questionHash = _lastNotifiedQuestion
				? Math.abs(_lastNotifiedQuestion.split("").reduce((a, c) => {
						a = ((a << 5) - a) + c.charCodeAt(0);
						return a & a;
					}, 0)).toString(36)
				: "";

			// Update status to checking
			updateAutoContinueStatus("CHECKING", questionHash);
			try {
				// Mark inference as in progress to prevent overlap
				_inferenceInProgress = true;

				const judge = new mod.AutoContinueJudge({
					providers: jevProviders,
					proceedThreshold: 0.7,
					maxWaitMinutes: 30,
				});

				// Get task context from local todo controller (not bd)
				const snapshot = await (todoContinuationController?.getSnapshot() ?? Promise.resolve({ items: [] }));
				// An item whose final tier is still pending is NOT done, even when
				// it is already marked completed. The judge must see it as
				// remaining work, otherwise the session ends on a false
				// completion.
				const pendingFinalTier = validationLedger
					? snapshot.items.filter((item) => validationLedger?.isFinalTierPending(item))
					: [];
				const pendingFinalTierIds = new Set(pendingFinalTier.map((item) => item.id));
				if (pendingFinalTier.length > 0) {
					logToFile(
						"[auto-continue]",
						"Final tier still pending for:",
						pendingFinalTier.map((item) => `${item.id}:${item.subject}`).join(", "),
					);
				}
				const taskContext = {
					completed: snapshot.items
					.filter((item: { id?: number; status?: string; subject?: string }) =>
						item.status === "completed" && !(item.id !== undefined && pendingFinalTierIds.has(item.id)))
					.map((item: { status?: string; subject?: string }) => item.subject ?? ""),
					remaining: snapshot.items
					.filter((item: { id?: number; status?: string; subject?: string }) =>
						item.status !== "completed" || (item.id !== undefined && pendingFinalTierIds.has(item.id)))
					.map((item: { status?: string; subject?: string }) => item.subject ?? ""),
					total: snapshot.items.length,
				};

				// Guard against empty task list AND no pending questions
				const hasPendingQuestion = sharedState.pqController?.hasPendingQuestion() ?? false;
				if (taskContext.total === 0 && !hasPendingQuestion) {
					logToFile("[auto-continue]", "No tasks and no pending questions, skipping auto-continue check");
					_inferenceInProgress = false;
					// There is nothing to decide about: the work has no task
					// and no question. The wait ends with it, and no decision
					// is made: a decision would claim that a human is
					// needed, and nobody is. The controller releases the
					// wait, so the result of this evaluation is discarded as
					// stale and the work is not paused.
					waitLifecycle.cancel();
					// The countdown is over with the wait.
					updateAutoContinueStatus("IDLE");
					return {
						outcome: "wait",
						reasoning: "there is no task and no pending question to decide about",
						policyApplied: "nothing-to-decide",
					};
				}

				// The question Jev has to decide about. Without it Jev only
				// sees progress, not what the agent asked permission to do.
				const pendingQuestion = sharedState.pqController?.getCurrentQuestion?.();
				// The risk facts of the proposed action. They are recorded
				// with the question; a question without them is classified
				// again, so the safeguards never run on missing facts.
				const riskFacts = pendingQuestion
					? pendingQuestion.requiresExplicitAuthorization !== undefined
						? {
								requiresExplicitAuthorization:
									pendingQuestion.requiresExplicitAuthorization,
								destructive: pendingQuestion.destructive ?? false,
								reversible: pendingQuestion.reversible ?? true,
								external: pendingQuestion.external ?? false,
							}
						: classifyQuestionRisk({
								kind: pendingQuestion.kind,
								askType: pendingQuestion.askType,
								text: pendingQuestion.questionText,
								proposedAction: extractProposedAction(
									pendingQuestion.contextText,
									pendingQuestion.questionText,
								),
								questionAction: extractQuestionAction(
									pendingQuestion.questionText,
								),
							})
					: undefined;
				// The question of the request that was evaluated. The request
				// owns it: the evaluation belongs to that request, not to
				// whatever question happens to be current.
				const questionContext = {
					requestId: request.requestId,
					text: pendingQuestion?.questionText ?? request.text ?? "",
					kind: (pendingQuestion?.kind ?? request.kind ?? "approval") as
						| "routine"
						| "approval"
						| "choice"
						| "clarification"
						| "explicit",
					askType: (pendingQuestion?.askType ?? request.askType) as
						| "approval"
						| "choice"
						| "clarification"
						| "explicit_authorization"
						| "routine"
						| undefined,
					alternatives: request.alternatives ?? pendingQuestion?.alternatives,
					contextText: request.contextText ?? pendingQuestion?.contextText,
					proposedAction: extractProposedAction(
						request.contextText ?? pendingQuestion?.contextText,
						request.text ?? pendingQuestion?.questionText,
					),
					requiresExplicitAuthorization: riskFacts?.requiresExplicitAuthorization,
					destructive: riskFacts?.destructive,
					external: riskFacts?.external,
					reversible: riskFacts?.reversible,
				};

				const decisionContext = {
					question: questionContext,
					currentTask: taskContext.remaining[0],
					completionRatio:
						taskContext.total > 0
							? taskContext.completed.length / taskContext.total
							: 0,
					totalTasks: taskContext.total,
					completedTasks: taskContext.completed.length,
					blockers: [] as string[],
					nextTasks: taskContext.remaining.slice(0, 5),
					validationStatus:
						pendingFinalTier.length > 0
							? `${pendingFinalTier.length} final tier(s) pending`
							: "no pending final tier",
					waitedMinutes: Math.round(waitMinutes),
					deadlineMinutes: MIN_WAIT_MINUTES,
					lastUserActivity: lastUserMessage || undefined,
				};

				const taskState = mod.createTaskState(
					taskContext.completed,
					taskContext.remaining,
					lastUserMessage || undefined,
					new Date(Date.now() - waitMinutes * 60000),
					decisionContext,
					// The wait is measured from the moment the question was
					// asked: the evaluation and the countdown see one time.
					{ questionAskedAt: new Date(Date.now() - waitedMs) },
				);

					logQuestionTransition(request.requestId, "eligible", `waited ${Math.round(waitMinutes)}m`);
				// The deadline was reached: the wait is over and the
				// evaluation starts. The elapsed time is the one the
				// controller measured from the moment the question was
				// asked.
				recordDecisionChain("deadline-reached", {
					requestId: request.requestId,
					questionId: request.requestId,
					fields: {
						elapsedMs: waitedMs,
						deadlineAt: new Date(
							Date.now() + MIN_WAIT_MINUTES * 60_000,
						).toISOString(),
					},
				});
				recordDecisionChain("evaluation-started", {
					requestId: request.requestId,
					questionId: request.requestId,
					fields: { elapsedMs: waitedMs },
				});

				const decision = await judge.decide(taskState);
				logQuestionTransition(request.requestId, "jev-outcome", decision.outcome ?? decision.action);
				// The result of the evaluation: what the judge picked, how
				// sure it was, and which rule decided. The recommendation
				// of the source, the rule of the code and the outcome stay
				// apart.
				recordDecisionChain("evaluation-result", {
					requestId: request.requestId,
					questionId: request.requestId,
					fields: evaluationFacts(decision),
				});
				// The policy of the code changed the outcome of the model:
				// that is a link of its own, because it is the rule that
				// decided and not the model.
				if (decision.policyApplied) {
					recordDecisionChain("policy-override", {
						requestId: request.requestId,
						questionId: request.requestId,
						fields: {
							policyRule: decision.policyApplied,
							outcomeAfter: decision.outcome ?? decision.action,
						},
					});
				}

				// The typed outcome of the decision. The action is the
				// fallback for a judge that does not know the outcome yet.
				let outcome = decision.outcome;
				if (!outcome) {
					if (decision.action === "proceed") outcome = "approve";
					else if (decision.action === "proceed_with_caution") outcome = "proceed_with_caution";
					else if (decision.action === "reject") outcome = "reject";
					else outcome = "wait";
				}

				// The evaluation is done. The controller decides whether the
				// result still belongs to the question that waits: a result
				// of an answered or replaced question is discarded there.
				return {
					outcome,
					selectedOption: decision.selectedOption,
					// The position of the option travels with the decision:
					// the letter of the option is derived from the place
					// of the option, never from the text of it.
					selectedOptionIndex: decision.selectedOptionIndex,
					// The provenance of the recommendation travels with the
					// decision: the status has to be able to say WHY the
					// option was selected, and the rule that selected it.
					optionRecommendation: decision.optionRecommendation,
					preferenceApplied: decision.preferenceApplied,
					scope: decision.scope,
					reasoning: decision.reasoning,
					policyApplied: decision.policyApplied,
					riskLevel: decision.riskLevel,
					error: decision.evaluationError,
				};
			} catch (error) {
				// The evaluation failed. That is an error, not a decision:
				// nothing was decided, the question stays open and the work
				// is not continued.
				_inferenceInProgress = false;
				logToFile("[auto-continue]", "The evaluation of the question failed:", oneLineError(error));
				// A failed evaluation is an error, not a decision: the
				// question stays open and the work is not continued.
				recordDecisionChain("evaluation-error", {
					requestId: request.requestId,
					questionId: request.requestId,
					fields: dispatchFacts("failed", "provider", oneLineError(error)),
				});
				return {
					outcome: "wait",
					reasoning: "",
					error: {
						kind: "provider",
						message: error instanceof Error ? error.message : String(error),
					},
				};
			}
		};

		/**
		 * Ask the human about the refusal of the judge.
		 *
		 * The refusal of the judge is a recommendation, and the human
		 * decides with the buttons of the escalation. When no channel
		 * accepts the message, the work stays visibly blocked and the
		 * harness never claims that the human was notified.
		 */
		const escalateJevRejection = async (input: {
			originalRequestId: string;
			action: string;
			reason: string;
			/**
			 * True when the work was already paused before the refusal.
			 *
			 * A pause of the user is not the pause of the refusal: the
			 * approval of the human releases the action, but it does not
			 * clear a pause the user set with a "stop".
			 */
			pausedBefore?: boolean;
			/**
			 * The epoch of the pause that the refusal set.
			 *
			 * A pause that comes after it belongs to somebody else, and the
			 * approval of the human must not clear it.
			 */
			pauseEpoch?: number;
		}): Promise<void> => {
			const runtime = sharedState.jevRejectionEscalation;
			if (!runtime) {
				logToFile(
					"[auto-continue]",
					"The escalation runtime is not ready - the work stays blocked",
				);
				return;
			}
			try {
				// The work that remains is named in the message: the human
				// has to know what stays blocked and what may continue.
				const read = await requestScopeTracker.read();
				const open = (read.items ?? [])
					.filter((item) => item.status !== "completed")
					.map((item) => item.subject)
					.filter((subject): subject is string => Boolean(subject));
				const result = await runtime.escalate({
					originalRequestId: input.originalRequestId,
					sessionId: _sessionId,
					generation: requestScopeTracker.generation,
					workspace: _piSessionCwd || "/",
					task: open[0],
					action: input.action,
					reason: input.reason,
					blocked: [input.action],
					independentWork: open.length
						? `the remaining work (${open.slice(0, 3).join(", ")}) may continue`
						: undefined,
					pausedBefore: input.pausedBefore,
					pauseEpoch: input.pauseEpoch,
				});
				if (result.reused) {
					// The question was already asked for this request. The
					// human is asked once: the state of the work is the
					// state of that question.
					if (result.state.status === "blocked") {
						registerBlockedEscalation(
							input.originalRequestId,
							result.state.failures.map((failure) => failure.channel),
						);
					}
					logToFile(
						"[auto-continue]",
						`The escalation of ${input.originalRequestId} was already asked (${result.state.status}) - it is not asked again`,
					);
					return;
				}
				if (result.deliveredAtLeastOne) {
					// The human has the buttons: the local row of a delivered
					// refusal is not needed any more.
					pendingActions.remove(jevEscalationActionId(input.originalRequestId));
					logToFile(
						"[auto-continue]",
						`The escalation of ${input.originalRequestId} was delivered - the work stays blocked until the human answers`,
					);
					return;
				}
				// Nobody was told: the work stays visibly blocked, and the row
				// says what to do. The escalation was asked again a bounded
				// number of times with the same question, so the human is never
				// asked twice.
				registerBlockedEscalation(
					input.originalRequestId,
					result.state.failures.map((failure) => failure.channel),
				);
				logToFile(
					"[auto-continue]",
					`The escalation of ${input.originalRequestId} was NOT delivered - the work stays blocked until the human answers`,
				);
			} catch (error) {
				logToFile(
					"[auto-continue]",
					"The escalation of the refusal failed:",
					oneLineError(error),
				);
			}
		};

		/**
		 * The question of a request, as the fallback sees it.
		 */
		interface FallbackQuestion {
			/** The identity of the question: its own request id. */
			requestId?: string;
			/** The state of the question ("pending", "evaluating", ...). */
			state?: string;
			questionText?: string;
			contextText?: string;
			kind?: string;
			askType?: string;
			requiresExplicitAuthorization?: boolean;
			destructive?: boolean;
			reversible?: boolean;
			external?: boolean;
		}

		/**
		 * The risk facts of the action a question is about.
		 *
		 * The facts that the question carries are used as they are. A
		 * question without them is classified again, so a missing fact
		 * never becomes a benign one.
		 */
		function reviewFallbackRisk(
			question: FallbackQuestion | undefined,
		): ReviewRiskFacts {
			if (!question) {
				return {
					known: false,
					requiresExplicitAuthorization: false,
					destructive: false,
					reversible: true,
					external: false,
					sensitive: false,
				};
			}
			if (question.requiresExplicitAuthorization !== undefined) {
				return {
					known: true,
					requiresExplicitAuthorization: question.requiresExplicitAuthorization,
					destructive: question.destructive ?? false,
					reversible: question.reversible ?? true,
					external: question.external ?? false,
					sensitive: false,
				};
			}
			const facts = classifyQuestionRisk({
				kind: question.kind,
				askType: question.askType,
				text: question.questionText,
				proposedAction: extractProposedAction(
					question.contextText,
					question.questionText,
				),
				questionAction: extractQuestionAction(question.questionText),
			});
			return {
				known: true,
				requiresExplicitAuthorization: facts.requiresExplicitAuthorization,
				destructive: facts.destructive,
				reversible: facts.reversible,
				external: facts.external,
				sensitive: false,
			};
		}

		/**
		 * The ownership of the decision of the fallback.
		 *
		 * The decision belongs to a request, to a question and to a
		 * session. The facts of the request are read asynchronously, so
		 * the ownership is captured before that read and compared after
		 * it: a decision that was made for a question that no longer
		 * waits is a stale decision.
		 */
		function fallbackOwnership(
			requestId: string | undefined,
			question: FallbackQuestion | undefined,
		): ReviewFallbackOwnership {
			return {
				sessionId: _piSessionId || activeSessionId,
				requestId,
				questionRequestId: question?.requestId,
				questionOpen: Boolean(
					question && isQuestionOpen({ state: question.state ?? "" }),
				),
				paused: Boolean(
					(
						sharedState.todoContinuationController as
							| { isExplicitlyPaused?: () => boolean }
							| undefined
					)?.isExplicitlyPaused?.(),
				),
			};
		}

		/**
		 * The facts of a review that nobody answered.
		 *
		 * Every fact that cannot be read stays unknown: an unknown fact
		 * never becomes a benign one, and the fallback waits when it does
		 * not know.
		 */
		async function reviewFallbackFacts(
			requestId: string | undefined,
			question: FallbackQuestion | undefined,
		): Promise<ReviewFallbackFacts> {
			const snapshot = await readRequestWorkSnapshot();
			const ledger = validationLedger;
			const validationOf = (
				todo: LifecycleTodo,
			): TodoValidationState | undefined => {
				let state: ReturnType<
					NonNullable<typeof ledger>["stateFor"]
				> | undefined;
				try {
					state = ledger?.stateFor(
						todo as import("./packages/jev-judge/dist/todo-provider.js").TodoItem,
					);
				} catch {
					// A ledger that throws is a ledger that cannot be read:
					// the state of this Todo is unknown, not absent.
					return undefined;
				}
				// The adapter keeps what decides: the status of the tier
				// that counts and the defect of an incomplete plan. A plan
				// that requires a final tier and declares none therefore
				// never reads as a passed validation.
				return validationStateOfTodo(state);
			};
			return gatherReviewFallbackFacts({
				requestId: requestId ?? "",
				questionText: question?.questionText,
				// The instruction of the human is the scope of the
				// request: a requirement that lives in it belongs to it.
				requestInstruction: messageProvenance.lastHumanText(),
				risk: reviewFallbackRisk(question),
				snapshot,
				validationAvailable: Boolean(ledger),
				validationOf,
				authorized: true,
				paused: Boolean(
					(
						sharedState.todoContinuationController as
							| { isExplicitlyPaused?: () => boolean }
							| undefined
					)?.isExplicitlyPaused?.(),
				),
				waitedMinutes: waitLifecycle.waitedMinutes(),
			});
		}

		/**
		 * The row of the footer for a recommendation.
		 *
		 * The row names the recommendation and what happened to it. It is
		 * a view of the record, not the record.
		 */
		function showReviewFallbackStatus(
			assessment: ReviewFallbackAssessment,
			application: "dispatched" | "applied" | "blocked" | "failed",
		): void {
			_currentAutoContinueState = reviewFallbackStatusLabel({
				recommendation: assessment.recommendation,
				application,
				reason: assessment.reason,
			});
			_setAutoContinueStatus?.(_currentAutoContinueState);
		}

		/**
		 * Apply the recommendation of an unanswered review.
		 *
		 * The recommendation is applied once: the record keeps the
		 * recommendation, its reason and what happened to it, and the steer
		 * that carries the action reaches the host. A steer that does not
		 * reach the host is a failure and never a continuation.
		 *
		 * The question stays open: nobody answered it, so the human can
		 * still answer it, and the action it asks about stays blocked.
		 */
		async function applyReviewFallback(
			assessment: ReviewFallbackAssessment,
			evaluation: import("./packages/jev-judge/dist/wait-lifecycle.js").WaitEvaluation,
			requestId: string | undefined,
			questionText: string | undefined,
			openTodos: number,
			ownership: ReviewFallbackOwnership,
		): Promise<void> {
			// The ownership is checked once more, right before the
			// application: the decision belongs to the question that is
			// still waiting for an answer, and to nothing else.
			const verdict = compareFallbackOwnership(
				ownership,
				fallbackOwnership(
					requestId,
					sharedState.pqController?.getCurrentQuestion?.(),
				),
			);
			if (!verdict.current) {
				logToFile(
					"[auto-continue]",
					`The fallback of the review was discarded before it was applied: ${verdict.reason}`,
				);
				return;
			}
			logQuestionTransition(requestId, "decided", assessment.recommendation);
			const decision = recordJevDecision(evaluation, "decided", {
				requestId,
				detail: assessment.reason,
				recommendation: assessment.recommendation,
			});
			const steer =
				assessment.recommendation === "close_candidate"
					? reviewClosureSteer({ assessment, questionText })
					: reviewContinuationSteer({ assessment, questionText, openTodos });
			// The dispatch is three links of the chain: it was queued, it
			// reached the host, or it failed. A reader must never have to
			// guess which of the three happened.
			recordDecisionChain("dispatch-queued", {
				requestId,
				questionId: requestId,
				fields: dispatchFacts("dispatched", assessment.recommendation),
			});
			try {
				sendHarnessMessage(pi, steer, { deliverAs: "steer" });
			} catch (error) {
				const detail = error instanceof Error ? error.message : String(error);
				jevDecisions.mark(decision, "failed", detail);
				showReviewFallbackStatus(assessment, "failed");
				recordDecisionChain("dispatch-failed", {
					requestId,
					questionId: requestId,
					fields: dispatchFacts("failed", undefined, detail),
				});
				throw error;
			}
			jevDecisions.mark(decision, "dispatched");
			showReviewFallbackStatus(assessment, "dispatched");
			recordDecisionChain("dispatch-sent", {
				requestId,
				questionId: requestId,
				fields: dispatchFacts("dispatched"),
			});
			clearWait();
			_continuation.begin();
		}

		/**
		 * Apply the decision of the judge.
		 *
		 * The decision belongs to the request that was evaluated: the
		 * controller stamps that identity on the result, and the result is
		 * applied only while it is the request that waits. The question
		 * itself may have been answered in the meantime, and then the
		 * decision is discarded.
		 */
		const applyWaitDecision = async (
			evaluation: import("./packages/jev-judge/dist/wait-lifecycle.js").WaitEvaluation,
		): Promise<void> => {
			// The decision belongs to the request it was evaluated for.
			//
			// The controller stamps that identity on the result. A decision
			// of a question that was answered, replaced or cancelled in the
			// meantime belongs to a question that is gone: it must not
			// resolve, continue, pause or clear anything. The question that
			// is current now is a different one and owns its own wait.
			if (!waitLifecycle.ownsEvaluation(evaluation)) {
				logToFile(
					"[auto-continue]",
					"The decision belongs to a question that is gone - discarding it",
				);
				return;
			}
			// The decision is checked once more: the work of the question can
			// be done while the judge was thinking. A decision about an
			// obsolete question steers nothing, pauses nothing and resolves
			// nothing.
			const eligibility = await currentWaitEligibility();
			// The ownership is checked again after the await: the question
			// may have been answered, replaced or cancelled while the work
			// was read, and then the decision belongs to a question that is
			// gone. It must not pause the work of a newer question.
			if (!waitLifecycle.ownsEvaluation(evaluation)) {
				logToFile(
					"[auto-continue]",
					"The question was replaced while the decision was checked - discarding the decision",
				);
				return;
			}
			if (!eligibility.eligible) {
				logToFile(
					"[auto-continue]",
					"The question is no longer eligible - discarding the decision:",
					eligibility.reason,
				);
				return;
			}
			const outcome = evaluation.outcome;
			const requestId = evaluation.requestId;
			const waitMinutes = waitLifecycle.waitedMinutes();
			const pendingQuestion = sharedState.pqController?.getCurrentQuestion?.();
			const questionText = pendingQuestion?.questionText;
			const reasoning = evaluation.reasoning;

			// Check if question was explicitly rejected - don't auto-continue after "Not yet"
			if (sharedState.pqController?.isResolved()) {
				const resolution = sharedState.pqController?.getResolution();
				if (resolution === "no") {
					logToFile("[auto-continue]", "Question was rejected - not auto-continuing");
					updateAutoContinueStatus("IDLE");
					return;
				}
			}

			if (outcome === "wait") {
				// The fallback of the review.
				//
				// The judge asked for a human. Before the work pauses
				// forever, the missing answer is assessed: a courtesy
				// review that nobody answered does not have to block the
				// authorized work, and a request whose work is complete and
				// validated can propose the closure of its issue. A
				// required review, a serious action or missing evidence
				// still waits, and the missing decision is named.
				// The ownership of the decision is captured before the
				// facts are read.
				const ownership = fallbackOwnership(requestId, pendingQuestion);
				const fallback = assessReviewFallback(
					await reviewFallbackFacts(requestId, pendingQuestion),
				);
				// The ownership is compared again after the read of the
				// facts: the human may have answered the question, the
				// question may have been replaced, the work may have been
				// paused or the session may have changed while the facts
				// were read. A stale decision steers nothing, proposes no
				// closure and clears no wait.
				const verdict = compareFallbackOwnership(
					ownership,
					fallbackOwnership(
						requestId,
						sharedState.pqController?.getCurrentQuestion?.(),
					),
				);
				if (!verdict.current) {
					logToFile(
						"[auto-continue]",
						`The fallback of the review was discarded: ${verdict.reason}`,
					);
					return;
				}
				logToFile(
					"[auto-continue]",
					`The fallback of the review (${Math.round(waitMinutes)}m waited): ${fallback.recommendation}`,
					fallback.reason,
					...(fallback.blocker ? [`blocker: ${fallback.blocker}`] : []),
				);
				if (fallback.recommendation !== "wait_required") {
					const openTodos = fallback.evidence.openTodos;
					await applyReviewFallback(
						fallback,
						evaluation,
						requestId,
						questionText,
						openTodos,
						ownership,
					);
					return;
				}
				// The decision asks for a human. The work pauses: the
				// evaluation does not run again, and the question stays open
				// so the human can still answer it.
				logToFile(
					"[auto-continue]",
					`Jev needs a human (${Math.round(waitMinutes)}m waited): ${logReasoning(reasoning)}`,
				);
				logQuestionTransition(
					requestId,
					"wait",
					evaluation.policyApplied ?? "human-required",
				);
				// The pause belongs to the question: the answer of that
				// question releases it, and the work is not stopped by the
				// human.
				pauseWork("question", requestId);
				// The wait is over: the work is paused until a human answers.
				clearWait();
				// The record keeps the decision, its reason and the blocker
				// of the fallback: the action of the decision waits for the
				// human, so it is blocked.
				recordJevDecision(evaluation, "blocked", {
					requestId,
					detail: fallback.blocker,
					recommendation: fallback.recommendation,
				});
				// The row names the decision that is missing, so a reader
				// knows what a human has to answer.
				showReviewFallbackStatus(fallback, "blocked");
				if (requestId) {
					void notifyJevHumanRequired({
						question: { requestId, text: questionText ?? "Please answer the pending question.",
							kind: pendingQuestion?.kind, alternatives: pendingQuestion?.alternatives },
						// The notification names what is missing: the reason of
						// the judge and the blocker of the fallback together,
						// so the human knows what a decision has to change.
						evaluation: {
							...evaluation,
							reasoning: [evaluation.reasoning, fallback.blocker]
								.filter((part): part is string => Boolean(part))
								.join("; "),
						},
						isCurrent: () => {
							const current = sharedState.pqController?.getCurrentQuestion?.();
							return ownsQuestion(current, requestId) && isQuestionOpen(current);
						},
						deliver: async (question, text) => ((await _nc?.notifyWithApproval("WaitingForUserInput", {
							jobId: question.requestId, questionId: question.requestId,
							questionKind: question.kind, requirement: text,
						}, { approveLabel: "Continue", rejectLabel: "Not yet" })) ?? []) as NotificationResult[],
						onFailure: (message) => {
							logToFile("[auto-continue]", message);
							// The record keeps the reason of the blocked
							// action: the notification did not reach the
							// channel the question waits for.
							jevDecisions.markApplication(requestId, "blocked", message);
							showJevDecision({ ...evaluation, reasoning: `${message}; answer in this session` });
						},
					});
				}
				return;
			}

			// Close the question with the Jev decision. The buttons of
			// that request ID become stale and no synthetic user answer is
			// injected: nobody clicked anything.
			//
			// A failed close means the request is no longer pending: a
			// human answered while Jev was still evaluating. The human
			// answer wins, so the stale decision is discarded and no
			// continuation steer is sent.
			const closed = requestId
				? sharedState.pqController?.resolveByJev?.(
						requestId,
						outcome,
						reasoning,
						{
							selectedOption: evaluation.selectedOption,
							selectedOptionIndex: evaluation.selectedOptionIndex,
							scope: evaluation.scope,
							reasoning,
						},
					) === true
				: false;
			const application = mod.decideOutcomeApplication(outcome, closed);

			if (application === "discard") {
				logToFile(
					"[auto-continue]",
					"Question is no longer pending - discarding the stale Jev decision",
				);
				// The wait state belongs to the captured question: a
				// newer question keeps its own wait.
				if (waitBelongsToRequest(requestId)) {
					// The stale decision is discarded: the wait and
					// the countdown of the wait are over with it.
					clearWait();
					updateAutoContinueStatus("IDLE");
				} else {
					logToFile(
						"[auto-continue]",
						"A newer question is active - keeping its wait state",
					);
				}
				return;
			}

			if (application === "pause") {
				// Jev refused the proposed action. The question is
				// closed and the work pauses: no continuation steer
				// is sent, so the agent waits for a human.
				logToFile(
					"[auto-continue]",
					`Question ${requestId} closed by Jev (reject) - pausing the work`,
				);
				// A pause that was already there belongs to the user: the
				// approval of the human releases the action, but it does not
				// clear a pause the user set with a "stop". The pause of the
				// work is one state: a temporary pause of the user counts too.
				const controller = sharedState.todoContinuationController as {
					pauseState?: () => {
						paused: boolean;
						pauseEpoch: number;
						owner?: PauseOwnerName | null;
					};
					isExplicitlyPaused?: () => boolean;
					explicitPause?: (owner?: PauseOwnerName) => number;
				} | null;
				const pausedBefore =
					controller?.pauseState?.()?.paused ??
					controller?.isExplicitlyPaused?.() === true;
				// The refusal owns the pause: it waits for the approval of
				// the human and for nothing else.
				pauseWork("refusal");
				// The epoch of the pause that the refusal set. A pause that
				// comes after it belongs to somebody else - the user may
				// stop the work while the question is open - and the
				// approval of the human must not clear it.
				const refusalPauseEpoch =
					(sharedState.todoContinuationController as any)?.pauseEpoch?.();
				if (waitBelongsToRequest(requestId)) {
					// The work pauses for a human: the wait and the
					// countdown of the wait are over with it.
					clearWait();
					updateAutoContinueStatus("IDLE");
				}
				// The refusal of the judge is asked of the human. The
				// record keeps the decision: the action of the decision is
				// blocked until a human answers.
				recordJevDecision(evaluation, "blocked", { requestId });
				// The decision could not be applied: the work stays
				// blocked until a human answers. The trace says so, and it
				// says why.
				recordDecisionChain("settled", {
					requestId,
					questionId: requestId,
					fields: {
						...dispatchFacts("failed", outcome ?? "reject"),
						applicationOutcome: "blocked",
						blocker: "the judge refused the action",
					},
				});
				// The question of the judge is closed, so a linked question
				// with a fresh id carries the buttons: live buttons on a
				// resolved request would be a lie. The work stays blocked
				// until the human answers.
				if (requestId) {
					const question = sharedState.pqController?.getQuestion?.(requestId);
					const action =
						extractQuestionAction(question?.questionText) ??
						question?.questionText?.slice(0, 200) ??
						"the proposed action";
					await escalateJevRejection({
						originalRequestId: requestId,
						action,
						reason:
							evaluation.reasoning ||
							"the judge did not approve the action",
						pausedBefore,
						pauseEpoch: refusalPauseEpoch,
					});
				}
				return;
			}

			logToFile(
				"[auto-continue]",
				`Question ${requestId} closed by Jev (${outcome})`,
			);
			logQuestionTransition(requestId, "applied", outcome);

			// The decision is recorded before it is applied: the record
			// says that the judge decided, not that the work continues.
			const decision = recordJevDecision(evaluation, "decided", { requestId });

			// The steer names the selected option, the scope and the
			// reasoning of the decision. A bare "continue with the
			// remaining tasks" does not answer the question the
			// agent asked, and it would pretend that the user
			// answered.
			const instruction = autonomy.buildAutonomyInstruction({
				outcome,
				questionText,
				selectedOption: evaluation.selectedOption,
				scope: evaluation.scope,
				reasoning,
				riskLevel: evaluation.riskLevel,
				waitedMinutes: Math.round(waitMinutes),
				deadlineMinutes: MIN_WAIT_MINUTES,
			});
			// The dispatch is three links of the chain: it was queued, it
			// reached the host, or it failed. A reader must never have to
			// guess which of the three happened.
			recordDecisionChain("dispatch-queued", {
				requestId,
				questionId: requestId,
				fields: dispatchFacts("dispatched", outcome),
			});
			try {
				sendHarnessMessage(pi, instruction, { deliverAs: "steer" });
			} catch (error) {
				// The action did not reach the host: the record says so, and
				// the row must not claim that the work continues.
				const detail = error instanceof Error ? error.message : String(error);
				jevDecisions.mark(decision, "failed", detail);
				showJevDecision(evaluation, "failed");
				recordDecisionChain("dispatch-failed", {
					requestId,
					questionId: requestId,
					fields: dispatchFacts("failed", undefined, detail),
				});
				// The decision of the bundle was not dispatched: it stays
				// visible and may be dispatched again.
				const failedDecision = decisionIdOfJudgeQuestion(requestId);
				if (failedDecision) {
					sharedState.decisionRuntime?.failDispatch(failedDecision);
				}
				throw error;
			}
			// The action reached the host. Only now may the row claim that
			// the work continues.
			jevDecisions.mark(decision, "dispatched");
			showJevDecision(evaluation, "dispatched");
			recordDecisionChain("dispatch-sent", {
				requestId,
				questionId: requestId,
				fields: dispatchFacts("dispatched"),
			});
			// The decision of the bundle is dispatched: it is claimed, so it
			// is never dispatched again, and the state of the session keeps
			// the claim across a reload.
			const dispatchedDecision = decisionIdOfJudgeQuestion(requestId);
			if (dispatchedDecision) {
				sharedState.decisionRuntime?.claim(dispatchedDecision);
			}
			// The question is closed: the wait and the countdown of
			// the wait are over with it.
			clearWait();

			// The status stays "RUN" until the turn that the steer
			// started has settled. A timer would clear it while the
			// agent is still working, and the status would claim
			// that nothing runs any more.
			_continuation.begin();
		};

		/**
		 * The decision of the pending question.
		 *
		 * The controller owns the lifecycle: it knows whether the wait is
		 * due, it runs the evaluation exactly once and it discards a
		 * result that belongs to a question that is gone.
		 */
		const checkAndAutoContinue = async (source: "countdown" | "poll" = "poll") => {
			// Prevent overlap if inference is already in progress
			if (_inferenceInProgress) {
				// A deadline that was blocked is armed again by the caller of
				// the countdown, so the decision is not lost.
				return;
			}

			// The countdown owns the wait while it counts down: the fallback
			// poll only takes over after the countdown fired, so the decision
			// is never started twice and a blocked deadline is not lost.
			if (source === "poll" && pendingCountdown.active && !pendingCountdown.fired) return;

			const result = await waitLifecycle.evaluateDue();
			if (!result.applied || !result.evaluation) {
				// Nothing was decided: the wait is not due yet, the
				// evaluation was stale, or the wait is already in a state
				// that does not decide.
				//
				// The attempt is over either way: the guard against a
				// second, overlapping evaluation is released, so a later
				// question can still be decided.
				_inferenceInProgress = false;
				if (result.discardReason === "other-session") {
					// The session changed: the question of the old session
					// is closed with it.
					sharedState.pqController?.cancel("Session switched");
					waitLifecycle.cancel();
					updateAutoContinueStatus("IDLE");
				}
				if (result.discardReason === "not-eligible") {
					// The question became obsolete while it waited: it is
					// closed without an answer and the work is idle.
					sharedState.pqController?.cancel("the question is obsolete");
					updateAutoContinueStatus("IDLE");
				}
				return;
			}

			if (result.state === "evaluation_error") {
				// The provider failed. Nothing was decided: the question
				// stays open for the human and the work is not continued.
				const message = result.evaluation.error?.message ?? "the evaluation failed";
				logToFile("[auto-continue]", "The evaluation of the question failed:", message);
				_inferenceInProgress = false;
				// Nothing was decided: the record says that the evaluation
				// failed, and the action of the decision never started.
				recordJevDecision(result.evaluation, "failed", {
					requestId: result.evaluation.requestId,
					detail: message,
				});
				// The question is still open: the work must not continue
				// behind it. The pause ends when the question is answered
				// (a channel answer resumes it) or cancelled (a reply of
				// the user in Pi cancels it).
				pauseWork("question", result.evaluation.requestId);
				addHarnessMessage("Jev", "auto-continue evaluation failed", "err", [
					"How to fix: Check logs at /tmp/pi-harness.log for API errors",
					"Ensure TYPESAFE_API_KEY is valid, then restart.",
				]);
				return;
			}

			await applyWaitDecision(result.evaluation);
			// The decision was applied or discarded. The guard against a
			// second, overlapping evaluation is released here, so a
			// decision that was discarded does not block the next question.
			_inferenceInProgress = false;
		};

		// --- todo continuation: Retain one controller per session ----------
		let todoContinuationController: import("./packages/jev-judge/dist/continuation-controller.js").TodoContinuationController | null = null;
		// Ledger of the validation runs: it is the only mechanical source for
		// "did the final tier pass?" and therefore guards the completion report.
		let validationLedger: import("./packages/jev-judge/dist/validation-ledger.js").ValidationLedger | null = null;

		// Create controller on session_start with proper dispatch callback
		/**
		 * The runtime of the scope expansion.
		 *
		 * The backlog of the session is not work of the request that just
		 * finished. When the request is done, the runtime proposes the exact
		 * issues that could follow, the human decides - or Jev decides when
		 * the five minutes are over - and only the approved ids start. The
		 * decision is delivered before the work starts, and a decision that
		 * reaches nobody leaves the work stopped.
		 */
		function createScopeExpansionRuntime(): ScopeExpansionRuntime {
			// The runtime owns its proposals: a decision that is in flight
			// when the session ends must not start work in another session.
			let runtime: ScopeExpansionRuntime | undefined;
			runtime = new ScopeExpansionRuntime({
				now: () => Date.now(),
				deliver: async (text, meta) => {
					const center = _nc?.center as NcCenter | undefined;
					if (!center) {
						return { delivered: false, failures: ["no notification center"] };
					}
					const proposal = runtime?.get(meta.id);
					try {
						if (meta.kind === "proposal") {
							const results = await center.notifyWithApproval(
								"ScopeProposal" as never,
								{
									jobId: meta.id,
									requirement: text,
									questionId: meta.questionId,
									questionKind: "approval",
									scopeIds: proposal?.proposedIds,
									scopeDeadline: proposal
										? new Date(proposal.deadlineAt).toISOString()
										: undefined,
								} as never,
								{ approveLabel: "Run these", rejectLabel: "Keep it closed" },
							);
							return deliveryOf(results);
						}
						const results = await center.notify("ScopeDecision" as never, {
							jobId: meta.id,
							requirement: text,
							scopeIds: proposal?.proposedIds,
						} as never);
						return deliveryOf(results);
					} catch (error) {
						return { delivered: false, failures: [String(error)] };
					}
				},
				judge: async (proposal) => {
					const judge = new mod.AutoContinueJudge({
						providers: jevProviders,
						proceedThreshold: 0.7,
						maxWaitMinutes: 30,
					});
					const waitedMinutes = Math.max(
						0,
						Math.round((Date.now() - proposal.createdAt) / 60_000),
					);
					const question = scopeProposalMessage(proposal);
					const decision = await judge.decide({
						completedTasks: [],
						remainingTasks: proposal.proposedIds,
						totalTasks: proposal.proposedIds.length,
						waitTimeMinutes: waitedMinutes,
						userResponded: false,
						sessionStartTime: new Date(proposal.createdAt),
						questionAskedAt: new Date(proposal.createdAt),
						context: {
							question: {
								requestId: `scope-question-${proposal.id}`,
								text: question,
								kind: "approval",
								askType: "approval",
								alternatives: proposal.choices,
								contextText: question,
								proposedAction: proposal.scope,
								consequence: "the named issues become work of this session",
								requiresExplicitAuthorization: false,
								destructive: false,
								external: false,
								reversible: true,
							},
							currentTask: proposal.scope,
							totalTasks: proposal.proposedIds.length,
							nextTasks: proposal.proposedIds,
							waitedMinutes,
							deadlineMinutes: Math.round(SCOPE_EXPANSION_WINDOW_MS / 60_000),
						},
					});
					const outcome: ScopeDecision["outcome"] =
						decision.outcome === "approve" || decision.outcome === "proceed_with_caution"
							? "approve"
							: decision.outcome === "reject"
								? "reject"
								: "wait";
					return {
						outcome,
						selectedIds: outcome === "approve" ? [...proposal.proposedIds] : [],
						reasoning: decision.reasoning,
						source: "jev",
						failed: decision.evaluationError !== undefined,
					};
				},
				dispatch: (proposal, ids) => {
					// The session owns the decision: a decision that is still
					// in flight when the session ends must not start the
					// work of the backlog in another session.
					if (sharedState.scopeRuntime !== runtime) {
						logToFile(
							"[scope-expansion]",
							`The proposal ${proposal.id} is not dispatched: the session changed.`,
						);
						return;
					}
					// The approval starts new work: it begins a new scope, so
					// the todos of the finished request stay its history.
					beginHumanRequest();
					// The approval authorizes these issues of the backlog:
					// they are the work of the request that starts here.
					requestIssues.authorize(requestScopeTracker.generation, ids);
					const lines = ids.map((id) => `- ${id}`).join("\n");
					const message = [
						"The human approved the following issues of the backlog.",
						"Work on exactly these ids and stop when they are done:",
						lines,
					].join("\n");
					void (async () => {
						try {
							await sendHarnessMessage(pi, message, { deliverAs: "steer" });
						} catch (error) {
							logToFile(
								"[scope-expansion]",
								`The dispatch of the proposal ${proposal.id} failed:`,
								String(error),
							);
						}
					})();
				},
				registerQuestion: (proposal) => {
					const question = pqController.createQuestion({
						text: scopeProposalMessage(proposal),
						sessionId: _sessionId,
						workspacePath: _piSessionCwd || "/",
						jobId: proposal.id,
						kind: "approval",
						askType: "approval",
						alternatives: proposal.choices,
						contextText: scopeProposalMessage(proposal),
						risk: {
							requiresExplicitAuthorization: false,
							destructive: false,
							reversible: true,
							external: false,
						},
						relevance:
							// The question is asked after the work of the request
							// is done: it is not obsolete, and it does not wait
							// for an automatic decision of the request.
							"final-request",
					});
					return question.requestId;
				},
				cancelQuestion: (questionId) => {
					pqController.expireByTimeout?.(questionId, "the proposal was not delivered");
				},
				latestHumanDecision: (proposal) => {
					const questionId = sharedState.scopeRuntime?.questionIdFor(proposal.id);
					if (!questionId) return undefined;
					const resolution = pqController.getQuestion(questionId)?.resolution;
					if (resolution === "yes") return "approve";
					if (resolution === "no") return "reject";
					return undefined;
				},
				groupFinished: async (_proposal: ScopeProposal, ids) => {
					const context = await getTaskContext().catch(() => null);
					if (!context) return false;
					const open = new Set(context.issues.map((issue) => issue.id));
					return ids.every((id) => !open.has(id));
				},
				log: (message) => logToFile("[scope-expansion]", message),
			});
			return runtime;
		}

		pi.on("session_start", async (_event, ctx) => {
			try {
				// The handoffs of the session belong to the session: a new
				// session starts with none of them, and the leases of the
				// session that ended are given back. A handoff that was
				// delivered to the session before is not a handoff of this
				// one, so its todo may not be linked here.
				endHandoffSession();
				// The runtime of the scope expansion belongs to the session:
				// a session that starts has no open proposal, and a session
				// that ends leaves none behind.
				sharedState.scopeRuntime?.dispose();
				sharedState.scopeRuntime = createScopeExpansionRuntime();
				const { TodoContinuationController } = await import("./packages/jev-judge/dist/continuation-controller.js");
				const {
					ADVISORY_SOURCE_EXPLORATION_GUARD,
					ADVISORY_SOURCE_BD_HANDOFF,
					ADVISORY_SOURCE_TODO_RECONCILIATION,
				} = await import("./packages/jev-judge/dist/continuation-controller.js");
				const { ValidationLedger } = await import("./packages/jev-judge/dist/validation-ledger.js");
				// The ledger records which validation tier ran. The controller
				// uses it to tell the agent what already passed and whether the
				// final tier is still pending.
				validationLedger = new ValidationLedger({
					onRecord: (record) => {
						centralInfo(
							"validation",
							"tier.run",
							`${record.tier} tier ${record.status}`,
							{
								itemId: record.itemId,
								tier: record.tier,
								status: record.status,
								durationMs: record.durationMs,
								datasetSize: record.datasetSize,
								command: record.command,
							},
						);
					},
				});
				// The three-phase workflow reads the same ledger: the phase gate
				// and the completion report must never disagree about a tier.
				sharedState.validationLedger = validationLedger;
				// SAFETY: ctx is ExtensionContext with sessionManager, isIdle, hasPendingMessages
				// dispatch uses pi.sendUserMessage for actual message delivery
				todoContinuationController = new TodoContinuationController(
					ctx as unknown as import("./packages/jev-judge/dist/todo-provider.js").TodoContext,
					{
					dispatch: async (content: string) => {
						await sendHarnessMessage(pi, content, { deliverAs: "steer" });
					},
					// An advisory is a hidden observation, not a steer: it
					// continues the request that is running, so it carries
					// the generation of that request.
					advisoryDispatch: async (content: string, meta) => {
						// The custom type names the source of the traffic.
						// A handoff of the store is not an exploration, and
						// the two must not be mistaken for each other.
						const source = meta?.source ?? ADVISORY_SOURCE_EXPLORATION_GUARD;
						const customType =
							source === ADVISORY_SOURCE_BD_HANDOFF
								? "harness:bd-handoff"
								: source === ADVISORY_SOURCE_TODO_RECONCILIATION
									? "harness:todo-reconciliation"
									: source === ADVISORY_SOURCE_REQUEST_WORK
										? "harness:request-work"
										: "harness:exploration-guard";
						pi.sendMessage(
							{
								customType,
								content,
								display: false,
								details: {
									reason: meta?.reason ?? "exploration-guard",
									requestGeneration: meta?.requestGeneration,
									source,
								},
							},
							{ deliverAs: "followUp", triggerTurn: true },
						);
					},
						validationLedger,
					}
				);
				// The runtime of the provider recovery reads the pause state
				// of the user through this handle.
				todoContinuationHandle = todoContinuationController;
				// The scope of the previous session says nothing about this
				// one: the todos of that session are its history.
				requestScopeTracker.reset();
				// The callbacks that answer a question in a channel, and the
				// replies of the user, reach the controller through the
				// shared state. Without it every pause and every resume of
				// the work was a call on nothing, so a decline of the user
				// never stopped the work.
				sharedState.todoContinuationController = todoContinuationController;
				logToFile("[auto-continue]", "Todo continuation controller initialized");
				// The watcher of the handoffs belongs to this session: it
				// reads the store of the workspace and delivers what waits
				// for this agent.
				bdHandoffSession?.stop();
				bdHandoffSession = new BdHandoffSession();
				// The row of the watcher is passive and belongs to the
				// session that is running. A session without a user
				// interface has a setter that drops the row without a
				// word, so it gets no setter at all.
				bdHandoffStatusSetter = ctx.hasUI
					? ctx.ui.setStatus.bind(ctx.ui, HARNESS_BD_HANDOFF_STATUS_KEY)
					: null;
				bdHandoffSession.start({
					// The workspace of the store: the reader refuses a store
					// that does not belong to it.
					workspace: () => _piSessionCwd || process.cwd(),
					// The id of the session owns the claim of a handoff.
					// An empty id would make every session of the machine
					// the same owner, and the claim would hold nobody.
					sessionId: () => activeSessionId || `pi-${process.pid}`,
					// A handoff arrives as an observation of the request that
					// is running. The guards of the controller still hold
					// and the attempt budget of a task is untouched.
					deliver: async (delivery: BdHandoffDelivery) => {
						const controller = sharedState.todoContinuationController as {
							dispatchAdvisory?: (
								content: string,
								options?: {
									meta?: {
										reason?: string;
										requestGeneration?: string;
										source?: string;
									};
								},
							) => Promise<{ dispatched: boolean; reason?: string }>;
						} | null;
						if (!controller?.dispatchAdvisory) {
							return {
								delivered: false,
								reason: "the continuation controller is not there",
							};
						}
						// The lease of the handoff is taken before the
						// delivery: the work of one handoff runs once,
						// whichever path delivers it.
						const lease = claimHandoffLease(delivery.handoffs);
						if (!lease.ok) {
							return {
								delivered: false,
								reason: lease.reason ?? "the handoff is leased",
							};
						}
						const message = `${delivery.message}\n${handoffTodoInstruction(
							delivery.handoffs.map((handoff) => ({
								bdIssueId: handoff.issue.id,
								handoffId: handoff.envelope.handoffId,
								correlationId: handoff.envelope.correlationId,
							})),
						)}`;
						try {
							const result = await controller.dispatchAdvisory(message, {
								meta: {
									// The reason of the advisory is the source of
									// the traffic: one constant names both, so
									// the metadata cannot drift.
									reason: ADVISORY_SOURCE_BD_HANDOFF,
									requestGeneration: String(requestScopeTracker.generation),
									source: ADVISORY_SOURCE_BD_HANDOFF,
								},
							});
							if (!result.dispatched) {
								// The message did not reach the session: the
								// lease is given back and the handoff waits
								// for the next boundary.
								//
								// Only the names that the claim created are
								// given back. A name that this owner held
								// already belongs to a work that runs
								// already, and giving it back would let
								// the other path run the same handoff
								// while that work is still running.
								releaseHandoffLease(lease.created, lease.owner);
								return { delivered: false, reason: result.reason };
							}
							// The session knows which handoffs arrived: the
							// todos of that work are linked to them. A
							// handoff that did not arrive is not linked.
							//
							// The handoff belongs to the session and not to
							// the request that was running when it
							// arrived: it can arrive between two
							// requests, and the work of it runs in the
							// request that follows. The generation of
							// that request is the one the work runs in:
							// the advisory of a handoff that arrives
							// during a request continues that request,
							// and the advisory of a handoff that arrives
							// after the answer of the agent belongs to
							// the request that follows.
							const generation = handoffGenerationOfRunningRequest();
							for (const handoff of delivery.handoffs) {
								bdHandoffContext.add(
									{
										bdIssueId: handoff.issue.id,
										handoffId: handoff.envelope.handoffId,
										correlationId: handoff.envelope.correlationId,
									},
									generation,
								);
							}
							return { delivered: true, reason: result.reason };
						} catch (error) {
							releaseHandoffLease(lease.created, lease.owner);
							return { delivered: false, reason: oneLineError(error) };
						}
					},
					// A handoff never interrupts a running tool call: it waits
					// for a boundary of the session.
					isIdle: () => {
						try {
							return activeExtensionContext?.isIdle?.() ?? false;
						} catch {
							// A context of an ended session cannot answer:
							// the session is not idle, so the handoff waits.
							return false;
						}
					},
					// The pause of the human holds the handoff back.
					isPaused: () => todoContinuationHandle?.isExplicitlyPaused() ?? false,
					// A question of the human is work in progress: the handoff
					// waits for the answer.
					hasOpenQuestion: () => hasOpenQuestion(),
					// A handoff outside the authorized scope is proposed to
					// the human. It never starts by itself.
					proposeScope: async (handoff, generation) => {
						const runtime = sharedState.scopeRuntime;
						// Without the runtime of the scope there is nobody
						// to ask: the handoff is not acknowledged, and it is
						// proposed again with the next boundary.
						if (!runtime) return false;
						const proposal = await runtime.propose({
							requestId: `bd-handoff-${handoff.issueId}`,
							workspace: _piSessionCwd || process.cwd(),
							generation,
							candidates: [{ id: handoff.issueId, title: handoff.title }],
							proposedIds: [handoff.issueId],
							scope: `the work of the handoff ${handoff.issueId}`,
							validation: "the tests of the repository and the closing of the issue",
							risks: ["the work of the issue was not part of the request"],
							choices: ["run the work of the issue", "leave the handoff closed"],
						});
						// A proposal that reached nobody is not a proposal:
						// the handoff stays in the queue and is proposed
						// again with the next boundary.
						return proposal !== null;
					},
					// The row of the footer says what the watcher observed.
					// It never steers the session.
					onStatus: (status) => {
						const setter = bdHandoffStatusSetter;
						if (!setter) return;
						try {
							setter(formatBdHandoffStatus(status));
						} catch (error) {
							logToFile(
								"[bd-handoff]",
								"the status could not be published:",
								oneLineError(error),
							);
						}
					},
					// The log of the watcher is the log of the harness.
					log: (message: string) => logToFile("[bd-handoff]", message),
				});
				// The first look at the store happens now: a handoff that
				// waits for this session should not wait for the next tick.
				runBdHandoffCheck();
			} catch (err) {
				logToFile("[auto-continue]", "Failed to create todo continuation controller:", String(err));
			}
		});

		// Clean up controller on session shutdown
		pi.on("session_shutdown", () => {
			// The watcher of the handoffs belongs to the session that is
			// ending: it must not deliver into a session that is gone.
			bdHandoffSession?.stop();
			bdHandoffSession = null;
			// The handoffs of the session are over with the session.
			endHandoffSession();
			// The row of the watcher leaves the footer with the session.
			try {
				bdHandoffStatusSetter?.(undefined);
			} catch {
				// The footer of an ended session is gone too.
			}
			bdHandoffStatusSetter = null;
			// Release the guard timer and the queue: a stopped session must not
			// keep a timer alive nor block a later continuation.
			todoContinuationController?.dispose?.();
			todoContinuationController = null;
			todoContinuationHandle = null;
			sharedState.todoContinuationController = null;
			sharedState.validationLedger = null;
			// The proposal of a scope belongs to the session that is ending:
			// its countdown does not survive it.
			sharedState.scopeRuntime?.dispose();
			sharedState.scopeRuntime = null;
			// The scope belongs to the session that is ending.
			requestScopeTracker.reset();
			// The request of the session that is ending is over: a handoff
			// that arrives now belongs to no request of this session.
			humanRequestBegan = false;
			humanRequestAnswered = false;
			// The pending actions of the guard belong to the session that
			// is ending: a completed request is not continued by the guard.
			explorationGuard?.deactivate();
			// The sampler of the disk belongs to the session that is
			// ending: it must not keep a timer alive.
			stopWorkspaceDiskSampler();
		});

		// --- task-intake: Automatic todo capture from user requests -----------
		let taskIntakeController: import("./packages/jev-judge/dist/task-intake.js").TaskIntakeController | null = null;

		// Create task intake controller if a Jev provider is available
		if (jevProviders.length > 0) {
			try {
				const { TaskIntakeController } = await import("./packages/jev-judge/dist/task-intake.js");
				taskIntakeController = new TaskIntakeController({
					providers: jevProviders,
					// The name of the tool that records the work is asked
					// for when the instruction is written: a request that
					// works on a handoff is recorded with the tool of the
					// handoff, and the plain todo tool writes a todo
					// that names no issue at all.
					//
					// The tool of the handoff is named for the request that
					// is captured: a request that works on a handoff whose
					// work was not recorded yet is recorded with the tool
					// of the handoff, and every other request is recorded
					// with the plain tool. The selection is the one of the
					// whole session, so the intake and the advisory of a
					// handoff of the same request never name two tools.
					todoToolName: (message: string) =>
						todoToolOf(
							openHandoffsOfRunningRequest(bdHandoffContext, message),
							BD_HANDOFF_TODO_TOOL,
						),
					// The reminder is sent once per request: a request that
					// is reminded twice produces a second reminder, and that
					// one arrives as a new request of the work.
					requestGeneration: () => requestScopeTracker.generation,
					dispatch: async (
						content: string,
						options?: {
							customType?: string;
							generation?: number | undefined;
							session?: string | undefined;
							request?: string | undefined;
							steps?: string[] | undefined;
						},
					) => {
						// The message is the harness speaking, not a request
						// of the human: it must not be read as one.
						// The work of a handoff is recorded with the tool of
						// the handoff, so the todo of the work names the
						// issue it belongs to. The plain todo tool knows
						// nothing of the handoff, and the todo of the work
						// would name no issue at all.
						//
						// Only the handoff that this request works on is
						// named: a handoff whose todo is in the list needs
						// no instruction any more, and a handoff of another
						// request does not belong to this one.
						const handoff = handoffTodoInstruction(
							openHandoffsOfRunningRequest(bdHandoffContext, content),
						);
						// The advisory is a custom message of the session: it
						// does not enter the editable input of the owner and it
						// does not arrive as a request of the human. It waits
						// for the next turn, because an internal instruction
						// must not start a turn of its own.
						await sendIntakeAdvisory(
							pi,
							handoff ? `${content}\n${handoff}` : content,
							{
								customType: options?.customType,
								details: {
									// The advisory belongs to the request that
									// was captured: a capture that was decided
									// for one request must not be attributed
									// to the request that runs when it is
									// sent.
									generation:
										options?.generation ??
										requestScopeTracker.generation,
									session: options?.session,
									// The token of the request: it is the part of
									// the identity that no counter of another
									// process can repeat, so it tells a resumed
									// session from a new one.
									request:
										options?.request ?? requestScopeTracker.request,
									// The steps of the request: the boundary tells
									// from them whether the work of the advisory
									// is still missing when it is consumed.
									steps: options?.steps,
								},
								note: (text) =>
									messageProvenance.noteHarness(harnessMessageText(text)),
							},
						);
					},
				});
				logToFile("[auto-continue]", "Task intake controller initialized");
			} catch (err) {
				logToFile("[auto-continue]", "Failed to create task intake controller:", String(err));
			}
		}

		// Clean up task intake on session shutdown
		pi.on("session_shutdown", () => {
			taskIntakeController = null;
		});

		// Wire user messages to task intake
		pi.on("message_start", (event) => {
			const msgEvent = event as { message?: { role?: string; content?: string | Array<{ type?: string; text?: string }>; customType?: string; details?: { requestGeneration?: unknown } | null } };
			const msg = msgEvent.message;
			if (!msg) return;

			// Skip harness-generated messages (internal use)
			if (msg.customType?.startsWith("harness:")) {
				// The continuation of the request was delivered: the run that
				// carries it happened, so the queue entry of the
				// continuation is consumed and the work of the request may
				// be continued again.
				if (msg.customType === "harness:request-work") {
					acknowledgeRequestContinuation(msg);
				}
				return;
			}

			if (msg.role === "user" && taskIntakeController) {
				// Extract user message content FIRST (needed for both pause and intake)
				const content = msg.content;
				let userMessage = "";
				if (typeof content === "string") {
					userMessage = content;
				} else if (Array.isArray(content)) {
					const textBlocks = (content as Array<{ type?: string; text?: string }>)
						.filter((c): c is { type: "text"; text: string } =>
							c.type === "text" && typeof c.text === "string"
						);
					userMessage = textBlocks.map((c) => c.text).join("\n");
				}

				// Check for explicit resume request. The directive is read on
				// the intent of the owner: a resume that carries the
				// instructions of the harness is still a resume.
				if (detectResume(ownerIntentOf(userMessage).text)) {
					if (todoContinuationController) {
						todoContinuationController.resume();
						logToFile("[auto-continue]", "Resume detected, continuing work");
					}
					// Resume task intake to re-enable processing
					if (taskIntakeController) {
						taskIntakeController.resumeIntake();
					}
					// The human took the work back: a recovery of the quota
					// that waited for a blocker may go out now. The
					// recovery stays owed until it is dispatched, so it
					// may not be stranded by the wait.
					void providerRecoveryRuntime?.reconsiderDeferredQuota();
					// Allow normal processing after resume
				}

				// Check for explicit stop/pause request
				if (detectExplicitPause(userMessage)) {
					if (todoContinuationController) {
						// The stop of the human is the strongest owner: no
						// internal wait and no refusal replaces it.
						pauseWork("user");
						logToFile("[auto-continue]", "Explicit pause/stop detected");
					}
					// The user took over: a pending resume would inject
					// itself against the decision of the user.
					providerRecoveryRuntime?.cancel();
					// Invalidate any pending Jev evaluations to prevent late dispatch
					if (taskIntakeController) {
						taskIntakeController.invalidatePending();
					}
					// Don't process intake for explicit stop
					return;
				}

				// Check for large refactor keywords and trigger delegation assessment
				if (sharedState.delegationHarness) {
					const lowerMsg = userMessage.toLowerCase();
					const largeRefactorPatterns = [
						/mass refactor|big refactor|large refactor|extensive refactor/i,
						/refactor.*across|across.*refactor/i,
						/migrate.*to|to.*migrate/i,
						/restructure|reorganize.*codebase/i,
						/update.*all|update.*many|change.*all|change.*many/i,
					];
					const isLargeRefactor = largeRefactorPatterns.some((p) => p.test(lowerMsg));
					if (isLargeRefactor) {
						// The scope is measured in the workspace: the request
						// names the files, or the session changed them. A
						// number that nobody counted is not a scope, so the
						// assessment waits for the measurement.
						logToFile("[Delegation]", "Large refactor request detected, measuring the scope");
						measureDelegationScope(userMessage)
							.then((facts) => {
								if (!facts) {
									logToFile("[Delegation]", "No measurable scope in the request - no delegation assessment");
									return null;
								}
								return sharedState.delegationHarness
									.assess(facts, `user-request-${facts.fingerprint}`)
									.then(async (decision: DelegationDecisionLike | null) => {
										if (decision) {
											logToFile(
												"[Delegation]",
												`Assessment: ${decision.strategy} - ${decision.reason} (${decision.workGroups?.length ?? 0} measured group(s), dispatched=${decision.dispatched === true})`,
											);
										}
										await handDelegationPlanToAgent(decision, facts.fingerprint);
										return decision;
									})
									.catch((e: unknown) => logToFile("[Delegation]", "Assessment error:", String(e)));
							})
							.catch((e: unknown) => logToFile("[Delegation]", "Scope measurement failed:", String(e)));
					}
				}

				// Temporary pause for user input processing (auto-clears on next decision)
				if (todoContinuationController) {
					todoContinuationController.tempPause();
					logToFile("[auto-continue]", "User input received, temp pausing");
				}

					// Task intake is now handled by debounce timer in message_start handler
					// This ensures single trigger path for multi-prompt detection
			}
		});

		// Detect explicit stop/pause requests (must be a directive TO the harness, not mentions)
		function detectExplicitPause(text: string): boolean {
			const lower = text.toLowerCase().trim().replace(/[.!?,;]+$/, '');  // Strip trailing punctuation
			// Must be an explicit directive to STOP/PAUSE the harness
			const explicitPatterns = [
				/^(stop|pause|wait|hold|wait a moment)$/i,
				/^(please\s+)?(stop|pause)$/i,
				/^(please\s+)?(stop|pause)\s+(the\s+)?agent/i,
				/^(please\s+)?(stop|pause)\s+(and|for|until|with)/i,
				/^(please\s+)?stop\s+working/i,
				/^(please\s+)?pause\s+(the\s+)?work/i,
				/^(please\s+)?do\s+not\s+(continue|proceed|go|start)/i,
				/^wait\s+(for\s+me|one|two|three|minute|moment|second)/i,
				/^hold\s+(on|up|there)/i,
				/^not\s+(yet|now|ready)/i,
			];
			for (const pattern of explicitPatterns) {
				if (pattern.test(lower)) {
					return true;
				}
			}
			// A decline of the proposal is a decision about the work: it
			// pauses the work like a stop directive does - but only when
			// there is a proposal to decline. An ordinary negative
			// statement ("I don't see any errors") declines nothing and
			// must not pause the session.
			if (!hasOpenQuestion() && !isWaitingForUser()) return false;
			return isRejection(text);
		}

		// Detect resume requests - ONLY explicit resume directives, not acknowledgments
		// Acknowledgments like "okay" or "yes" should NOT clear an explicit pause
		function detectResume(text: string): boolean {
			// The rule of the directive lives in one place, so the seam of
			// the intake and the seam of the pause read the same rule.
			return classifyControlDirective(text).kind === "resume";
		}

		// --- agent_before_settle: the checkpoint of the reconciliation ---
		// The boundary before the settle is the seam the handoff prefers:
		// the host appends the request to the session and runs one more
		// request, so the agent sees the checkpoint as the input of that
		// request and updates its own todos with the real tool.
		//
		// The repository SDK does not type the event, so the registration
		// goes through a narrow local interface. A host that does not know
		// the event never calls the handler, and the settle fallback below
		// covers it.
		// SAFETY: the host accepts the event names of the boundary; a host that does not know the event never calls the handler.
		const settleBoundary = pi as unknown as {
			on?: (event: string, handler: (event: unknown) => unknown) => void;
		};
		settleBoundary.on?.("agent_before_settle", async () => {
			try {
				if (!todoContinuationController) return undefined;
				// The judge wait of the fallback owns the moment: a request
				// behind that wait is not a request the agent reads.
				if (isWaitingForUser()) return undefined;
				// The request already told the agent about this state of its
				// items: one reminder system, one reminder.
				if (await reconciliationReminderOwned()) return undefined;
				const draft = await todoContinuationController.buildReconciliationCheckpoint();
				if (!draft) return undefined;
				// The state is recorded before the draft is returned: the host
				// commits the message into the session even when it cannot
				// continue, so the agent has seen it either way.
				todoContinuationController.markReconciliationAsked(draft.fingerprint);
				return {
					entries: [
						{
							type: "custom_message",
							customType: "harness:todo-reconciliation",
							content: draft.message,
							display: false,
							details: {
								reason: "the reconciliation checkpoint",
								source: "todo-reconciliation",
								open: draft.counts.open,
								blocked: draft.counts.blocked,
							},
						},
					],
					continue: true,
				};
			} catch (error) {
				// The checkpoint is bookkeeping: a failure of it never breaks
				// the settle of the host.
				logToFile("[auto-continue]", "Reconciliation boundary failed:", String(error));
				return undefined;
			}
		});

		// --- agent_settled: Check todos and continue work ---------------
		pi.on("agent_settled", async (_event, ctx) => {
			const session = settlementSession;
			if (!session) return;
			const sessionEnded = () => session !== settlementSession;
			// The turn that a previous continuation triggered has now settled:
			// release the dispatch guard so the next decision can dispatch again.
			// Keeping it set would block every later dispatch while still
			// consuming the retry budget.
			todoContinuationController?.releaseContinuationGuard?.("agent_settled");

			// The turn that a continuation started has settled: the status
			// returns to idle, unless the handler below dispatches the next
			// continuation.
			if (_continuation.settle()) {
				// The turn that the decision started has settled: the work
				// really continued. The record keeps that fact, and the row
				// shows the decision instead of claiming that nothing runs.
				// The row of a question that waits for an answer belongs to
				// that question, so it is left alone.
				const applied = jevDecisions.markLatest("applied");
				if (applied?.application.state === "applied" && !pendingCountdown.active) {
					const label = jevDecisionRecordLabel(applied);
					_currentAutoContinueState = label;
					_setAutoContinueStatus?.(label);
				} else {
					updateAutoContinueStatus("IDLE");
				}
			}

			// A question whose work is done is obsolete. It must not block
			// the completion of the request, and the code that discovers it
			// is stale must run before the open question stops the handler.
			await reconcileObsoleteQuestion();
			if (sessionEnded()) return;

			// The work of an authorized group may have finished: the group
			// is done when every issue of it is closed. The session stops
			// again with it: the approval of that group does not authorize
			// the next one.
			await sharedState.scopeRuntime?.checkGroupFinished();
			if (sessionEnded()) return;

			// The agent is about to hand control back, so its own open items
			// have to match the work that is done. The checkpoint asks the
			// agent to reconcile them with the real todo tool. It runs before
			// the early return below, because a request that waits for a
			// decision is exactly the request whose bookkeeping matters.
			await runReconciliationCheckpoint();
			if (sessionEnded()) return;

			// Don't continue if user is waiting for response, and do not
			// continue behind a question that is still open: the work waits
			// for the answer, also when the wait itself is over.
			if (!mayContinue({ waiting: isWaitingForUser(), questionOpen: hasOpenQuestion() })) {
				todoContinuationController?.clearQueue();
				return;
			}

			// Don't continue if inference is already in progress
			if (_inferenceInProgress) {
				return;
			}

			// The host can invalidate the event context before lifecycle
			// callbacks reach this extension.
			try {
				if (!ctx.isIdle?.() || ctx.hasPendingMessages?.()) return;
			} catch (error) {
				if (
					error instanceof Error &&
					error.message.startsWith("This extension ctx is stale after session replacement or reload")
				) return;
				throw error;
			}

			// The watcher of the handoffs looks at the store at a safe
			// boundary: the turn is over and the session is idle. The check
			// runs in the background, so a store that reads slowly never
			// delays the work of the request.
			runBdHandoffCheck();

			// Use the retained controller (not a new one per event)
			try {
				if (!todoContinuationController) {
					logToFile("[auto-continue]", "No todo continuation controller available");
					return;
				}

				const result = await todoContinuationController.decide();
				if (sessionEnded()) return;

				if (result.action === "continue" && result.nextItemId) {
					updateAutoContinueStatus("CONTINUING");
					const steer = await todoContinuationController.steerToContinue(result.nextItemId);
					if (sessionEnded()) return;
					if (!steer?.dispatched) {
						// Surface an explicit stall reason instead of silently doing nothing
						logToFile(
							"[auto-continue]",
							"Continuation not dispatched:",
							steer?.reason ?? "unknown reason",
							`(attempts=${steer?.attempts ?? 0}, blocked=${steer?.blockedDispatches ?? 0})`,
						);
						updateAutoContinueStatus("IDLE");
					}
					// Guard stays set while the agent processes the continuation and is
					// released by releaseContinuationGuard() on the next agent_settled.
				} else {
					// Not continuing - clear queue to allow future decisions
					todoContinuationController.clearQueue();
					updateAutoContinueStatus("IDLE");

					if (result.action === "blocked") {
						updateAutoContinueStatus("ERROR", "blocked");
						logToFile("[auto-continue]", "Tasks blocked:", result.question ?? "unknown");
					} else if (result.action === "stop") {
						const reason = result.reason ?? "unknown";
						logToFile("[auto-continue]", "decide returned stop:", reason);

						// Only send completion notification for "No pending tasks"
						// Other stop reasons (paused, unavailable, max attempts) are not completion
						const isNoPendingTasks = reason === "No pending tasks";

						if (isNoPendingTasks) {
							// A todo whose final tier is still pending must not be
							// reported as complete. The item may already be marked
							// completed by the agent - the ledger is the check that
							// catches it.
							const snapshot = await todoContinuationController.getSnapshot();
							if (sessionEnded()) return;
							const pendingFinalTier = validationLedger
								? snapshot.items.filter((item) => validationLedger?.isFinalTierPending(item))
								: [];
							if (pendingFinalTier.length > 0) {
								const details = pendingFinalTier
									.map((item) => `${item.id}:${item.subject}`)
									.join(", ");
								logToFile(
									"[auto-continue]",
									"Completion suppressed - final tier still pending for:",
									details,
								);
								updateAutoContinueStatus("ERROR", "final tier pending");
								return;
							}
							// Check if there's a pending question - suppress completion if so
							if (pqController.hasPendingQuestion()) {
								logToFile("[auto-continue]", "Suppressing completion - pending question exists");
								updateAutoContinueStatus("WAITING", "pending");
								return;
							}

							// Deduplication: only notify once per work generation
							// Use a static flag for this session's settled cycle
							const completionKey = `done-${reason}`;
							const alreadyNotified = _completedNotifiedFor === completionKey;
							if (alreadyNotified) {
								logToFile("[auto-continue]", "Completion already notified for:", reason);
							} else {
								_completedNotifiedFor = completionKey;

								// Get full todo list for notification
								const todoList = snapshot.items
									.map((item) => {
										const status = item.status === "completed" ? "[DONE]" : "[PENDING]";
										const subject = item.subject.length > 50 ? item.subject.slice(0, 47) + "..." : item.subject;
										return `${status} ${subject}`;
									})
									.join("\n");
								const message = todoList || "All tasks completed";
								// Notify user that all work is complete with todo list
								_nc?.notify("ReadyForClient", {
									jobId: `done-${reason.replace(/\s+/g, "-")}`,
									requirement: message,
								}).catch((e) => logToFile("[Notification]", "ReadyForClient failed:", String(e)));
							}

							// The request of the human is done. The backlog of the
							// session is not work of it: the exact issues that
							// could follow are proposed, and only the approved
							// ids start. The proposal does not ride on the
							// notification of the completion: a request that
							// finished again is a new request, and it proposes
							// its own backlog.
							await proposeScopeExpansion();
						}
					}
					}
				} catch (err) {
				if (sessionEnded()) return;
				logToFile("[auto-continue]", "agent_settled handler error:", String(err));
				todoContinuationController?.clearQueue();
			}
		});

		// Start periodic check
		autoContinueTimer = setInterval(
			() => checkAndAutoContinue("poll"),
			AUTO_CONTINUE_INTERVAL_MS,
		);
		if (jevKeyMissing) {
			// Without a provider the health check cannot run. The missing-key
			// message (with its fix commands) stays the visible one.
			logStartup("[pi-harness] Jev: no API key - auto-continue stays off until a key is configured");
		} else {
			addHarnessMessage("Jev", "auto-continue configured (verifying API...)", "ok");

			// Verify the API works with a health check that exercises every
			// question type the auto-continue judge uses. A noul only check would
			// pass while the choice and score questions of the real decision were
			// rejected by the API.
			try {
				const { JevJudge } = await import("./packages/jev-judge/dist/index.js");
				const judge = new JevJudge({ providers: jevProviders });
				const health = await judge.evaluate("health check", {
					noul: { type: "noul" as const, instructions: "Is this a test?" },
					choice: {
						type: "choice" as const,
						instructions: "Pick one",
						options: ["yes", "no"],
					},
					score: {
						type: "score" as const,
						instructions: "How confident is the test?",
						min: 1,
						max: 5,
						criteria: ["1 - no", "2 - low", "3 - medium", "4 - high", "5 - certain"],
					},
				});
				addHarnessMessage(
					"Jev",
					`auto-continue ready (API verified, model ${health.model} via ${health.provider})`,
					"ok"
				);
			} catch (verifyErr) {
				addHarnessMessage("Jev", "auto-continue not ready (API verification failed)", "warn", [
					`Error: ${oneLineError(verifyErr)}`,
					"Check API key and network access, then reload Pi.",
					"If the key is wrong or expired, replace it:",
					...keyFileFixesOrFallback("Jev", ["API key"]),
				]);
			}
		}
	} catch (_err) {
		addHarnessMessage("Jev", "auto-continue initialization failed", "err", [
			"Check Jev package installation and key-file permissions, then reload Pi.",
			"If the API key file is missing or unreadable, create it:",
			...keyFileFixesOrFallback("Jev", ["API key"]),
		]);
	}
}

// --- todo-bd-sync: Two-way sync between rpiv-todo and bd --------------------
// Lazy import - only loads when packages/todo-bd-sync exists
async function initTodoBdSync(pi: ExtensionAPI): Promise<void> {
	try {
		const mod = await import("./packages/todo-bd-sync/dist/extension.js");
		mod.registerTodoBdSync(pi);
	} catch {
		// todo-bd-sync not available
	}
}

// --- config-capture: Auto-detect and document API configuration -------------
// Lazy import - only loads when packages/config-capture exists
async function initConfigCapture(pi: ExtensionAPI): Promise<void> {
	try {
		const mod = await import("./packages/config-capture/dist/index.js");
		mod.registerConfigCapture(pi, { debug: false });
	} catch {
		// config-capture not available
	}
}

// --- qdrant-vector-search: Semantic skill search via Qdrant -------------------
// Check config and report status — right after Jev for discoverability
async function initQdrant(): Promise<void> {
	addHarnessMessage("Qdrant", "checking configuration", "wait");
	try {
		const { getQdrantConfig } = await import("./packages/skills/dist/loader.js");
		const cfg = getQdrantConfig();
		if (cfg) {
			// Check if OpenAI embedding key is available
			const { getOpenAIApiKey } = await import("./packages/qdrant-skills/dist/embedder.js");
			const embeddingKey = getOpenAIApiKey();
			if (embeddingKey) {
				logStartup("[pi-harness] Qdrant vector search ready");
				addHarnessMessage("Qdrant", "verifying connection...", "ok");

				// Verify Qdrant connection with health check
				try {
					// Use /healthz endpoint (not /health) for Qdrant
					const healthUrl = `${cfg.url}/healthz`;
					const healthResponse = await fetch(healthUrl, {
						headers: cfg.apiKey ? { "api-key": cfg.apiKey } : {},
					});
					if (healthResponse.ok) {
						addHarnessMessage("Qdrant", "ready (connection verified)", "ok");
					} else {
						addHarnessMessage("Qdrant", "not ready (connection failed)", "warn", [
							`Health check returned: ${healthResponse.status} ${healthResponse.statusText}`,
							"Check cluster URL and network access, then reload Pi.",
							"If the cluster URL or the key is wrong, replace it:",
							...keyFileFixesOrFallback("Qdrant", ["cluster endpoint", "API key"]),
						]);
					}
				} catch (healthErr) {
					addHarnessMessage("Qdrant", "not ready (connection failed)", "warn", [
							`Error: ${healthErr instanceof Error ? healthErr.message : String(healthErr)}`,
							"Check cluster URL and network access, then reload Pi.",
							"If the cluster URL or the key is wrong, replace it:",
							...keyFileFixesOrFallback("Qdrant", ["cluster endpoint", "API key"]),
						]);
				}
			} else {
				logStartup("[pi-harness] Qdrant ready (no embedding key — skills won't be vector-indexed)");
				addHarnessMessage("Qdrant", "embedding key missing; vector indexing unavailable", "warn", [
					...keyFileFixesOrFallback("Qdrant", ["embedding key"]),
					"Or set OPENAI_API_KEY in the environment, then reload Pi.",
				]);
				logStartup('[pi-harness] For vector search: echo "{openai-api-key}" > ~/.pi-harness-runtime/keys/openai-api-key.txt');
			}
		} else {
			logStartup("[pi-harness] Qdrant not configured. Set keys to enable vector skill search:");
			addHarnessMessage("Qdrant", "not configured", "warn", [
				...keyFileFixesOrFallback("Qdrant", ["cluster endpoint", "API key"]),
				"Or set QDRANT_CLUSTER_ENDPOINT and QDRANT_API_KEY in the environment, then reload Pi.",
			]);
			logStartup(`  echo "{cluster-url}" > ~/.pi-harness-runtime/keys/qdrant-cluster-url.txt`);
			logStartup(`  echo "{api-key}" > ~/.pi-harness-runtime/keys/qdrant-api-key.txt`);
		}
	} catch {
			addHarnessMessage("Qdrant", "initialization failed", "err", [
				"How to fix: Check Qdrant cluster is running and credentials are correct",
				"Verify QDRANT_CLUSTER_ENDPOINT and QDRANT_API_KEY are set.",
				"If the cluster URL or the key is wrong, replace it:",
				...keyFileFixesOrFallback("Qdrant", ["cluster endpoint", "API key"]),
			]);
	}
}

/**
 * The shared skill graph (OmniGraph).
 *
 * The source is optional: a machine without it behaves exactly as before.
 * Every machine gets the row of the graph in the startup summary, next to
 * the row of Qdrant: the row names the endpoint that is read when the
 * graph is read, and the way to configure the graph when it is not - so
 * the user sees which graph the machine uses and how it is turned on.
 */
async function initOmnigraph(
	pi: ExtensionAPI,
): Promise<{ placeRow: (anchor?: string) => void } | null> {
	try {
		const { initOmnigraphSkills } = await import(
			"./harness/omnigraph/startup.js"
		);
		let saasConfigured = false;
		try {
			const { isSkillSyncConfigured } = await import(
				"./harness/skill-sync.js"
			);
			saasConfigured = isSkillSyncConfigured();
		} catch {
			// The skill service is optional: without it the graph is the
			// source, and nothing else changes.
			saasConfigured = false;
		}
		return initOmnigraphSkills(pi, {
			insert: (anchor, label, text, status, details) => {
				startupStatus.updateAfter(anchor, label, text, status, details);
			},
			log: (message) => logStartup(message),
			saasConfigured,
		});
	} catch (err) {
		logStartup(
			`[pi-harness] The OmniGraph source could not be prepared: ${err instanceof Error ? err.message : String(err)}`,
		);
		return null;
	}
}

// --- telegram-notifications: Telegram bot for harness event notifications ------------
// Sends Telegram messages when jobs complete, tasks finish, or human input is needed.

// Shared Codex session state - accessible by both initTelegram() and the watcher
let _piSessionCwd = "";

/**
 * The workspace of the delegations.
 *
 * The command that records a delegation and the runtime that reads one
 * must agree on the workspace, otherwise a delegation never covers
 * anything. Both use this one.
 */
function delegationWorkspace(): string {
	return _piSessionCwd || "/";
}
const _SETTLE_DELAY_MS = 5000; // Wait 5 seconds after plan ready

interface PlanEvent {
	codexSessionId: string;
	planPath: string;
	planHash: string;
	status: "observed" | "settling" | "ready" | "triggered" | "failed" | "manual_wait" | "done" | "retained" | "needs_recipient";
	ordinal: number;
	lastActivity: number;
	settleTimer: ReturnType<typeof setTimeout> | null;
	fileStableSince: number;
}

interface PendingPINGPONGAction {
	token: string;
	sessionId: string;
	action: "code" | "review" | "code_again" | "done";
	projectRoot: string;
	allowedStage: string;
	expiresAt: number;
	used: boolean;
}

const codexSessionState = {
	deliveredEvents: new Map<string, PlanEvent>(),
	currentCodexSessionId: null as string | null,
	currentProjectRoot: null as string | null,
	currentPlanCandidate: null as { ordinal: number; text: string; timestamp: number } | null,
	pendingActions: new Map<string, PendingPINGPONGAction>(),
	// --- greeting state ---
	greetingBaselineSessionId: null as string | null,  // set on watcher startup
	greetedSessions: new Set<string>(),                 // "piSessionId:codexSessionId"
	pendingGreeting: null as { sessionId: string; projectRoot: string; timestamp: number } | null,
};

// PING_PONG callback action type (different from generic APPROVE/REJECT)
const PING_PONG_ACTIONS = {
	CODE: "ping_code",
	REVIEW: "ping_review",
	CODE_AGAIN: "ping_code_again",
	DONE: "ping_done",
} as const;

// Generate opaque token for PING_PONG action
function createPINGPONGToken(): string {
	const array = new Uint8Array(16);
	crypto.getRandomValues(array);
	return Array.from(array, b => b.toString(16).padStart(2, "0")).join("");
}

// Create a pending PING_PONG action and return its token (used when sending button notifications)
function _createPendingAction(
	sessionId: string,
	action: "code" | "review" | "code_again" | "done",
	projectRoot: string,
	allowedStage: string
): string {
	const token = createPINGPONGToken();
	codexSessionState.pendingActions.set(token, {
		token,
		sessionId,
		action,
		projectRoot,
		allowedStage,
		expiresAt: Date.now() + 30 * 60 * 1000, // 30 min expiry
		used: false,
	});
	return token;
}

// Find pending action by session ID (for /task fallback)
function findPendingActionBySession(sessionId: string): PendingPINGPONGAction | undefined {
	for (const action of codexSessionState.pendingActions.values()) {
		if (action.sessionId === sessionId && !action.used && Date.now() < action.expiresAt) {
			return action;
		}
	}
	return undefined;
}

// Advance Codex task - shared by both button callbacks and /task commands
async function advanceCodexTask(
	token: string,
	action: "code" | "review" | "code_again" | "done",
	pi: ExtensionAPI
): Promise<{ success: boolean; error?: string }> {
	const pending = codexSessionState.pendingActions.get(token);
	
	// Validate pending action
	if (!pending) {
		return { success: false, error: "Action expired or not found" };
	}
	if (pending.used) {
		return { success: false, error: "Action already used" };
	}
	if (Date.now() > pending.expiresAt) {
		codexSessionState.pendingActions.delete(token);
		return { success: false, error: "Action expired" };
	}
	if (pending.sessionId !== codexSessionState.currentCodexSessionId) {
		return { success: false, error: "Session no longer active" };
	}
	if (pending.projectRoot !== codexSessionState.currentProjectRoot) {
		return { success: false, error: "Project root mismatch" };
	}
	
	// Mark as used
	pending.used = true;
	
	// Find the event
	const event = Array.from(codexSessionState.deliveredEvents.values()).find(
		e => e.codexSessionId === pending.sessionId
	);
	if (!event) {
		return { success: false, error: "Session event not found" };
	}
	
	// Check status for code action
	if (action === "code" && event.status !== "manual_wait" && event.status !== "ready") {
		return { success: false, error: `Plan not ready (status=${event.status})` };
	}
	
	// Execute action
	if (action === "code" || action === "code_again") {
		// The decision of the human starts new work: it begins a request.
		// The message reaches Pi as a message of the harness, so the input
		// event cannot begin the scope of the request.
		beginHumanRequest();
		const proceed = `Human approved. Proceed to implement: ${event.planPath}`;
		await sendHarnessMessage(pi, proceed, { deliverAs: "steer" });
		event.status = "triggered";
		logToFile("[codex-trigger]", `Advanced to code: ${event.planPath}`);
	} else if (action === "review") {
		// The decision of the human starts new work: it begins a request.
		beginHumanRequest();
		const review = "Human requests a review of the implementation.";
		await sendHarnessMessage(pi, review, { deliverAs: "steer" });
		logToFile("[codex-trigger]", "Advanced to review");
	} else if (action === "done") {
		event.status = "done";
		logToFile("[codex-trigger]", "Human marked done");
	}
	
	return { success: true };
}

async function initTelegram(pi: ExtensionAPI): Promise<void> {
	addHarnessMessage("Telegram", "initializing", "wait");
	try {
		const notifModule = await import("./packages/notification/dist/index.js");
		const NotificationCenter = notifModule.NotificationCenter;
		const createConversationBridge = notifModule.createConversationBridge;
		const { readFileSync, existsSync } = await import("node:fs");
		const home = process.env.HOME || process.env.USERPROFILE || homedir();
		const keysDir = `${home}/.pi-harness-runtime/keys`;

		const botTokenPath = `${keysDir}/telegram-bot-token.txt`;
		const chatIdPath = `${keysDir}/telegram-chat-id.txt`;
		const lineTokenPath = `${keysDir}/line-access-token.txt`;
		const lineUserIdPath = `${keysDir}/line-user-id.txt`;

		if (!existsSync(botTokenPath) || !existsSync(chatIdPath)) {
			logStartup("[pi-harness] Telegram (@PiHarnessRuntimeBot) not configured:");
			logStartup("[pi-harness]   1. DM @BotFather → /newbot → name it → get token");
			logStartup("[pi-harness]   2. DM @userinfobot → reply shows your chat ID");
			logStartup("[pi-harness]   3. echo \"{token}\" > ~/.pi-harness-runtime/keys/telegram-bot-token.txt");
			logStartup("[pi-harness]   4. echo \"{chat-id}\" > ~/.pi-harness-runtime/keys/telegram-chat-id.txt");
			logStartup("[pi-harness]   5. Reload pi — then DM @PiHarnessRuntimeBot to verify");
			const telegramFixes = keyFileFixesOrFallback("Telegram", ["bot token", "chat id", "allowed user ids"]);
			addHarnessMessage("Telegram", "credentials missing; notifications unavailable", "warn", [
				...telegramFixes,
				"Then reload Pi.",
			]);
			return;
		}

		const botToken = readFileSync(botTokenPath, "utf8").trim();
		const chatId = readFileSync(chatIdPath, "utf8").trim();

		// Load LINE credentials
		const hasLineCredentials = existsSync(lineTokenPath) && existsSync(lineUserIdPath);
		const lineAccessToken = hasLineCredentials ? readFileSync(lineTokenPath, "utf8").trim() : null;
		const lineUserId = hasLineCredentials ? readFileSync(lineUserIdPath, "utf8").trim() : null;

		// The identity of the person the notifications reach. It is hashed
		// before it is stored and never reaches a log file.
		_toolingIdentity = chatId || lineUserId || "";

		if (!botToken || !chatId) {
			logStartup("[pi-harness] Telegram: bot token or chat ID is empty — skipping");
			const emptyFixes = keyFileFixesOrFallback("Telegram", ["bot token", "chat id"]);
			addHarnessMessage("Telegram", "bot token or chat ID is empty; notifications unavailable", "warn", [
				...emptyFixes,
				"Fill the file(s) above, then reload Pi.",
			]);
			return;
		}

		const allowedUserIds = [...getAllowedUserIds()];
		const channels: Array<{
			id: string;
			type: string;
			enabled: boolean;
			config: Record<string, unknown>;
		}> = [
			{
				id: "telegram",
				type: "telegram",
				enabled: true,
				config: { botToken, chatId, allowedUserIds },
			},
		];

		// Who may write into Pi? A group chat id is not a user id: when the
		// allow-list holds only a group id, the inbound path is closed - and
		// that must be visible, not silent.
		const inboundAccess = describeInboundAccess(allowedUserIds, chatId);
		logStartup(`[pi-harness] Telegram inbound: ${inboundAccess}`);
		if (inboundAccess.startsWith("nobody")) {
			addHarnessMessage(
				"Telegram",
				"nobody may write in: the allow-list holds no user id",
				"warn",
				[
					"Write your Telegram user id into ~/.pi-harness-runtime/keys/telegram-allowed-users.txt (a chat id of a group is not a user id).",
					"Then reload Pi.",
				],
			);
		}

		// Add LINE channel if credentials exist
		const lineChannelConfigured = Boolean(hasLineCredentials && lineAccessToken && lineUserId);
		if (lineChannelConfigured) {
			channels.push({
				id: "line",
				type: "line" as const,
				enabled: true,
				config: { channelAccessToken: lineAccessToken, userId: lineUserId },
			});
		}
		// The "LINE: not configured" line (with the fix commands) is reported by
		// reportLineConfiguration() from the top-level init - it must show up
		// even when Telegram itself is not configured.

		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const center = new NotificationCenter({
			enabled: true,
			channels: channels as any,
		});

		await center.initialize();
		// The channel states are only green when the channel really
		// initialized - the credentials alone are not proof that it works.
		telegramChannelState = center.isChannelHealthy("telegram") ? "started" : "failed";
		// The LINE line is only green when the channel really initialized -
		// the credentials alone are not proof that it works.
		if (lineChannelConfigured) {
			if (center.isChannelHealthy("line")) {
				lineChannelState = "started";
				lineChannelDiagnostic = null;
				// The LINE line belongs directly after the Telegram line: the
				// two notification channels are one topic.
				addHarnessMessageAfter(
					"Telegram",
					"LINE",
					"configured and enabled (tap Toggle LINE to disable)",
					"ok",
				);
			} else {
				lineChannelState = "failed";
				// Keep the reason: "the token is wrong" and "LINE is down"
				// need different actions.
				lineChannelDiagnostic = center.getChannelDiagnostic("line");
			}
		}
		if (telegramChannelState !== "started") {
			logStartup("[pi-harness] Telegram: initialization failed — skipping");
			addHarnessMessage("Telegram", "bot verification failed; notifications unavailable", "err", [
				"How to fix: Verify bot token in ~/.pi-harness-runtime/keys/telegram-bot-token.txt",
				"Check the bot exists and token is valid at @BotFather.",
				"Check the bot token and network access, then reload Pi.",
				"If the bot token or the chat id is wrong, replace it:",
				...keyFileFixesOrFallback("Telegram", ["bot token", "chat id"]),
			]);
			return;
		}

		// Register callback handler for inline keyboard button clicks
		const { parseCallbackData, CallbackActions } = await import(
			"./packages/notification/dist/telegram-webhook-handler.js"
		);
		center.setCallbackHandler(async (data: string, _query: { id: string; from: { id: number } }, acknowledge) => {
			const parsed = parseCallbackData(data);
			logToFile("[TelegramCallback]", `action=${parsed.action} target=${parsed.targetId}`);

			// Handle PING_PONG button callbacks
			if (parsed.action === PING_PONG_ACTIONS.CODE || 
				parsed.action === PING_PONG_ACTIONS.REVIEW ||
				parsed.action === PING_PONG_ACTIONS.CODE_AGAIN ||
				parsed.action === PING_PONG_ACTIONS.DONE) {
				// Map action string to internal action type
				const actionMap = {
					[PING_PONG_ACTIONS.CODE]: "code",
					[PING_PONG_ACTIONS.REVIEW]: "review",
					[PING_PONG_ACTIONS.CODE_AGAIN]: "code_again",
					[PING_PONG_ACTIONS.DONE]: "done",
				} satisfies Record<string, "code" | "review" | "code_again" | "done">;
				const internalAction = actionMap[parsed.action];
				
				const result = await advanceCodexTask(parsed.targetId, internalAction, pi);
				if (result.success) {
					logToFile("[TelegramCallback]", `PING_PONG ${internalAction} succeeded`);
					await acknowledge(`Action ${internalAction} applied`);
				} else {
					logToFile("[TelegramCallback]", `PING_PONG ${internalAction} failed: ${result.error}`);
					await acknowledge(`Action failed: ${result.error}`);
				}
				return; // Don't fall through to generic handlers
			}

			switch (parsed.action) {
				case CallbackActions.TOOLING_PREFERENCE: {
					// The proposal is a decision of its own: it never resolves a
					// pending question and it never pauses the work.
					const result = await resolveToolingPreference(
						parsed.targetId,
						"telegram",
						pi,
					);
					await acknowledge(
						result.applied
							? `Saved - ${result.reason}`
							: `Stale button - ${result.reason}`,
					);
					break;
				}
				case CallbackActions.APPROVE: {
					// The user clicked Continue. The request ID in the
					// callback data is the canonical one, so the click
					// resolves exactly this question.
					logToFile("[TelegramCallback] Approved - user clicked Continue, resuming work");
					if (!applyChannelApproval(parsed.action, parsed.targetId, "telegram")) {
						await acknowledge("Stale button - no pending question to approve");
					}
					break;
				}
				case CallbackActions.REJECT: {
					// The user clicked Not yet - dismiss and pause.
					logToFile("[TelegramCallback] Rejected - user clicked Not yet, pausing");
					if (!applyChannelApproval(parsed.action, parsed.targetId, "telegram")) {
						await acknowledge("Stale button - no pending question to reject");
					}
					break;
				}
				case CallbackActions.WEEK_COUNTDOWN:
				case CallbackActions.WEEK_MANUAL: {
					// The decision about the weekly allowance of the provider.
					// It is the human alone: the judge is never asked, and the
					// first answer wins.
					const decision: WeeklyDecision =
						parsed.action === CallbackActions.WEEK_COUNTDOWN
							? "countdown"
							: "manual";
					const result = await resolveWeeklyDecision(
						parsed.targetId,
						decision,
						"telegram",
					);
					await acknowledge(result.message);
					break;
				}
				case CallbackActions.PLAN_RECIPIENT: {
					// The user chose the Pi instance that receives the plan.
					// The choice is the human alone, the first answer wins,
					// and the plan is never broadcast.
					const result = await resolvePlanRecipient(
						parsed.targetId,
						"telegram",
					);
					await acknowledge(result.message);
					break;
				}
				default:
					// Check for channel toggle actions
					if (parsed.action === "toggle_telegram") {
						const telegramEnabled = (center as any).isChannelEnabled?.("telegram") ?? true;
						(center as any).setChannelEnabled?.("telegram", !telegramEnabled);
						logToFile("[TelegramCallback]", `Telegram ${!telegramEnabled ? "enabled" : "disabled"}`);
						await acknowledge(`Telegram notifications ${!telegramEnabled ? "enabled" : "disabled"}`);
					} else if (parsed.action === "toggle_line") {
						const lineEnabled = (center as any).isChannelEnabled?.("line") ?? true;
						(center as any).setChannelEnabled?.("line", !lineEnabled);
						// The decision must survive a restart: the startup
						// summary has to know that the channel was turned off
						// on purpose.
						persistChannelDecision("line", !lineEnabled);
						logToFile("[TelegramCallback]", `LINE ${!lineEnabled ? "enabled" : "disabled"}`);
						await acknowledge(`LINE notifications ${!lineEnabled ? "enabled" : "disabled"}`);
						// The startup line must tell the truth.
						reportLineConfiguration();
					} else {
						logToFile("[TelegramCallback]", `Unknown action: ${parsed.action}`);
					}
				}
			});

		// Register message handler to forward Telegram messages to Pi
		center.setMessageHandler(async (text: string, _chatId: string) => {
			// Parse /notify-settings command for channel management
			// Usage: /notify-settings - show current status
			//        /notify-settings telegram on - enable Telegram
			//        /notify-settings line off - disable LINE
			//        /notify-settings all on - enable all channels
			const settingsMatch = text.match(/^\/notify-settings(?:\s+(\w+)\s+(on|off))?/i);
			if (settingsMatch || text === "/notify-settings") {
				const [, channel, action] = settingsMatch || [];

				if (action && channel) {
					const isEnabled = action === "on";
					const targetChannels = channel === "all" ? ["telegram", "line"] : [channel];
					for (const ch of targetChannels) {
						center.setChannelEnabled?.(ch, isEnabled);
						// The decision must survive a restart.
						persistChannelDecision(ch, isEnabled);
						logToFile("[NotifySettings]", `Set ${ch} to ${isEnabled ? "enabled" : "disabled"}`);
					}
					if (targetChannels.includes("line")) {
						// The startup line must tell the truth.
						reportLineConfiguration();
					}
				}

				// Show current status
				const telegramStatus = center.isChannelEnabled?.("telegram") ? "ON" : "OFF";
				const lineStatus = center.isChannelEnabled?.("line") ? "ON" : "OFF";
				logToFile("[NotifySettings]", `Current: Telegram=${telegramStatus}, LINE=${lineStatus}`);
				logToFile("[NotifySettings]", `Commands: /notify-settings telegram on|off, /notify-settings line on|off, /notify-settings all on|off`);
				return;
			}

			// Parse /task <session-id> <action> commands
			const taskCommandMatch = text.match(/^\/task\s+(\S+)\s+(code|review|done)\s*$/i);
			if (taskCommandMatch) {
				const [, sessionId, action] = taskCommandMatch;
				
				// Map action string to internal type
				const actionMap: Record<
					string,
					"code" | "review" | "code_again" | "done" | undefined
				> = {
					code: "code",
					review: "review",
					done: "done",
				};
				const internalAction = actionMap[action.toLowerCase()];
				if (!internalAction) {
					logToFile("[codex-trigger]", `Unknown /task action: ${action}`);
					return;
				}
				
				// For /task, find pending action by session ID (buttons use token directly)
				const pendingAction = findPendingActionBySession(sessionId);
				if (!pendingAction) {
					logToFile("[codex-trigger]", `No pending action found for session: ${sessionId}`);
					return;
				}
				
				// Validate cwd for code/review
				if (internalAction === "code" || internalAction === "review") {
					if (_piSessionCwd && codexSessionState.currentProjectRoot && 
					    _piSessionCwd !== codexSessionState.currentProjectRoot) {
						logToFile("[codex-trigger]", `Cwd mismatch: Pi cwd=${_piSessionCwd} vs project=${codexSessionState.currentProjectRoot}`);
						return;
					}
				}
				
				logToFile("[codex-trigger]", `Human command: /task ${sessionId} ${action}`);
				const result = await advanceCodexTask(pendingAction.token, internalAction, pi);
				if (!result.success) {
					logToFile("[codex-trigger]", `/task failed: ${result.error}`);
				}
				return;
			}
			
			// The user's own words stay out of the log files: only the length
			// is recorded.
			logToFile("[TelegramInbound]", `Forwarding message to Pi (${text.length} chars)`);
			// A message of the human begins a new request: the work of the
			// request that ran before it is history now. The message reaches
			// Pi through the harness, so the input event cannot begin the
			// scope of the request: the seam that sends it remembers that
			// it carries the words of the human.
			beginHumanRequest();
			// Forward the message to Pi as a user message
			await sendHumanMessage(pi, text, { deliverAs: "steer" });
		});

		// Wire to singleton nc() helper so all event emitters can reach Telegram
		_nc = {
			center,
			notify: (event: string, ctx: Record<string, unknown>) =>
				center.notify(event as never, ctx as never),
			notifyWithApproval: (
				event: string,
				ctx: Record<string, unknown>,
				options?: { approveLabel?: string; rejectLabel?: string },
			) => center.notifyWithApproval(event as never, ctx as never, options as never),
			notifyWithButtons: (
				event: string,
				ctx: Record<string, unknown>,
				buttons: Array<{ text: string; action: string; targetId: string; url?: string }>,
			) => center.notifyWithButtons(event as never, ctx as never, buttons as never),
		};

		// Wire to GLMQuotaCountdown so it sends Telegram alerts
		try {
			const { getGLMQuotaCountdown } = await import("./harness/index.js");
			getGLMQuotaCountdown().setNotificationCenter(center);
		} catch { /* not critical */ }

		// Register conversation bridge to send assistant responses to Telegram
		createConversationBridge(pi, center);

		// Log the actual bot username (fetched from Telegram API via getMe)
		const botUsername = center.getTelegramBotUsername();
		const telegram = center.getTelegramAdapter();
		telegram?.setGreetingVerifiedHandler(() => {
			addHarnessMessage("Telegram", "ready (tap Toggle Telegram to disable)", "ok");
		});

		// Set adapter for relay streaming (receives callbacks via WebSocket)
		setRelayTelegramAdapter(telegram);

		pi.on("session_shutdown", () => {
			telegram?.stopPolling();
			_relayClient?.disconnect();
		});

		// Initialize relay streaming (receives callbacks via WebSocket)
		// In webhook mode, streaming delivers callbacks in real-time
		await initRelayStream();

		const greeting = await telegram?.sendStartupGreeting();
		logStartup(`[pi-harness] Telegram greeting result: ${JSON.stringify(greeting)}`);
		if (!greeting?.success) {
			logStartup("[pi-harness] Telegram: startup greeting delivery failed - see logs");
			addHarnessMessage("Telegram", "bot verified; Hi delivery failed", "err", [
				"Open your bot in Telegram and press Start; unblock it if necessary.",
				"Verify telegram-chat-id.txt in ~/.pi-harness-runtime/keys/ and network access, then reload Pi.",
				"If the chat id is wrong, replace it:",
				...keyFileFixesOrFallback("Telegram", ["chat id"]),
			]);
			return;
		}
		// Polling and the remote webhook are mutually exclusive. Telegram
		// rejects getUpdates while a webhook is active, and the rejected poll
		// also terminates the getUpdates stream of every other poller of this
		// bot, which delayed the inbound text messages by seconds.
		if (telegram) {
			// A 409 (a webhook or another poller owns this bot) stops the
			// inbound path. The user must see it - a silent 409 looks like a
			// working inbound path.
			telegram.onPollStopped = (reason) => {
				addHarnessMessage("Telegram", `inbound polling stopped: ${reason}`, "warn", [
					"Telegram rejects getUpdates (409) while a webhook or another poller owns this bot.",
					"Stop the other poller of this bot (or remove the remote webhook), then reload Pi.",
				]);
			};
			if (!telegram.isWebhookConfigured()) {
				telegram.startPolling();
				// The poll may already have been rejected (a 409 fires the
				// callback above); make the reason visible either way.
				const stopReason = telegram.getPollStopReason();
				if (stopReason) {
					addHarnessMessage("Telegram", `inbound polling stopped: ${stopReason}`, "warn", [
						"Stop the other poller of this bot (or remove the remote webhook), then reload Pi.",
					]);
				}
			}
		}
		if (!telegram?.isGreetingVerified()) {
			addHarnessMessage("Telegram", "Hi sent; tap Say Hi to verify inbound (tap Toggle Telegram to disable)", "wait");
		}
		if (botUsername) {
			logStartup(`[pi-harness] Telegram (@${botUsername}) ready — DM the bot to receive alerts`);
		} else {
			logStartup(`[pi-harness] Telegram notifications ready`);
		}
	} catch (err) {
		// The channel did not come up: the state must say so - otherwise the
		// LINE line blames Telegram for not being configured (it was).
		telegramChannelState = "failed";
		logStartup(`[pi-harness] Telegram: init failed - ${err instanceof Error ? err.message : String(err)}`);
		addHarnessMessage("Telegram", "initialization failed; notifications unavailable", "err", [
			"How to fix: Check logs at /tmp/pi-harness.log for Telegram errors",
			"Ensure TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are set correctly.",
			"If the bot token or the chat id is missing or wrong, replace it:",
			...keyFileFixesOrFallback("Telegram", ["bot token", "chat id"]),
		]);
	}
}

// ============================================================================
// --- relay-stream: WebSocket streaming for real-time Telegram callbacks -------
// ============================================================================
// Wires RelayClient to the Telegram adapter for two-way streaming communication.
// When callbacks arrive via WebSocket, they are forwarded to the adapter's
// handleWebhookUpdate() for proper greeting verification and callback handling.

let _relayTelegramAdapter: any = null;
let _relayClient: RelayClient | null = null;

/**
 * Set the Telegram adapter for relay streaming (called from initTelegram)
 */
function setRelayTelegramAdapter(adapter: any) {
	_relayTelegramAdapter = adapter;
}

/**
 * Resolve the relay endpoint from the SAME sources the relay server uses
 * (env -> dedicated key file -> the telegram webhook url/secret), so the
 * client and the server always agree on the URL and the token.
 * The token value is never logged - only the source it came from.
 */
function resolveRelayEndpointForHarness() {
	return resolveRelayEndpoint({ keysDir: join(homedir(), ".pi-harness-runtime", "keys") });
}

/**
 * The fix commands for the parts of the relay endpoint that are missing.
 * Only the missing part is listed - a relay that has a URL but no token must
 * not tell the user to create the URL file.
 */
function relayEndpointFixes(endpoint: {
	url?: string | null;
	token?: string | null;
	missing?: string[] | null;
}): string[] {
	const fixes: string[] = [];
	if (!endpoint.token) {
		fixes.push(...keyFileFixesOrFallback("Relay", ["auth token"]));
	}
	if (!endpoint.url) {
		// A rejected environment variable has the priority over the key file:
		// creating relay-ws-url.txt would not help while RELAY_WS_URL is
		// still set to the rejected value.
		const rejectedEnv = Array.isArray(endpoint.missing)
			? endpoint.missing.some(
					(reason) =>
						reason.startsWith("rejected source:") && reason.includes("env RELAY_WS_URL"),
				)
			: false;
		if (rejectedEnv) {
			fixes.push("Unset RELAY_WS_URL or set it to a ws:// or wss:// URL, then reload Pi.");
		} else {
			fixes.push(...keyFileFixesOrFallback("Relay", ["WebSocket URL"]));
		}
	}
	return fixes;
}

/**
 * The startup message of a label, if there is one.
 */
function harnessMessage(label: string): { label: string; text: string; status: string } | undefined {
	return harnessMessages.find((m) => m.label === label);
}

/**
 * Report the relay configuration in the startup summary.
 *
 * Called from the top-level init (not from initTelegram) so the line also
 * shows up when Telegram itself is not configured - that is exactly the
 * fresh-install case where the user needs the instructions.
 */
function reportRelayConfiguration(): void {
	let endpoint: ReturnType<typeof resolveRelayEndpointForHarness>;
	try {
		endpoint = resolveRelayEndpointForHarness();
	} catch {
		return;
	}
	if (endpoint.url && endpoint.token) {
		// The endpoint is configured. On the first report the connection path
		// owns the line (it reports "connected"); a later report (a new
		// session) refreshes a stale warning line.
		const existing = harnessMessage("Relay");
		if (existing && (existing.status === "warn" || existing.status === "ok")) {
			if (relayStreamConnected) {
				addHarnessMessage("Relay", "connected; live callbacks enabled", "ok");
			} else {
				addHarnessMessage("Relay", "endpoint configured; live stream not connected", "warn", [
					"Check the relay server and the network, then reload Pi.",
				]);
			}
		}
		return;
	}
	// The relay is optional: a user who never set it up (and whose Telegram
	// channel does not work either) must not see a permanent warning with
	// fix commands. The Telegram line carries the instructions in that case.
	if (!relayShouldBeReported({
		hasRelayKeyFile: hasAnyRelayKeyFile(),
		telegramConfigured: telegramIsConfigured(),
	})) {
		return;
	}
	// `missing` names the real cause - e.g. "rejected source: env RELAY_WS_URL
	// (not a ws:// or wss:// URL)" - so the user does not create a key file
	// for a problem that lives in the environment. It never holds a secret.
	// The "not resolved (looked at ...)" entries are left out - the fix
	// commands below already name the sources.
	const reasons = Array.isArray(endpoint.missing)
		? endpoint.missing.filter((reason) => reason.startsWith("rejected source:"))
		: [];
	const report = relayEndpointReport({
		missingUrl: !endpoint.url,
		missingToken: !endpoint.token,
		reasons,
		fixes: relayEndpointFixes(endpoint),
	});
	addHarnessMessage(report.label, report.text, report.status, report.details);
}

/**
 * The startup row of the trace of the session.
 *
 * The row sits next to the rows of the services (Qdrant, Honcho, the
 * graph), because it answers the same kind of question: where does the
 * data of this session go.
 *
 * The row is never a promise: it names the mode that is configured, and
 * it only claims the delivery to the server when the server acknowledged
 * a batch. A local-only machine gets a healthy row - it never asked for
 * a server.
 */
function reportSessionDiagnostics(): void {
	try {
		const status = sessionDiagnosticsStatus();
		const row = sessionDiagnosticsRow({
			storage: status.storage,
			archiveWritable: status.archiveWritable,
			recorded: status.recorded,
			archived: status.archived,
			shipped: status.shipped,
			failed: status.failed,
			dropped: status.dropped,
			deliveryVerified: status.deliveryVerified,
			deliveryHealthy: status.deliveryHealthy,
			deliveryLastError: status.lastError,
			deliveryFailed: status.deliveryFailed,
			spoolDepth: status.spoolDepth,
			lastAcknowledgedAt: status.lastAcknowledgedAt,
			remoteUnavailableReason: status.remoteUnavailableReason,
			pairing: status.pairing,
			pairingReason: status.pairingReason,
		});
		startupStatus.updateAfter(
			"Qdrant",
			SESSION_DIAGNOSTICS_LABEL,
			row.text,
			row.status,
			row.details,
		);
	} catch {
		// The row is a convenience: a failure of the diagnostics must not
		// stop the session from starting.
	}
}

/**
 * The startup row of the reviewed learning workflow.
 *
 * The row is only written when the workflow is turned on, because a
 * machine that does not learn needs no row about learning. The row names
 * the state that was measured and the ability of the graph of the
 * machine. It never names a private path, and it never claims a learning
 * that was not measured: a configured endpoint is not a learning.
 */
async function reportLearning(): Promise<void> {
	try {
		const { measureLearning, learningRow, learningEnabled } = await import(
			"./harness/learning/startup.js"
		);
		const { defaultLearningDir } = await import(
			"./harness/learning/journal.js"
		);
		if (!learningEnabled()) return;
		const state = measureLearning(defaultLearningDir());
		if (state.readiness === "disabled") return;
		const row = learningRow(state);
		startupStatus.updateAfter(
			"Omnigraph",
			"Learning",
			row.text,
			row.status,
			row.details,
		);
	} catch {
		// The row is a convenience: a failure of the learning must not stop
		// the session from starting.
	}
}

/**
 * Put a startup line directly after another one.
 *
 * The notification channels belong together: the Telegram line and the LINE
 * line must not be separated by a line that another feature added in
 * between.
 */
function addHarnessMessageAfter(
	anchorLabel: string,
	label: string,
	text: string,
	status: HarnessStatus = "wait",
	details?: string[],
): void {
	startupStatus.updateAfter(anchorLabel, label, text, status, details);
}

/**
 * Remember an explicit channel decision.
 *
 * The notification center keeps the state in memory (and in its own
 * database). The startup summary needs the decision BEFORE any channel is
 * initialized, and it must survive a restart - so it is written to the
 * notification settings.
 */
function persistChannelDecision(channel: string, enabled: boolean): void {
	if (!setChannelDisabled(channel, !enabled)) {
		logToFile("[NotifySettings]", `Could not persist the ${channel} decision`);
	}
}

/**
 * Did the user explicitly turn the LINE channel off?
 *
 * Only an explicit decision counts. A missing key file means the channel
 * was never configured - that is a different state with a different
 * meaning, and it must not be shown as "disabled".
 */
function lineIsExplicitlyDisabled(): boolean {
	return isChannelDisabled("line");
}

/**
 * Report the LINE configuration in the startup summary.
 *
 * Like the relay line this is reported from the top-level init (not from
 * initTelegram) so the line also shows up when Telegram itself is not
 * configured - that is exactly the fresh-install case where the user needs
 * the instructions. The "configured" line stays with initTelegram, which owns
 * the channel.
 *
 * The line is always reported: a fresh install must show that LINE is one
 * of the two notification channels, together with the steps that make it
 * work.
 */
function reportLineConfiguration(): void {
	const report = lineConfigurationReport({
		audit: getKeyFileAudit(),
		// An explicit opt-out is the only thing that makes the channel
		// "disabled".
		disabled: lineIsExplicitlyDisabled(),
		channelState: lineChannelState,
		telegramConfigured: telegramIsConfigured(),
		// Both credentials are named: a LINE channel needs the access token
		// AND the user id. The fallback makes sure that a warning always
		// carries a command, even when the audit could not answer.
		fixes: keyFileFixesOrFallback("LINE", ["channel access token", "user id"]),
		// The startup check validates the access token - the user id is only
		// the recipient, so it must not be named as the cause.
		accessTokenFixes: keyFileFixesOrFallback("LINE", ["channel access token"]),
		// The reason the channel did not start (invalid token, LINE down, ...).
		channelDiagnostic: lineChannelDiagnostic,
		// Without Telegram the LINE channel cannot start - the user needs
		// the Telegram commands, not only an explanation.
		telegramFixes: keyFileFixesOrFallback("Telegram", ["bot token", "chat id"]),
	});
	if (!report) return;
	addHarnessMessageAfter("Telegram", report.label, report.text, report.status, report.details);
}

/**
 * Is Telegram configured and working?
 *
 * The LINE channel starts together with the Telegram channel - the startup
 * summary names the real cause when the LINE channel did not start. The
 * answer comes from the runtime (the channel really initialized), not from
 * the presence of the key files: a token the API rejects is not a working
 * Telegram.
 */
function telegramIsConfigured(): boolean {
	return telegramChannelState === "started";
}

/**
 * Does the key directory hold a relay credential (or the webhook url the
 * relay url is derived from)?
 *
 * The relay is an optional feature: a user who never set it up must not see
 * a permanent warning with fix commands. The line appears as soon as one of
 * the relay key files exists or as soon as the Telegram channel works (the
 * relay serves the Telegram callbacks).
 */
function hasAnyRelayKeyFile(): boolean {
	try {
		return readdirSync(harnessKeysDir()).some(
			(entry) =>
				entry === "relay-ws-url.txt" ||
				entry === "relay-auth-token.txt" ||
				entry === "telegram-webhook-url.txt",
		);
	} catch {
		return false;
	}
}

/**
 * Handle one callback that arrived over the relay stream.
 *
 * The handler lives outside of the initializer: the initializer opens a
 * connection, and the decisions that a callback carries are a different
 * concern. One resolver answers every channel, so a LINE postback and a
 * Telegram button click reach the same decision.
 */
async function handleRelayCallback(callback: CallbackPayload): Promise<void> {
	logToFile(
		"[RelayStream]",
		callback.type === "telegram_message"
			? `Message from ${callback.username || callback.userId} (${(callback.text || "").length} chars)`
			: `Callback: ${callback.action} ${callback.targetId}`,
	);

	// A LINE postback is the same decision as a Telegram button
	// click: one resolver, the same canonical request ID.
	if (callback.type === "line_callback") {
		if (
			callback.action === "biome" ||
			callback.action.startsWith("biome_")
		) {
			// The tooling proposal is a decision of its own: it never
			// resolves a pending question and it never pauses the
			// work. The postback data may arrive split or as one
			// string - both carry the choice and the request ID.
			const raw = callback.action.startsWith("biome_")
				? callback.action.slice("biome_".length)
				: callback.targetId;
			await resolveToolingPreference(raw, "line", _extensionApi);
		} else if (
			callback.action === "weekcountdown" ||
			callback.action === "weekmanual" ||
			callback.action.startsWith("weekcountdown_") ||
			callback.action.startsWith("weekmanual_")
		) {
			// The decision about the weekly allowance is the same
			// decision as in Telegram: one resolver, the first
			// answer wins. The postback data arrives split into
			// the action and the request ID, and it may arrive as
			// one string.
			const separator = callback.action.indexOf("_");
			const raw =
				separator === -1
					? callback.targetId
					: callback.action.slice(separator + 1);
			const decision: WeeklyDecision =
				callback.action.startsWith("weekcountdown")
					? "countdown"
					: "manual";
			await resolveWeeklyDecision(raw, decision, "line");
		} else if (
			callback.action === "planpick" ||
			callback.action.startsWith("planpick_")
		) {
			// The choice of the recipient of a plan is the same
			// choice as in Telegram: one resolver, the first
			// answer wins. The postback data arrives split into
			// the action and the token of the candidate, and it may
			// arrive as one string.
			const separator = callback.action.indexOf("_");
			const raw =
				separator === -1
					? callback.targetId
					: callback.action.slice(separator + 1);
			await resolvePlanRecipient(raw, "line");
		} else {
			applyChannelApproval(callback.action, callback.targetId, "line");
		}
	}

	// Forward Telegram callbacks to the adapter
	if (callback.type === "telegram_callback" && _relayTelegramAdapter) {
		// The mapping is a pure function (harness/telegram-update.ts) so
		// that it can be tested without the harness.
		const update = buildTelegramCallbackUpdate({
			id: callback.id,
			action: callback.action,
			targetId: callback.targetId,
			callbackQueryId: callback.callbackQueryId,
			userId: callback.userId,
			username: callback.username,
			messageId: callback.messageId,
			chatId: callback.chatId,
			isBot: callback.isBot,
		});
		if (update) {
			try {
				await _relayTelegramAdapter.handleWebhookUpdate(update);
				logToFile("[RelayStream]", "Callback processed by Telegram adapter");
			} catch (err) {
				logToFile("[RelayStream]", `Adapter error: ${oneLineError(err)}`);
			}
		}
	}

	// Forward a Telegram TEXT message (the user typed it) to the adapter
	if (callback.type === "telegram_message" && _relayTelegramAdapter) {
		// The mapping is a pure function (harness/telegram-update.ts) so
		// that it can be tested without the harness.
		const update = buildTelegramMessageUpdate({
			userId: callback.userId,
			username: callback.username,
			messageId: callback.messageId,
			chatId: callback.chatId,
			text: callback.text,
			isBot: callback.isBot,
		});
		if (update) {
			try {
				await _relayTelegramAdapter.handleWebhookUpdate(update);
				logToFile("[RelayStream]", "Message processed by Telegram adapter");
			} catch (err) {
				logToFile("[RelayStream]", `Adapter error: ${oneLineError(err)}`);
			}
		}
	}
}

/**
 * Initialize relay streaming for real-time callback delivery.
 * Connects to the relay WebSocket server and forwards Telegram callbacks
 * to the adapter for proper greeting verification and handling.
 */
async function initRelayStream(): Promise<void> {
	const endpoint = resolveRelayEndpointForHarness();

	if (!endpoint.url || !endpoint.token) {
		logToFile(
			"[RelayStream]",
			`Relay endpoint not configured - skipping streaming (${endpoint.missing.join("; ")})`,
		);
		// The startup summary already carries the fix commands (see
		// reportRelayConfiguration) - do not repeat the message here.
		return;
	}

	logToFile(
		"[RelayStream]",
		`Connecting to relay at ${endpoint.url} (${describeRelayEndpoint(endpoint)})`,
	);

	_relayClient = new RelayClient(
		{
			serverUrl: endpoint.url,
			token: endpoint.token,
			// Keep retrying in the background: the relay server may not be up
			// yet when the harness starts.
			retryOnConnectFailure: true,
		},
		{
			onConnected: (sessionId) => {
				logToFile("[RelayStream]", `Connected to relay, session: ${sessionId}`);
				relayStreamConnected = true;
				addHarnessMessage("Relay", "connected; live callbacks enabled", "ok");
			},
			onDisconnected: () => {
				logToFile("[RelayStream]", "Disconnected from relay");
				// A dropped connection must not leave a green "connected"
				// claim in the summary.
				relayStreamConnected = false;
				addHarnessMessage("Relay", "live stream disconnected; reconnecting", "warn", [
					"Check the relay server and the network, then reload Pi.",
				]);
			},
			onSnapshot: (snapshot) => {
				logToFile("[RelayStream]", `Snapshot: ${snapshot.recentCallbacks.length} recent callbacks`);
			},
			onSynchronized: () => {
				logToFile("[RelayStream]", "Synchronized - receiving live events");
			},
			onCallback: async (callback: CallbackPayload) => {
				await handleRelayCallback(callback);
			},
			onError: (error) => {
				logToFile("[RelayStream]", `Error: ${oneLineError(error)}`);
				// The client keeps retrying in the background, so the stream
				// may still come up - but the user must see that the live
				// callbacks are not running yet.
				if (!relayStreamConnected) {
					addHarnessMessage("Relay", "endpoint configured; live stream not connected", "warn", [
						`Error: ${oneLineError(error)}`,
						"Check the relay server and the network, then reload Pi.",
					]);
				}
			},
		},
		{
			// A TUI owns the terminal: the relay diagnostics belong in the log
			// file. A console write would land in the prompt input field
			// ("[RelayClient] Connected ...").
			log: (message) => logToFile("[RelayStream]", `log: ${message}`),
			warn: (message) => logToFile("[RelayStream]", `warn: ${message}`),
			error: (message) => logToFile("[RelayStream]", `error: ${message}`),
		}
	);

	try {
		await _relayClient.connect();
		logToFile("[RelayStream]", "Relay stream initialized successfully");
	} catch (err) {
		logToFile("[RelayStream]", `Failed to connect: ${err}`);
	}
}

/**
 * Console guard - the TUI owns the terminal.
 *
 * A library that writes to the console puts its text into the prompt input
 * field ("[RelayClient] Connected ..."). In TUI mode every console call goes
 * to the harness log instead. An error is also surfaced as a harness message,
 * so a crash is never invisible.
 */
function initConsoleGuard(pi: ExtensionAPI): void {
	let restore: (() => void) | null = null;
	// A reload emits session_start BEFORE the previous session_shutdown:
	// the guard must stay installed for the new session. The console is only
	// given back when every started session has been shut down.
	let starts = 0;
	let shutdowns = 0;
	const recentErrors = new Map<string, number>();

	pi.on("session_start", (_event, ctx) => {
		starts++;
		if (ctx.mode !== "tui" || restore) return;
		restore = installConsoleGuard({
			sink: (level, message) => {
				logToFile("[Console]", `${level}: ${message}`);
				if (level !== "error") return;
				// One message per 30s: a crash must be visible, a loop must not flood.
				const now = Date.now();
				if (now - (recentErrors.get(message) ?? 0) < 30_000) return;
				recentErrors.set(message, now);
				const text = message.length > 200 ? `${message.slice(0, 200)}...` : message;
				addHarnessMessage("Console", text, "err");
			},
		});
		logToFile("[Console]", "Console redirected to the log file (TUI mode)");
	});

	pi.on("session_shutdown", () => {
		shutdowns++;
		// Only the last session may take the console back.
		if (!restore || shutdowns < starts) return;
		restore();
		restore = null;
	});
}

/**
 * The fallback connector for the MCP servers that extensions register.
 *
 * Pi expects the extension that handles `mcp_servers_change` to be the one
 * that connects the registered servers. The built-in MCP extension of Pi
 * does that job while it is active; this connector takes over only the
 * servers that nobody else connected, and the tools of the session are the
 * evidence of who did what.
 *
 * The connector works in the background: the session does not wait for it,
 * because a server that nobody connected is a rare case and the tools of a
 * server that is still connecting arrive late anyway.
 */
function initMcpConnector(pi: ExtensionAPI): void {
	// The typings of the installed runtime may be older than the event
	// itself, so the registration uses the structural type of the API.
	// SAFETY: the host registers the events of the connector; the structural type describes how the connector uses the host.
	const registrar = pi as unknown as {
		on: (
			event: string,
			handler: (...args: unknown[]) => void | Promise<void>,
		) => void;
	};
	// SAFETY: the host is the API of the connector (the registration of the events and the sessions of the tools).
	const connector = createMcpConnector(pi as unknown as McpConnectorApi, {
		// The scope decides before the connector creates a transport: a
		// server that the scope of Pi excludes is never connected, so its
		// tools never enter the session.
		policy: mcpScopePolicy,
		loadLibrary: async (): Promise<McpClientLibrary> => {
			const mod = await import("@earendil-works/pi-mcp");
			// SAFETY: the package exports the client and the two transports
			// with these names; the interface describes how the connector
			// uses them.
			return mod as unknown as McpClientLibrary;
		},
		log: (message: string): void => {
			logStartup(`[pi-harness] ${message}`);
		},
	});
	mcpConnector = connector;

	// The registration of a server while the extensions load is read with
	// getMcpServers() on session_start; a later registration fires the
	// change event. Both paths lead to the same place.
	pi.on("session_start", () => {
		void connector.connectPending().catch((error: unknown) => {
			logStartup(
				`[pi-harness] the MCP fallback connector failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		});
	});

	registrar.on("mcp_servers_change", () => {
		void connector.connectPending().catch((error: unknown) => {
			logStartup(
				`[pi-harness] the MCP fallback connector failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		});
	});

	pi.on("session_shutdown", () => {
		// The session is over. The connector stops: nothing that is still
		// pending may touch the runtime, because the runtime refuses those
		// calls and the refusal would be read as a broken server.
		void connector.stop().catch(() => {
			// A broken connection needs no closing.
		});
	});
}

// --- honcho-memory: Honcho MCP for peer/user memory via https://mcp.honcho.dev ------
// Registers the Honcho MCP server with Pi's NATIVE MCP support and implements
// the automatic memory lifecycle:
// - Ingest sanitized messages on completed turns
// - Retrieve relevant context before agent execution
// - Deduplication by message ID
// - Bounded context injection with provenance

/**
 * The contract of the Honcho integration module.
 *
 * The module is loaded at runtime, so the shape of its exports is declared
 * here: this is the only part TypeScript cannot check for us.
 */
interface HonchoModule {
	initHoncho: (options: {
		apiKey?: string;
		pi?: HonchoMcpRegistrar;
		/** Whether the session is over. The probe of the credential stops with it. */
		isSessionEnded?: () => boolean;
	}) => Promise<HonchoInitResult>;
	registerHonchoLifecycle: (pi: unknown) => void;
	/** The credential: the environment wins over the key file. */
	loadHonchoApiKey: () => string | undefined;
	/** Removes the credential from a text. */
	redactHonchoKey: (text: string, apiKey: string) => string;
	/**
	 * The state of the MCP server in the session.
	 *
	 * The state is read from the tools of the session, not from the
	 * registration: a registration that Pi accepted says that Pi knows the
	 * server, and nothing about a connection.
	 */
	honchoMcpState: (
		pi: HonchoMcpRegistrar | undefined | null,
		registered: boolean,
	) => HonchoMcpState;
	/** The report of the state, for the startup. */
	honchoMcpReport: (state: HonchoMcpState, reason?: string) => HonchoMcpReport;
}

/**
 * How long the startup waits for the tools of the Honcho server.
 *
 * A connector connects the registered servers asynchronously, so the tools
 * are not there when the registration returns. The wait is bounded: a
 * connector that never connects must not hold the session, and the report
 * says what it knows when the wait is over.
 */
const HONCHO_MCP_WAIT_MS = 15_000;

/** The interval between two checks of the tools of the session. */
const HONCHO_MCP_WAIT_INTERVAL_MS = 500;

/**
 * The interval between two checks after the deadline of the wait.
 *
 * The report of the deadline is true at the deadline, but a connector that
 * is slow is not a connector that failed. The watcher keeps looking with a
 * slower rhythm and corrects the row when the tools finally appear.
 */
const HONCHO_MCP_LATE_INTERVAL_MS = 5_000;
/**
 * The connector of the session.
 *
 * The startup report of Honcho names the reason a connection failed, so the
 * report can tell the user what went wrong.
 */
let mcpConnector: McpConnector | null = null;

/**
 * The name of the Honcho MCP server in Pi.
 *
 * The integration keeps the name in its own module, which is loaded lazily:
 * a value import here would load the whole integration at the startup.
 */
const HONCHO_MCP_SERVER_NAME = "honcho";

/**
 * Whether the session is over.
 *
 * The work of a session stops with it. A work that is cut off by the end of
 * the session says nothing about the thing it was about: a closed
 * connection is not a refusal of a server that was never asked.
 */
let sessionEnded = false;

/**
 * The stop of the watcher of the Honcho tools.
 *
 * The watcher corrects the report of the startup while the session lives.
 * When the session ends, the watcher stops: a report that is corrected
 * after the end belongs to no session.
 */
let stopHonchoMcpWatcher: (() => void) | null = null;

/**
 * Correct the report when the tools of the Honcho server appear.
 *
 * The connector of Pi connects the registered servers in the background, so
 * the report of the startup is written before the connection happens. The
 * wait is bounded and the report is only corrected when the tools are
 * really there.
 *
 * The watcher stops when the session ends. A watcher that outlives the
 * session reads the tools of a session that is gone, and the runtime
 * refuses that read: the report would be corrected by a failure that
 * belongs to no session.
 *
 * @param pi The extension API
 * @param honcho The Honcho module
 * @returns The stop of the watcher
 */
function watchHonchoMcpTools(pi: ExtensionAPI, honcho: HonchoModule): () => void {
	// SAFETY: the host registers the events of the Honcho integration, and that integration is the registrar of the module.
	const registrar = pi as unknown as HonchoMcpRegistrar;
	return watchHonchoMcpToolsModule({
		readState: () => honcho.honchoMcpState(registrar, true),
		readFailureReason: () => {
			const status = mcpConnector?.statuses.get(HONCHO_MCP_SERVER_NAME);
			return status?.state === "failed" ? status.reason : undefined;
		},
		report: (state, reason) => honcho.honchoMcpReport(state, reason),
		log: logStartup,
		setRow: (label, text, status, details) =>
			addHarnessMessage(label, text, status, details),
		now: () => Date.now(),
		setTimeout: (callback, ms) => {
			const handle = setTimeout(callback, ms);
			// The watcher must not hold the process of the session.
			if (typeof handle.unref === "function") handle.unref();
			return handle;
		},
		clearTimeout: (handle) =>
			clearTimeout(handle as ReturnType<typeof setTimeout>),
		waitMs: HONCHO_MCP_WAIT_MS,
		intervalMs: HONCHO_MCP_WAIT_INTERVAL_MS,
		lateIntervalMs: HONCHO_MCP_LATE_INTERVAL_MS,
	});
}

async function initHoncho(pi: ExtensionAPI): Promise<void> {
	addHarnessMessage("Honcho", "initializing", "wait");
	let apiKey = "";
	let honcho: HonchoModule | null = null;
	try {
	// Import the Honcho integration module.
	// SAFETY: the module exports the integration of Honcho with these names; the interface describes how the extension uses it.
	honcho = (await import("./harness/honcho-init.js")) as unknown as HonchoModule;

	// The credential comes from the loader of the module: the environment
	// variable wins over the key file, and the file is the per-user default.
	apiKey = honcho.loadHonchoApiKey() ?? "";
	if (!apiKey) {
		// A key file that exists but is empty is a different advice than a
		// missing file.
		const { readFileSync, existsSync } = await import("node:fs");
		const home = process.env.HOME || process.env.USERPROFILE || homedir();
		const keyPath = `${home}/.pi-harness-runtime/keys/honcho-api-key.txt`;
		const emptyFile = existsSync(keyPath) && readFileSync(keyPath, "utf8").trim() === "";

		if (emptyFile) {
			logStartup("[pi-harness] Honcho: API key is empty — skipping");
			addHarnessMessage("Honcho", "API key empty", "warn", [
				...keyFileFixesOrFallback("Honcho", ["API key"]),
				"Then reload Pi.",
			]);
			return;
		}

		logStartup("[pi-harness] Honcho not configured:");
		logStartup("[pi-harness]   Get key: https://app.honcho.dev/api-keys");
		logStartup(`[pi-harness]   Then: echo "{api-key}" > ~/.pi-harness-runtime/keys/honcho-api-key.txt`);
		addHarnessMessage("Honcho", "API key missing", "warn", [
			...keyFileFixesOrFallback("Honcho", ["API key"]),
			"Get a key: https://app.honcho.dev/api-keys",
			"Then reload Pi.",
		]);
		return;
	}

		// Register lifecycle hooks using the new integration
		// SAFETY: pi.on accepts these event names at runtime
		honcho.registerHonchoLifecycle(pi as unknown as { on: (event: string, handler: (...args: unknown[]) => void | Promise<void>) => void });

		// Initialize Honcho with the API key. The integration uses Pi's own MCP
		// client, so no event adapter is passed any more. It also registers
		// the MCP server with the extension API of Pi, so the model and
		// `/mcp` see it - and a refused registration is not fatal: the
		// harness talks to the server through its own MCP client, so only
		// the native tools are missing and the rest of the startup continues.
		// SAFETY: the runtime that runs this extension exposes
		// registerMcpServer (verified with Pi 1.4.0); the local type
		// definitions are older, so the call is cast.
		const result = await honcho.initHoncho({
			apiKey,
			// SAFETY: the host registers the events of the Honcho integration, and that integration is the registrar of the module.
			pi: pi as unknown as HonchoMcpRegistrar,
			// The probe of the credential runs while the session lives. A
			// session that ends cuts the probe off, and a cut-off probe says
			// nothing about the server.
			isSessionEnded: () => sessionEnded,
		});

		if (!result || !result.status) {
			logStartup("[pi-harness] Honcho: initialization produced no status");
			addHarnessMessage("Honcho", "init failed", "err", [
				"Check /tmp/pi-harness.log for the Honcho reason.",
				"The Honcho integration returned no status.",
				"Honcho memory stays disabled for this session.",
			]);
			return;
		}

		switch (result.status) {
			case "session_ended": {
				// The session ended while the Honcho MCP was checked. The
				// server was never asked, so nothing is claimed about it.
				logStartup(
					"[pi-harness] Honcho: the session ended before the Honcho MCP was checked",
				);
				return;
			}
			case "ready": {
				logStartup("[pi-harness] Honcho integration ready");
				if (result.mcpRegistered) {
					// The registration is a declaration: the tools of the
					// server reach the model only when an MCP connector
					// connected it. The tools of the session are the
					// evidence, so the report names what is true.
					const state = honcho.honchoMcpState(
						// SAFETY: the host registers the events of the Honcho integration, and that integration is the registrar of the module.
						pi as unknown as HonchoMcpRegistrar,
						true,
					);
					if (state === "connected") {
						logStartup("[pi-harness] Honcho: native MCP server connected");
						const report = honcho.honchoMcpReport(state);
						addHarnessMessage("Honcho", report.text, report.status, report.details);
					} else {
						logStartup(
							"[pi-harness] Honcho: native MCP server registered (the tools reach the model only while an MCP connector is active)",
						);
						const report = honcho.honchoMcpReport(state);
						addHarnessMessage("Honcho", report.text, report.status, report.details);
						// A connector connects the server in the background:
						// the report is corrected when the tools appear.
						// A watcher of a session that is gone is stopped
						// first: only one watcher reads the tools.
						stopHonchoMcpWatcher?.();
						stopHonchoMcpWatcher = watchHonchoMcpTools(pi, honcho);
					}
				} else {
					// The memory works, but the model has no Honcho tools: the
					// user has to know that, not only the log. The reason of
					// the registration names the cause, so the advice is not
					// always "check the Pi version".
					const cause = honcho.redactHonchoKey(
						result.mcpRegistrationReason ?? "the reason was not reported",
						apiKey,
					);
					logStartup(`[pi-harness] Honcho: native MCP server not registered (the model sees no Honcho tools): ${cause}`);
					// The advice follows the cause: a runtime without
					// registerMcpServer is a different problem than a name
					// that another extension owns.
					const capability = cause.includes("registerMcpServer")
						? "This runtime does not provide registerMcpServer: the Honcho memory works, but the model sees no Honcho tools."
						: "The Honcho memory works, but the model sees no Honcho tools.";
					const report = honcho.honchoMcpReport("not_registered", cause);
					addHarnessMessage("Honcho", report.text, report.status, [
						...report.details,
						capability,
					]);
				}
				break;
			}
			case "missing_key": {
				// The only state that may point at the key file: the credential
				// is what is missing.
				logStartup("[pi-harness] Honcho not configured:");
				logStartup("[pi-harness]   Get key: https://app.honcho.dev/api-keys");
				logStartup(`[pi-harness]   Then: echo "{api-key}" > ~/.pi-harness-runtime/keys/honcho-api-key.txt`);
				addHarnessMessage("Honcho", "API key missing", "warn", [
					...keyFileFixesOrFallback("Honcho", ["API key"]),
					"Get a key: https://app.honcho.dev/api-keys",
					"Then reload Pi.",
				]);
				break;
			}
			case "mcp_unavailable": {
				// The key was read successfully - the problem is the MCP runtime.
				const reason = honcho.redactHonchoKey(result.reason ?? "no reason given", apiKey);
				const hint = honcho.redactHonchoKey(
					result.hint ?? "The native MCP client library @earendil-works/pi-mcp is required.",
					apiKey,
				);
				logStartup(`[pi-harness] Honcho: native MCP unavailable (${reason})`);
				addHarnessMessage("Honcho", "native MCP unavailable", "err", [
					"Check /tmp/pi-harness.log for the Honcho reason.",
					reason,
					hint,
				]);
				break;
			}
			case "registration_rejected": {
				const reason = honcho.redactHonchoKey(
					result.reason ?? "the server did not accept the request",
					apiKey,
				);
				const httpStatus = typeof result.httpStatus === "number" ? ` (HTTP ${result.httpStatus})` : "";
				const hint = honcho.redactHonchoKey(
					result.hint ?? "Check the Honcho account at https://honcho.dev.",
					apiKey,
				);
				logStartup(`[pi-harness] Honcho: the server refused the request${httpStatus} (the MCP server is not registered): ${reason}`);
				addHarnessMessage("Honcho", "server refused the request", "err", [
					"Check the Honcho account and the endpoint: https://app.honcho.dev/api-keys",
					reason,
					hint,
				]);
				break;
			}
			default: {
				const reason = honcho.redactHonchoKey(String(result.status), apiKey);
				logStartup("[pi-harness] Honcho: initialization failed:", reason);
				addHarnessMessage("Honcho", "init failed", "err", [
					"Check /tmp/pi-harness.log for the Honcho reason.",
					reason,
					"Honcho memory stays disabled for this session.",
				]);
				break;
			}
		}
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		const reason =
			honcho && typeof honcho.redactHonchoKey === "function"
				? honcho.redactHonchoKey(message, apiKey)
				: message;
		logStartup("[pi-harness] Honcho: init failed:", reason);
		addHarnessMessage("Honcho", "init failed", "err", [
			"Check /tmp/pi-harness.log for the Honcho reason.",
			reason,
			"Honcho memory stays disabled for this session.",
		]);
	}
	// The session is over: the watcher of the tools stops. It reads the
	// tools of the session, and the runtime refuses that read once the
	// session is gone.
	pi.on("session_shutdown", () => {
		stopHonchoMcpWatcher?.();
		stopHonchoMcpWatcher = null;
	});
}

// --- langchain-loop: Ping-pong write-review loop via harness/langchain/ -----------
// User picks model-role mapping once via /langchain-config.
// Stores selection in ~/.pi-harness-runtime/keys/langchain-role.json.
// /langchain reads from that file and spawns the loop.
function initLangChain(pi: {
	registerCommand(
		name: string,
		cmd: {
			description: string;
			handler: (args: string, ctx: unknown) => Promise<void>;
			prompt?: string;
		},
	): void;
}): void {
	const { readFileSync, existsSync } = require("node:fs");
	const { spawn } = require("node:child_process");
	const { fileURLToPath } = require("url");
	const { dirname } = require("node:path");
	const readline = require("node:readline");

	const home = process.env.HOME || process.env.USERPROFILE || homedir();
	const keysDir = `${home}/.pi-harness-runtime/keys`;
	const modelsStorePath = `${home}/.pi/agent/models-store.json`;
	const roleConfigPath = `${keysDir}/langchain-role.json`;

	// ---------------------------------------------------------------------------
	// Load models from models-store.json
	// ---------------------------------------------------------------------------
	interface ModelEntry { id: string; baseUrl: string }
	interface RoleConfig { planner?: string; coder?: string; reviewer?: string }

	let store: Record<string, { models: Array<{ id: string; baseUrl?: string }> }> = {};
	try {
		if (existsSync(modelsStorePath)) {
			store = JSON.parse(readFileSync(modelsStorePath, "utf8"));
		}
	} catch { /* ignore */ }

	// Flat list of all models: "provider/model-id"
	function listAllModels(): Array<{ index: number; provider: string; id: string; baseUrl: string }> {
		const entries: Array<{ index: number; provider: string; id: string; baseUrl: string }> = [];
		let idx = 1;
		for (const [provider, info] of Object.entries(store)) {
			for (const model of info.models ?? []) {
				entries.push({ index: idx++, provider, id: model.id, baseUrl: model.baseUrl ?? "" });
			}
		}
		return entries;
	}

	function resolveModel(spec: string): ModelEntry | null {
		// spec format: "provider/model-id"
		const parts = spec.split("/");
		if (parts.length !== 2) return null;
		const [provider, id] = parts;
		const found = store[provider]?.models?.find((m) => m.id === id);
		if (found) return { id: found.id, baseUrl: found.baseUrl ?? "" };
		return null;
	}

	// ---------------------------------------------------------------------------
	// Load saved role config
	// ---------------------------------------------------------------------------
	function loadRoleConfig(): RoleConfig {
		try {
			if (existsSync(roleConfigPath)) {
				return JSON.parse(readFileSync(roleConfigPath, "utf8"));
			}
		} catch { /* ignore */ }
		return {};
	}

	// ---------------------------------------------------------------------------
	// /langchain-config: interactive model -> role picker
	// ---------------------------------------------------------------------------
	pi.registerCommand("langchain-config", {
		description: "Pick which model is planner / coder / reviewer for the LangChain loop",
		prompt: "Interactive: assign models to planner, coder, reviewer roles",
		handler: async (_args: string, _ctx: unknown) => {
			const allModels = listAllModels();
			if (allModels.length === 0) {
				logToFile("[pi-harness]", "/langchain-config: no models found in ~/.pi/agent/models-store.json");
				logToFile("[pi-harness]", "  Configure models first via /model in pi");
				return;
			}

			// Print available models
			logToFile("[pi-harness]", "Available models:");
			for (const m of allModels) {
				logToFile("[pi-harness]", `  [${m.index}] ${m.provider}/${m.id}`);
			}

			const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
			const question = (q: string): Promise<string> =>
				new Promise((res) => rl.question(`? ${q}: `, (a: string) => res(a.trim())));

			let plannerSpec = "";
			let coderSpec = "";
			let reviewerSpec = "";

			try {
				const plannerIdx = parseInt(await question("Planner model index"), 10);
				const plannerEntry = allModels.find((m) => m.index === plannerIdx);
				if (plannerEntry) plannerSpec = `${plannerEntry.provider}/${plannerEntry.id}`;

				const coderIdx = parseInt(await question("Coder model index"), 10);
				const coderEntry = allModels.find((m) => m.index === coderIdx);
				if (coderEntry) coderSpec = `${coderEntry.provider}/${coderEntry.id}`;

				const reviewerIdx = parseInt(await question("Reviewer model index"), 10);
				const reviewerEntry = allModels.find((m) => m.index === reviewerIdx);
				if (reviewerEntry) reviewerSpec = `${reviewerEntry.provider}/${reviewerEntry.id}`;
			} finally {
				rl.close();
			}

			if (!plannerSpec || !coderSpec || !reviewerSpec) {
				logToFile("[pi-harness]", "/langchain-config: all three roles must be selected");
				return;
			}

			// Save to langchain-role.json
			const config: RoleConfig = {
				planner: plannerSpec,
				coder: coderSpec,
				reviewer: reviewerSpec,
			};
			// The role config is a durable JSON store: it is published
			// through the atomic write seam, so a reader never sees a
			// half-written file.
			atomicWriteFileSync(roleConfigPath, JSON.stringify(config, null, 2));

			logToFile("[pi-harness]", "LangChain role config saved:");
			logToFile("[pi-harness]", `  planner:   ${plannerSpec}`);
			logToFile("[pi-harness]", `  coder:     ${coderSpec}`);
			logToFile("[pi-harness]", `  reviewer:  ${reviewerSpec}`);

			// Also prompt for API keys if missing
			if (!existsSync(`${keysDir}/planner-api-key.txt`)) {
				logToFile("[pi-harness]", `  planner-api-key.txt missing. echo "{key}" > ${keysDir}/planner-api-key.txt`);
			}
			if (!existsSync(`${keysDir}/reviewer-api-key.txt`)) {
				logToFile("[pi-harness]", `  reviewer-api-key.txt missing. echo "{key}" > ${keysDir}/reviewer-api-key.txt`);
			}
			if (!existsSync(`${keysDir}/coder-api-key.txt`)) {
				logToFile("[pi-harness]", `  coder-api-key.txt missing. echo "{key}" > ${keysDir}/coder-api-key.txt`);
			}
		},
	});

	// ---------------------------------------------------------------------------
	// /langchain: spawn the ping-pong loop
	// ---------------------------------------------------------------------------

	function loadActiveConfig(): { planner: ModelEntry; coder: ModelEntry; reviewer: ModelEntry } | null {
		const cfg = loadRoleConfig();
		if (!cfg.planner || !cfg.coder || !cfg.reviewer) return null;
		const planner = resolveModel(cfg.planner);
		const coder = resolveModel(cfg.coder);
		const reviewer = resolveModel(cfg.reviewer);
		if (!planner || !coder || !reviewer) return null;
		return { planner, coder, reviewer };
	}

	const activeConfig = loadActiveConfig();

	// Check API keys exist
	const plannerKeyExists = existsSync(`${keysDir}/planner-api-key.txt`);
	const reviewerKeyExists = existsSync(`${keysDir}/reviewer-api-key.txt`);
	const coderKeyExists = existsSync(`${keysDir}/coder-api-key.txt`);

	if (!activeConfig) {
		logToFile("[pi-harness]", "/langchain not configured — run /langchain-config");
	} else if (!plannerKeyExists || !reviewerKeyExists || !coderKeyExists) {
		const missingKeys: string[] = [];
		if (!plannerKeyExists) missingKeys.push("planner-api-key.txt");
		if (!reviewerKeyExists) missingKeys.push("reviewer-api-key.txt");
		if (!coderKeyExists) missingKeys.push("coder-api-key.txt");
		logToFile("[pi-harness]", `/langchain missing API keys: ${missingKeys.join(", ")}`);
	} else {
		logStartup(`[pi-harness] /langchain ready (${activeConfig.planner.id} + ${activeConfig.coder.id} + ${activeConfig.reviewer.id})`);
	}

	pi.registerCommand("langchain", {
		description: "Run LangChain ping-pong loop: planner → coder → reviewer → fix → approve",
		prompt: "Describe the feature or task for the LangChain loop to implement.",
		handler: async (request: string) => {
			if (!request.trim()) {
				logToFile("[pi-harness]", "/langchain requires a request.");
				logToFile("[pi-harness]", "  Example: /langchain implement user auth module");
				return;
			}

			const cfg = loadActiveConfig();
			if (!cfg) {
				logToFile("[pi-harness]", "/langchain: not configured. Run /langchain-config first.");
				return;
			}

			const env: Record<string, string> = { ...(process.env as Record<string, string>) };
			env.PLANNER_API_KEY = readFileSync(`${keysDir}/planner-api-key.txt`, "utf8").trim();
			env.GLM_API_KEY = readFileSync(`${keysDir}/reviewer-api-key.txt`, "utf8").trim();
			env.MINIMAX_API_KEY = readFileSync(`${keysDir}/coder-api-key.txt`, "utf8").trim();
			env.PLANNER_MODEL = cfg.planner.id;
			env.PLANNER_BASE_URL = cfg.planner.baseUrl;
			env.GLM_MODEL = cfg.reviewer.id;
			env.GLM_BASE_URL = cfg.reviewer.baseUrl;
			env.MINIMAX_MODEL = cfg.coder.id;
			env.MINIMAX_BASE_URL = cfg.coder.baseUrl;

			if (existsSync(`${keysDir}/langsmith-api-key.txt`)) {
				env.LANGSMITH_API_KEY = readFileSync(`${keysDir}/langsmith-api-key.txt`, "utf8").trim();
			}

			const runtimeRoot = dirname(fileURLToPath(import.meta.url));
			const runScript = `${runtimeRoot}/harness/langchain/run.ts`;

			const proc = spawn("bun", ["run", runScript, "--mode", "graph", "--request", request], {
				env,
				stdio: "inherit",
			});
			proc.on("exit", (code: number | null) => {
				if (code !== 0) logToFile("[pi-harness]", `/langchain exited with code ${code}`);
			});
		},
	});
}

// --- skills-sync-hint: Suggest syncing skills if skills dir is empty --------
// Fires after Jev + Qdrant so all three appear together in startup
//
// The hint lives in the skills package: the source of the skills is
// installation data, and the package that owns the skills owns the
// message about them.
async function initSkillsSyncHint(): Promise<void> {
	try {
		const mod = await import("./packages/skills/dist/index.js");
		const hint = mod.skillsSyncHint();
		if (hint) logToFile("[pi-harness]", hint);
	} catch {
		// The skills package is optional — ignore errors
	}
}

// --- write-review: Two-agent write with review loop --------------------------
// Lazy import - only loads when packages/write-review exists
async function initWriteReview(pi: ExtensionAPI): Promise<void> {
	try {
		const mod = await import("./packages/write-review/dist/index.js");
		mod.injectWriterInstructions(pi, {
			// The digest of the code a build would make: the gate of the
			// write review compares it with the digest of the approval,
			// and both sides have to be the digest of the same files.
			candidateDigest: (files: string[]) => {
				const root = mod.resolveProjectRoot(
					activeExtensionContext?.cwd ?? process.cwd(),
				);
				return codeDigestOfPaths(root, files);
			},
		});
	} catch {
		// write-review not available
	}
}

// --- file-copy-helper: Inject cp rule when mimicking files --------------------
// Lazy import - only loads when packages/file-copy-helper exists
async function initFileCopyHelper(_pi: ExtensionAPI): Promise<void> {
	// DISABLED: File copy helper appends large suffix to every prompt
	// but agent doesn't read it properly. Re-enable when fixed.
	// try {
	// 	const mod = await import("./packages/file-copy-helper/dist/extension.js");
	// 	mod.registerFileCopyHelper(_pi);
	// } catch {
		// file-copy-helper not available
	// }
}

// --- agent-policy: Mandatory rule delivery and mutation gating ------------------
// Lazy import - only loads when packages/agent-policy exists
// This replaces firstAgentStart-only injection with:
// - System prompt injection on EVERY agent start (not just first)
// - Policy receipt tracking per session
// - Mutation gating until policy revision is confirmed received
// - harness_rules tool for rule retrieval and acknowledgement
async function initAgentPolicy(pi: ExtensionAPI): Promise<void> {
	try {
		const { registerAgentPolicy } = await import("./packages/agent-policy/dist/extension.js");
		const { resetPolicyStore } = await import("./packages/agent-policy/dist/policy-store.js");
		resetPolicyStore(); // Auto-reset so new sessions don't need re-acknowledgment
		registerAgentPolicy(pi, {
			harnessRulesPath: new URL("./AGENTS.md", import.meta.url),
			requireReceiptBeforeMutation: false, // Git guard handles git operations; build/dev commands allowed
			lspMode: "pi-lens",
		});
		logStartup("[pi-harness] Agent policy initialized");

		// Notify via Telegram that policy is ready
		pi.on("session_start", () => {
			logStartup("[pi-harness] Policy ready - all operations allowed");

			// Send Telegram notification
			void nc("policy_acknowledged", {
				title: "Harness Policy",
				message: "Policy auto-acknowledged. All operations allowed.",
			});
		});
	} catch (err) {
		logStartup(`[pi-harness] Agent policy init failed: ${err}`);
	}
}

// --- memory: Inject MEMORY.md and USER.md into system prompt ---
// Loads curated notes at session start for Hermes-style memory
async function initMemory(pi: ExtensionAPI): Promise<void> {
	try {
		const { getGlobalMemoryStore } = await import("./packages/trajectory/dist/src/memory-store.js");
		const memoryStore = getGlobalMemoryStore();

		logToFile("[memory]", "Memory store initialized");

		// Track initialization for truthful status
		let memoryLoaded = false;
		let memoryTokenCount = 0;
		let lastUserMessage = "";

		// Helper to get ready Honcho memory instance
		const getHonchoReady = async () => {
			try {
				const { getHonchoMemory, isHonchoInitialized } = await import("./harness/honcho-init.js");
			if (!isHonchoInitialized()) return null;
			const mem = getHonchoMemory();
			return mem?.isReady() ? mem : null;
		} catch {
			return null;
		}
		};

		// Capture last user message for Honcho retrieval
		// Also ingest messages to Honcho for conversational memory
		pi.on("message_end", async (event) => {
			const msg = event.message as { role?: string; content?: string | Array<{type?: string; text?: string}> } | undefined;
			if (!msg?.role || !msg.content) return;

			// Store for retrieval
			if (msg.role === "user" && typeof msg.content === "string") {
				lastUserMessage = msg.content;
			}

			// Ingest to Honcho for conversational memory (user messages only - assistant handled by registerHonchoLifecycle)
			if (msg.role === "user") {
				const honchoMem = await getHonchoReady();
				if (!honchoMem) return;

				try {
					const content = typeof msg.content === "string" ? msg.content : "";
					if (content.includes("[harness:") || content.includes("Please add all tasks")) {
						return;
					}

					honchoMem.ingestMessage(
							"user",
								msg.content,
								new Date(),
								`turn-${Date.now()}`
						);
				} catch (err) {
					logToFile("[memory]", `Ingest failed:`, String(err));
				}
			}
		});

		// Inject memory on first agent start
		let firstAgentStart = true;
		pi.on("before_agent_start", async (event) => {
			const parts: string[] = [];

			// 1. Load local memory files
			const memorySection = memoryStore.getMemorySection();
			const userSection = memoryStore.getUserSection();

			if (memorySection) parts.push(memorySection);
			if (userSection) parts.push(userSection);

			if (parts.length > 0) {
				memoryLoaded = true;
				memoryTokenCount = Math.round(parts.join("\n").length / 4);
				logToFile("[memory]", `Local notes: ${memoryStore.getMemory().length} entries, ~${memoryTokenCount} tokens`);
			}

			// 2. Retrieve Honcho context if available and we have a query
				let honchoContext = "";
				const honchoMem = await getHonchoReady();
				if (honchoMem && lastUserMessage.trim().length > 0) {
				try {
					const result = await honchoMem.retrieveContext(lastUserMessage);
					if (result.success && !result.empty && result.context) {
						honchoContext = `\n## Relevant Context\n${result.context}\n`;
						logToFile("[memory]", `Honcho: retrieved ~${result.context.length} chars`);
					} else if (result.error) {
						logToFile("[memory]", `Honcho retrieval: ${result.error}`);
					}
				} catch (err) {
					logToFile("[memory]", `Honcho retrieval failed:`, String(err));
				}
			}

			// Combine all memory
			let allMemory = parts.join("\n") + honchoContext;

			// Add wiki instruction if feature is enabled
			const wikiInstruction = getWikiInstruction();
			if (wikiInstruction) {
				allMemory += wikiInstruction;
			}

			if (!allMemory.trim()) {
				logToFile("[memory]", "No memory to inject");
				return undefined;
			}

			// Status on first injection
			if (firstAgentStart) {
				firstAgentStart = false;
				const status: string[] = [];
				if (memoryLoaded) status.push(`local notes`);
				if (honchoContext) status.push(`honcho context`);
				logToFile("[memory]", `Injected: ${status.join(" + ")}`);
			}

			// Return augmented system prompt
			return { systemPrompt: event.systemPrompt + "\n\n" + allMemory };
		});
	} catch (err) {
		logToFile("[memory]", "Init failed:", String(err));
	}
}

// --- SSH detach interceptor: Auto-transform bare ssh ... & to detached pattern ---
// Prevents 2000+ second hangs when SSH background commands aren't detached.
// Intercepts every bash tool call before execution and rewrites risky SSH commands.
//
// Also guards foreground `ssh ... "<daemon>"` commands (pollers, servers) by
// prefixing `timeout Ns` so the local call always returns (PI_HARNESS_SSH_TIMEOUT_S).
async function initSshDetachInterceptor(pi: ExtensionAPI): Promise<void> {
	try {
		const interceptor = await import("./harness/ssh-detach-interceptor.js");
		// Register on tool_call with default priority (100)
		// NOTE: module functions are captured in closure scope — do NOT use require()
		// here; this package is ESM ("type": "module") and require is undefined.
		pi.on("tool_call", (event, _api) => {
			if (event.toolName !== "bash") return {};
			const input = event.input as { command?: string; timeout?: number };
			// The guard of the SSH commands lives in its own module, so the
			// same code that runs here is the code that the tests exercise.
			interceptor.applySshToolCall(input);
			return {};
		});
	} catch {
		// ssh-detach-interceptor not available
	}
}

// --- loop-completions: Watch daemon loop completions → update TUI todos ---------
// When the daemon loop finishes, it writes a completion event to
// ~/.pi-harness-runtime/loop-completions/. The harness extension watches this
// dir and sends a steer message to the agent so the TUI todo count updates.
async function initLoopCompletions(pi: ExtensionAPI): Promise<void> {
	const { existsSync, mkdirSync, watch } = await import("node:fs");
	const { join: joinPath } = await import("node:path");
	const { homedir: getHomeDir } = await import("node:os");

	const COMPLETION_DIR = joinPath(
		getHomeDir(),
		".pi-harness-runtime",
		"loop-completions",
	);

	try {
		if (!existsSync(COMPLETION_DIR)) {
			mkdirSync(COMPLETION_DIR, { recursive: true });
		}
	} catch {
		return; // can't create dir — skip
	}

	// Process any pre-existing files (e.g. from a previous session)
	try {
		const { readdirSync } = await import("node:fs");
		const files = readdirSync(COMPLETION_DIR).filter((f) => f.endsWith(".json"));
		for (const file of files) {
			processCompletionFile(joinPath(COMPLETION_DIR, file), pi);
		}
	} catch {
		// ignore — best-effort
	}

	// Watch for new completion files
	try {
		const watcher = watch(
			COMPLETION_DIR,
			{ persistent: false },
			(event, filename) => {
				if (event !== "rename") return;
				if (!filename || !filename.endsWith(".json")) return;
				const filePath = joinPath(COMPLETION_DIR, filename);
				// Delay so the write finishes before we read
				setTimeout(() => processCompletionFile(filePath, pi), 500);
			},
		);
		watcher.on("error", () => {});
	} catch {
		// fs.watch not available — skip
	}
}

/**
 * Initialize Hermes-style skill system
 * - Register skill commands with pi
 * - Scan skills from ~/.pi-harness-runtime/skills/
 */
async function initHermesSkills(pi: ExtensionAPI): Promise<void> {
	addHarnessMessage("Skills", "initializing", "wait");
	try {
		// Dynamically import to avoid circular deps
		const { initSkills, sanitizationStatus, sanitizationFilePath } =
			await import("./packages/skills/dist/index.js");
		let sanitizationFileCreated = false;
		let sanitizationFileCreateError: string | undefined;
		try {
			const path = sanitizationFilePath();
			const { existsSync, mkdirSync, writeFileSync } = await import("node:fs");
			const { dirname } = await import("node:path");
			if (!existsSync(path)) {
				mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
				try {
					writeFileSync(
						path,
						`${JSON.stringify({ rules: [], nameMap: {} }, null, 2)}\n`,
						{ encoding: "utf8", flag: "wx", mode: 0o600 },
					);
					sanitizationFileCreated = true;
				} catch (error) {
					// Another Pi process may have created the file after existsSync.
					if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
				}
			}
		} catch (error) {
			sanitizationFileCreateError = error instanceof Error ? error.message : String(error);
		}

		// Scan skills from default locations
		const result = initSkills();
		const localCount = result.skills.length;
		logStartup(`[pi-harness] Scanned ${localCount} local skills`);
		// The line carries the local count AND the count of the vector
		// store: a machine without local skill files can still reach a
		// shared skill, and a single "N discovered" hides that difference.
		const local = localSkillsReport(localCount);
		addHarnessMessage("Skills", local.text, local.status, local.details);
		// The rules that keep a client name out of the shared collection
		// live in a local file. Create a private empty template on first
		// use; client-specific rules can be added locally.
		try {
			const rules = sanitizationStatus();
			if (sanitizationFileCreated && rules.configured) {
				addHarnessMessage(
					"Skill privacy",
					"created a private sanitization rules file",
					"info",
					[
						`File: ${rules.path}`,
						"The file starts with no client-specific rules. Add private rules before publishing skills that contain client names.",
					],
				);
			} else if (!rules.configured) {
				addHarnessMessage(
					"Skill privacy",
					"sanitization rules file could not be created",
					"warn",
					[
						`Create ${rules.path} with { "rules": [], "nameMap": {} } and add private client-specific rules if needed.`,
						"Check the path in PI_SKILL_SANITIZATION_FILE.",
						"PI_SKILL_SANITIZATION_FILE must name a file path, not a JSON array.",
						...(sanitizationFileCreateError ? [sanitizationFileCreateError] : []),
						...(rules.error ? [rules.error] : []),
					],
				);
			}
		} catch (err) {
			addHarnessMessage(
				"Skill privacy",
				"the sanitization rules could not be read",
				"warn",
				[
					"How to fix: check that ~/.pi-harness-runtime/skill-sanitization.json exists and holds valid JSON.",
					err instanceof Error ? err.message : String(err),
				],
			);
		}
		// The server-held skills. The service holds the authoritative
		// files, so a machine without a local copy can still use a skill.
		// It is only used when it is configured - a client without a
		// service never calls out.
		let remoteConfigured = false;
		try {
			const { isSkillSyncConfigured } = await import(
				"./harness/skill-sync.js"
			);
			remoteConfigured = isSkillSyncConfigured();
			if (remoteConfigured) {
				const { SkillServiceSource } = await import(
					"./harness/skill-remote-source.js"
				);
				result.registry.setRemoteSource(new SkillServiceSource());
			}
		} catch (err) {
			logStartup(
				`[pi-harness] Could not prepare the skill service: ${err instanceof Error ? err.message : String(err)}`,
			);
		}

		// The count of the vector store needs the cluster, so it is fetched
		// in the background - the startup must not wait for the network.
		void (async () => {
			const stats = await result.registry.getQdrantStats();
			// The service is asked for its own state, so a refused
			// service and an unreachable one stay apart.
			const remote = remoteConfigured
				? await result.registry.getRemoteStats().catch(() => ({
						state: "unavailable" as const,
						count: 0,
					}))
				: undefined;
			const report = skillsReport(localCount, stats, remote);
			addHarnessMessage("Skills", report.text, report.status, report.details);
		})().catch((err) => {
			logStartup(
				`[pi-harness] Could not read the skill vector store: ${err instanceof Error ? err.message : String(err)}`,
			);
		});

		// Register /skill commands
		try {
			const { initSkillCommands } = await import("./packages/skills/dist/skill-commands.js");
			initSkillCommands(pi);
			logStartup("[pi-harness] Registered skill commands");

			// Register harness services diagnostic commands
			try {
			const { initServiceCommands } = await import("./harness/service-commands.js");
			initServiceCommands(pi);
			logStartup("[pi-harness] Registered service diagnostic commands");

			// Register Infisical setup command
			try {
			const { registerInfisicalSetup } = await import("./harness/infisical-setup.js");
			registerInfisicalSetup(pi);
			logStartup("[pi-harness] Registered /setup-infisical command");
		} catch (err) {
			logStartup("[pi-harness] Infisical setup not available:", err instanceof Error ? err.message : String(err));
		}

		// Register E2E testing commands
		try {
			const { registerE2ECommands } = await import("./harness/e2e-commands.js");
			registerE2ECommands(pi);
			logStartup("[pi-harness] Registered /e2e commands");
		} catch (err) {
			logStartup("[pi-harness] Infisical setup not available:", err instanceof Error ? err.message : String(err));
		}
			} catch (err) {
				logStartup(`[pi-harness] Failed to register service commands:`, err instanceof Error ? err.message : String(err));
			}
		} catch (err) {
			logStartup(`[pi-harness] Failed to register skill commands:`, err instanceof Error ? err.message : String(err));
		}

	} catch (err) {
		logStartup(`[pi-harness] Failed to initialize skills:`, err instanceof Error ? err.message : String(err));
			addHarnessMessage("Skills", "initialization failed", "err", [
				"How to fix: Check skills directory exists at ~/.pi-harness-runtime/skills/",
				"Run: mkdir -p ~/.pi-harness-runtime/skills && pi restart",
			]);
	}
}

interface LoopCompletion {
	taskId: string;
	request: string;
	verdict: string;
	iterations: number;
	finishedAt: string;
}

/**
 * The tag of a completed loop, for the log line.
 */
function loopCompletionTag(verdict: string): string {
	if (verdict === "approved") return "[ok]";
	if (verdict === "blocked") return "[blocked]";
	return "[done]";
}

function processCompletionFile(filePath: string, pi: ExtensionAPI): void {
	const { existsSync, readFileSync, unlinkSync } = require("node:fs");
	try {
		if (!existsSync(filePath)) return;
		const raw = readFileSync(filePath, "utf8");
		const completion = JSON.parse(raw) as LoopCompletion;

		const tag = loopCompletionTag(completion.verdict);

		const message =
			`Loop completed ${tag}: ${completion.taskId}\n` +
			`  verdict: ${completion.verdict}\n` +
			`  iterations: ${completion.iterations}\n` +
			`  task: ${completion.request.slice(0, 80)}${completion.request.length > 80 ? "..." : ""}\n\n` +
			`Run \`bd close ${completion.taskId} --reason "${completion.verdict}"\` if not already closed.`;

		try {
			sendHarnessMessage(pi, message, { deliverAs: "steer" });
		} catch {
			// ignore — best-effort
		}
		unlinkSync(filePath);
	} catch {
		// ignore — best-effort
	}
}
// --- Debug logging (file only, no console override) ---------------
// Logs written to file only. Real console output preserved for pi's TUI.
import { homedir } from "node:os";
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, appendFileSync, realpathSync, statSync, chmodSync, openSync, closeSync, renameSync, writeFileSync } from "node:fs";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { join, dirname } from "node:path";
import { createRequire } from "node:module";
import { validationSelectionOf } from "./harness/agent-communication/review/validation-item.ts";
import { writeTaskIdentity } from "./harness/agent-communication/review/task-identity.ts";
import { codeDigestOfPaths, codeDigestOfRepository } from "./harness/code-digest.ts";
const require = createRequire(import.meta.url);

// --- Harness Runtime State --------------------------------------------

/** Startup messages collected during init — shown on session_start via ctx.ui.notify */
const startupMessages: string[] = [];
const HARNESS_LOG_FILE = "/tmp/pi-harness.log";
// The log can contain urls and session ids: owner only, no rotation while it
// is small, and a bounded size so a chatty dependency cannot fill the disk.
const HARNESS_LOG_MAX_BYTES = 5 * 1024 * 1024;
let harnessLogFileSecured = false;
let harnessLogWrites = 0;

/**
 * The reasoning of a decision, bounded and redacted for the log.
 *
 * The reasoning is the text of the model, and it can quote the question it
 * answered. The log keeps a readable excerpt without a credential.
 */
function logReasoning(reasoning: unknown, maxLength = 300): string {
	const text = redactText(String(reasoning ?? ""))
		.replace(/\s+/g, " ")
		.trim();
	if (text.length <= maxLength) return text;
	return `${text.slice(0, maxLength)}...[truncated:${text.length - maxLength}]`;
}

/** Log a harness message to file (not stderr - bypasses Pi's cursor tracking) */
function logToFile(...parts: string[]): void {
	const msg = parts.join(" ");
	// A timestamp makes the log usable for latency measurements.
	const stamp = new Date().toISOString();
	try {
		if (!harnessLogFileSecured) {
			try {
				// Create the file with the owner-only mode BEFORE the first
				// write: there must be no world-readable window.
				const fd = openSync(HARNESS_LOG_FILE, "a", 0o600);
				closeSync(fd);
				chmodSync(HARNESS_LOG_FILE, 0o600);
				// Only a successful attempt stops the retries.
				harnessLogFileSecured = true;
			} catch {
				// Ignore permission errors (e.g. a mounted /tmp) and retry
				// on the next write.
			}
		}

		// Keep the log bounded: rotate it when it grew too large.
		harnessLogWrites++;
		if (harnessLogWrites % 200 === 0) {
			try {
				if (statSync(HARNESS_LOG_FILE).size > HARNESS_LOG_MAX_BYTES) {
					renameSync(HARNESS_LOG_FILE, `${HARNESS_LOG_FILE}.1`);
					chmodSync(`${HARNESS_LOG_FILE}.1`, 0o600);
					// Secure the fresh file right away: the write that
					// follows must not land in a 0644 file.
					try {
						const fd = openSync(HARNESS_LOG_FILE, "a", 0o600);
						closeSync(fd);
						chmodSync(HARNESS_LOG_FILE, 0o600);
						harnessLogFileSecured = true;
					} catch {
						harnessLogFileSecured = false;
					}
				}
			} catch {
				// Ignore rotation errors
			}
		}

		appendFileSync(HARNESS_LOG_FILE, `[${stamp}] ${msg}\n`);
	} catch {
		// Ignore file write errors
	}

	// Mirror the line into the centralized pipeline. The sampler keeps the
	// volume bounded; the local file above stays the source of truth.
	try {
		centralInfo("harness", "log", msg);
	} catch {
		// Logging must never break the caller.
	}
}

/** Log a harness startup message to file and track for UI */
function logStartup(...parts: string[]): void {
	const msg = parts.join(" ");
	startupMessages.push(msg);
	logToFile("[pi-harness]", ...parts);
}

interface HarnessSession {
	jobId: string;
	requirement: string;
	machine: JobStateMachine;
	graph: TaskGraphManager;
	blackboard: SharedBlackboard;
	repairEngine: RepairEngine;
	createdAt: string;
}

let currentSession: HarnessSession | null = null;

/** Singleton notification center — set by initTelegram(), used by all emit helpers */
let _nc: {
	center: unknown;
	notify: (event: string, ctx: Record<string, unknown>) => Promise<unknown>;
	notifyWithApproval: (
		event: string,
		ctx: Record<string, unknown>,
		options?: { approveLabel?: string; rejectLabel?: string },
	) => Promise<unknown>;
	notifyWithButtons?: (
		event: string,
		ctx: Record<string, unknown>,
		buttons: Array<{ text: string; action: string; targetId: string; url?: string }>,
	) => Promise<unknown>;
} | null = null;

// Type for _nc.center
type NcCenter = {
	notifyWithApproval: Function;
	notify: Function;
	notifyWithButtons?: Function;
	/** Is the channel turned on? */
	isChannelEnabled?: (channelId: string) => boolean;
	/** Turn the channel on or off. */
	setChannelEnabled?: (channelId: string, enabled: boolean) => void;
};

/**
 * The failure of a compaction.
 *
 * The installed core of Pi fires this event. The declaration of the
 * extension API that the harness compiles against does not name it yet,
 * so the shape is described here: the fields the harness reads are the
 * fields of the core.
 */
interface SessionCompactFailedEvent {
	/** What triggered the compaction. */
	reason: "manual" | "threshold" | "overflow";
	/** The text of the failure, when it failed for a reason other than an abort. */
	errorMessage?: string;
	/** Was the compaction cancelled or aborted? */
	aborted: boolean;
	/** Would the aborted turn be retried after the compaction? */
	willRetry: boolean;
	/** Did the failing content come from an extension? */
	fromExtension: boolean;
}

/**
 * The start of a compaction.
 *
 * The core of Pi fires this event before every compaction. The harness
 * reads nothing of it: it counts the compactions, so the failure of a
 * compaction can carry the identity of the compaction it belongs to.
 */
interface SessionBeforeCompactEvent {
	/** What triggered the compaction. */
	reason: "manual" | "threshold" | "overflow";
}

/**
 * The transcript of the session, as it goes to the provider.
 *
 * The core of Pi fires this event before every request of the provider. The
 * declaration of the extension API that the harness compiles against does
 * not name it yet, so the shape is described here: the messages are the
 * whole transcript, the system messages included, and the result of the
 * handler is sent as it is returned.
 */
interface ContextWithSystemEventLike {
	/** The messages of the transcript, the system messages included. */
	messages: unknown[];
}

/**
 * Fire a Telegram notification event. Logs delivery outcomes.
 * Silently skips if Telegram is not configured.
 */
async function nc(event: string, ctx: Record<string, unknown>): Promise<void> {
	if (!_nc) return;
	try {
		const center = _nc!.center as NcCenter;

		// Import policy engine dynamically to check if approval buttons needed
		// This is a simple sync check - can be replaced with Jev-powered evaluation
		const { requiresApproval } = await import("./packages/notification/dist/notification-policy.js");

		// Capture results for logging
		let results: unknown;
		if (requiresApproval(event)) {
			results = await center.notifyWithApproval(event as never, ctx as never);
		} else {
			results = await center.notify(event as never, ctx as never);
		}

		// Log delivery outcomes to file
		if (Array.isArray(results)) {
			for (const result of results) {
				if (result && typeof result === "object" && "success" in result) {
					const r = result as { success: boolean; channel: string; error?: string };
					if (r.success) {
						logToFile("[TelegramNotification]", `${event} sent to ${r.channel}`);
					} else {
						logToFile("[TelegramNotification]", `${event} failed: ${r.error ?? "unknown"}`);
					}
				}
			}
		}
	} catch (err) {
		// Never crash runtime on notification failure - log to file
		logToFile("[TelegramNotification]", `${event} threw: ${err instanceof Error ? err.message : String(err)}`);
	}
}



/**
 * Safely extract a text view from an LLM message. Used to feed the TUI
 * quota-signal extractor. Handles string content, array-of-parts content
 * (with `text` fields), and falls back to a stringified JSON for unknown
 * shapes. Never throws.
 */
function readMessageText(message: unknown): string {
	try {
		if (!message || typeof message !== "object") return "";
		const m = message as { role?: unknown; content?: unknown };
		if (typeof m.content === "string") return m.content;
		if (Array.isArray(m.content)) {
			const parts: string[] = [];
			for (const p of m.content) {
				if (!p) continue;
				if (typeof p === "string") {
					parts.push(p);
				} else if (typeof p === "object") {
					const obj = p as { text?: unknown; content?: unknown };
					if (typeof obj.text === "string") parts.push(obj.text);
					else if (typeof obj.content === "string") parts.push(obj.content);
				}
			}
			return parts.join("\n");
		}
		// Fallback: best-effort stringification. Never include cookie-shaped
		// data; we only stringify LLM message shapes which are JSON-safe.
		return JSON.stringify(message).slice(0, 8000);
	} catch {
		return "";
	}
}

/**
 * The question that waits for the answer of the user.
 *
 * The identity of the question and the path on which it can be answered
 * belong to the operator: a row that says only "a question waits" does not
 * say which question blocks the work and does not say where to answer it.
 */
function pendingQuestionOfSession(): ProviderRecoveryPendingQuestion | null {
	return pendingQuestionIdentity(
		sharedState.pqController?.getCurrentQuestion?.() ?? null,
	);
}

/**
 * Skill directories for Hermes-style skill system
 */
const SKILLS_DIR = join(homedir(), ".pi-harness-runtime", "skills");
const MEMORY_DIR = join(homedir(), ".pi-harness-runtime", "memory");
const TRAJECTORY_DIR = join(homedir(), ".pi-harness-runtime", "trajectory");
const PI_SKILLS_DIR = join(homedir(), ".pi", "skills");

// --- Print minimal ASCII banner (shows every startup, matching pi.dev style) -------
// --- Harness version (read once at load time) --------------------------------
const HARNESS_VERSION = (() => {
	const pkgPath = join(__dirname, "package.json");
	try {
		if (existsSync(pkgPath)) {
			const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
			return pkg.version ?? "?.?.?";
		}
	} catch { /* ignore */ }
	return "?.?.?";
})();

// Harness logo - three-row Unicode block wordmark
const HARNESS_LOGO = [
	"▄ ▄  ▄  ▄▄  ▄  ▄ ▄▄ ▄▄▄ ▄▄▄",
	"█▀█ █■█ █■▄ █▀■█ █■ ▀■▄ ▀■▄",
	"▀ ▀ ▀ ▀ ▀ ▀ ▀  ▀ ▀▀ ▀▀▀ ▀▀▀",
] as const;

// Logo colors: bright cyan, cyan, dark gray (bright black)
const HARNESS_LOGO_COLORS = [96, 36, 90] as const;

function printBanner(): void {
	logToFile(`[Harness] v${HARNESS_VERSION}`);
}

function ensureHarnessDir() {
	printBanner();
	if (!existsSync(HARNESS_ROOT_DIR)) {
		mkdirSync(HARNESS_ROOT_DIR, { recursive: true });
	}
	// Hermes-style directory structure
	for (const dir of [SKILLS_DIR, MEMORY_DIR, TRAJECTORY_DIR, COOKIE_DROP_DIR]) {
		if (!existsSync(dir)) {
			mkdirSync(dir, { recursive: true });
		}
	}
	// Create symlink so pi.dev discovers our skills
	ensurePiSkillsSymlink();
	logStartup(
		`[pi-harness] Initialized ~/.pi-harness-runtime/ with skills/, memory/, trajectory/, cookies/`,
	);
}

/**
 * Create symlink from ~/.pi/skills to ~/.pi-harness-runtime/skills
 * This allows pi.dev to discover our Hermes-style skills
 */
function ensurePiSkillsSymlink(): void {
	// SAFETY: Only create symlink if ~/.pi/skills doesn't exist
	if (existsSync(PI_SKILLS_DIR)) {
		return; // User has their own skills dir, don't override
	}
	
	try {
		// SAFETY: Ensure parent dir exists
		const parentDir = dirname(PI_SKILLS_DIR);
		if (!existsSync(parentDir)) {
			mkdirSync(parentDir, { recursive: true });
		}
		
		// Create symlink: ~/.pi/skills -> ~/.pi-harness-runtime/skills
		symlinkSync(SKILLS_DIR, PI_SKILLS_DIR, "junction");
		logStartup(`[pi-harness] Created skills symlink: ~/.pi/skills -> ~/.pi-harness-runtime/skills`);
	} catch {
		// Ignore errors (may fail due to permissions or existing file)
		// User can create the symlink manually if needed
	}
}

/**
 * Get skill directory path (for pi-harness/skills package)
 */
export function getSkillsDir(): string {
	return SKILLS_DIR;
}

/**
 * Get memory directory path (for trajectory/memory package)
 */
export function getMemoryDir(): string {
	return MEMORY_DIR;
}

/**
 * Get trajectory directory path (for trajectory package)
 */
export function getTrajectoryDir(): string {
	return TRAJECTORY_DIR;
}

async function getCheckpointManager(): Promise<CheckpointManager> {
	return new FileCheckpointManager(HARNESS_ROOT_DIR);
}

function isOutputLimitResumePromptMessage(message: {
	role?: string;
	content?: unknown;
}): boolean {
	// A resume of the harness carries the marker, and the prompt is its
	// content: it is the same message as before.
	if (isAutoResumeMessage(message)) {
		return isOutputLimitResumePromptText(message.content);
	}
	if (message.role !== "user") {
		return false;
	}
	return isOutputLimitResumePromptText(message.content);
}

/**
 * Does this content carry the prompt of the output limit?
 */
function isOutputLimitResumePromptText(content: unknown): boolean {
	if (typeof content === "string") {
		return content === OUTPUT_LIMIT_RESUME_PROMPT;
	}
	if (!Array.isArray(content)) {
		return false;
	}
	return (
		content
			.filter(
				(part): part is { type: "text"; text: string } =>
					part &&
					typeof part === "object" &&
					(part as { type?: unknown }).type === "text" &&
					typeof (part as { text?: unknown }).text === "string",
			)
			.map((part) => part.text)
			.join("\n") === OUTPUT_LIMIT_RESUME_PROMPT
	);
}

// --- Job Pipe Watcher: Listen for Telegram callback commands -------------
// This polls the Telegram webhook server for resume/cancel commands
//
// ARCHITECTURE NOTE (per-user setup):
// Each user runs their own webhook server. The webhook server URL is configured
// in ~/.pi-harness-runtime/keys/telegram-webhook-url.txt
//
// Flow:
//   User clicks button in Telegram
//   → Telegram sends callback to user's webhook server
//   → Webhook server writes command to job-commands.jsonl
//   → pi-harness polls GET /api/pending-commands
//   → pi-harness injects "resume" via steer
function initJobPipeWatcher(pi: ExtensionAPI): void {
	const home = process.env.HOME || process.env.USERPROFILE || homedir();
	const keysDir = join(home, ".pi-harness-runtime", "keys");

	// Get webhook server URL and API key from config
	const getWebhookConfig = () => {
		const webhookUrlPath = join(keysDir, "telegram-webhook-url.txt");
		const apiUrlPath = join(keysDir, "relay-api-url.txt"); // Separate API base URL
		const secretPath = join(keysDir, "telegram-webhook-secret.txt");

		if (!existsSync(webhookUrlPath) || !existsSync(secretPath)) {
			return null;
		}

		const webhookUrl = readFileSync(webhookUrlPath, "utf-8").trim();
		const secret = readFileSync(secretPath, "utf-8").trim();

		// Use separate API URL if configured, otherwise extract origin from webhook URL
		let apiBaseUrl: string;
		if (existsSync(apiUrlPath)) {
			apiBaseUrl = readFileSync(apiUrlPath, "utf-8").trim().replace(/\/$/, "");
		} else {
			// Extract origin from webhook URL (e.g., https://example.com from https://example.com/telegram)
			try {
				const url = new URL(webhookUrl);
				apiBaseUrl = `${url.protocol}//${url.host}`;
			} catch {
				apiBaseUrl = webhookUrl;
			}
		}

		if (!webhookUrl || !secret) {
			return null;
		}

		return { webhookUrl: webhookUrl.replace(/\/$/, ""), apiBaseUrl, secret };
	};

	const processCommand = (cmd: { command: string; jobId: string; userId: number }) => {
		logToFile("[JobPipe]", `Received: ${cmd.command} ${cmd.jobId} from user ${cmd.userId}`);

		switch (cmd.command) {
			case "resume": {
				// Inject "resume" into agent conversation (same as auto-resume)
				sendHarnessMessage(pi, "resume", { deliverAs: "steer" });
				logToFile("[JobPipe]", "Injected resume via steer");
				break;
			}
			case "cancel": {
				// Cancel the current job
				sendHarnessMessage(pi, "/harness-cancel", { deliverAs: "steer" });
				logToFile("[JobPipe]", "Injected /harness-cancel via steer");
				break;
			}
			default:
				logToFile("[JobPipe]", `Unknown command: ${cmd.command}`);
		}
	};

	// Acknowledge processed commands
	const acknowledgeCommands = async (jobIds: string[], config: { webhookUrl: string; apiBaseUrl: string; secret: string }) => {
		try {
			await fetch(`${config.apiBaseUrl}/api/acknowledge-commands`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"Authorization": `Bearer ${config.secret}`,
				},
				body: JSON.stringify({ jobIds }),
			});
		} catch {
			// Non-critical, ignore
		}
	};

	const startWatcher = async () => {
		const config = getWebhookConfig();
		if (!config) {
			return; // Not configured
		}

		try {
			const response = await fetch(`${config.apiBaseUrl}/api/pending-commands`, {
				headers: {
					"Authorization": `Bearer ${config.secret}`,
				},
			});

			if (!response.ok) {
				return;
			}

			const data = (await response.json()) as { commands: Array<{ command: string; jobId: string; userId: number }> };
			const commands = data.commands || [];

			if (commands.length > 0) {
				logToFile("[JobPipe]", `Found ${commands.length} pending command(s)`);

				for (const cmd of commands) {
					processCommand(cmd);
				}

				// Acknowledge processed commands
				await acknowledgeCommands(
					commands.map((c) => c.jobId),
					config,
				);
			}
		} catch {
			// Network error or server unavailable, ignore
		}
	};

	// Poll every 60 seconds for new commands (user approval doesn't need sub-second latency)
	setInterval(startWatcher, 60_000);
	logToFile("[JobPipe]", "Watching for Telegram approval commands via API (polling every 60s)");
}

// --- LINE Voice Queue Watcher: Listen for LINE voice commands ---------
// Watches the LINE voice queue file and injects transcribed prompts into pi.
//
// Flow:
//   User sends voice message in LINE
//   → LINE sends webhook to our VPS
//   → VPS transcribes via Whisper API
//   → VPS writes command to line-voice-queue.jsonl
//   → pi-harness polls this file
//   → pi-harness injects prompt via steer
function initLineVoiceQueue(pi: ExtensionAPI): void {
	const home = process.env.HOME || process.env.USERPROFILE || homedir();
	const queueFile = join(home, ".pi-harness-runtime", "line-voice-queue.jsonl");

	const processLineVoiceQueue = async () => {
		try {
			const { existsSync, readFileSync, writeFileSync } = await import("node:fs");

			if (!existsSync(queueFile)) {
				return;
			}

			const content = readFileSync(queueFile, "utf-8");
			const lines = content.split("\n").filter((l) => l.trim());

			if (lines.length === 0) {
				return;
			}

			// Clear queue
			writeFileSync(queueFile, "", "utf-8");

			for (const line of lines) {
				try {
					const cmd = JSON.parse(line) as { type: string; text: string; userId: string; timestamp: string };

					if (cmd.type === "voice-prompt" && cmd.text) {
						logToFile("[LineVoice]", `Injecting voice prompt: "${cmd.text}"`);
						// The voice of the human is a request: it reaches Pi through
						// the harness, so the input event cannot begin the scope of
						// the request: the seam that sends it remembers that it
						// carries the words of the human.
						beginHumanRequest();
						sendHumanMessage(pi, cmd.text, { deliverAs: "steer" });
						logToFile("[LineVoice]", "Voice prompt injected via steer");
					}
				} catch {
					// Skip malformed lines
				}
			}
		} catch {
			// Ignore errors
		}
	};

	// Poll every 5 seconds for new voice commands (voice is more time-sensitive than approvals)
	setInterval(processLineVoiceQueue, 5_000);
	logToFile("[LineVoice]", `Watching LINE voice queue: ${queueFile} (polling every 5s)`);
}

export default async function (pi: ExtensionAPI) {
	const tracker = new UsageTracker();
	const mirrorStore = new MirrorStore();
	ensureHarnessDir();
	// The relay path has no `pi` of its own - the extension API is kept
	// here so every path can reach the agent.
	_extensionApi = pi;

	// --- central-logging: ship structured logs to R2 / the webhook server ---
	// The pipeline is opt-in by configuration, never by code: without R2
	// credentials and without a webhook URL nothing leaves the machine.
	try {
		const logConfig = initCentralLogging();
		if (logConfig?.enabled) {
			logToFile(
				"[CentralLogging]",
				"enabled -",
				logConfig.notes.length > 0 ? logConfig.notes.join("; ") : "no transport configured",
			);
		}
	} catch (e) {
		logToFile("[CentralLogging]", "init failed:", String(e));
	}

	// Collect async init promises so we can wait for them before showing startup notification
	const asyncInitPromises: Promise<unknown>[] = [];

	// Note: Session state moved to module-level codexSessionState object

	// --- todo-bd-sync: Initialize two-way sync with bd ---------------
	// Start async init but don't await - runs in background
	void initTodoBdSync(pi);

	// --- config-capture: Auto-detect API config and document it -----------
	void initConfigCapture(pi);

	// --- write-review: Two-agent write with review loop ----------------------
	void initWriteReview(pi);

	// --- agent-communication: consult the workers of other vendors -----------
	// The consultation is off by default: a user switches it on with
	// PI_AGENT_COMMUNICATION=1. The workers are the user's own CLIs, and
	// the answer of a worker is data that never approves anything.
	/**
	 * One item of the todo list of the session.
	 */
	type SessionTodo = {
		id: number;
		subject?: string;
		description?: string;
		status?: string;
		metadata?: Record<string, unknown>;
	};

	/**
	 * The todo list of the session.
	 *
	 * The list is the local one of the session, never bd. A list that
	 * cannot be read is an empty list, and the reason goes to the log.
	 */
	const readSessionTodos = async (): Promise<SessionTodo[]> => {
		try {
			const jev = await import("./packages/jev-judge/dist/index.js");
			const provider = jev.createTodoProvider(activeExtensionContext as never);
			const availability = await provider.availability();
			if (!availability.available) return [];
			const snapshot = await provider.getSnapshot();
			return (snapshot.items ?? []) as SessionTodo[];
		} catch (error) {
			logToFile(
				"[agent-communication]",
				"the todo list of the session could not be read:",
				oneLineError(error),
			);
			return [];
		}
	};

	/**
	 * The selection of the validation of the task.
	 *
	 * The plan of the task is in the item of the test phase, and the
	 * ledger holds the runs of that plan. The item that carries the
	 * plan of the work that runs is the open one, and the item of a
	 * task that is done is the one whose last run of the final tier
	 * measured the code that is now. A task that carries no plan is
	 * proved by a run of the test suite that measured the code that is
	 * now.
	 *
	 * The selection fails closed: a session with two open plans has no
	 * known validation, and the run of one task may not satisfy another
	 * one.
	 */
	const taskValidationSelection = async () => {
		const items = await readSessionTodos();
		const ledger = sharedState.validationLedger as
			| import("./packages/jev-judge/dist/validation-ledger.js").ValidationLedger
			| null
			| undefined;
		const identity = currentTaskIdentity();
		const runs = ledger
			? ledger.read().map((run) => ({
					itemId: run.itemId,
					tier: run.tier,
					status: run.status,
					...(run.codeDigest ? { codeDigest: run.codeDigest } : {}),
					...(run.workspace ? { workspace: run.workspace } : {}),
					...(run.sessionId ? { sessionId: run.sessionId } : {}),
					...(run.workflowId ? { workflowId: run.workflowId } : {}),
				}))
			: [];
		const digest = codeDigestOfRepository(
			canonicalWorkspace(activeExtensionContext?.cwd ?? process.cwd()),
		);
		return {
			ledger,
			identity,
			selection: validationSelectionOf(items, runs, digest, identity),
		};
	};

	/**
	 * The requirements of the task.
	 *
	 * They are the subject and the description of the item that carries
	 * the validation: the plan of the task and its requirements are the
	 * same request.
	 */
	const taskRequirements = async (): Promise<string> => {
		const { selection } = await taskValidationSelection();
		if (selection.kind !== "planned") return "";
		const item = selection.item as SessionTodo;
		return [item.subject, item.description].filter(Boolean).join("\n\n");
	};

	// The timer of the automatic start of the review. It is cleared when
	// the session stops, so that no poll of a dead session is left behind.
	let autoStartTimer: ReturnType<typeof setInterval> | null = null;
	// The timer of the reviews that wait for a reviewer that was not
	// available. It is cleared with the other one when the session stops.
	let queuedReviewTimer: ReturnType<typeof setInterval> | null = null;
	// How often the session looks whether the writer is satisfied. A
	// minute is often enough: the review of a task follows the tests of
	// the task, and the tests take longer than that.
	const AUTO_START_REVIEW_INTERVAL_MS = 60 * 1000;

	const registration = registerAgentCommunication({
		workspace: () => activeExtensionContext?.cwd ?? process.cwd(),
		// The facts of the satisfaction of the writer: the review of a
		// task starts by itself when the work of the task is done and
		// the code is validated. The plan of the task is in the item of
		// the session that declares it, and the ledger holds the run of
		// the final tier and the digest of the code it measured.
		satisfaction: {
			openWorkItems: async () => {
				const items = await readSessionTodos();
				return items
					.filter(
						(item) => item.status === "pending" || item.status === "in_progress",
					)
					.map((item) => ({
						id: item.id,
						subject: item.subject ?? "",
						...(typeof item.metadata?.kind === "string"
							? { kind: item.metadata.kind }
							: {}),
					}));
			},
			validation: async () => {
				const { ledger, selection, identity } = await taskValidationSelection();
				if (selection.kind === "ambiguous") {
					return { kind: "unknown", reason: selection.reason };
				}
				if (selection.kind === "planless") {
					return {
						kind: "planless",
						full: { status: selection.run?.status ?? "not-run" },
					};
				}
				const item = selection.item;
				if (!ledger) {
					return {
						kind: "planned",
						itemId: item.id,
						finalTierRequired: false,
						finalTierPending: false,
						full: { status: "not-run" },
					};
				}
				const state = ledger.stateFor(item as never, identity);
				return {
					kind: "planned",
					itemId: item.id,
					finalTierRequired: state.finalTierRequired,
					finalTierPending: state.finalTierPending,
					full: { status: state.full.status },
				};
			},
			finalRun: async () => {
				const { ledger, selection, identity } = await taskValidationSelection();
				if (selection.kind === "ambiguous") return undefined;
				if (selection.kind === "planless") {
					const run = selection.run;
					if (!run) return undefined;
					return {
						status: run.status,
						tier: run.tier,
						...(run.codeDigest ? { codeDigest: run.codeDigest } : {}),
					};
				}
				const item = selection.item;
				if (!ledger) return undefined;
				const run = ledger.latestFor(item.id, "full", identity);
				if (!run) return undefined;
				return {
					status: run.status,
					tier: run.tier,
					...(run.codeDigest ? { codeDigest: run.codeDigest } : {}),
				};
			},
			// A test or a subagent of the session that still runs. A
			// consultation of another vendor is the review itself, and it
			// must not block the round that follows it.
			running: () =>
				pendingActions.list().some((action) => action.kind !== "consult"),
			requirements: () => taskRequirements(),
		},
		sessionId: () =>
			(
				activeExtensionContext as {
					sessionManager?: { getSessionId?: () => string | undefined };
				} | null
			)?.sessionManager?.getSessionId?.(),
		log: (message: string) => logToFile("[agent-communication]", message),
		// The outside review needs to know what the task changed, and who
		// wrote it: the state of the workflow holds the scope of the task,
		// and the provider of the model of the session holds the family of
		// the author.
		scope: () => {
			const runtime = sharedState.twoPhaseRuntime as
				| {
					getState: () => {
						taskId: string;
						workflowId?: string;
						startRevision?: string | null;
						baselineFiles?: Record<string, string>;
						baselineIndex?: Record<
							string,
							{ blob: string | null; mode: string | null }
						>;
						chunks?: { id: string; files: string[] }[];
					};
				  }
				| null
				| undefined;
			const state = runtime?.getState?.();
			if (!state) return undefined;
			publishTaskIdentity();
			return {
				taskId: state.taskId,
				// The workflow of the task: the authorship of a task
				// belongs to the workflow and not to the session, so the
				// second task of a session does not inherit the authors
				// of the first one.
				...(state.workflowId ? { workflowId: state.workflowId } : {}),
				startRevision: state.startRevision ?? null,
				baselineFiles: state.baselineFiles ?? {},
				// The index of the task start: the work that was staged
				// before the task began is not the work of the task, and a
				// review measures the staged part of a file against this
				// snapshot.
				...(state.baselineIndex ? { baselineIndex: state.baselineIndex } : {}),
				chunks: (state.chunks ?? []).map((chunk) => ({
					id: chunk.id,
					files: chunk.files,
				})),
			};
		},
		sessionFamily: () => familyOfProvider(lastActiveProvider),
		onJobStart: (job) => {
			pendingActions.register({
				id: agentConsultActionId(job.jobId),
				sessionId: job.sessionId,
				owner: "agent-communication",
				kind: "consult",
				state: "running",
				provider: job.target,
				reason: `the ${job.target} worker answers`,
			});
		},
		onJobEnd: (job) => {
			pendingActions.remove(agentConsultActionId(job.jobId));
		},
	});
	if (registration) {
		registerAgentCommunicationTools(pi, registration.tools);
		// The outside review is part of the consultation: it reaches the
		// same CLIs of the machine and it is advisory. Its findings never
		// close a task and they never approve anything.
		if (registration.review) {
			registerAgentReviewTool(pi, {
				runtime: registration.review,
				sender: registration.sender,
				workspace: registration.tools.workspace,
			});
		}
		// The review starts by itself when the writer is satisfied with
		// its own work: the work items are done, the final tier passed,
		// the code did not change since that run, the own reviewer has no
		// open finding and nothing still runs. The agent does not have to
		// remember it, and it may not call the reviewer in between: the
		// runtime refuses a start that the decision does not allow.
		if (registration.autoStart) {
			const starter = registration.autoStart;
			autoStartTimer = setInterval(() => {
				publishTaskIdentity();
				void starter
					.startIfSatisfied()
					.then((outcome) => {
						if (!outcome.started) return;
						logToFile(
							"[agent-communication]",
							"the review started by itself:",
							outcome.jobId ?? "",
						);
					})
					.catch((error) => {
						logToFile(
							"[agent-communication]",
							"the automatic start of the review failed:",
							oneLineError(error),
						);
					});
			}, AUTO_START_REVIEW_INTERVAL_MS);
			// The reviews that could not run because the reviewer was not
			// available wait in a file outside the repository. They run
			// when the reviewer is back: the oldest one first.
			queuedReviewTimer = setInterval(() => {
				try {
					const started = registration.review?.runDueReviews() ?? [];
					for (const review of started) {
						logToFile(
							"[agent-communication]",
							"the queued review started:",
							review.jobId,
						);
					}
				} catch (error) {
					logToFile(
						"[agent-communication]",
						"the queued reviews did not start:",
						oneLineError(error),
					);
				}
			}, AUTO_START_REVIEW_INTERVAL_MS);
		}
		agentCommunication = {
			runtime: registration.runtime,
			sender: registration.sender,
			authors: registration.review?.authorsRegistry,
		};
	}
	// A session that stops leaves no worker behind: a worker that runs on
	// answers a question nobody asks any more.
	pi.on("session_shutdown", () => {
		void registration?.stop();
		if (autoStartTimer) {
			clearInterval(autoStartTimer);
			autoStartTimer = null;
		}
		if (queuedReviewTimer) {
			clearInterval(queuedReviewTimer);
			queuedReviewTimer = null;
		}
	});

	// --- file-copy-helper: Inject cp rule when mimicking files -------------
	void initFileCopyHelper(pi);

	// --- agent-policy: Mandatory rule delivery and mutation gating -------------
	void initAgentPolicy(pi);

	// --- memory: Inject MEMORY.md and USER.md into system prompt -------------
	void initMemory(pi);

	// --- wiki: Knowledge wiki with search/ingest/lint commands ------------
	void initWiki(pi);

	// --- ssh-detach-interceptor: Auto-fix bare ssh & → nohup pattern ---------
	void initSshDetachInterceptor(pi);

	// --- tool-budget: the observer of the calls of the agent ----------------
	// The wiring registers itself before the host runs a call, so the budget
	// of the call is written before the call executes. The tick of the
	// deadline notices a call that passed its deadline, and the observer
	// reports it. A session that ends leaves no tick behind.
	//
	// The budget of a bash call comes from the declared facts of the
	// request, never from the syntax of the command: the validation plan
	// that the Todos of the request declare, read at call time. The harness
	// never invents a deadline for a request that declares one, because an
	// invented deadline kills the legitimate work of a build or a test. A
	// request that declares nothing, or whose scope cannot be read, gets
	// the configurable fallback deadline (PI_HARNESS_SHELL_FALLBACK_TIMEOUT_S,
	// ten minutes by default): a call without a deadline can hold the
	// session for hours.
	const toolLifecycleWiring = registerToolLifecycle(pi, {
		sessionId: () => activeSessionId,
		applyBudget: async (toolName, input, ctx) => {
			if (toolName !== "bash") {
				return {
					applied: false,
					budget: undefined,
					reason: "only the bash tool has a host timeout",
				};
			}
			const reader = sharedState.todoScopeReader;
			const items = reader ? await reader(ctx) : undefined;
			const facts = resolveScopeFacts(items);
			const application = applyToolCallBudgetForTool(toolName, input, facts);
			return {
				applied: application.applied,
				budget: application.budget ?? undefined,
				reason: application.reason,
			};
		},
		onStatus: (line, ctx) => {
			const ui = (
				ctx as
					| {
							ui?: {
								setStatus?: (key: string, text: string | undefined) => void;
							};
					  }
					| undefined
			)?.ui;
			ui?.setStatus?.(TOOL_BUDGET_STATUS_KEY, line);
		},
		log: (message) => logToFile("[ToolBudget]", message),
		notify: (record) => {
			void getNotificationCenter()
				.notify({
					type: "tool-overrun",
					emoji: "[!]",
					title: "A tool call passed its deadline",
					message: `The call ${record.toolName} (${record.toolCallId}) ran ${Math.round(record.elapsedMs / 1000)}s and its deadline passed. The state of the call is ${record.state}. The host of Pi cannot cancel a single call, so the harness reports the overrun instead of claiming a kill.${record.nextStep ? ` The next step: ${record.nextStep}.` : ""}`,
				})
				.catch(() => {});
		},
	});
	pi.on("session_shutdown", () => {
		toolLifecycleWiring.stop();
	});

	// --- plan-handoff: the lifecycle of the handoffs of this workspace ---
	// The lifecycle is bound here and not with the initializer: a reload
	// re-evaluates the module and emits its session_start before the
	// initializer is done, so a lifecycle that waits for the initializer
	// loses the registration of the instance.
	bindPlanHandoffLifecycle(pi);

	// --- jev-auto-continue: Agent autonomous decision when user unavailable -----
	asyncInitPromises.push(initAutoContinue(pi));

	// --- qdrant-vector-search: Qdrant integration for semantic skill search ----
	// Collect promise so we can wait for initialization before showing startup notification
	// The graph waits for the row of Qdrant: its own row belongs next to it.
	// The graph is prepared without waiting for another service: the
	// discovery of the skills of the graph must not depend on Qdrant.
	const omnigraphStartup = initOmnigraph(pi);
	// The row of the graph sits next to the row of Qdrant, so it is
	// placed once that row exists. The row of the trace of the session
	// sits there too: it answers the same kind of question.
	asyncInitPromises.push(
		initQdrant().then(async () => {
			(await omnigraphStartup)?.placeRow("Qdrant");
			reportSessionDiagnostics();
			// The row of the learning sits after the row of the graph: it
			// names what the machine does with the knowledge it holds.
			void reportLearning();
		}),
	);
	// The delivery of the trace is acknowledged long after the row was
	// written, so the row is refreshed when the state of the delivery
	// changes.
	setSessionDiagnosticsDeliveryListener(() => reportSessionDiagnostics());

	// --- tooling-preference: offer Biome.js instead of ESLint/Prettier ------
	// The proposal is a decision of its own: it never pauses the work.
	void initToolingPreference(pi);

	// --- multi-phase-review: implementation, review, then validation ----
	// A review signal during the implementation is queued, never executed.
	// The handlers are registered before the extension is ready, so a session
	// that starts right away is already covered.
	await initTwoPhaseReview(pi);

	// --- telegram-notifications: Telegram bot for harness event notifications ----
	// Collect promise so we can wait for initialization before showing startup notification
	asyncInitPromises.push(
		initTelegram(pi).then(() => {
			// --- line-notifications: report the LINE configuration --------------
			// The LINE channel is started by initTelegram() (it needs the LINE
			// adapter), so the line can only be judged after it ran: the
			// credentials may be in place while the channel was never started.
			// The report must also run when Telegram itself is not configured -
			// that is the fresh-install case where the instructions are needed.
			reportLineConfiguration();
			// The relay line needs the Telegram channel state (a user who only
			// uses Telegram wants the relay - the relay serves the Telegram
			// callbacks), so it is reported after the channel init too.
			reportRelayConfiguration();
		}),
	);

	// --- relay-stream: report the relay configuration ------------------------
	// The relay client itself is started by initTelegram() (it needs the
	// Telegram adapter), but the CONFIGURATION must be reported even when
	// Telegram is not configured at all - that is the fresh-install case.
	reportRelayConfiguration();

	// The key files that other users can read. The audit is read by
	// every other line, so this is the only place where a published
	// secret can surface.
	reportExposedKeyFiles();

	// The issue tracker of the session. The harness leans on bd (beads),
	// so the user is told that it is there - or how to install it.
	void reportBeadsTracker();

	// --- console-guard: keep the TUI prompt input field clean ----
	// A library that writes to the console would put its text into the
	// prompt input field. The guard sends it to the harness log instead.
	initConsoleGuard(pi);

	// --- exploration-checkpoint: let the agent record what it found ---
	registerExplorationContext(pi, {
		current: () => explorationGuard,
		workState: currentRequestWorkState,
		paused: () =>
			(sharedState.todoContinuationController as {
				isExplicitlyPaused?: () => boolean;
			} | null)?.isExplicitlyPaused?.() === true ||
			isQuestionOpen(sharedState.pqController?.getCurrentQuestion?.()),
	});
	registerTaskMemoryReminders(pi, {
		requestGeneration: () => String(requestScopeTracker.generation),
		recoveryText: () => explorationGuard?.continuationAfterCompaction(),
		// The work of the request decides whether the saved checkpoint is
		// replayed: the continuation of a finished request would send the
		// agent back into work that is done.
		workState: currentRequestWorkState,
		// The reminder asks the agent to record its work only when the
		// task list does not hold that work. The list is the same one the
		// phase of the work reads, and a session whose list cannot be
		// read is never nudged about it.
		todoList: async (ctx: unknown) => {
			const reader = sharedState.todoScopeReader;
			if (!reader) return undefined;
			return reader(ctx);
		},
		// The steps of the request are read from its text. The list is
		// reconciled with them, so one item of the list does not silence
		// the reminder about the steps that have no item.
		requestSteps: () => stepsOfRequest(currentRequestText),
		requestText: () => currentRequestText,
		// The work of a handoff is recorded with the tool of the handoff:
		// the plain todo tool knows nothing of the handoff, and the item
		// of the work would name no issue at all.
		//
		// Only the handoff that the running request names is named: a
		// request that works on something else is not the work of a
		// handoff, and its todo must not name an issue of the store. A
		// handoff that arrived in this request is the work of this
		// request, and the request does not have to name its issue.
		todoInstruction: () =>
			handoffTodoInstruction(
				openHandoffsOfRunningRequest(bdHandoffContext, currentRequestText),
			) || undefined,
		// The nudge names one tool: the tool of the handoff when the
		// running request works on a handoff whose work was not recorded
		// yet, and the plain tool otherwise. Two names in one message
		// leave the agent to choose, and the plain one writes a todo
		// without the link.
		todoToolName: () =>
			todoToolOf(
				openHandoffsOfRunningRequest(bdHandoffContext, currentRequestText),
				BD_HANDOFF_TODO_TOOL,
			),
	});

	// The guard watches the reads, but only the agent knows what it learned
	// from them. The tool records that statement beside the coverage of the
	// request, so a compaction does not make the agent find it again.
	try {
		registerExplorationCheckpointTool(pi, {
			current: () => explorationGuard,
			// The identity of the request: a retry after a failure waits
			// for the request to change or for an active request to be
			// confirmed, and the identity is how the change of the request
			// is seen. The generation of the request scope changes with
			// every request, and the session id names the session.
			requestIdentity: () => `${_piSessionId}:${requestScopeTracker.generation}`,
			// The checkpoint of a request that works on a handoff names the
			// handoff: the identifiers are evidence, and they never change
			// the identity of the request.
			//
			// The handoff of the running request is the one whose todo was
			// linked in it. A request that records the work of a handoff
			// that has no todo yet is named by the handoffs whose work is
			// still open.
			link: async () => {
				// The handoff of the running request: the todos of the
				// request are the evidence of its work, and the handoff
				// the request was told about is the work it does.
				//
				// A handoff of another request is not named here: the
				// identifiers of a checkpoint are evidence, and false
				// evidence survives the compaction and sends the resumed
				// agent back to a handoff that this request never
				// touched.
				const link = handoffLinkOfRequest(
					bdHandoffContext,
					currentRequestText,
					handoffGenerationOfRunningRequest(),
					await linksOfRunningRequest(),
				);
				if (!link) return null;
				return {
					bdIssueId: link.bdIssueId,
					handoffId: link.handoffId,
					correlationId: link.correlationId,
				};
			},
		});
	} catch (error) {
		logToFile(
			"[exploration-guard]",
			"the tool of the checkpoint could not be registered:",
			oneLineError(error),
		);
	}

	// --- frappe-lifecycle: the check of a Frappe operation before it runs ---
	// The tool reads the ownership of a DocType from the bench and says
	// what may happen: the operation may run, it waits for a confirmation,
	// the human has to approve it, or it is blocked.
	//
	// The tool is registered only when a bench was found. A tool that
	// could not read a bench would only weigh on every session.
	try {
		const bench = findBench(_piSessionCwd || process.cwd());
		if (bench) {
			registerFrappeLifecycleTool(pi, {
				benchPath: bench,
				// The runtime of the approval and the registry of the
				// pending actions are read when the tool runs: both live
				// longer than the registration.
				approval: () => sharedState.delegatedApproval ?? undefined,
				pending: () => pendingActions,
				// The owner of the countdowns keeps the assessment that
				// the expiry is checked against.
				countdown: () => frappeCountdown,
				// The rule of the project and the permission that stands
				// come from the configuration of the session.
				...(frappePolicyConfig.projectRule
					? { projectRule: frappePolicyConfig.projectRule }
					: {}),
				...(frappePolicyConfig.standingGrant
					? { standingGrant: frappePolicyConfig.standingGrant }
					: {}),
				// The operation belongs to the request that runs now: a
				// proposal of an older request is assessed again.
				generation: () => requestScopeTracker.generation,
				workspace: () => delegationWorkspace(),
				sessionId: () => _piSessionCwd || "harness",
			});
			logToFile("[frappe]", `The tool of the lifecycle reads the bench ${bench}.`);
		}
	} catch (error) {
		logToFile(
			"[frappe]",
			"the tool of the lifecycle could not be registered:",
			oneLineError(error),
		);
	}

	// --- plan-handoff-intake: the todo of a plan that was handed over ---
	// A plan that is handed to this session is work, so the work is
	// recorded in the list of the session as one item. The item is written
	// through the todo extension and carries the name of the handoff, so a
	// retry of the delivery does not start the work again.
	try {
		registerPlanHandoffIntakeTool(pi, {
			context: () => planIntakeRegistry,
			// The receipts survive a crash between the write and the
			// acknowledgement: the next attempt reads them and does not
			// write the work a second time.
			receipts: planHandoffReceipts(),
			// The gate of the assignment: a plan whose handover is not
			// settled yet is work that may not start, so the item of the
			// list carries the blocker of the gate until the handover
			// settles.
			gate: planIntakeGateOf,
		});
	} catch (error) {
		logToFile(
			"[plan-handoff]",
			"the tool of the intake of a plan could not be registered:",
			oneLineError(error),
		);
	}

	// --- bd-handoff-todo: the todo that names the handoff it belongs to ---
	// The list of the session is the list of the steps of the request. A
	// step of a handoff names that handoff, so the step is still linked to
	// the issue of the store after a restart of the session.
	try {
		registerBdHandoffTodoTool(pi, {
			context: () => bdHandoffContext,
			// The durable record of the handoff keeps the todos that belong
			// to it.
			onLinked: (link, todoIds) => {
				// The todo of a handoff is the evidence that the work
				// belongs to it. The request is remembered with it: only
				// the todos of the running request are the work of the
				// running request.
				const generation = requestScopeTracker.generation;
				for (const todoId of todoIds) {
					bdHandoffContext.noteTodo(todoId, link, generation);
				}
				if (!link.handoffId || todoIds.length === 0) return;
				bdHandoffSession?.runtime?.linkTodos(link.handoffId, todoIds);
			},
		});
	} catch (error) {
		logToFile(
			"[bd-handoff]",
			"the tool of the handoff todo could not be registered:",
			oneLineError(error),
		);
	}

	// --- mcp-connector: the fallback for the MCP servers of the extensions ----
	// The built-in MCP extension of Pi connects the servers that extensions
	// register. The connector takes over only the servers that nobody else
	// connected, so the tools of Honcho reach the model even when the
	// built-in support is disabled or replaced.
	initMcpConnector(pi);

	// --- mcp-scope: the REA surface of the prompt of Pi ----
	// The connector refuses the server of REA before it creates a transport,
	// but another owner may register the server: the ownership-scoped API of
	// Pi cannot remove a registration of another owner. The transcript is
	// therefore filtered at the boundary where the provider reads it: the
	// declarations of the tools of REA and the text of the sections that
	// name the server leave the prompt, and everything else stays.
	if (!mcpScopePolicy.allows("rea")) {
		onOptionalEvent<ContextWithSystemEventLike>(
			pi,
			"context_with_system",
			(event) => {
				const messages = Array.isArray(event.messages)
					? event.messages
					: [];
				const filtered = filterReaMessages(messages);
				if (filtered === messages) {
					return undefined;
				}
				return { messages: filtered };
			},
		);
	}

	// --- line-voice-queue: Watch for LINE voice commands ----
	void initLineVoiceQueue(pi);

		// --- codex-watcher: Auto-trigger Pi when Codex finishes a plan ---
		// Flow: detect plan -> settle timer -> file stability check -> cwd match -> trigger
		try {
			// Event tracking for deduplication
			interface PlanEvent {
				codexSessionId: string;
				planPath: string;
				planHash: string;
				status: "observed" | "settling" | "ready" | "triggered" | "failed" | "manual_wait" | "done" | "retained" | "needs_recipient";
				ordinal: number;
				lastActivity: number;
				settleTimer: ReturnType<typeof setTimeout> | null;
				fileStableSince: number;
			}
			// Use codexSessionState object for all session tracking
			let lastActivityTime = 0;

			// Check if plan file exists and is stable (mtime unchanged)
			function checkPlanFileStable(planPath: string, sinceMs: number): boolean {
				try {
					const stat = statSync(planPath);
					const ageMs = Date.now() - stat.mtimeMs;
					return ageMs >= sinceMs;
				} catch {
					return false;
			}
			}

			// Try to find wiki/plan.md in project root
			function findPlanFile(projectRoot: string): string | null {
				const candidates = [
					join(projectRoot, "wiki", "plan.md"),
					join(projectRoot, "wiki", "PLAN.md"),
					join(projectRoot, "docs", "plan.md"),
				];
				for (const path of candidates) {
					if (existsSync(path)) return path;
				}
				return null;
			}

			// Check if manual mode is enabled (human-in-the-loop)
			const isManualMode = process.env.CODEX_MANUAL_MODE === "true";

			/**
			 * Is this instance the recipient of the plan?
			 *
			 * The identity is the runtime identity of the instance: the
			 * agent, the session and the generation. A plan of another
			 * instance, of another session or of another generation is
			 * never executed here.
			 */
			function isLocalPlanRecipient(recipient?: {
				agentId: string;
				sessionId: string;
				generation: number;
			}): boolean {
				if (!recipient || !planReceiver) return false;
				return (
					recipient.agentId === planReceiver.agentId &&
					recipient.sessionId === planReceiver.sessionId &&
					recipient.generation === planReceiver.generation
				);
			}

			// Trigger Pi to read the plan
			async function triggerPiForPlan(event: PlanEvent): Promise<void> {
				// The workspace of the plan decides where it goes. The
				// comparison is on the canonical paths, so a symlink of the
				// same directory matches and two worktrees of one repository
				// do not.
				const planWorkspace = codexSessionState.currentProjectRoot || _piSessionCwd || "";
				let routedRecipient:
					| { agentId: string; sessionId: string; generation: number }
					| undefined;
				if (planWorkspace) {
					const delivery = deliverPlanToWorkspace({
						workspace: planWorkspace,
						sender: {
							agentId: "codex",
							sessionId: codexSessionState.currentCodexSessionId || "unknown",
						},
						summary: `Codex finished a plan: ${event.planPath}`,
						reference: event.planPath,
					});
					if (delivery.decision === "retained") {
						// No Pi instance runs in the workspace of the plan: the
						// plan waits for one. It is never delivered to an
						// instance of another project.
						logToFile("[codex-trigger]", "No instance in the workspace of the plan, retained:", planWorkspace);
						event.status = "retained";
						return;
					}
					if (delivery.decision === "needs-recipient") {
						// Several instances run in the workspace: the recipient
						// has to be selected, and the plan is not broadcast.
						logToFile("[codex-trigger]", "Several instances in the workspace of the plan, a recipient has to be selected:", planWorkspace);
						event.status = "needs_recipient";
						await offerPlanRecipient({
							workspace: planWorkspace,
							candidates: delivery.candidates,
							planPath: event.planPath,
							summary: `Codex finished a plan: ${event.planPath}`,
							senderSessionId: codexSessionState.currentCodexSessionId || undefined,
						});
						return;
					}
					routedRecipient = delivery.recipient;
					logToFile("[codex-trigger]", "Plan routed to the instance of the workspace:", delivery.recipient?.agentId ?? "unknown");
				}

				// In manual mode, do NOT auto-trigger Pi - wait for human command
				if (isManualMode) {
					logToFile("[codex-trigger]", "Manual mode: plan ready but NOT auto-triggering Pi. Awaiting human command.");
					event.status = "manual_wait";
					// Full plan already sent via onMessages notification - no duplicate notification here
					return;
				}

				if (!planWorkspace) {
					// The workspace of the plan is unknown: there is no
					// routing and no recipient. The plan was found in the
					// project of this session, so this session takes it.
					const triggerMsg = `Codex finished a plan for this workspace. Read and follow the plan at:\n${event.planPath}\n\nTreat that file as the task requirements. Start by summarizing the plan and then carry it out. Do not edit the plan unless the user asks.`;

					try {
						await sendHarnessMessage(pi, triggerMsg, { deliverAs: "steer" });
						event.status = "triggered";
						logToFile("[codex-trigger]", "Triggered Pi for plan:", event.planPath);
					} catch (err) {
						event.status = "failed";
						logToFile("[codex-trigger]", "Trigger failed:", String(err));
					}
					return;
				}

				// The plan was routed to the instance that was selected. Only
				// that instance executes it: the instance that watched the
				// plan never executes the plan of another instance.
				if (!isLocalPlanRecipient(routedRecipient)) {
					event.status = "triggered";
					logToFile(
						"[codex-trigger]",
						"The plan waits for the selected instance:",
						routedRecipient?.agentId ?? "unknown",
					);
					return;
				}

				try {
					// The receiver of this instance hands the plan to this
					// session: one delivery, one execution.
					await planReceiver?.poll();
					event.status = "triggered";
					logToFile("[codex-trigger]", "Triggered Pi for plan:", event.planPath);
				} catch (err) {
					event.status = "failed";
					logToFile("[codex-trigger]", "Trigger failed:", String(err));
				}
			}

			// Start settle timer for plan
			function startSettleTimer(planPath: string, ordinal: number) {
				const eventKey = `${codexSessionState.currentCodexSessionId}:${planPath}`;
				const existing = codexSessionState.deliveredEvents.get(eventKey);
				if (existing && (existing.status === "triggered" || existing.status === "ready" || existing.status === "manual_wait")) {
					logToFile("[codex-trigger]", "Event already handled:", eventKey);
					return;
				}

				const event: PlanEvent = {
					codexSessionId: codexSessionState.currentCodexSessionId ?? "",
					planPath,
					planHash: "",
					status: "settling",
					ordinal,
					lastActivity: Date.now(),
					settleTimer: null,
					fileStableSince: 0,
				};
				codexSessionState.deliveredEvents.set(eventKey, event);

				logToFile("[codex-trigger]", "Plan observed, starting settle timer:", planPath);

				// Cancel existing timer if any
				if (event.settleTimer) {
					clearTimeout(event.settleTimer);
				}

				event.settleTimer = setTimeout(async () => {
					// Check file stability (5 seconds without changes)
					if (!checkPlanFileStable(planPath, _SETTLE_DELAY_MS)) {
						logToFile("[codex-trigger]", "Plan file still changing, restarting timer:", planPath);
						// Restart timer
						event.lastActivity = Date.now();
						startSettleTimer(planPath, ordinal);
						return;
					}

					// Check no new activity during settle
					if (Date.now() - lastActivityTime > _SETTLE_DELAY_MS) {
						event.status = "ready";
						logToFile("[codex-trigger]", "Plan settled, triggering Pi:", planPath);
						await triggerPiForPlan(event);
					} else {
						logToFile("[codex-trigger]", "New activity during settle, restarting:", planPath);
						startSettleTimer(planPath, ordinal);
					}
				}, _SETTLE_DELAY_MS);
			}

			// --- greeting: Track baseline session on watcher startup ---
			// Capture ANY session present at startup as baseline - skip it to avoid
			// greeting stale sessions from history. If no session exists at startup,
			// the first session to appear afterward is treated as new and greeted.
			let firstPollDone = false;
			try {
				const { getLatestSession } = await import("./packages/codex-watcher/dist/src/index.js");
				const baseline = getLatestSession();
				if (baseline) {
					codexSessionState.greetingBaselineSessionId = baseline.id;
					// Log freshness for debugging, but always use as baseline
					if (baseline.updatedAt) {
						const ageMs = Date.now() - Date.parse(baseline.updatedAt);
						const ageStr = ageMs < 10 * 60 * 1000 ? "recent" : "stale";
						logToFile("[codex-greeting]", `Baseline session set (${ageStr}):`, baseline.id, `age=${Math.round(ageMs/1000)}s`);
					} else {
						logToFile("[codex-greeting]", "Baseline session set:", baseline.id);
					}
				} else {
					logToFile("[codex-greeting]", "No baseline session at startup");
				}
			} catch {
				logToFile("[codex-greeting]", "Could not get baseline session");
			}

			// Deliver any pending greeting if Pi session is now active
			// This runs on watcher startup; pending greetings are also drained in session_start
			if (codexSessionState.pendingGreeting && _piSessionCwd) {
				const pg = codexSessionState.pendingGreeting;
				// Check expiry (5 minutes)
				if (Date.now() - pg.timestamp > 5 * 60 * 1000) {
					logToFile("[codex-greeting]", "Pending greeting expired");
					codexSessionState.pendingGreeting = null;
				} else if (_piSessionCwd === pg.projectRoot) {
					// Roots match - send greeting with followUp mode
					const greetKey = `${_piSessionCwd}:${pg.sessionId}`;
					if (!codexSessionState.greetedSessions.has(greetKey)) {
						logToFile("[codex-greeting]", "Delivering pending greeting for:", pg.sessionId);
						try {
							await sendHarnessMessage(pi,
								`Codex opened in this workspace (session ${pg.sessionId.slice(0, 8)}...). Say hello briefly, then wait for the user's next instruction.`,
								{ deliverAs: "followUp" }
							);
							codexSessionState.greetedSessions.add(greetKey);
						} catch (err) {
							logToFile("[codex-greeting]", "Failed to deliver greeting:", String(err));
							// Keep pendingGreeting for retry - don't clear on failure
							return;
						}
					}
					codexSessionState.pendingGreeting = null;
				}
			}

			/**
			 * The settle timer of a plan message.
			 *
			 * A review has no file to watch, so only a plan starts the
			 * timer. The candidate of the plan is remembered, so the settle
			 * timer can find the message again.
			 */
			const startPlanSettleTimer = (msg: {
				ordinal: number;
				text: string;
			}): void => {
				if (!codexSessionState.currentProjectRoot) return;
				const planPath = findPlanFile(codexSessionState.currentProjectRoot);
				if (!planPath) {
					// No wiki/plan.md found yet - wait for file to appear
					logToFile(
						"[codex-trigger]",
						"Plan message but no wiki/plan.md yet, waiting...",
					);
					return;
				}
				// Track plan candidate
				codexSessionState.currentPlanCandidate = {
					ordinal: msg.ordinal,
					text: msg.text,
					timestamp: Date.now(),
				};
				logToFile("[codex-trigger]", "Plan message + wiki file detected:", planPath);
				startSettleTimer(planPath, msg.ordinal);
			};

			/**
			 * The alert of a plan or a review message.
			 *
			 * The buttons are the actions of the stage: a plan can be
			 * coded, a review can be coded again. Both stages can be
			 * closed.
			 */
			const notifyCodexStage = (
				msg: { ordinal: number; text: string },
				hasReviewMarker: boolean,
				sessionId: string,
				projectRoot: string,
				planPath: string | undefined,
			): void => {
				// Create tokens for each action
				const codeToken = _createPendingAction(sessionId, "code", projectRoot, "plan");
				const doneToken = _createPendingAction(sessionId, "done", projectRoot, "plan");

				// Use event type based on stage
				if (hasReviewMarker) {
					// Review stage: buttons are Code again and Done
					const codeAgainToken = _createPendingAction(sessionId, "code_again", projectRoot, "review");
					// SAFETY: _nc.center is always an object with notifyWithButtons in our usage
					void (_nc as unknown as { center: { notifyWithButtons: Function } }).center.notifyWithButtons("CodexReviewDetected", {
						requirement: msg.text,
						taskTitle: sessionId,
						details: {
							ordinal: msg.ordinal,
							stage: "review",
							projectRoot,
							messageLength: msg.text.length,
						},
					}, [
						{ text: "Code again", action: PING_PONG_ACTIONS.CODE_AGAIN, targetId: codeAgainToken },
						{ text: "Done", action: PING_PONG_ACTIONS.DONE, targetId: doneToken },
					]);
					return;
				}
				// Plan stage: buttons are Code and Done
				// SAFETY: _nc.center is always an object with notifyWithButtons in our usage
				void (_nc as unknown as { center: { notifyWithButtons: Function } }).center.notifyWithButtons("CodexPlanDetected", {
					requirement: msg.text, // Full text, no truncation
					taskTitle: sessionId,
					details: {
						ordinal: msg.ordinal,
						stage: "plan",
						projectRoot,
						planPath: planPath || undefined,
						messageLength: msg.text.length,
					},
				}, [
					{ text: "Code", action: PING_PONG_ACTIONS.CODE, targetId: codeToken },
					{ text: "Done", action: PING_PONG_ACTIONS.DONE, targetId: doneToken },
				]);
			};

			const codexHandle = startWatcher({
				pollIntervalMs: 5000,
				maxIdlePolls: Infinity,
			onSessionChange: async (session) => {
			if (session) {
				logToFile("[codex]", `Session started: ${session.threadName}, root: ${session.projectRoot}`);

				// Update session state FIRST - needed for message handler
				codexSessionState.currentCodexSessionId = session.id;
				codexSessionState.currentProjectRoot = session.projectRoot;
				nc("CodexSessionStarted", {
					requirement: `${session.threadName || "Codex session"} [${session.projectRoot || "unknown"}]`,
					taskTitle: session.id,
				});

				// --- Same-workspace greeting ---
				const codexSessionId = session.id;
				const codexProjectRoot = session.projectRoot;

				// Skip the first callback only if it matches the baseline
				if (!firstPollDone) {
					firstPollDone = true;
					if (codexSessionId === codexSessionState.greetingBaselineSessionId) {
						logToFile("[codex-greeting]", "Skipping baseline session (first poll):", codexSessionId);
						return;
					}
					// First poll was a new session - continue to greeting logic
					logToFile("[codex-greeting]", "First poll is new session:", codexSessionId);
				}

				// Check for duplicate greeting
				const piCwd = _piSessionCwd || "";
				const greetKey = `${piCwd}:${codexSessionId}`;
				if (codexSessionState.greetedSessions.has(greetKey)) {
					logToFile("[codex-greeting]", "Already greeted:", greetKey);
					return;
				}

				// Check root match
				if (!piCwd || !codexProjectRoot || piCwd !== codexProjectRoot) {
					logToFile("[codex-greeting]", "Different workspace or Pi cwd unknown, skipping greeting");
					return;
				}

				logToFile("[codex-greeting]", "Same workspace detected:", codexSessionId);

				// Use _piSessionCwd (Pi state) to check if Pi is active
				if (piCwd) {
					// Pi session active - send greeting now with await for safe delivery
					logToFile("[codex-greeting]", "Sending greeting for:", codexSessionId);
					try {
						await sendHarnessMessage(pi,
							`Codex opened in this workspace (session ${codexSessionId.slice(0, 8)}...). Say hello briefly, then wait for the user's next instruction.`,
							{ deliverAs: "followUp" }
						);
						codexSessionState.greetedSessions.add(greetKey);
					} catch (err) {
						logToFile("[codex-greeting]", "Failed to deliver greeting:", String(err));
						// Keep greetKey out of greetedSessions so retry is possible
					}
				} else {
					// Pi session not active yet - queue for delivery on session_start
					logToFile("[codex-greeting]", "Pi not active, queueing greeting for:", codexSessionId);
					codexSessionState.pendingGreeting = {
						sessionId: codexSessionId,
						projectRoot: codexProjectRoot,
						timestamp: Date.now(),
					};
				}
			} else {
				codexSessionState.currentCodexSessionId = null;
				codexSessionState.currentProjectRoot = null;
				codexSessionState.currentPlanCandidate = null;
			}
		},
			onMessages: (msgs) => {
				if (!codexSessionState.currentCodexSessionId) return;

				for (const msg of msgs) {
					lastActivityTime = Date.now();

					if (msg.role !== "assistant") continue;

					const classification = classifyMessage(msg.text);
			
					// Check for review markers in unknown messages
					const hasReviewMarker = classification === "unknown" && detectReviewMarker(msg.text);
					if (classification !== "plan" && classification !== "mixed" && !hasReviewMarker) continue;
			
				// Determine stage (for future use in event metadata)
				void classification; // used for classification only

				// Only start settle timer for plans (not reviews)
				// Reviews don't have a file to watch
						if (!hasReviewMarker) {
							startPlanSettleTimer(msg);
						}

					// Emit Telegram alert with full content (async, non-blocking)
					const planPath = codexSessionState.currentProjectRoot ? findPlanFile(codexSessionState.currentProjectRoot) : undefined;

					// Create pending actions for PING_PONG buttons
					const sessionId = codexSessionState.currentCodexSessionId || "unknown";
					const projectRoot = codexSessionState.currentProjectRoot || "";
				
					notifyCodexStage(
						msg,
						hasReviewMarker,
						sessionId,
						projectRoot,
						planPath ?? undefined,
					);
					}
				},
			});

		// Clean up when pi session ends
		pi.on("session_shutdown", () => codexHandle.stop());
	} catch {
		// Codex watcher unavailable
	}

	// --- honcho-memory: Honcho MCP for peer/user memory (honcho_profile, etc.) ----
	// Collect promise so we can wait for initialization before showing startup notification
	// Note: initHoncho registers the MCP server but workspace creation is deferred to session_start
	// because MCP tool calls require an active Pi session.
	asyncInitPromises.push(initHoncho(pi));

	// The session decides how long the work of the session may live.
	pi.on("session_start", () => {
		sessionEnded = false;
	});
	pi.on("session_shutdown", () => {
		sessionEnded = true;
	});

	// Defer Honcho workspace/identity creation until we have an active session
	// Use a ref object so we can check and update atomically
	const honchoIdentityState = { done: false, success: false };
	pi.on("session_start", async () => {
		if (honchoIdentityState.done) return;
		honchoIdentityState.done = true; // Prevent concurrent calls

		const { ensureHonchoIdentity } = await import("./harness/honcho-init.js");
		honchoIdentityState.success = await ensureHonchoIdentity();
	});

	// --- skills-sync-hint: Suggest skill sync if skills dir is empty --------
	void initSkillsSyncHint();

	// --- langchain-loop: Ping-pong write-review loop (planner + reviewer + coder) ----
	void initLangChain(pi);

	// --- paperclip: Watch Paperclip inbox, route tasks to pi.dev + Telegram ------------
	// Only starts if PAPERCLIP_API_KEY is set or keys file exists.
	if (hasPaperclipConfig()) {
		const paperclipConfig = getPaperclipConfig();
		if (paperclipConfig) {
			// The watcher lives as long as the session.
			let stopPaperclip: (() => void) | undefined;
			pi.on("session_start", (_event, ctx) => {
				stopPaperclip?.();
				const session = new PaperclipSession({
					runtimeDir: join(homedir(), ".pi-harness-runtime"),
					// A resumed session works in its own folder, which can differ
					// from the folder that Pi was started in.
					workspace: () => ctx.cwd,
					log: (message) => logToFile("[paperclip]", message),
				});
				const watcher = new PaperclipWatcher(paperclipConfig, {
					nc,
					// A failure reaches the watcher, which tries the task again.
					sendUserMessage: (content, opts) =>
						sendHarnessMessage(pi, content, opts as { deliverAs: "steer" }),
					isFree: () => activeExtensionContext?.isIdle?.() === true,
					projects: () => session.projects(),
					reserve: (project) => session.reserve(project),
					log: (message) => logToFile("[paperclip]", message),
					pollIntervalMs: 30_000,
				});
				stopPaperclip = () => watcher.stop();
				void watcher.start();
			});
			pi.on("session_shutdown", () => {
				stopPaperclip?.();
				stopPaperclip = undefined;
			});
		}
	} else {
		logToFile("[paperclip]", "Not configured. Set PAPERCLIP_API_KEY or write API key to ~/.pi-harness-runtime/keys/paperclip-api-key.txt");
	}

	// --- loop-completions: Watch daemon completions → agent TUI todos --------
	void initLoopCompletions(pi);

	// --- Hermes-style skills: Initialize skill system ----------------------
	// Scan skills from ~/.pi-harness-runtime/skills/ and register with pi.dev
	// Collect promise so we can wait for initialization before showing startup notification
	asyncInitPromises.push(initHermesSkills(pi));

	// --- Job pipe watcher: Listen for Telegram callback commands -----------
	// Watch for resume/cancel commands from telegram-callback-processor
	void initJobPipeWatcher(pi);

	// --- TASK TRACKING TERMINOLOGY CLARIFICATION ------------------------
	// CRITICAL: This project has TWO separate task trackers. Agents often confuse them.
	const TASK_TERMINOLOGY_CLARIFICATION = `
## TASK TRACKING TERMINOLOGY (CRITICAL)

This project uses TWO different task tracking systems. **Always clarify which one the user means:**

| What you say | Tool | Purpose |
|-------------|------|---------|
| **bd** / **beads** / **issues** | \`bd create\`, \`bd list\`, \`bd close\` | Issue tracker (GitHub-synced) |
| **todo** / **todos** | \`todo\` tool (JSON-RPC) | Local task list (session-only) |

**When in doubt, ASK:** "Did you mean **bd** (issue tracker) or **todo** (local task list)?"

### When to use each:
- **bd (beads)**: Long-lived issues, bugs, features, GitHub issues
- **todo**: Short-lived session tasks, immediate action items
`;

	// --- Auto-Invoke rpiv-todo via System Prompt ------------------------
	// This makes the todo overlay ALWAYS activate at session start
	const AUTO_TODO_INVOKE_HINT = `

You have access to a **todo tool** that shows a persistent task overlay.
ALWAYS use it at the START of every session to capture user requirements as tasks.
When the user gives you a multi-step task:
1. Immediately create todo items for each step using the **todo tool** (not bd!)
2. Keep tasks updated - mark in_progress when working, completed when done
3. When a task is completed, continue to the next or ask the user

The todo overlay persists and helps track progress across your conversation.
`;

	// --- CONTINUE UNTIL DONE: Auto-pick next todo, don't stop early -----------
	// Fixes the habit: agent completes one task then waits instead of continuing
	const CONTINUE_UNTIL_DONE_HINT = `

## CONTINUE-UNTIL-DONE RULE

**CRITICAL — NEVER STOP after completing ONE task when more are pending.**

After completing ANY task or unit of work:
1. IMMEDIATELY run \`todo list\` to check for pending/in_progress items
2. If pending tasks exist, pick the next one and start working on it WITHOUT asking
3. Only stop and report progress when ALL tasks are completed (or genuinely blocked)
4. If blocked (waiting on user input, CI, external dependency), THEN ask

**The scope of the work:** the next task is the next task **of this request**.
Pending issues in bd or another backlog are not pending work of this request.

**Anti-pattern (WRONG):**
> [Task 1 done] → stops → "Done! What would you like me to do next?"

**Correct pattern:**
> [Task 1 done] → picks Task 2 → works → Task 3 → ... → all done → report

This applies to EVERY turn. Every time you finish something, check todos first.

${RESUME_SCOPE_RULE}
`;

	const PRIORITY_HABIT_HINT = `

## PRIORITY HABIT (CRITICAL)

The habit keeps the active request moving and keeps verified work out of the open queue.

1. **Reconcile the active request first.** Read the existing pending and in_progress todos. Reuse their IDs, update stale completion criteria against the current candidate, and attach the evidence to the item it proves. Complete an item only after its required review and validation passed. Use the existing duplicate handling when two todos cover the same work.
2. **Finish the highest-priority work that can proceed.** A release blocker comes before routine follow-up. Keep the fix, the focused check and the closure of one item together where the phase model permits. New deliverables and the review or validation phases get their own todos; routine bookkeeping stays in the original item.
3. **Name the owner of every blocker.** Engineering work, operator decisions and external blockers stay visible with their own next action. Raise the decision that blocks progress, then continue the independent work that is authorized.
4. **Bound the review work.** Every reviewer gets a diff slice, one question, a concise output requirement and a deadline. On a timeout, keep the verified findings and review only the outstanding scope; the review stays open.

The priority of a todo is \`metadata.priority\`: a number, lower means higher priority, and a missing or invalid value is the default of 2. Priority applies after the ownership, phase, dependency, queued-handoff, validation-budget and approval gates, and it never interrupts an active tool or grants new authority. An item that waits for an owner answer stays visible as blocked while a lower-priority eligible item advances.
`;

	const COMMIT_BUILD_CHECKLIST = `

BEFORE committing code or triggering builds, ALWAYS check:
1. Run \`bd ready\` to see pending **bd issues** (bookkeeping only — a pending
   bd issue is not authorized work of the current request)
2. Mark completed issues with \`bd close <id> --reason "Done"\`
3. Acknowledge pending issues before proceeding
4. Never commit/build without acknowledging pending bd issues

NOTE: Use \`todo\` tool for session task tracking, \`bd\` for issue tracker.
`;

	const WRITE_REVIEW_HINT = `

WRITER-REVIEWER WORKFLOW:
When working on a feature from {project}/wiki/* or {project}/.write-review/:
1. Read the prompt/task file to understand requirements
2. Write clean, complete code
3. Mark task "in_progress" using **todo tool**
4. When code is ready, trigger review with \`bd create "Review: <task>" -t review -p 1\`
5. After review, close the issue: \`bd close <id> --reason "Approved"\`
6. If reviewer requests changes, update code and re-review
7. Never skip review on non-trivial features
`;

	const DOCKER_CLEANUP_HINT = `

DOCKER CLEANUP WORKFLOW:
AFTER running any Docker build command (docker build, docker compose build, docker compose up --build):
1. ALWAYS run \`docker builder prune -f\` to clean up build cache
2. This saves disk space - Docker build cache grows fast
3. Example: After \`docker compose up --build\`, run \`docker builder prune -f\`
4. For aggressive cleanup: \`docker builder prune -a -f\` (removes ALL unused cache)
`;
	// --- SSH Guard Rules: Never run servers over SSH in the foreground --------
	// This runs in EVERY repo the agent enters — not just pi-harness-runtime.
	// Pattern: embed as constant (no file dependency) so it works everywhere.
	const SSH_GUARD_RULES = `
## SSH / Remote Server Commands

**CRITICAL — SSH BACKGROUNDING RULE:**
Never run a server or long-running process over SSH in the foreground. This causes the SSH session to hang indefinitely, blocking the agent for hours.

- BAD: \`ssh host "python -m uvicorn ..."\`  (no &, SSH will hang)
- GOOD: \`ssh host "nohup python -m uvicorn ... > /tmp/log 2>&1 & echo DONE"\`
- GOOD: \`ssh host "cd /path && python -m uvicorn ... > log 2>&1 & echo DONE"\`

Every SSH command that starts a server, daemon, or background process MUST use the detached SSH pattern: nohup + redirect + & + echo DONE.
If you are unsure whether a command will hang, ALWAYS use nohup + backgrounding. It is always safe to detach; it is never safe to run a server in the foreground over SSH.

Server process examples that must be detached: uvicorn, fastapi dev server, gunicorn, node server, flask run, django runserver, python http.server, any listening daemon.
`;

	let firstAgentStart = true;
	pi.on("before_agent_start", async (event) => {
		if (firstAgentStart) {
			// Return additional system prompt content to append
			const additionalPrompt = [
				TASK_TERMINOLOGY_CLARIFICATION,
				AUTO_TODO_INVOKE_HINT,
				CONTINUE_UNTIL_DONE_HINT,
				PRIORITY_HABIT_HINT,
				COMMIT_BUILD_CHECKLIST,
				WRITE_REVIEW_HINT,
				DOCKER_CLEANUP_HINT,
				SSH_GUARD_RULES,
			].join("\n");

			firstAgentStart = false;

			// Return the additional prompt to append to systemPrompt
			return { systemPrompt: event.systemPrompt + "\n" + additionalPrompt };
		}

		// Only the first turn carries the additional prompt.
		return undefined;
	});

	// --- Auto-Todo Reminder on Build Commands ---------------------------
	// Detect build commands and remind agent to update todos
	const BUILD_COMMANDS = [
		"docker build",
		"docker compose build",
		"docker compose up",
		"npm run build",
		"yarn build",
		"pnpm build",
		"bun run build",
		"make build",
		"gradle build",
		"dotnet build",
		"cargo build",
		"go build",
		"bench build",
	];

	const TODO_BUILD_REMINDER = `

IMPORTANT - TASK UPDATE REMINDER:
Before running a build, ensure you update the current task status:
1. If tracking in **todo tool**: mark task in_progress
2. If tracking in **bd issues**: use \`bd update <id> --status in_progress\`
3. After build succeeds: mark completed in the appropriate tracker

Run \`bd ready\` to see current bd issues (bookkeeping only — a pending bd
issue is not authorized work of the current request).
`;

	// Detect build commands and log reminder (don't modify result.content)
	// Modifying result.content is fragile - pi-coding-agent expects specific structures
	pi.on("tool_execution_end", async (event) => {
		const toolName = (event as { toolName?: string }).toolName;
		if (toolName !== "bash") return;

		const result = (event as { result?: { content?: unknown } }).result;
		if (!result) return;

		// Get content for detection only - don't modify result.content
		const rawContent = result.content;
		let content: string;
		if (typeof rawContent === "string") {
			content = rawContent;
		} else if (Array.isArray(rawContent)) {
			content = rawContent
				.map((c) => (typeof c === "string" ? c : JSON.stringify(c)))
				.join("\n");
		} else if (rawContent) {
			content = JSON.stringify(rawContent);
		} else {
			return; // No content to analyze
		}

		// Check if this is a build command
		const isBuildCommand = BUILD_COMMANDS.some((cmd) =>
			content.toLowerCase().includes(cmd.toLowerCase()),
		);

		// Log reminder to console (agent will see it)
		if (
			isBuildCommand &&
			!content.includes("bd ready") &&
			!content.includes("TODO UPDATE")
		) {
			logToFile(TODO_BUILD_REMINDER.trim());
		}
	});

	// --- Auto-track every assistant message ------------------------------
	// The runtime of the automatic resumes after a provider failure.
	//
	// The runtime owns the sequence of a failure: the failure waits for the
	// settled boundary, because Pi retries a failed turn internally first,
	// and a scheduled resume checks that it still owns the session before it
	// dispatches. The resume itself goes through the executor below, so
	// there is no second resume loop.
	// --- The weekly exhaustion of the quota ------------------------------
	//
	// The weekly allowance of a provider lasts days. When it is empty, no
	// bounded cycle of retries reaches its end, and the work stays paused
	// until the human decides: the harness counts down to the reset of the
	// week, or the human deals with the account itself. The judge is never
	// asked, and the silence of the human keeps the work paused.
	//
	// The message carries the whole text: the remaining time of the week
	// and the state of the work are what the human decides about.
	async function notifyWeeklyExhaustion(
		exhaustion: WeeklyQuotaExhaustion,
	): Promise<void> {
		const center = _nc?.center as NcCenter | undefined;
		if (!center || typeof center.notifyWithButtons !== "function") {
			logToFile(
				"[pi-harness]",
				"Weekly quota exhausted: no notification center, the work stays paused",
			);
			return;
		}
		const now = Date.now();
		const requestId = buildWeeklyRequestId(
			exhaustion.provider,
			exhaustion.resetAt,
		);
		const message = weeklyExhaustionMessage({
			provider: exhaustion.provider,
			resetAt: exhaustion.resetAt,
			now,
		});
		// A repeated failure of the provider must not send the same
		// question again: the decision is the same one, and the user
		// answers it once.
		const existing = weeklyExhaustions.get(requestId);
		if (existing?.delivered) {
			logToFile(
				"[pi-harness]",
				"Weekly quota exhausted: the message is already delivered, the work stays paused",
			);
			return;
		}
		// The decision is registered before the message goes out: a click
		// that arrives before the delivery is acknowledged still finds it.
		weeklyExhaustions.register({
			requestId,
			provider: exhaustion.provider,
			resetAt: exhaustion.resetAt,
			now,
		});
		let delivered = false;
		try {
			const results = (await center.notifyWithButtons(
				"QuotaWeeklyExhausted",
				{
					jobId: requestId,
					requirement: message,
					provider: providerDisplayName(exhaustion.provider),
					quotaWindow: "weekly",
					resetAt: new Date(exhaustion.resetAt).toISOString(),
					remainingPct: exhaustion.remainingPct,
				},
				[
					{
						text: "Count down week resets",
						action: "weekcountdown",
						targetId: requestId,
					},
					{
						text: "I will handle it",
						action: "weekmanual",
						targetId: requestId,
					},
				],
			)) as
				| Array<{ success: boolean; channel: string; error?: string }>
				| undefined;
			delivered =
				Array.isArray(results) &&
				results.some((result) => result?.success === true);
			for (const result of results ?? []) {
				logToFile(
					"[pi-harness]",
					`Weekly quota exhausted: ${result?.success ? "sent to" : "failed on"} ${result?.channel}${result?.error ? ` (${result.error})` : ""}`,
				);
			}
		} catch (error) {
			logToFile(
				"[pi-harness]",
				`Weekly quota exhausted: the message failed: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
		if (!delivered) {
			// A decision nobody can reach would wait for an answer that
			// never comes.
			weeklyExhaustions.remove(requestId);
			logToFile(
				"[pi-harness]",
				"Weekly quota exhausted: no channel carried the message, the work stays paused",
			);
			return;
		}
		// The window of the answer starts when the delivery is acknowledged.
		weeklyExhaustions.markDelivered(requestId);
	}

	providerRecoveryRuntime = new ProviderRecoveryRuntime({
		controller: providerRecovery,
		actions: pendingActions,
		recoveryActionId: PROVIDER_RECOVERY_ACTION_ID,
		blockedActionId: PROVIDER_BLOCKED_ACTION_ID,
		overloadActionId: PROVIDER_OVERLOAD_ACTION_ID,
		maxAttempts: MAX_RECOVERY_ATTEMPTS,
		context: () => {
			// The question that blocks the work is named, so the row of the
			// pending action and the log of the recovery tell the operator
			// which question waits and where it can be answered.
			const question = pendingQuestionOfSession();
			return {
				sessionId: activeSessionId,
				explicitlyPaused: todoContinuationHandle?.isExplicitlyPaused() ?? false,
				// The owner of the pause says what the pause is. A pause of the
				// human stops the work, a wait for an answer delays it, and a
				// refusal waits for the approval of the human. Without the
				// owner, a wait for an answer would look like a stop.
				pauseOwner: todoContinuationHandle?.pauseOwner?.() ?? null,
				questionPending:
					sharedState.pqController?.hasPendingQuestion?.() ?? false,
				// A request of the user that is running right now. A resume that
				// queues itself on top of it continues the work twice.
				sessionBusy: activeExtensionContext?.isIdle?.() === false,
				...(question ? { pendingQuestion: question } : {}),
			};
		},
		resetEvidence: (failure) => applicableResetEvidence(failure),
		quotaResetEvidence: (failure, provider) => {
			// A failed refresh does not invalidate a still-fresh observation.
			// The selector validates age, provider and reset on the row itself.
			const mirror = mirrorStore.readProvider(provider.toLowerCase());
			if (!quotaCaptureController.allowsEvidence(provider, mirror?.synced_at)) return undefined;
			return confirmedQuotaReset(
				failure,
				provider,
				mirror,
				Date.now(),
			);
		},
		captureResetEvidence: (provider) => {
			// A capture that worked observed the quota of the provider. It
			// needs no failed request: an empty window that a capture saw is
			// the same fact as a rejected request.
			//
			// A failed refresh does not certify its own write, and the
			// selector validates the age, the provider and the reset on the
			// row itself.
			const mirror = mirrorStore.readProvider(provider.toLowerCase());
			if (!quotaCaptureController.allowsEvidence(provider, mirror?.synced_at)) return undefined;
			return capturedQuotaReset(provider, mirror, Date.now());
		},
		weeklyExhaustionEvidence: (failure, provider) => {
			// Reuse valid recent evidence even if this refresh failed; stale
			// or incomplete rows are rejected by the selector, never guessed.
			const mirror = mirrorStore.readProvider(provider.toLowerCase());
			if (!quotaCaptureController.allowsEvidence(provider, mirror?.synced_at)) return undefined;
			return weeklyQuotaExhausted({
				failure,
				provider,
				mirror,
				now: Date.now(),
			});
		},
		onWeeklyExhaustion: (exhaustion) => {
			void notifyWeeklyExhaustion(exhaustion);
		},
		// Exhausted five-hour/weekly windows wait for the captured reset,
		// rather than spending the short retry budget or asking again.
		automaticWeeklyReset: true,
		quotaResetBufferMs: 0,
		onQuotaResetScheduled: (evidence, dueAt) => {
			void nc("Info", {
				jobId: `quota-reset:${evidence.provider}:${evidence.window}:${dueAt}`,
				requirement: `${providerDisplayName(evidence.provider)} ${evidence.window === "h5" ? "5h" : evidence.window} quota reset countdown started. Work waits until ${new Date(dueAt).toISOString()}.`,
			});
		},
		overloadDelayMs: () => getProviderOverloadResumeDelayMs(),
		overloadMaxAttempts: PROVIDER_OVERLOAD_AUTO_RESUME_LIMIT,
		dispatch: async (reason) => {
			// The user is typing: a resume that injects itself now competes
			// with the user.
			if (activeExtensionContext?.hasPendingMessages()) {
				logToFile("[pi-harness]", "Resume skipped: hasPendingMessages=true");
				return { dispatched: false, reason: "the session has pending messages" };
			}
			// The session is busy: a request of the user is running. The
			// queued messages do not show it, because a message that Pi
			// picked up is not queued anymore.
			if (activeExtensionContext?.isIdle?.() === false) {
				logToFile("[pi-harness]", "Resume skipped: the session is busy");
				return { dispatched: false, reason: "the session is busy" };
			}
			const outcome = await queueAutoResume(reason, PROVIDER_OVERLOAD_RESUME_PROMPT, "followUp");
			if (outcome.dispatched) {
				// The resume continues the work, and the continuation of the
				// todos needs the pause of the question to be gone. The
				// release is scoped to that question: a pause of the human
				// that came later keeps its own epoch and stays.
				releaseQuestionPause();
			}
			return outcome;
		},
		log: (message) => logToFile("[pi-harness]", message),
	});

	// A request of the user takes the work back from the automatic recovery.
	//
	// A countdown that runs while the user works queues a second
	// continuation on top of the request of the user, and the work happens
	// twice. The manual request therefore cancels the pending attempt.
	//
	// The message of the harness itself carries the source `extension` and
	// is left alone: a recovery must not cancel its own attempt.
	pi.on("input", (event, ctx) => {
		// Pi reports an input before it queues it, and it clears its queues
		// all at once. An empty queue therefore proves that the messages
		// that waited in it were returned to the editor. This is read for
		// every input, because the message of this input can fill the queue
		// again and hide that the queue was cleared.
		const queueIsEmpty = !ctx.hasPendingMessages();
		if (queueIsEmpty) deliveredRequestTracker.withdrawQueued();
		// The same words of a channel, sent again: the old copy is gone.
		if (queueIsEmpty && event.source === "extension") {
			deliveredRequestTracker.withdrawOlderCopies(event.text ?? "");
		}
		if (event.source === "extension") return;
		providerRecoveryRuntime?.cancelPending();
		// A prompt of the human is on its way. Pi compacts before it sends
		// that prompt, so a compaction which arrives now belongs to the
		// prompt of the human: Pi sends the prompt itself, and a resume
		// would start a second run for the same prompt. A message that is
		// queued while a run goes, steered or as a follow-up, is drained
		// inside that run and starts no run of its own, so nothing would
		// clear the flag and the recovery of that run would be lost.
		if (humanInputAnnouncesRun(event.streamingBehavior)) {
			humanPromptPending = true;
		}
		// The words of the human are remembered here: Pi reports the input
		// of the human before the message arrives, and this handler runs
		// before the message arrives, so a message of the human that repeats
		// the words of the harness keeps the human as its origin.
		messageProvenance.noteHuman(event.text ?? "");
		// A directive that carries nothing else continues the request that
		// runs. It is not a new request of the human, so it begins no new
		// scope, no new generation and no new task tracking: the identity,
		// the checkpoints and the todos of the request that runs stay what
		// they are, and the work that was waiting for the owner goes on
		// where it was.
		const intent = ownerIntentOf(event.text ?? "").text;
		if (intent.length > 0 && isPureControlDirective(intent)) {
			// The request that the directive continues has to exist. A
			// directive without a request to continue is reported, and no
			// work is invented for it.
			if (!requestScopeTracker.request) {
				logToFile("[auto-continue]", "A control directive arrived and no request is running to continue");
				sendHarnessMessage(
					pi,
					"The session has no request to continue. Name the work that should continue, and it is recorded as the request.",
				);
			} else {
				logToFile("[auto-continue]", "A control directive continues the request that runs");
			}
			return;
		}
		// An entry that waits for the same words belongs to a message that
		// never arrived, but only when Pi holds no message: a message that
		// still waits in the queue of Pi keeps its own request, also when
		// its words are the same.
		if (queueIsEmpty) {
			deliveredRequestTracker.withdrawRewritten(event.text ?? "");
		}
		// A request of the human begins a new scope: the todos of the
		// previous request are history, and the completion of that request
		// is not the completion of this one. The message of the harness
		// itself carries the source `extension` and begins nothing.
		beginHumanRequest();
		// The words of the human travel with the request: the message that
		// carries it arrives later, and the delivery of that message is
		// what tells the request apart from a request that the human wrote
		// in the meantime. The queue is the queue the message waits in: Pi
		// drains the steering queue before the follow-up queue, and the
		// delivery follows that order.
		deliveredRequestTracker.accept(
			requestScopeTracker.generation,
			event.text ?? "",
			event.streamingBehavior,
		);
	});

	// --- The state of the task list of the session -------------------------
	//
	// The row of the footer tells the human what happened to the work:
	// the open todos, or the fact that a completion is unverified. It is
	// refreshed when the agent starts, when it settles and when the task
	// list changes. It never steers the session.
	function refreshTaskTrackingFooter(): void {
		if (!footerSetStatus) return;
		refreshFooterStatus(
			footerSetStatus,
			tracker,
			mirrorStore,
			cookieSourceState,
			() => lastActiveProvider,
		);
	}

	// The session was replaced: the row of the old session says nothing
	// about the new one, and the state of the old request must not leak
	// into it.
	pi.on("session_start", () => {
		taskTracking.reset();
		// The session was replaced: the guard of a repeated output starts
		// clean, and the run that repeated itself does not follow the human
		// into the new session.
		repetitionGuard.reset();
		malformedFramingGuard.reset();
		// The requests that wait for their message are history as well: the
		// messages of the new session belong to the requests of the new
		// session.
		deliveredRequestTracker.reset();
	});

	pi.on("agent_start", async () => {
		// The run that is going belongs to the request that is running now.
		// A prompt of the human that is queued while an answer arrives
		// starts a new request, and the mark of that answer belongs to the
		// request that it continues.
		malformedFramingGuard.noteRunStart(requestScopeTracker.generation);
		// A run that ended without an assistant message leaves no boundary
		// that could take the fact of an internal stop. The next run does
		// not inherit it.
		clearInternalControlTurnStop();
		// The stop of the guard of a repetition belongs to the run that is
		// going as well: the next run does not inherit it.
		repetitionGuard.clearStoppedByGuard();
		malformedFramingGuard.clearStreamStop();
		// The component that stopped the run belongs to the run that is
		// going: the next run of the model does not inherit the stop of
		// this one, and it does not inherit its record either.
		clearRunStopAttribution();
		taskTracking.agentStarted();
		await refreshTaskTracking();
		refreshTaskTrackingFooter();
	});

	pi.on("agent_settled", async () => {
		taskTracking.agentSettled();
		// The run of the agent is over: the work of the request is done
		// until the human asks for more. The advisory of a handoff that
		// arrives now starts a turn of its own, so the work of that
		// handoff runs in the request that follows.
		humanRequestAnswered = true;
		await refreshTaskTracking();
		refreshTaskTrackingFooter();
	});

	// A write to the task list changes what the row says, so the row is
	// refreshed. The other tools change nothing about the task list.
	pi.on("tool_execution_end", async (event) => {
		const toolEvent = event as { toolName?: string; isError?: boolean };
		if (toolEvent.isError) return;
		if (String(toolEvent.toolName ?? "") !== "todo") return;
		await refreshTaskTracking();
		refreshTaskTrackingFooter();
	});

	// The run settled: the internal retries of Pi are over, so a failure
	// that waited for the boundary is final and the recovery starts now.
	pi.on("agent_settled", async (event) => {
		// An aborted run is a decision of the user, not a failure of the
		// provider: an automatic resume would fight the user.
		//
		// The core of Pi carries an abort flag on this event. The signal of
		// the run is the fallback for a core that does not: the signal
		// belongs to the run that is going, and Escape aborts it. The flag
		// of the event is read when it is there, and the signal is never
		// assumed.
		const abortedRun =
			("aborted" in event && event.aborted === true) ||
			activeRunAbortSignal?.aborted === true;
		activeRunAbortSignal = undefined;
		// The record of the stop of the run belongs to this run.
		recordSettledRunStop(abortedRun);
		if (abortedRun) {
			// A stop of the harness is not a stop of the human: the harness
			// stops a turn that carried nothing but an obsolete control
			// message, the guard of a repetition stops a run that repeats
			// itself, and the guard of a malformed framing stops a run whose
			// answer carried the frame of a tool call as text. The human
			// cancelled nothing in all three cases, so a quota that is
			// exhausted keeps waiting for its reset and the recovery of that
			// quota stays owed. The Escape of the human ends every pending
			// resume.
			const stoppedByHarness =
				readInternalControlTurnStop() || stoppedByOutputGuard();
			if (stoppedByHarness) {
				providerRecoveryRuntime?.cancelProviderResumes();
			} else {
				providerRecoveryRuntime?.cancel();
			}
			providerFailureAttemptsInRun = 0;
			return;
		}
		// A quota failure needs a fresh capture before the recovery picks a
		// deadline. The capture that the harness has can be hours old, and
		// a stale capture proves nothing about the reset that is coming.
		// The capture is not a scheduler: it only refreshes what the
		// recovery reads.
		await quotaCaptureController.wait();
		providerRecoveryRuntime?.noteSettled();
		// The session is idle again: a recovery that waited for the session
		// to settle may go out now.
		void providerRecoveryRuntime?.reconsiderDeferredQuota();
		// The run is over: the streak of its failures ends with it, so the
		// next run starts its own count.
		providerFailureAttemptsInRun = 0;
	});

	// --- The capture of the layers of an answer -------------------------------
	//
	// The question behind the leak of the marker was "did the provider send
	// the malformed invocation in the body of the response or in a delta of
	// the stream?". That binary is imprecise, because a delta travels inside
	// the body as well, so the capture keeps the LAYERS apart.
	//
	// The capture is armed by the operator with PI_PROVIDER_OBSERVATION and it
	// is off by default, so the harness pays nothing when nobody is looking.
	// It writes a local artifact and nothing else: the layers that the
	// harness cannot reach are named as not available with the reason why, so
	// a live capture never guesses the layer it did not see.
	const PROVIDER_OBSERVATION_MAX_DELTAS = 2000;
	let providerObservationDeltas: string[] = [];

	/** The text of the blocks of a message of the provider. */
	function textBlocksOfMessage(message: unknown): string | undefined {
		if (!message || typeof message !== "object") return undefined;
		const content = (message as { content?: unknown }).content;
		if (!Array.isArray(content)) return undefined;
		const texts = content
			.filter(
				(part): part is { type: "text"; text: string } =>
					part &&
					typeof part === "object" &&
					(part as { type?: unknown }).type === "text" &&
					typeof (part as { text?: unknown }).text === "string",
			)
			.map((part) => part.text);
		return texts.length > 0 ? texts.join("\n") : undefined;
	}

	/** Remember the delta of the stream of the turn that runs. */
	function rememberProviderObservationDelta(delta: string): void {		if (providerObservationDeltas.length >= PROVIDER_OBSERVATION_MAX_DELTAS) return;
		providerObservationDeltas.push(delta);
	}

	/**
	 * Did the answer call a tool?
	 *
	 * An answer that called a tool did the work: the framing beside it is
	 * at most noise, and the guard does not fire.
	 */
	function carriesToolCall(message: unknown): boolean {
		if (!message || typeof message !== "object") return false;
		const content = (message as { content?: unknown }).content;
		if (!Array.isArray(content)) return false;
		return content.some(
			(part) =>
				part &&
				typeof part === "object" &&
				(part as { type?: unknown }).type === "toolCall",
		);
	}

	/**
	 * Did the turn fail?
	 *
	 * A failed turn is the work of the failure path: the recovery of a
	 * provider that failed belongs to that path, and the guard of the
	 * framing does not add a second recovery beside it.
	 */
	function carriesError(message: unknown): boolean {
		if (!message || typeof message !== "object") return false;
		const errorMessage = (message as { errorMessage?: unknown }).errorMessage;
		if (typeof errorMessage === "string" && errorMessage.trim().length > 0) {
			return true;
		}
		// A turn that ended with a stop reason that is not a normal end
		// belongs to the failure path: a length stop truncates the answer,
		// and the recovery of that path owns the turn. The guard of the
		// framing does not add a second recovery beside it.
		const stopReason = (message as { stopReason?: unknown }).stopReason;
		return stopReason === "length" || stopReason === "error";
	}

	function markMalformedFraming(reason: string): void {
		malformedFramingGuard.mark({
			sessionId: activeSessionId,
			// The generation of the run that carried the framing, not the
			// generation of this moment: the guard knows the request that
			// the run answers, and a prompt of the human that is queued
			// while the answer arrives advances the current one.
			reason,
		});
		logToFile(
			"[malformed-framing]",
			reason,
		);
	}

	function noteMalformedFramingOfAnswer(message: unknown): void {
		// A stream stop already marked this run. Other failed turns use
		// provider recovery.
		if (malformedFramingGuard.stoppedStream()) return;
		if (carriesError(message)) return;
		const finding = detectMalformedFraming({
			text: textBlocksOfMessage(message),
			hadToolCall: carriesToolCall(message),
		});
		if (finding.detected) {
			markMalformedFraming(finding.reason ?? "the answer carries malformed framing");
		}
	}

	pi.registerMarkdownTransformer?.((markdown, context) =>
		context.messageType === "assistant" ? withoutStreamedInvocation(markdown) : markdown,
	);

	/**
	 * Record the observations of the turn that ended.
	 *
	 * The capture is best effort: a file that cannot be written is a lost
	 * observation and never a broken turn.
	 */
	function recordProviderObservationOfTurn(message: unknown): void {
		const file = providerObservationFile();
		const deltas = providerObservationDeltas;
		providerObservationDeltas = [];
		if (!file) return;
		appendProviderObservation(
			file,
			observeHarnessTurn({
				adapterBlock: textBlocksOfMessage(message),
				harnessDelta: deltas.length > 0 ? deltas.join("") : undefined,
			}),
		);
	}

	// --- The guard of an output that repeats itself ------------------------
	//
	// A model that repeats one symbol fills the context of the session with
	// noise and stops. The guard sees the output while it streams, marks the
	// repetition before it stops the run, and stops the run before the
	// budget of the response is spent.
	//
	// The mark comes first: the stop of the guard is not the stop of the
	// human, and only the stop of the guard may be recovered.
	pi.on("message_update", (event, ctx) => {
		if (event.assistantMessageEvent?.type === "text_start") {
			malformedFramingGuard.startMessage();
		}
		const delta = textDeltaOf(event.assistantMessageEvent);
		if (!delta) return;
		// The delta of the stream is one of the layers of the capture, and it
		// is the only layer that the harness sees while the answer arrives.
		if (providerObservationFile()) {
			rememberProviderObservationDelta(delta);
		}
		if (ctx.signal?.aborted || stoppedByOutputGuard()) return;
		if (
			!carriesToolCall(event.message) &&
			malformedFramingGuard.observeTextDelta(delta)
		) {
			markMalformedFraming("MiniMax streamed a tool invocation as text");
			malformedFramingGuard.noteStreamStop();
			ctx.abort();
			return;
		}
		const state = repetitionGuard.observeDelta(delta, () => {
			// The runtime marked the guard before it called this: the state
			// of the run is known before the run is stopped.
			ctx.abort();
		});
		if (!state) return;
		const repeats = state.finding.repeats;
		logToFile(
			"[repetition-guard]",
			`the output repeated itself (${repeats} times) - the run was stopped`,
		);
		pendingActions.register({
			id: repetitionGuardActionId(state.requestGeneration),
			sessionId: activeSessionId,
			owner: "repetition-guard",
			kind: "resume",
			state: "queued",
			reason: `the output of the request repeated itself (${repeats} times) - the run was stopped and one recovery is allowed`,
		});
		void nc("Info", {
			jobId: "repetition-guard",
			requirement: `the output of the request repeated itself (${repeats} times); the run was stopped and one recovery is allowed`,
		});
	});

	// The stream of a new message begins: the guard of the repetition starts
	// with a clean tail and may fire again. The claim of the recovery
	// survives it.
	pi.on("message_start", (event) => {
		repetitionGuard.newMessage();
		malformedFramingGuard.startMessage();
		// Pi delivered a message of the human inside the run that goes: a
		// prompt that was queued while the answer arrived is drained inside
		// that run and starts no run of its own, so the seam of the run
		// never sees it. The run answers that message now, so the
		// generation of the request follows the message: a framing that is
		// found from here on belongs to the request that the message
		// started, and its recovery is not refused as the work of a request
		// that the human replaced.
		//
		// The generation is the one of the request that the message
		// carries, and not the newest one: two prompts can wait in the
		// queue of Pi at the same time, and the message that arrives first
		// is the one that Pi delivered first (Pi drains the steering
		// queue before the follow-up queue). A message that no request
		// names (a message of the harness that starts no request) leaves
		// the request that the run answers as it is.
		if (event.message.role === "user") {
			// The words of the message name the request that the message
			// carries. A message without words names no request, but the
			// request that waits for a message without words takes them:
			// a prompt that carries no words (a prompt with an image
			// alone) is a request like every other one.
			const text = textBlocksOfMessage(event.message) ?? "";
			const generation = deliveredRequestTracker.generationOf(text);
			if (generation !== undefined) {
				malformedFramingGuard.noteDeliveredUserMessage(generation);
			}
		}
	});

	// The run settled: the repetition that the guard stopped is decided
	// here. The recovery waits for the boundary of the run, so the run that
	// repeated itself is over before the work starts again.
	pi.on("agent_settled", async () => {
		// The live repetition is consumed: the decision sees it once. A
		// continuation that Pi queued before the run settled starts its own
		// message, and the live repetition must survive that start.
		const state = repetitionGuard.takeState();
		if (!state) return;
		// The stop of the guard is the only stop that may be recovered: the
		// Escape of the human is a decision of the human, and it is never
		// overridden. The attribution of the run names the stop that the
		// seams of the run have seen.
		const stoppedByGuard =
			repetitionGuard.stoppedByGuard() || readRunStopAttribution() === "guard";
		// The live todos of the request: the recovery continues a todo that
		// the request owns, and a todo of another request is not its work.
		const owned = await repetitionOwnedWork();
		const decision = decideRepetitionRecovery({
			detected: true,
			stoppedByGuard,
			recoveryTried: repetitionGuard.recoveryTried(),
			requestMatches:
				state.requestGeneration === requestScopeTracker.generation,
			work: await currentRequestWorkState(),
			todosReadable: owned.readable,
			ownedOpenTodo: owned.open.length > 0,
			paused: todoContinuationHandle?.isExplicitlyPaused() === true,
			questionOpen: isQuestionOpen(
				sharedState.pqController?.getCurrentQuestion?.(),
			),
			budgetSpent: await repetitionBudgetSpent(),
		});
		// The row leaves with the decision: the run repeated itself and the
		// harness does not recover it again.
		pendingActions.remove(repetitionGuardActionId(state.requestGeneration));
		if (decision.action !== "recover") {
			if (decision.action === "block") {
				logToFile(
					"[repetition-guard]",
					`the repetition came back after the recovery: ${decision.reason}`,
				);
				void nc("Error", {
					jobId: "repetition-guard",
					requirement: `the output of the request repeated itself again and the recovery was refused: ${decision.reason}`,
				});
			} else {
				// The recovery was skipped, and the reason says why: a resume
				// that nobody hears of is a repetition that nobody hears of.
				logToFile(
					"[repetition-guard]",
					`the recovery was skipped: ${decision.reason}`,
				);
			}
			return;
		}
		// One recovery per run: a repetition that survives its recovery is
		// not recovered a second time.
		if (!repetitionGuard.claimRecovery()) {
			logToFile(
				"[repetition-guard]",
				"the recovery was skipped: the recovery of this run was already claimed",
			);
			return;
		}
		// The recovery goes through the guarded path of the todos: the
		// guards of the session decide whether the continuation may go out,
		// and the message names the open item of the request. The request
		// and its unfinished todo are preserved: the continuation carries the
		// generation of the request, so a stale recovery cannot continue a
		// request that the human replaced in the meantime.
		const dispatched = await dispatchRequestContinuation(
			REPETITION_RESUME_PROMPT,
			{
				action: "continue",
				reason: decision.reason,
				work: "unfinished",
				candidates: owned.open,
			},
			{
				reason: `the output of the request repeated itself and the run was stopped: ${decision.reason}`,
			},
		);
		if (dispatched) {
			logToFile(
				"[repetition-guard]",
				`the recovery was queued: ${decision.reason}`,
			);
			return;
		}
		logToFile(
			"[repetition-guard]",
			"the recovery was skipped: the guarded path did not continue the request",
		);
	});

	// Recover at settlement, after either an intentional stream stop or
	// detection in a completed answer.
	pi.on("agent_settled", async (event) => {
		const state = malformedFramingGuard.takeState();
		if (!state) return;
		// A stream stop also sets Pi's abort flag. Use its recorded cause
		// to distinguish it from Escape.
		const abortedByHuman =
			readRunStopAttribution() === "human" ||
			(!state.stoppedByStream &&
				(("aborted" in event && event.aborted === true) || lastRunAborted));
		const work = await currentRequestWorkState();
		const recoveryFacts = () => ({
			detected: true,
			recoveryTried: malformedFramingGuard.recoveryTried(),
			requestMatches: framingRequestMatches(
				state,
				{
					sessionId: activeSessionId,
					requestGeneration: requestScopeTracker.generation,
				},
				{
					// The framing belongs to the request that the run answers
					// now: a delivery that followed the framing took the run
					// to another request, and the framing of the answer
					// before it is not the framing of the answer now.
					requestGeneration:
						malformedFramingGuard.currentRequestGeneration(),
				},
			),
			work,
			paused: todoContinuationHandle?.isExplicitlyPaused() === true,
			questionOpen: isQuestionOpen(
				sharedState.pqController?.getCurrentQuestion?.(),
			),
			budgetSpent: malformedFramingGuard.budgetSpent(
				state.requestGeneration,
			),
			abortedByHuman,
			stoppedByStream: state.stoppedByStream,
			pauseOwner: todoContinuationHandle?.pauseOwner?.() ?? null,
		});
		const decision = decideMalformedFramingRecovery(recoveryFacts());
		if (decision.action !== "recover") {
			logToFile(
				"[malformed-framing]",
				`the continuation was refused: ${decision.reason}`,
			);
			if (decision.action === "block") {
				void nc("Error", {
					jobId: "malformed-framing",
					requirement: `the answer of the provider carried a malformed framing again and the continuation was refused: ${decision.reason}`,
				});
			}
			return;
		}
		// One continuation per run: a framing that survives its continuation
		// is not continued a second time.
		if (!malformedFramingGuard.claimRecovery(state.requestGeneration)) return;
		const dispatched = await queueAutoResume(
			MALFORMED_FRAMING_REASON,
			MALFORMED_FRAMING_RESUME_PROMPT,
			"followUp",
			{
				// The continuation continues the request that carried the
				// framing. The guard of a stale resume reads that scope and
				// neutralizes the continuation when the human replaced the
				// request in the meantime.
				scope: "request",
				requestGeneration: state.requestGeneration,
				sessionId: state.sessionId,
				// The human can decline or stop while the work state is
				// read. The claim of this recovery is not a reason to
				// refuse it, so those two facts are left out.
				refusalBeforeSend: () => {
					const now = decideMalformedFramingRecovery({
						...recoveryFacts(),
						recoveryTried: false,
						budgetSpent: false,
					});
					return now.action === "recover" ? undefined : now.reason;
				},
			},
		);
		if (dispatched.dispatched) return;
		// The continuation did not leave: the claim of the run is released,
		// so that a later framing of the same run may claim one again, and
		// the budget of the request keeps the continuations that were sent.
		malformedFramingGuard.releaseRecovery(state.requestGeneration);
		logToFile(
			"[malformed-framing]",
			`the continuation was not sent: ${dispatched.reason ?? "the dispatch refused it"}`,
		);
		if (dispatched.kind === "failed") {
			// The continuation could not leave: the request stays without it,
			// and the human is told, because the framing of that request is
			// not recovered.
			void nc("Error", {
				jobId: "malformed-framing",
				requirement: `the continuation of the malformed framing could not be sent: ${dispatched.reason ?? "the dispatch failed"}`,
			});
		}
	});

	/**
	 * The guard of a resume that is consumed too late.
	 *
	 * A resume is queued while the request runs. Pi drains the queue one
	 * message at a time, so a resume can be consumed after the request
	 * finished - and a resume of a request that is complete would send the
	 * agent to the backlog, which is not work of that request.
	 *
	 * The public boundary of Pi is the "context" event: it runs before the
	 * provider is called, and the handler may replace the messages. The
	 * marker of the resume is still there at that point - Pi removes it
	 * later, when it converts the messages for the provider.
	 *
	 * The run is not aborted: other work of the session must go on. Only
	 * the resume itself is neutralized.
	 */
	pi.on("context", async (event, ctx) => {
		// The noise of a repetition is kept out of the context of the next
		// call of the model. The transcript of the session keeps it: the
		// handler replaces the messages it returns, it does not change the
		// transcript of the session.
		// SAFETY: the guard returns the messages of the event, and they keep the shape of the event.
		const quarantined = repetitionGuard.quarantine(
			// SAFETY: the messages of the event carry the parts of a message that the guard of the repetition reads.
			event.messages as unknown as ContextMessage[],
		) as unknown as typeof event.messages;
		// An advisory of the intake that was queued for a request that has
		// been replaced is removed before the provider is called: it is a
		// message of the harness, and it must not instruct the agent about
		// a request that nobody asks for any more. The typed input of the
		// owner and every other queued message stay untouched.
		const advisories = filterObsoleteIntakeAdvisories(
			quarantined,
			currentIntakeOwner(),
		);
		if (advisories.removed > 0) {
			logToFile(
				"[task-intake]",
				`Obsolete intake advisories removed: ${advisories.removed}`,
			);
		}
		// The work of an advisory can be recorded before the advisory is
		// consumed: the advisory asks the agent to record a work that
		// exists, and it is removed. The steps of the advisory are the
		// steps that had no item, so the scoped list of the request tells
		// whether they still miss one.
		const recorded = await dropRecordedIntakeAdvisories(
			advisories.messages,
			stepsAreRecorded,
		);
		if (recorded.dropped > 0) {
			logToFile(
				"[task-intake]",
				`Recorded intake advisories removed: ${recorded.dropped}`,
			);
		}
		const messages = recorded.messages as typeof quarantined;
		const index = findAutoResumeIndex(messages);
		const details =
			index === -1 ? undefined : autoResumeDetails(messages[index]);
		// A resume of a cut turn continues a turn that was cut off: it is
		// unfinished by definition and the guard does not apply. A resume
		// whose scope cannot be read is not known to be a resume of the
		// request, and the guard does not apply either.
		if (index === -1 || details?.scope !== "request") {
			return { messages };
		}
		/**
		 * Consume an obsolete continuation.
		 *
		 * The continuation is removed from the messages, so it never
		 * reaches the provider. When the run carried nothing else, the run
		 * is aborted before the provider is called: the completion of a
		 * request costs no turn, and the agent is not asked to
		 * acknowledge a control message.
		 *
		 * A request of the human after the continuation keeps the run
		 * alive: the cleanup of an old request never cancels a new one.
		 */
		const consume = (report: string): { messages: typeof messages } => {
			const consumption = consumeObsoleteContinuation({
				messages,
				index,
				isHarnessText: (text) =>
					messageProvenance.isHarnessText(text) ||
					text.startsWith(NEUTRALIZED_RESUME_TEXT) ||
					text.startsWith(NEUTRALIZED_STALE_RESUME_TEXT) ||
					text.startsWith(NEUTRALIZED_UNKNOWN_WORK_TEXT),
			});
			logToFile(
				"[resume-scope]",
				`Resume consumed: ${report} (${details?.nonce || "no nonce"})`,
			);
			reportSuppressedResume(report);
			if (consumption.abort) {
				try {
					// The stop is the one of the harness: the boundary of
					// the run reads it apart from the stop of the human.
					// The fact is set before the abort, because a host
					// that ends the run while the abort is still on the
					// stack would let the boundary read an empty fact
					// and would classify the stop as the stop of the
					// human.
					markInternalControlTurnStop();
					// The run carried the obsolete continuation only. The
					// abort stops it before the provider is called.
					ctx.abort();
				} catch {
					// A host that does not support the abort still keeps the
					// continuation out of the context.
				}
			}
			return { messages: consumption.messages as typeof messages };
		};
		// The resume belongs to a request. When the human replaced that
		// request, the resume is stale: it must not continue the old work
		// inside the new request.
		const generation = requestScopeTracker.generation;
		if (
			details?.requestGeneration !== undefined &&
			details.requestGeneration !== generation
		) {
			const report = `The automatic resume of the request ${details.requestGeneration} was replaced by a newer request.`;
			logToFile("[resume-scope]", report);
			return consume(report);
		}
		const workState = requestLifecycle
			? // The work of the request is read from the todos of the
				// request: a todo of an earlier request does not keep the
				// request of the human awake.
				(await requestLifecycle.readView()).work
			: await currentRequestWorkState();
		const decision = decideResumeScope({
			work: workState,
			reason: details?.reason ?? "auto-resume",
		});
		if (decision.action !== "suppress") {
			// The closure of the work is read before the resume runs: a
			// handoff whose issue was closed elsewhere is finished, and a
			// work whose issue cannot be read is unresolved. Both stop the
			// resume, and both wait for a read that works.
			const closure = await currentHandoffClosure();
			if (closure.action === "suppress") {
				return consume(
					`The work of the request is finished elsewhere; the automatic resume (${details?.reason ?? "auto-resume"}) is not sent.`,
				);
			}
			if (closure.action === "unknown") {
				// The state of the issue is unknown: the work is neither
				// finished nor unfinished. The resume waits for a read that
				// works instead of starting the work twice.
				return consume(
					`The state of the issue of the work is unknown, so the automatic resume (${details?.reason ?? "auto-resume"}) is not sent; the work waits for a read that works.`,
				);
			}
			return { messages };
		}
		// A complete request is over: the transition is the single end of
		// it, and the continuations it owns are given back. A request that
		// waits for the review phase of its workflow is not over: it keeps
		// its generation, its lifecycle and the workflow actions that own
		// the review, and the workflow advances it.
		if (decision.terminal) {
			requestLifecycle?.markTerminal(decision.reason);
		}
		return consume(
			decision.report ??
				`The work of the request is complete; the automatic resume (${details?.reason ?? "auto-resume"}) is not sent.`,
		);
	});

	// The reason the last assistant message of the run stopped with.
	//
	// The tracker is the memory of the run: it is written when an assistant
	// message ends and it is cleared at the boundaries of a run, so the
	// reason it holds always belongs to the run that is going.
	const stopReasonTracker = createStopReasonTracker();

	pi.on("message_end", async (event, ctx) => {
		// The context of the running extension: the resume checks it before
		// it dispatches, so it does not compete with the user.
		activeExtensionContext = ctx;
		// The signal of the run that is going: the user aborts a run with
		// Escape, and the signal is the way the harness learns about it.
		activeRunAbortSignal = ctx.signal ?? activeRunAbortSignal;

		// The MiniMax Token Plan answers an exhausted plan with a payload
		// that Pi reads as a rate limit, so Pi retries the failed turn and
		// waits between the attempts. The plan is not a rate limit: it stays
		// exhausted until the window resets, and every attempt spends a
		// request of a plan that has nothing left to give.
		//
		// The finalized message of the turn is therefore replaced with a
		// compact one that names the code of the failure: Pi skips its
		// immediate retries, and the harness still sees the same failure.
		const quotaExhaustion = buildQuotaExhaustionMessage(event.message);
		// The message that is really there from now on: the replacement
		// where there is one, the original everywhere else.
		const effectiveMessage = quotaExhaustion ?? event.message;
		// The reason the assistant stopped. A compaction between two tool
		// calls does not end the run: Pi goes on by itself after the
		// summary, so a resume that is queued for that compaction would be
		// a duplicate of the work Pi does anyway. The reason of the stop
		// tells the two apart, and it is written before every way out of
		// the handler, so a turn that ends early still tells the truth.
		if (effectiveMessage.role === "assistant") {
			const stopReason = (effectiveMessage as { stopReason?: unknown })
				.stopReason;
			stopReasonTracker.noteAssistantStop(
				typeof stopReason === "string" ? stopReason : undefined,
			);
		}
		// The replacement travels back to Pi on every way out of the
		// handler, so the message that Pi keeps, the message that Pi decides
		// the retry on and the history of the session are the compact one.
		const replacement = quotaExhaustion ? { message: quotaExhaustion } : undefined;
		// The error the provider wrote. It is the evidence of the failure:
		// it is classified and recorded as it is, so the window and the
		// delay that the provider named are kept.
		const providerErrorText =
			typeof (event.message as { role?: string; errorMessage?: unknown })
				.errorMessage === "string"
				? ((event.message as { role?: string; errorMessage: string })
						.errorMessage as string)
				: "";

		if (isOutputLimitResumePromptMessage(effectiveMessage)) {
			pendingOutputLimitResumeAfterSettled = false;
			return replacement;
		}
		if (effectiveMessage.role === "toolResult" && !effectiveMessage.isError) {
			malformedFramingGuard.noteSuccessfulToolResult();
		}
		if (effectiveMessage.role !== "assistant") return replacement;

		// The turn is over, so the layers of its answer are recorded when the
		// operator armed the capture. The recording happens before the
		// failure of the turn is classified, so a turn that fails is captured
		// like a turn that succeeds.
		recordProviderObservationOfTurn(event.message);

		// The size of the context as the provider counted it. The number is
		// the measurement of the room that is left: it contains the system
		// instructions, the tool definitions, the skills and the whole
		// history, so nothing is counted twice.
		if (effectiveMessage.role === "assistant") {
			const usage = (
				effectiveMessage as {
					usage?: {
						input?: number;
						cacheRead?: number;
						cacheWrite?: number;
					};
				}
			).usage;
			const inputTokens =
				(typeof usage?.input === "number" ? usage.input : 0) +
				(typeof usage?.cacheRead === "number" ? usage.cacheRead : 0) +
				(typeof usage?.cacheWrite === "number" ? usage.cacheWrite : 0);
			if (inputTokens > 0) {
				lastProviderInputTokens = inputTokens;
				// Every call measures the context again: the context grows
				// after a compaction, so its first call is soon outdated.
				postCompactionProviderInputTokens = inputTokens;
			}
		}

		// An answer that carries the frame of an invocation of the provider
		// is not an answer of the request: the provider delivered its tool
		// call as text. The turn ends without an error, so no failure path
		// can recover the run. The fact is marked here, and the continuation
		// is decided at the boundary of the run.
		noteMalformedFramingOfAnswer(event.message);

		// A turn ran: a continuation that was queued is no longer queued.
		// The row leaves with it, so it never stays behind as a promise.
		pendingActions.removeWhere(
			(action) => action.owner === "continuation" && action.state === "queued",
		);

		// DEBUG: Log model ID

		const m = effectiveMessage as {
			role?: string;
			stopReason?: unknown;
			errorMessage?: unknown;
			responseId?: string;
			provider?: string;
			content?: unknown;
			usage?: {
				input?: number;
				output?: number;
				cacheRead?: number;
				cacheWrite?: number;
				cost?: { total?: number };
			};
		};

		// The stop of the guard, the stop of the harness and the stop of the
		// human are three different things. The guard stops a run that
		// repeats itself, and that stop may be recovered; the harness stops
		// a turn that carried nothing but an obsolete control message, and
		// that stop belongs to no human; the human stops a run, and that
		// stop may not.
		const stop = classifyRunStop({
			// The facts are read, not taken: the end of the run reads them
			// too, because it has to tell a stop of the harness from the
			// Escape of the human. The start of the next run forgets them,
			// so the next run of the model does not inherit them.
			stoppedByGuard: stoppedByOutputGuard(),
			stoppedInternally: readInternalControlTurnStop(),
			stopReason: m.stopReason,
			signalAborted: ctx.signal?.aborted === true,
		});
		if (stop !== "none") {
			// The boundary of the run and the settlement of the run see the
			// same stop, so the record of the stop belongs to the run and is
			// written once. The boundary only names the cause here: the
			// settlement of the run writes the record, because the run is
			// over only there.
			attributeRunStop(stop);
		}
		if (stop === "guard") {
			// The guard stopped the run: the provider is not at fault, so
			// the recovery of the provider does not start. The recovery of
			// the output guards is decided at the boundary of the run.
			//
			// The human cancelled nothing, so a quota that is exhausted
			// keeps waiting for its reset: only the automatic resumes of
			// the provider die here.
			providerRecoveryRuntime?.cancelProviderResumes();
			providerFailureAttemptsInRun = 0;
			if (malformedFramingGuard.stoppedStream() && event.message.role === "assistant") {
				const message = event.message;
				return {
					message: {
						...message,
						content: message.content.map((part) => {
							if (part.type !== "text") return part;
							const text = withoutStreamedInvocation(part.text);
							return text === part.text ? part : { type: "text" as const, text };
						}),
						errorMessage: "MiniMax sent a tool invocation as text. The harness stopped the stream.",
					},
				};
			}
			logToFile(
				"[repetition-guard]",
				"the run was stopped by the guard of the repetition",
			);
			return replacement;
		}
		if (stop === "internal") {
			// The harness stopped the run itself: the turn carried the
			// obsolete continuation only. The provider is not at fault, and
			// the human cancelled nothing: the request keeps its state and
			// waits for the work that is still to come.
			//
			// A quota that is exhausted keeps waiting for its reset, so
			// the recovery of the quota stays owed: only the automatic
			// resumes of the provider die here.
			providerRecoveryRuntime?.cancelProviderResumes();
			providerFailureAttemptsInRun = 0;
			logToFile(
				"[resume-scope]",
				"the run was stopped by the harness: it carried the obsolete continuation only (this is not a cancellation of the human)",
			);
			return replacement;
		}
		if (stop === "human") {
			// An aborted turn is a decision of the user, not a failure of the
			// provider. The candidate of an earlier failure dies with it: an
			// automatic resume would fight the decision of the user.
			providerRecoveryRuntime?.cancel();
			providerFailureAttemptsInRun = 0;
			return replacement;
		}

		// A provider failure is classified before anything else happens. The
		// classification reads the error of the turn; the text of an answer
		// is only read when it names a known provider failure, so a sentence
		// about an error is not a failure.
		// The error text of the message that is really there: the compact
		// one where the message was replaced. The retry decision of Pi is
		// made from it, because Pi does not know the payload that was there
		// before.
		const providerFailure = providerErrorText
			? classifyProviderFailure(providerErrorText)
			: (() => {
					const fromText = classifyProviderFailure(readMessageText(event.message));
					return fromText && fromText.kind !== "unknown" ? fromText : null;
				})();

		// Every failed attempt of Pi is one attempt of the run. The count
		// is what tells a cancelled retry from a spent budget: Pi stops
		// early only when the user cancels the delay of the retry.
		const failedAttempt = m.stopReason === "error";
		if (failedAttempt) {
			providerFailureAttemptsInRun += 1;
			// The failure of the provider is captured at the seam where it
			// happens, and it is captured for every failed attempt: the
			// classification below knows some failures and knows nothing
			// of the others, and a failure that nobody classifies is
			// exactly the failure that nobody can explain.
			//
			// The core of Pi hands over the text of the error and never
			// its stack, so the record says `text` and never claims a
			// frame. The body of the message is never read: it would carry
			// the content of the user.
			recordProviderFailureDiagnostic({
				sessionId: activeSessionId || `pi-${process.pid}`,
				// The text the provider wrote is the evidence of the failure,
				// so the record keeps it as it is.
				text: providerErrorText || undefined,
			});
		} else {
			// A turn that did not fail ends the streak of the failures of
			// the run: the next failure is the first attempt of its own
			// retry.
			providerFailureAttemptsInRun = 0;
		}

		if (providerFailure) {
			// The failure is a candidate: the recovery starts when the run
			// settles, because Pi retries a failed turn internally first.
			// A recovery that starts at the message of the failed attempt is
			// a competing continuation.
			let failureKey =
				typeof m.responseId === "string" && m.responseId.length > 0
					? m.responseId
					: "";
			if (!failureKey) {
				providerFailureCounter += 1;
				failureKey = `${activeSessionId}:${providerFailureCounter}`;
			}
			if (providerFailure.retryable) {
				// The identity of the failure keeps a repeated copy of the
				// same error from starting a second cycle.
				const overloadEligible =
					providerFailure.kind === "overload" &&
					!isProviderRetryFailedReport(readMessageText(event.message)) &&
					shouldQueueProviderOverloadResume(
						m,
						providerRecoveryRuntime?.overloadAttemptCount ?? 0,
						ctx.hasPendingMessages(),
						{ detected: true },
					);
				providerRecoveryRuntime?.noteFailure(providerFailure, failureKey, {
					...(typeof m.provider === "string" ? { provider: m.provider } : {}),
					overloadEligible,
					// The classification owns the policy: a rate limit and an
					// exhausted plan join the cycle, an overload keeps its own
					// executor. One failure has one executor.
					boundedEligible: usesBoundedRecovery(providerFailure),
					// What the attempts of the run say about the retry of
					// Pi: a run with fewer attempts than the budget of Pi
					// ends in a cancelled delay, and the user decided that.
					//
					// The predicate of Pi decides whether a retry delay
					// exists at all, so the error text is the fact. The
					// category of the harness is a policy decision and can
					// disagree: a MiniMax 2067 carries the type
					// `rate_limit_error`, so Pi retries it.
					piRetryOutcome: piRetryOutcome(
						readPiRetrySettings({ cwd: ctx.cwd }),
						providerFailureAttemptsInRun,
						// The error text of the message that is really there:
						// the compact one where the message was replaced.
						typeof m.errorMessage === "string" ? m.errorMessage : undefined,
					),
				});
				// A quota failure needs a fresh capture before the recovery
				// picks a deadline. The capture runs while Pi retries the
				// failed turn internally.
				const quotaCandidate =
					providerRecoveryRuntime?.pendingQuotaFailure();
				if (quotaCandidate) {
					quotaCaptureController.begin(quotaCandidate.provider);
				}
			} else {
				// No automatic retry can fix this failure: the row says that
				// nothing is scheduled.
				//
				// A permanent failure also supersedes the retry of an
				// earlier failure of the same run: a rate limit that was
				// followed by a credential error must not schedule a resume
				// when the run settles.
				providerRecoveryRuntime?.cancelPending();
				providerFailureAttemptsInRun = 0;
				pendingActions.register({
					id: PROVIDER_BLOCKED_ACTION_ID,
					sessionId: activeSessionId,
					owner: "provider",
					kind: "retry",
					state: "blocked",
					...(providerFailure.provider ? { provider: providerFailure.provider } : {}),
					...(providerFailure.code ? { code: providerFailure.code } : {}),
					reason: providerFailure.reason,
				});
			}
		} else {
			// A turn that is not a provider failure has no candidate: the
			// streak of the failures of the run was already ended above.
		}

		if (
			shouldQueueOutputLimitResume(
				m,
				outputLimitResumeAttempts,
				ctx.hasPendingMessages(),
			)
		) {
			outputLimitResumeAttempts += 1;
			pendingOutputLimitResumeAfterCompact = true;
			pendingOutputLimitResumeAfterSettled = true;
			registerQueuedContinuation(
				OUTPUT_LIMIT_CONTINUATION_ID,
				"the output limit continues the turn",
			);
			// The follow-up is not enqueued here. Pi owns the retry of the
			// turn that the output limit cut off: an early follow-up is
			// delivered in the middle of that retry, the work continues
			// twice, and the recovery of the run is no longer the decision
			// of one owner. The debt stays owed until the run settles, and
			// the settled boundary decides whether the harness takes it
			// over and whether the context has room for it.
			logToFile(
				"[auto-continue]",
				`the output limit cut off the turn (attempt ${outputLimitResumeAttempts}); the recovery is owed and the decision comes when the run settles`,
			);
			// Emit OutputLimitContinued to Telegram
			await nc("OutputLimitContinued", {
				requirement: "Session output",
				error: `Attempt ${outputLimitResumeAttempts}`,
			});
		} else if (m.stopReason === "stop") {
			outputLimitResumeAttempts = 0;
			pendingOutputLimitResumeAfterSettled = false;
			// The turn completed: the provider works again. The recovery
			// cycle ends with it, so the next failure starts at the first
			// attempt, and a pending attempt of the cycle is cancelled. A
			// provider that was blocked is not blocked any more, and its row
			// leaves with it.
			providerRecoveryRuntime?.noteSuccess(
				typeof m.provider === "string" ? m.provider : undefined,
			);

			// --- Auto-Continue: the work of the request decides --------------------
			// The state of the work decides, never the wording of the answer:
			// the todo widget of the interface is not the text of the
			// assistant, and a regex over that text misses the work that is
			// really open - and starts work that is not open at all.
			//
			// The continuation is sent once for the work that is open. It is
			// a message of the harness: it carries the marker and names the
			// request it belongs to, so a request that ends meanwhile
			// consumes it instead of continuing it.
			await continueRequestWork();
		}

		if (!m.usage) return replacement;
		tracker.append({
			ts: Date.now(),
			model: ctx.model?.id ?? "unknown",
			input: m.usage.input ?? 0,
			output: m.usage.output ?? 0,
			cache_read: m.usage.cacheRead ?? 0,
			cache_write: m.usage.cacheWrite ?? 0,
			cost: m.usage.cost?.total ?? 0,
		});

		// Feed TUI quota-signal extractor with the assistant message text.
		// Best-effort — never throws. Coalesces provider quota notifications
		// (e.g. "OpenAI: context length exceeded, reset in 3 hr 27 min") into
		// the per-provider mirror via `tuiMonitor`.
		try {
			const text = readMessageText(event.message);
			if (text) {
				// 	"[DEBUG message_end] Processing TUI text (first 200 chars):",
				// 	text.substring(0, 200),
				// );
				tuiMonitor.processMessage(text);
			}
			// message_end: no-op on parse error (already logged upstream)
		} catch {
			// ignore — the message was already logged by the TUI layer
		}

		// The replacement travels back to Pi here as well: the turn is over,
		// and the message that Pi keeps is the compact one.
		return replacement;
	});

	// --- Smart quota fetch for MiniMax status ------------------------
	const MINIMAX_REFRESH_MIN_INTERVAL_MS = 15 * 60 * 1000;
	const MINIMAX_REFRESH_TOKEN_THRESHOLD = 200_000;
	const MINIMAX_REFRESH_REQUEST_THRESHOLD = 12;
	const quotaScraper = process.env.QUOTA_COOKIE_FILE
		? new MiniMaxQuotaScraper({
				cookieFile: process.env.QUOTA_COOKIE_FILE,
				...(process.env.MINIMAX_CONSOLE_API_BASE
					? { apiBaseUrl: process.env.MINIMAX_CONSOLE_API_BASE }
					: {}),
				quiet: true,
			})
		: new MiniMaxQuotaScraper({
				...(process.env.MINIMAX_CONSOLE_API_BASE
					? { apiBaseUrl: process.env.MINIMAX_CONSOLE_API_BASE }
					: {}),
				quiet: true,
			});

	// --- Smart quota fetch for OpenAI status -------------------------
	const OPENAI_REFRESH_MIN_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
	const _openaiQuotaScraper = new OpenAIQuotaScraper({ quiet: true });
	const _glmQuotaScraper = new GLMQuotaScraper({ quiet: true });
	let lastOpenAIQuotaFetchAt = 0;
	let lastGLMQuotaFetchAt = 0;

	// --- Cookie sanitizer integration ------------------------------------
	// The drop folder is the user-facing, forgiving input. The canonical
	// cache (`~/.config/minimax-cookies.txt`) is the runtime-owned,
	// normalized output that `MiniMaxQuotaScraper` reads. Either being
	// present enables scraping.
	const cookieDropDir = COOKIE_DROP_DIR;
	const cookieCachePath = join(homedir(), ".config", "minimax-cookies.txt");

	/**
	 * The shared quota refresh.
	 *
	 * One refresh at a time. A watcher event, a periodic tick and a command
	 * that arrive together share one fetch, so a burst never opens two
	 * browsers and never asks the provider twice.
	 */
	const quotaRefresh = new QuotaRefreshCoordinator({
		refresh: () => autoFetchQuota({ suppressErrors: true }),
		logger: (message) => logToFile("[pi-harness] quota refresh:", message),
	});

	/**
	 * The state of the credential source.
	 *
	 * Three facts are different and were conflated: a file was found
	 * (discovery), the file was imported into the canonical cache (import),
	 * and the provider accepted the credential (authentication). The first
	 * two are read from the disk; the third comes from the last fetch.
	 */
	const cookieSourceState = (): FooterQuotaSource => {
		let stage: FooterQuotaSource["stage"] = "none";
		try {
			stage = inspectCookieSource({
				dropDir: cookieDropDir,
				cachePath: cookieCachePath,
			}).stage;
		} catch {
			stage = "none";
		}
		const last = quotaRefresh.lastOutcome;
		return {
			stage,
			lastFetch: last
				? { ok: last.ok, source: last.source, reason: last.reason }
				: null,
		};
	};

	/** Whether any credential source exists, imported or not. */
	const hasCookieSource = (): boolean => cookieSourceState().stage !== "none";

	// --- TUI quota signal plumbing (OpenAI / GLM / Anthropic / OpenRouter) --
	// The TUIUsageMonitor parses provider quota-exhaustion messages from pi's
	// TUI / message stream and emits signals we write to per-provider mirror
	// entries. For providers that don't expose a continuous usage API this is
	// the only path to surface data in the footer.
	const quotaManager = new QuotaManager();
	const tuiMonitor = new TUIUsageMonitor({ quotaManager });

	tuiMonitor.on("signal", (signal: TUIUsageSignal) => {
		// 	"[DEBUG tuiMonitor signal] Received signal:",
		// 	JSON.stringify(signal),
		// );
		try {
			writeMirrorRecord(signal.provider as ProviderId, {
				synced_at: signal.timestamp,
				source: "tui-signal",
				exhausted: signal.exhausted,
				limitType: signal.limitType,
				remainingPct: signal.remainingPct,
				resets_at: signal.resetsAt,
			});
		} catch (e) {
			logToFile("[pi-harness] tui-signal write failed:",
				e instanceof Error ? e.message : String(e),
			);
		}
	});

	let lastQuotaAutoFetchAt = 0;

	// Live watcher — sanitises on every change in the drop folder.
	const cookieWatcher = new CookieWatcher({
		dropDir: cookieDropDir,
		syncOptions: { cachePath: cookieCachePath, providerHint: "minimax" },
		onEvent: (event) => {
			// A successful sync means the canonical cache is fresh. One
			// shared refresh, outside the model, picks the new credential
			// up. The rate limit is reset so the periodic tick does not
			// ask again before the shared refresh finished.
			if (event.kind === "sync-ok") {
				lastQuotaAutoFetchAt = 0;
			}
			handleCookieWatcherEvent(event, {
				requestRefresh: (trigger) => {
					void quotaRefresh.request(trigger);
				},
				log: (message) => logToFile("[pi-harness]", message),
			});
		},
	});

	// Store only the setStatus function, NOT the ctx itself.
	// Storing ctx causes stale-context errors after pi reload/restart.
	let footerSetStatus: ((key: string, value: string) => void) | null = null;
	// The custom footer needs live session data (cwd, model, usage, context).
	// The ctx is stored here as well, but the footer guards every access and
	// keeps the last known values when the ctx has gone stale, so a replaced
	// session can never break the rendering.
	let latestFooterCtx: ExtensionContext | null = null;
	let harnessFooterEnabled = true;

	/**
	 * Install the harness footer.
	 *
	 * Pi's built-in footer renders ALL `setStatus()` values on ONE shared line,
	 * so the quota and the workspace environment summary used to be appended to
	 * each other (and the workspace summary was truncated away on narrow
	 * terminals). The harness footer gives the workspace summary its own row
	 * while keeping Pi's footer information (cwd/branch, token stats, cost,
	 * context usage, model/thinking state, other extensions' statuses).
	 *
	 * This function never rejects: every access to the (possibly stale) ctx is
	 * guarded and failures are logged.
	 */
	async function installHarnessFooter(ctx: ExtensionContext): Promise<void> {
		try {
			if (!harnessFooterEnabled) return;
			// A stale ctx throws on property access - read it defensively.
			let mode: string | undefined;
			try {
				mode = ctx.mode;
			} catch {
				mode = undefined;
			}
			if (mode !== "tui") return;
			const { createHarnessFooter } = await import(
				"./packages/tui/dist/harness-footer.js"
			);
			ctx.ui.setFooter((tui, theme, footerData) =>
				createHarnessFooter(tui, theme, footerData, {
					getContext: () => latestFooterCtx,
				}),
			);
		} catch (e) {
			logToFile("[pi-harness] harness footer install failed:", String(e));
		}
	}
	let quotaAutoFetchInFlight = false;
	let proactiveCompactInFlight = false;
	let lastProactiveCompactAt = 0;
	let consecutiveCompactFailures = 0;
	let proactiveCompactCircuitReported = false;
	let outputLimitResumeAttempts = 0;
	let pendingOutputLimitResumeAfterCompact = false;
	let pendingOutputLimitResumeAfterSettled = false;
	// The input usage that the provider measured for the last turn of the
	// run: the size of the context as the provider counted it.
	let lastProviderInputTokens: number | undefined;
	// The input usage that the provider measured for the latest call since
	// the last compaction. A compaction clears it, so it never describes a
	// context that is gone.
	let postCompactionProviderInputTokens: number | undefined;
	// Pi reported the terminal truncation failure: its own retry of the
	// truncated turn is over.
	let piRetryExhausted = false;

	/**
	 * The room that is left for another attempt, measured at the boundary of
	 * a settled run.
	 *
	 * The window and the estimate of the context come from pi, the reserve is
	 * the one that pi uses for its own compaction, and the size of the
	 * context is the input usage that the provider measured after the
	 * compaction.
	 */
	function measureSettledHeadroom(
		ctx: ExtensionContext,
	): RecoveryHeadroomMeasurement {
		let contextWindow: number | undefined;
		let estimatedContextTokens: number | undefined;
		try {
			const usage = ctx.getContextUsage?.();
			contextWindow =
				typeof usage?.contextWindow === "number" &&
				Number.isFinite(usage.contextWindow)
					? usage.contextWindow
					: undefined;
			estimatedContextTokens =
				typeof usage?.tokens === "number" && Number.isFinite(usage.tokens)
					? usage.tokens
					: undefined;
		} catch {
			// A context that cannot be read stays unknown: the harness
			// measures the room with the numbers it has.
		}
		return measureRecoveryHeadroom({
			contextWindow,
			postCompactionInputTokens: postCompactionProviderInputTokens,
			estimatedContextTokens,
			lastInputTokens: lastProviderInputTokens,
			reserveTokens: readCompactionReserveTokens(ctx),
		});
	}

	/**
	 * The reserve that the output of the next turn needs.
	 *
	 * It is the reserve that pi uses for its own compaction, so the harness
	 * measures the room against the same number and both decisions agree on
	 * the size of the room. Pi publishes only what the user wrote, so a
	 * reserve that is not named is the default of pi.
	 */
	function readCompactionReserveTokens(ctx: ExtensionContext): number {
		// The api of Pi publishes no settings, so the harness reads the two
		// files that Pi reads: the settings of the agent and the settings of
		// the project, the project overriding the agent. A reserve that the
		// api publishes wins over the files: the api of a later Pi may
		// publish it.
		let published: CompactionReserveSettings | undefined;
		try {
			published = (
				pi as unknown as {
					getSettings?: () => { compaction?: CompactionReserveSettings };
				}
			).getSettings?.()?.compaction;
		} catch {
			// Settings that cannot be read leave the files to answer.
		}
		return resolveCompactionReserveTokens({
			published,
			cwd: ctx.cwd,
			modelKey: ctx.model
				? `${ctx.model.provider}/${ctx.model.id}`
				: undefined,
			defaultReserve: DEFAULT_COMPACTION_SETTINGS.reserveTokens,
		});
	}

	/**
	 * The row of the footer that names a recovery that waits for room.
	 *
	 * The row is published when the harness stops a recovery because the
	 * context has no room, and it is cleared when the work continues. The
	 * work of the request stays open while it waits: the checkpoint and the
	 * open todos stay available.
	 */
	function publishContextWait(
		measurement: RecoveryHeadroomMeasurement,
		options?: { retryExhausted?: boolean },
	): void {
		const notice = contextWaitNotice(measurement, {
			...(options?.retryExhausted === true ? { retryExhausted: true } : {}),
		});
		logToFile("[auto-continue]", notice);
		setContextWaitStatus?.(notice);
	}

	/**
	 * The wait of a recovery is over: the row of the footer leaves.
	 */
	function clearContextWait(): void {
		setContextWaitStatus?.("");
	}
	// A prompt of the human is on its way. Pi compacts before it sends that
	// prompt, so the harness knows that a compaction which arrives now belongs
	// to the prompt of the human and not to a run that has to be continued.
	let humanPromptPending = false;
	// The run of the human was aborted: the decision of the human is never
	// overridden by a recovery of the harness.
	let lastRunAborted = false;

	// --- Context-usage escalating warning tiers -----------------------------
	// Amber at 75%, red at 85%. No notify above 90% (proactive compact handles it).
	// The usage of the pi reports a percentage and not a fraction, so the
	// thresholds are percentage points, and they come from the module that
	// owns the fill: the tier of a fill and the notice of that tier can never
	// drift apart. The number of the notice is the number of the percentage:
	// a fill of 75.03% reads as 75%, and a notice that multiplied it again
	// would read as 7503%.
	let lastNotifiedTier: "none" | "warning" | "error" = "none";

	function maybeNotifyContextUsage(ctx: ExtensionContext): void {
		const usage = ctx.getContextUsage();
		const pct = contextFillPercent(usage);
		if (pct === undefined) return;
		// The proactive compaction takes over at 90% and above.
		if (pct >= CONTEXT_TIER_COMPACT) return;

		const tier = contextTierOf(pct);

		// Only notify when crossing into a strictly higher tier
		if (tier === "none") {
			lastNotifiedTier = "none";
			return;
		}
		if (
			tier === "warning" &&
			lastNotifiedTier !== "warning" &&
			lastNotifiedTier !== "error"
		) {
			lastNotifiedTier = "warning";
			ctx.ui.notify(contextFillNotice(pct, "warning"), "info");
			return;
		}
		if (tier === "error" && lastNotifiedTier !== "error") {
			lastNotifiedTier = "error";
			ctx.ui.notify(contextFillNotice(pct, "error"), "warning");
			return;
		}
	}

	function writeMirrorRecord(
		provider: ProviderId,
		record: Omit<import("./mirror.js").ProviderMirrorRecord, "provider">,
	): void {
		// 	"[DEBUG writeMirrorRecord] Writing record for provider:",
		// 	provider,
		// 	"record:",
		// 	JSON.stringify(record),
		// );
		// A write that knows no quota window must not throw the evidence of
		// the windows away: the signal of the TUI arrives with the failure
		// of the provider, and that is the moment the recovery needs the
		// evidence of the week.
		const merged = mergeMirrorRecord(mirrorStore.readProvider(provider), {
			...record,
			provider,
		});
		mirrorStore.writeProvider(provider, merged);
		notifyQuotaLowRemaining(provider, merged);
		reconcileQuotaResetFromCapture(provider, record);
		if (footerSetStatus) {
			refreshFooterStatus(
				footerSetStatus,
				tracker,
				mirrorStore,
				cookieSourceState,
				() => lastActiveProvider,
			);
		}
	}

	/**
	 * Arm the countdown of a reset that a capture observed.
	 *
	 * A capture that shows an empty allowance is the same fact as a
	 * rejected request, and the harness knows it before the next request
	 * fails. The countdown is the countdown of the recovery: the runtime
	 * owns the timer, the row of the pending actions and the dispatch, so
	 * the work waits for the reset instead of spending the budget of the
	 * short retries on a provider whose account is blocked.
	 *
	 * A signal of the TUI is not a capture: it names no window and it
	 * proves no quota. A manual row is what a human wrote down.
	 */
	function reconcileQuotaResetFromCapture(
		provider: ProviderId,
		record: Omit<import("./mirror.js").ProviderMirrorRecord, "provider">,
	): void {
		if (!isCaptureSource(record.source)) return;
		// The capture worked: its row is the newest observation of the
		// provider, so an older failed refresh does not refuse it.
		quotaCaptureController.noteSuccess(provider);
		const armed = providerRecoveryRuntime?.scheduleQuotaResetFromCapture(provider) ?? false;
		if (!armed) return;
		logToFile(
			"[pi-harness]",
			`The quota capture shows an empty allowance: the reset countdown of ${provider} is armed`,
		);
	}

	/**
	 * The alert of a low allowance.
	 *
	 * The alert is sent once per crossing: a capture of the same state
	 * again does not send it again, and an allowance that recovers arms it
	 * again. It needs no approval and it costs no attempt of the recovery.
	 */
	const quotaLowRemainingTracker = new QuotaLowRemainingTracker();

	function notifyQuotaLowRemaining(
		provider: ProviderId,
		record: Omit<import("./mirror.js").ProviderMirrorRecord, "provider">,
	): void {
		// No channel, no message: an alert that cannot be sent is not an
		// alert that was sent.
		if (!_nc) return;
		const decision = quotaLowRemainingTracker.observe(
			provider,
			record.h5_used_pct,
		);
		if (decision !== "notify") return;
		const remainingPct = remainingPctFromUsedPct(record.h5_used_pct as number);
		const label = getProviderLabel(provider);
		const resetAt = record.h5_resets_at_epoch
			? new Date(record.h5_resets_at_epoch).toISOString()
			: record.h5_resets_at;
		void nc("QuotaLowRemaining", {
			jobId: `quota-low-${provider}`,
			requirement: `The 5h quota of ${label} is low`,
			provider: label,
			quotaWindow: "5h",
			remainingPct: Math.round(remainingPct * 10) / 10,
			...(resetAt ? { resetAt } : {}),
			reason: `The 5h window has ${Math.round(remainingPct * 10) / 10}% left`,
		});
	}

	async function hasBrowserProfileAutoFetchSource(): Promise<boolean> {
		try {
			const { getLiveSessionPath, getStatusPath } = await import(
				"./packages/auth/src/minimax-browser-auth.ts"
			);
			return existsSync(getLiveSessionPath()) || existsSync(getStatusPath());
		} catch {
			return false;
		}
	}

	function isMiniMaxModel(modelId: string | null | undefined): boolean {
		return providerFromModelId(modelId) === "minimax";
	}

	/** Active provider for the current/last-seen model. Updated by event handlers. */
	let lastActiveProvider: ProviderId | null = null;

	/**
	 * The family of the session, remembered for the task of the session.
	 *
	 * The recorder asks for the registry of the authorship every time:
	 * the registry is assigned when the consultation is registered, and
	 * that may happen after the first turn of the session.
	 */
	const sessionFamilies = new SessionFamilyRecorder(
		() => agentCommunication?.authors,
	);

	/** Set the active provider; triggers a footer refresh. */
	function noteActiveProvider(modelId: string | null | undefined): void {
		const p = providerFromModelId(modelId);
		// 	"[DEBUG noteActiveProvider] modelId =",
		// 	modelId,
		// 	"-> provider =",
		// 	p,
		// );
		// The family of the session is an author of the task of the
		// session: it is written to the registry as soon as the family
		// and the task are known, and not only when the model changes.
		// A session that writes a patch and ends before a review is
		// asked for still leaves the record of the family that wrote it,
		// and a session that comes back under another model still knows
		// which family wrote the change.
		//
		// The task is the workflow of the session and not the session
		// itself: the second task of a session does not inherit the
		// authors of the first one.
		sessionFamilies.note(p, currentWorkflowId());
		refreshProviderFooter(p);
	}

	/**
	 * Show the provider of the session without naming it an author.
	 *
	 * A session that never ran a turn wrote nothing: the family of its
	 * provider is not an author of the change, and a review of that
	 * change may go to a reviewer of that family.
	 */
	function observeActiveProvider(modelId: string | null | undefined): void {
		refreshProviderFooter(providerFromModelId(modelId));
	}

	/** Show the provider of the session in the footer. */
	function refreshProviderFooter(provider: string | null): void {
		if (provider === lastActiveProvider) return;
		lastActiveProvider = provider;
		if (footerSetStatus) {
			refreshFooterStatus(
				footerSetStatus,
				tracker,
				mirrorStore,
				cookieSourceState,
				() => lastActiveProvider,
			);
		}
	}

	/**
	 * The workflow of the session, when the session has one.
	 *
	 * The authorship of a task belongs to the workflow of the task and
	 * not to the session: a session that runs a second task does not
	 * inherit the authors of the first one, so a review of the second
	 * task may go to a reviewer of the family that wrote the first.
	 *
	 * A state that names no workflow falls back to the task of the
	 * session, so the authorship is still recorded.
	 */
	function currentWorkflowId(): string | undefined {
		const state = (
			sharedState.twoPhaseRuntime as
				| { getState?: () => { taskId?: string; workflowId?: string } }
				| null
				| undefined
		)?.getState?.();
		return state?.workflowId ?? state?.taskId;
	}

	function getMiniMaxUsageSince(sinceMs: number): {
		tokens: number;
		requests: number;
	} {
		const records = tracker
			.since(sinceMs)
			.filter((record) => isMiniMaxModel(record.model));
		return {
			tokens: records.reduce(
				(sum, record) => sum + record.input + record.output,
				0,
			),
			requests: records.length,
		};
	}

	async function autoFetchQuotaFromBrowserProfile(
		suppressErrors = false,
	): Promise<{ record: MirrorRecord | null; reason?: string }> {
		if (!(await hasBrowserProfileAutoFetchSource())) {
			return { record: null };
		}

		try {
			const { scrapeWithExistingProfile } = await import(
				"./packages/auth/src/minimax-browser-auth.ts"
			);
			const status = await scrapeWithExistingProfile({ quiet: true });
			if (
				status.page_url.includes("unified-login") ||
				status.page_url.includes("login")
			) {
				return {
					record: null,
					reason: "the browser profile is not signed in",
				};
			}
			const rawText =
				status.usage_lines?.join("\n")?.trim() ||
				status.detected_text_sample?.trim() ||
				"";
			if (!rawText) {
				return {
					record: null,
					reason: "the browser profile holds no quota reading",
				};
			}

			const parsed = parseMiniMaxQuotaText(rawText);
			if (parsed.h5UsedPct === undefined && parsed.weeklyUsedPct === undefined) {
				return {
					record: null,
					reason: "the browser profile reading holds no quota window",
				};
			}

			// The console writes the remaining time of a window as text. The
			// mirror needs an absolute moment, and the capture is the anchor
			// of the text.
			const observedAt = Date.parse(status.checked_at);

			return {
				record: {
					synced_at: status.checked_at,
					provider: "minimax",
					h5_used_pct: parsed.h5UsedPct,
					h5_resets_at: parsed.h5ResetsAt,
					h5_resets_at_epoch: resetEpochFromDuration(
						parsed.h5ResetsAt,
						observedAt,
					),
					weekly_used_pct: parsed.weeklyUsedPct,
					weekly_resets_at: parsed.weeklyResetsAt,
					weekly_resets_at_epoch: resetEpochFromDuration(
						parsed.weeklyResetsAt,
						observedAt,
					),
				},
			};
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			if (!suppressErrors) {
				logToFile(
					"[pi-harness]",
					"Browser-profile quota fetch skipped:",
					reason,
				);
			}
			return { record: null, reason };
		}
	}

	async function autoFetchQuota(options?: {
		suppressErrors?: boolean;
	}): Promise<QuotaRefreshOutcome> {
		const suppressErrors = options?.suppressErrors === true;
		const profile = await autoFetchQuotaFromBrowserProfile(suppressErrors);
		if (profile.record) {
			const profileRecord = profile.record;
			writeMirrorRecord("minimax", {
				synced_at: profileRecord.synced_at,
				source: "scrape",
				model: profileRecord.model,
				h5_used_pct: profileRecord.h5_used_pct,
				h5_resets_at: profileRecord.h5_resets_at,
				h5_resets_at_epoch: profileRecord.h5_resets_at_epoch,
				weekly_used_pct: profileRecord.weekly_used_pct,
				weekly_resets_at: profileRecord.weekly_resets_at,
				weekly_resets_at_epoch: profileRecord.weekly_resets_at_epoch,
			});
			return { ok: true, source: "browser-profile" };
		}

		// The browser profile already ran and did not answer. The cookie
		// cache is the second credential, and it only exists when an import
		// published it: a file that was found but not imported gives a
		// scraper nothing to read.
		const choice = chooseQuotaCredential({
			browserProfile: { ok: false, reason: profile.reason },
			cookieStage: cookieSourceState().stage,
		});
		if (choice.choice !== "cookie-cache") {
			return { ok: false, source: "none", reason: choice.reason };
		}

		try {
			const data = await quotaScraper.scrape();
			writeMirrorRecord("minimax", {
				synced_at: data.scrapedAt,
				source: "scrape",
				h5_used_pct: data.h5UsedPct,
				h5_resets_at: data.h5ResetsAt,
				h5_resets_at_epoch: data.h5ResetsAtEpoch,
				weekly_used_pct: data.weeklyUsedPct,
				weekly_resets_at: data.weeklyResetsAt,
				weekly_resets_at_epoch: data.weeklyResetsAtEpoch,
			});
			return { ok: true, source: "cookie-cache" };
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			if (!suppressErrors) {
				logToFile(
					"[pi-harness]",
					"Quota auto-fetch skipped:",
					reason,
				);
			}
			return { ok: false, source: "cookie-cache", reason };
		}
	}

	// The watcher starts here, not at the top of the initialization: a sync
	// that runs during the initialization would ask for a refresh that reads
	// capture state that does not exist yet.
	try {
		cookieWatcher.start();
		// Sync existing drop-folder cookies now (ignoreInitial: true means
		// the watcher won't do this automatically on startup).
		cookieWatcher.triggerNow();
	} catch (e) {
		const msg = e instanceof Error ? e.message : String(e);
		if (msg.includes("ENOSPC")) {
			logToFile(
				"[pi-harness] cookie-sanitizer watcher: ENOSPC — " +
					"inotify watcher limit reached.\n" +
					"Fix (once, as root):\n" +
					"  echo fs.inotify.max_user_watches=524288 | sudo tee /etc/sysctl.d/99-watch.conf\n" +
					"  sudo sysctl --system\n" +
					"Drop folder sync still works — polling will resume automatically.",
			);
		} else {
			logToFile("[pi-harness] cookie-sanitizer watcher failed to start:", msg);
		}
	}

	/**
	 * Auto-fetch OpenAI quota via ChatGPT Codex analytics.
	 * GPT has WEEKLY-ONLY limits (no 5h window).
	 */
	async function autoFetchOpenAIQuota(options?: {
		suppressErrors?: boolean;
	}): Promise<boolean> {
		const suppressErrors = options?.suppressErrors === true;

		try {
			// Try direct API first (faster)
			const directResult = await _openaiQuotaScraper.scrapeDirect();
			if (directResult) {
				writeMirrorRecord("openai", {
					synced_at: directResult.scrapedAt,
					source: "scrape",
					weekly_used_pct: directResult.weeklyUsedPct,
					weekly_resets_at: directResult.weeklyResetsAt,
					weekly_resets_at_epoch: directResult.weeklyResetsAtEpoch,
					// No 5h window for GPT - set to undefined
					h5_used_pct: undefined,
				});
				return true;
			}

			// Fall back to browser scrape
			const data = await _openaiQuotaScraper.scrape();
			writeMirrorRecord("openai", {
				synced_at: data.scrapedAt,
				source: "scrape",
				weekly_used_pct: data.weeklyUsedPct,
				weekly_resets_at: data.weeklyResetsAt,
				weekly_resets_at_epoch: data.weeklyResetsAtEpoch,
				// No 5h window for GPT - set to undefined
				h5_used_pct: undefined,
			});
			return true;
		} catch (error) {
			if (!suppressErrors) {
				logToFile(
					"[pi-harness]",
					"OpenAI quota auto-fetch skipped:",
					error instanceof Error ? error.message : String(error),
				);
			}
			return false;
		}
	}

		/**
	 * Auto-fetch GLM quota via z.ai API.
	 * GLM has both 5h and weekly windows.
	 */
	async function autoFetchGLMQuota(options?: {
		suppressErrors?: boolean;
	}): Promise<boolean> {
		const suppressErrors = options?.suppressErrors === true;

		try {
			const data = await _glmQuotaScraper.fetchUsage();
			if (!data) {
				if (!suppressErrors) {
					logToFile("[pi-harness]", "GLM quota auto-fetch: no data returned");
				}
				return false;
			}

			// Check if 5h quota is exhausted (100% or more used)
			const exhausted = data.h5UsedPct >= 100;

				writeMirrorRecord("glm", {
						synced_at: data.scrapedAt,
						source: "scrape",
						h5_used_pct: data.h5UsedPct,
						h5_resets_at: data.h5ResetsAt,
						h5_resets_at_epoch: data.h5ResetsAtEpoch,
						weekly_used_pct: data.weeklyUsedPct,
						weekly_resets_at: data.weeklyResetsAt,
						weekly_resets_at_epoch: data.weeklyResetsAtEpoch,
						model: data.modelName,
						exhausted,
					});
			return true;
		} catch (error) {
			// Check if this is a 429 quota error
			const errorMsg = error instanceof Error ? error.message : String(error);
			const is429 = errorMsg.includes("1308") || errorMsg.includes("Usage limit reached");

			if (is429) {
				// Extract reset time from error
				const { parseGLMErrorResetTime } = await import("./harness/e2e/glm-quota-scraper.js");
				const resetAt = parseGLMErrorResetTime(errorMsg);
				const resetEpoch = resetAt ? new Date(resetAt).getTime() : undefined;

				writeMirrorRecord("glm", {
						synced_at: new Date().toISOString(),
						source: "scrape",
						exhausted: true,
						limitType: "rate_limit",
						h5_used_pct: 100,
						h5_resets_at_epoch: resetEpoch,
					});

				// Start countdown timer for auto-resume
				if (resetAt && currentSession) {
					const countdown = getGLMQuotaCountdown();
					await countdown.startCountdown(
						currentSession.jobId,
						resetAt,
						mirrorStore,
						currentSession.machine,
					);
					logToFile("[GLM countdown]", `Started - will auto-resume at ${resetAt}`);
				}

				if (!suppressErrors) {
					const resetTime = resetAt
						? `resets at ${new Date(resetAt).toLocaleString()}`
						: "resets soon";
					logToFile("[pi-harness]", `GLM 5h quota exhausted! ${resetTime}`);
				}
				return true;
			}

			if (!suppressErrors) {
				logToFile("[pi-harness]", "GLM quota auto-fetch skipped:", errorMsg);
			}
			return false;
		}
	}

	/**
	 * The quota capture of a provider failure.
	 *
	 * The recovery decides when to continue from a capture of the quota,
	 * and the row of the mirror can be hours old. The capture is the one of
	 * the harness: it refreshes the mirror and nothing else, it never
	 * charges an attempt of the recovery and it never schedules anything.
	 */
	const quotaCaptureController = new QuotaCaptureController({
		capture: (provider) => captureQuotaOf(provider),
		log: (message) => logToFile("[pi-harness]", message),
	});

	/**
	 * Capture the quota of a provider.
	 */
	async function captureQuotaOf(provider: string): Promise<boolean> {
		if (provider === "minimax") {
			const outcome = await autoFetchQuota({ suppressErrors: true });
			return outcome.ok;
		}
		if (provider === "openai" || provider === "openai-codex") {
			return autoFetchOpenAIQuota({ suppressErrors: true });
		}
		if (provider === "glm") {
			return autoFetchGLMQuota({ suppressErrors: true });
		}
		return false;
	}

	async function maybeAutoFetchQuota(
		modelId: string | null | undefined,
	): Promise<void> {
		const provider = providerFromModelId(modelId);

		// MiniMax path
		if (provider === "minimax") {
			if (quotaAutoFetchInFlight) return;

			const nowMs = Date.now();
			if (nowMs - lastQuotaAutoFetchAt < MINIMAX_REFRESH_MIN_INTERVAL_MS) {
				return;
			}

			const mirror = mirrorStore.readProvider("minimax");
			const freshness = mirrorStore.freshness(mirror, nowMs);
			const shouldFetchBaseline = !mirror || freshness === "expired";
			const usageSinceSync = getMiniMaxUsageSince(
				mirror?.synced_at ? Date.parse(mirror.synced_at) : 0,
			);
			const shouldFetchFromUsage =
				usageSinceSync.tokens >= MINIMAX_REFRESH_TOKEN_THRESHOLD ||
				usageSinceSync.requests >= MINIMAX_REFRESH_REQUEST_THRESHOLD ||
				(freshness === "stale" && usageSinceSync.requests > 0);

			if (!shouldFetchBaseline && !shouldFetchFromUsage) {
				return;
			}

			quotaAutoFetchInFlight = true;
			lastQuotaAutoFetchAt = nowMs;
			try {
				await autoFetchQuota({ suppressErrors: true });
			} finally {
				quotaAutoFetchInFlight = false;
			}
			return;
		}

		// OpenAI path (GPT has weekly-only limits, no 5h window)
		if (provider === "openai") {
			if (quotaAutoFetchInFlight) return;

			const nowMs = Date.now();
			if (nowMs - lastOpenAIQuotaFetchAt < OPENAI_REFRESH_MIN_INTERVAL_MS) {
				return;
			}

			// Check if OpenAI cookie file exists
			const openaiCookieFile = join(homedir(), ".config", "openai-cookies.txt");
			if (!existsSync(openaiCookieFile)) {
				return;
			}

			quotaAutoFetchInFlight = true;
			lastOpenAIQuotaFetchAt = nowMs;
			try {
				await autoFetchOpenAIQuota({ suppressErrors: true });
			} finally {
				quotaAutoFetchInFlight = false;
			}
			return;
		}

		// OpenAI Codex path (uses OAuth tokens from ~/.codex/auth.json)
		if (provider === "openai-codex") {
			if (quotaAutoFetchInFlight) return;


			const nowMs = Date.now();
			if (nowMs - lastOpenAIQuotaFetchAt < OPENAI_REFRESH_MIN_INTERVAL_MS) {
				return;
			}

			// Check if Codex auth file exists
			const codexAuthFile = join(homedir(), ".codex", "auth.json");
			if (!existsSync(codexAuthFile)) {
				return;
			}

			quotaAutoFetchInFlight = true;
			lastOpenAIQuotaFetchAt = nowMs;
			try {
				await autoFetchOpenAIQuota({ suppressErrors: true });
			} finally {
				quotaAutoFetchInFlight = false;
			}
			return;
		}

		// GLM path (z.ai has both 5h and weekly windows)
		if (provider === "glm") {
			if (quotaAutoFetchInFlight) return;

			const nowMs = Date.now();
			if (nowMs - lastGLMQuotaFetchAt < OPENAI_REFRESH_MIN_INTERVAL_MS) {
				return;
			}

			quotaAutoFetchInFlight = true;
			lastGLMQuotaFetchAt = nowMs;
			try {
				await autoFetchGLMQuota({ suppressErrors: true });
			} finally {
				quotaAutoFetchInFlight = false;
			}
			return;
		}

		// Other providers (Anthropic, OpenRouter) - TUI signal path only for now
		return;
	}

	// --- /usage — show full status ---------------------------------------
	pi.registerCommand("usage", {
		description: "Show Codex-style usage status (local + provider mirror)",
		handler: async (_args: string, ctx: ExtensionCommandContext) => {
			const local = aggregateWindows(tracker.all());
			const provider = providerFromModelId(ctx.model?.id ?? null);
			const mirror = provider
				? mirrorStore.readProvider(provider)
				: mirrorStore.read();
			const output = renderStatus({
				model: ctx.model?.id ?? null,
				cwd: ctx.cwd ?? process.cwd(),
				local,
				mirror,
				mirrorStore,
				nowMs: Date.now(),
			});
			ctx.ui.notify(output, "info");
		},
	});

	// --- /usage refresh — force auto-fetch ----------------------------
	pi.registerCommand("usage-refresh", {
		description: "Force refresh quota from provider console",
		handler: async (_args: string, ctx: ExtensionCommandContext) => {
			const source = cookieSourceState();
			const browserProfile = await hasBrowserProfileAutoFetchSource();
			if (!hasCookieSource() && !browserProfile) {
				ctx.ui.notify(
					"MiniMax cookies not found. Drop any cookie file (Netscape, the space-separated Netscape export, or EditThisCookie JSON) into ~/.pi-harness-runtime/cookies/ — the runtime normalizes it for you. Or run `bun packages/auth/src/run-minimax-auth.ts auth`.",
					"warning",
				);
				return;
			}
			ctx.ui.notify("Fetching quota from MiniMax console...", "info");
			const outcome = await quotaRefresh.request("usage-refresh");
			if (outcome.ok) {
				const via =
					outcome.source === "browser-profile"
						? "the browser profile"
						: "the imported cookie cache";
				ctx.ui.notify(
					`Quota refreshed via ${via}. Run \`/usage\` to see updated status.`,
					"info",
				);
				return;
			}
			// The failure names what failed: the import, the authentication
			// or the provider. It never carries a credential.
			const reason =
				outcome.reason ??
				"the provider did not answer with a quota reading";
			const via =
				outcome.source === "cookie-cache"
					? "the imported cookie cache"
					: outcome.source === "browser-profile"
						? "the browser profile"
						: "no credential";
			ctx.ui.notify(`Quota refresh failed via ${via}: ${reason}`, "warning");
			if (source.stage === "discovered" && !browserProfile) {
				ctx.ui.notify(
					"The cookie file was found but not imported. Check the harness log for the reason, then run `/usage-refresh` again.",
					"warning",
				);
			}
		},
	});

	// --- /usage today — focused view -------------------------------------
	pi.registerCommand("usage-today", {
		description: "Show today's usage + 5h window",
		// The handler returns a Promise: the command API of Pi requires one.
		handler: async (_args: string, ctx: ExtensionCommandContext) => {
			const local = aggregateWindows(tracker.all());
			const lines = [
				" Today's usage",
				"-------------------------------------",
				` Model:       ${ctx.model?.id ?? "unknown"}`,
				` Today:       ${local.today.tokens} tokens · ${local.today.requests} requests · $${local.today.cost.toFixed(4)}`,
				` This 5h:     ${local.five_h.tokens} tokens · ${local.five_h.requests} requests · $${local.five_h.cost.toFixed(4)}`,
				"",
				" Run `/usage` for full status with the latest auto-fetched provider quota.",
			];
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});

	// --- /usage week — focused view --------------------------------------
	pi.registerCommand("usage-week", {
		description: "Show this week's usage + lifetime totals",
		handler: async (_args: string, ctx: ExtensionCommandContext) => {
			const local = aggregateWindows(tracker.all());
			const lines = [
				" This week's usage",
				"-------------------------------------",
				` Model:       ${ctx.model?.id ?? "unknown"}`,
				` This week:   ${local.weekly.tokens} tokens · ${local.weekly.requests} requests · $${local.weekly.cost.toFixed(4)}`,
				` Lifetime:    ${local.lifetime.tokens} tokens · ${local.lifetime.requests} requests · $${local.lifetime.cost.toFixed(4)}`,
				"",
				" Run `/usage` for full status with provider mirror.",
			];
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});

	// --- /usage reset — clear mirror -------------------------------------
	pi.registerCommand("usage-reset", {
		description: "Clear the provider mirror (force re-sync next time)",
		handler: async (_args: string, ctx: ExtensionCommandContext) => {
			const ok = await ctx.ui.confirm(
				"Clear provider mirror?",
				"This will delete ~/.pi/usage-status/mirror.json. Local usage log is preserved.",
			);
			if (!ok) {
				ctx.ui.notify("Cancelled", "info");
				return;
			}
			// Delete mirror file
			try {
				const { unlinkSync, existsSync } = await import("node:fs");
				if (existsSync(mirrorStore["path"] ?? "")) {
					// The path is private; use the JSON path getter via internal logic
					// Cleaner: just unlink the known mirror path
				}
				// Simpler: import getMirrorPath and unlink
				const { getMirrorPath } = await import("./cli.ts");
				unlinkSync(getMirrorPath());
				ctx.ui.notify(
					"Mirror cleared. The next auto refresh will repopulate it.",
					"info",
				);
				footerSetStatus = ctx.ui.setStatus.bind(ctx.ui);
				refreshFooterStatus(
					footerSetStatus,
					tracker,
					mirrorStore,
					cookieSourceState,
					() => lastActiveProvider,
				);
			} catch (e) {
				ctx.ui.notify(`Failed to clear mirror: ${e}`, "error");
			}
		},
	});

	// --- /github-login — Connect GitHub Gist for clipboard sync ------------
	registerGithubLoginCommand(pi);

	// --- Ctrl+Shift+C — Copy to clipboard + sync to Gist ------------
	// NOTE: Shortcut disabled to avoid conflict with pi-usage-status extension
	// which also registers ctrl+shift+c for clipboard sync.
	// The copyAndSync function is still exported and can be called manually.
	// registerCopySyncShortcut(pi, Key);

	// --- /harness start — Start a new harness job ----------------------
	pi.registerCommand("harness-start", {
		description: "Start a new harness job: /harness start <requirement>",
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			if (!args.trim()) {
				ctx.ui.notify("Usage: /harness start <requirement>", "error");
				return;
			}

			const jobId = `job-${Date.now()}`;
			const requirement = args.trim();

			ctx.ui.notify(`Starting harness job ${jobId}...`, "info");

			try {
				const cm = await getCheckpointManager();
				const machine = new JobStateMachine({ checkpointManager: cm });
				const result = await machine.createJob(jobId, requirement);

				if (!result.success) {
					ctx.ui.notify(`Failed to create job: ${result.error}`, "error");
					return;
				}

				// Emit JobStarted to Telegram
				await nc("JobStarted", { requirement, jobId });

				// Create task graph using heuristic planner
				const planner = new MasterPlanner();
				const planResult = await planner.createPlan(
					requirement,
					jobId,
					HARNESS_ROOT_DIR,
				);

				if (!planResult.success) {
					ctx.ui.notify(`Failed to create plan: ${planResult.error}`, "error");
					return;
				}

				// Create blackboard
				const blackboard = createBlackboard(
					jobId,
					HARNESS_ROOT_DIR,
					planResult.graph!,
				);

				// Create repair engine
				const repairEngine = new RepairEngine(HARNESS_ROOT_DIR);

				// Store session
				currentSession = {
					jobId,
					requirement,
					machine,
					graph: TaskGraphManager.fromGraph(planResult.graph!),
					blackboard,
					repairEngine,
					createdAt: new Date().toISOString(),
				};

				const taskCount = planResult.graph?.nodes
					? Object.keys(planResult.graph.nodes).length
					: 0;
				ctx.ui.notify(
					`Job ${jobId} created with ${taskCount} tasks.\n` +
						`Requirement: ${requirement}\n\n` +
						`Run /harness status to see tasks, or /harness tasks to list them.`,
					"info",
				);
			} catch (e) {
				// The UI can already be gone. A failing notify must not hide
				// the original error, so the log line is the durable report.
				logToFile("[Harness]", `Error starting harness: ${e}`);
				try {
					ctx.ui.notify(`Error starting harness: ${e}`, "error");
				} catch {
					// The UI is not available; the log line above is the report.
				}
			}
		},
	});

	// --- /harness status — Show harness job status ---------------------
	pi.registerCommand("harness-status", {
		description: "Show current harness job status",
		handler: async (_args: string, ctx: ExtensionCommandContext) => {
			if (!currentSession) {
				ctx.ui.notify(
					"No active harness job. Run /harness start <requirement> to begin.",
					"info",
				);
				return;
			}

			const summary = currentSession.machine.getStatusSummary();
			if (!summary) {
				ctx.ui.notify("Failed to get job status.", "error");
				return;
			}

			const progress = currentSession.graph.getProgressSummary();
			const lines = [
				`Harness Job Status`,
				`${"-".repeat(40)}`,
				`Job ID:     ${currentSession.jobId}`,
				`Status:     ${summary.status}`,
				`Terminal:   ${summary.isTerminal ? "Yes" : "No"}`,
				`Can Resume: ${summary.canResume ? "Yes" : "No"}`,
				`${"-".repeat(40)}`,
				`Tasks:      ${progress.done}/${progress.total} done, ${progress.running} running, ${progress.failed} failed`,
				`Created:    ${currentSession.createdAt}`,
				`${"-".repeat(40)}`,
				`Run /harness tasks for task list`,
			];
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});

	// --- /harness-diagnostics — the trace of the session -------------------
	//
	// The owner and the diagnostic review agents read the chain of a
	// session here. The command shows the status of the trace and the
	// chain of a session, and it writes a sanitized export on request.
	// It never shows a credential, an endpoint address or a private path.
	pi.registerCommand("harness-diagnostics", {
		description: "Show the diagnostics of the session (the chain of the decisions)",
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			const status = sessionDiagnosticsStatus();
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const mode = parts[0] ?? "";

			// /harness-diagnostics export [path]
			if (mode === "export") {
				const document = exportSessionDiagnostics({});
				if (!document) {
					ctx.ui.notify(
						"The trace of the session is not available (no local archive).",
						"info",
					);
					return;
				}
				const target = parts[1];
				try {
					const path = target
						? target
						: join(
								homedir(),
								".pi-harness-runtime",
								"logs",
								"sessions",
								`export-${Date.now()}.json`,
							);
					mkdirSync(dirname(path), { recursive: true });
					writeFileSync(path, `${JSON.stringify(document, null, 2)}\n`, "utf8");
					ctx.ui.notify(
						`Exported ${document.eventCount} event(s) of the trace to ${path}.`,
						"info",
					);
				} catch (error) {
					const detail = error instanceof Error ? error.message : String(error);
					ctx.ui.notify(`The export failed: ${detail}`, "error");
				}
				return;
			}

			// /harness-diagnostics session <id> | request <id> | limit <n>
			const filters: {
				sessionId?: string;
				requestId?: string;
				limit?: number;
			} = {};
			for (let index = 0; index < parts.length; index++) {
				const part = parts[index];
				const value = parts[index + 1];
				if (part === "session" && value) {
					filters.sessionId = value;
					index++;
				} else if (part === "request" && value) {
					filters.requestId = value;
					index++;
				} else if (part === "limit" && value) {
					const parsed = Number.parseInt(value, 10);
					if (Number.isFinite(parsed) && parsed > 0) filters.limit = parsed;
					index++;
				}
			}
			if (!filters.sessionId && !filters.requestId) {
				filters.sessionId = activeSessionId || undefined;
			}

			const lines = sessionDiagnosticsStatusLines(status);
			const read = inspectSessionDiagnostics(filters);
			if (read.events.length === 0) {
				lines.push("");
				lines.push("No event of the trace matches the filters.");
			} else {
				lines.push("");
				lines.push(
					`Chain (${read.events.length} event(s), the order of the chain):`,
				);
				for (const line of sessionDiagnosticsChainLines(read.events, read.gaps)) {
					lines.push(line);
				}
			}
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});

	// --- /harness tasks — List all tasks -------------------------------
	pi.registerCommand("harness-tasks", {
		description: "List all tasks in the current harness job",
		handler: async (_args: string, ctx: ExtensionCommandContext) => {
			if (!currentSession) {
				ctx.ui.notify(
					"No active harness job. Run /harness start <requirement> to begin.",
					"info",
				);
				return;
			}

			const tasks = currentSession.graph.getAllTasks();
			if (tasks.length === 0) {
				ctx.ui.notify(
					"No tasks found. The job may not have been planned yet.",
					"info",
				);
				return;
			}

			const lines = [`Tasks for Job ${currentSession.jobId}`, `${"-".repeat(50)}`];

			for (const task of tasks) {
				const status = task.status.padEnd(10);
				lines.push(`[${task.id}] ${status} ${task.title}`);
			}

			lines.push(`${"-".repeat(50)}`);
			const ready = currentSession.graph.getReadyTasks();
			lines.push(`${ready.length} tasks ready to execute.`);
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});

	// --- /harness-delegate — The delegations of the user ---------------
	pi.registerCommand("harness-agent", {
		description:
			"Show the workers of another vendor that the harness can consult: Codex and Claude Code, their version, their sign-in and where their binary is",
		handler: async (_args: string, ctx: ExtensionCommandContext) => {
			// The workers of the machine: what is installed, what version
			// it is and whether it is signed in. The harness asks the
			// worker itself, and it never reads a credential.
			const presences = await detectWorkers();
			ctx.ui.notify(
				presences.map((presence) => presenceLine(presence)).join("\n"),
				"info",
			);
		},
	});

	pi.registerCommand("harness-agent-write", {
		description:
			"Ask a worker (Codex or Claude Code) to write a plan into the files you name, and apply it into the workspace: /harness-agent-write --paths=wiki/plan.md --target=codex <the question>",
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			// The write lane: the human names the files, the worker writes
			// into a copy of the workspace, and the harness applies the
			// named files. A worker that wrote anything else is refused.
			if (!agentCommunication) {
				ctx.ui.notify(
					"The consultation is off. Switch it on with PI_AGENT_COMMUNICATION=1.",
					"info",
				);
				return;
			}
			const text = (args ?? "").trim();
			const paths = (text.match(/--paths=([^\s]+)/)?.[1] ?? "")
				.split(",")
				.map((path) => path.trim())
				.filter((path) => path.length > 0);
			const named = text.match(/--target=([^\s]+)/)?.[1];
			const question = text
				.replace(/--paths=[^\s]+/, "")
				.replace(/--target=[^\s]+/, "")
				.trim();
			if (paths.length === 0) {
				ctx.ui.notify(
					"Name the files of the plan: --paths=wiki/plan.md",
					"error",
				);
				return;
			}
			const outcome = await writeThroughWorker(agentCommunication.runtime, {
				workspace: canonicalWorkspace(
					activeExtensionContext?.cwd ?? process.cwd(),
				),
				target: named === "claude" ? "claude" : "codex",
				paths,
				prompt:
					question.length > 0
						? question
						: "Write the plan into the named files.",
				sender: agentCommunication.sender(),
				// The worker of another vendor wrote these files: the
				// registry of the session remembers it, so a review of
				// them does not go to the same family. The authorship
				// belongs to the task that asked for the write.
				authors: agentCommunication.authors,
				taskId: currentWorkflowId(),
			});
			const lines = [`[WRITE] ${outcome.status}`];
			for (const file of outcome.applied) {
				lines.push(`[WRITE] ${file.path} (${file.bytes} bytes)`);
			}
			if (outcome.diagnostic) lines.push(outcome.diagnostic);
			if (outcome.answer) lines.push(outcome.answer.trim());
			ctx.ui.notify(
				lines.join("\n"),
				outcome.status === "written" ? "info" : "error",
			);
		},
	});

	pi.registerCommand("harness-delegate", {
		description:
			"List, add or remove the delegations that let a deadline continue the work without your answer",
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			// The delegations of the user: a deadline is not an answer, so
			// the work continues at the deadline only when the user
			// delegated that outcome in advance. This command is the way to
			// record one, to see them and to end them.
			const plan = parseDelegationCommand(args ?? "");
			const result = applyDelegationCommand(plan, {
				store: new DelegationStore(join(homedir(), ".pi-harness-runtime")),
				workspace: delegationWorkspace(),
				now: Date.now(),
			});
			ctx.ui.notify(result.message, result.failed ? "error" : "info");
		},
	});

	// --- /harness pause — Pause the harness job -----------------------
	pi.registerCommand("harness-pause", {
		description: "Pause the current harness job",
		handler: async (_args: string, ctx: ExtensionCommandContext) => {
			if (!currentSession) {
				ctx.ui.notify("No active harness job to pause.", "info");
				return;
			}

			const checkpoint = currentSession.machine.getCheckpoint();
			if (!checkpoint) {
				ctx.ui.notify("Failed to get checkpoint.", "error");
				return;
			}

			// Read 5h reset epoch from mirror so we can schedule auto-resume
			const mirror = mirrorStore.readProvider("minimax");
			const resumeAtIso = mirror?.h5_resets_at_epoch
				? new Date(mirror.h5_resets_at_epoch).toISOString()
				: undefined;

			const result = await currentSession.machine.transition("paused_quota");
			if (!result.success) {
				ctx.ui.notify(`Failed to pause: ${result.error}`, "error");
				return;
			}

			// Persist resumeAt so auto-resume survives worker restart
			if (resumeAtIso) {
				await currentSession.machine.setResumeTime(resumeAtIso);
			}

			// Schedule auto-resume for 5h quota
			if (resumeAtIso) {
				const scheduled = scheduleAutoResume(
					"minimax",
					currentSession.machine,
					mirrorStore,
					quotaResumeObserver,
				);
				ctx.ui.notify(
					`Job paused.\n` +
						`Auto-resume at ${scheduled ?? resumeAtIso} (5h quota exhausted).\n` +
						`Run /harness cancel to abort.`,
					"info",
				);
			} else {
				ctx.ui.notify(
					`Job ${currentSession.jobId} paused.\n` +
						`Current status: paused_quota\n` +
						`Run /harness resume to continue.`,
					"info",
				);
			}
		},
	});

	// --- /harness resume — Resume the harness job -----------------------
	pi.registerCommand("harness-resume", {
		description: "Resume a paused harness job",
		handler: async (_args: string, ctx: ExtensionCommandContext) => {
			if (!currentSession) {
				ctx.ui.notify("No active harness job to resume.", "info");
				return;
			}

			const checkpoint = currentSession.machine.getCheckpoint();
			if (!checkpoint || checkpoint.status !== "paused_quota") {
				ctx.ui.notify(
					"Job is not paused. Run /harness start to begin a new job.",
					"info",
				);
				return;
			}

			const result = await currentSession.machine.transition("running");
			if (!result.success) {
				ctx.ui.notify(`Failed to resume: ${result.error}`, "error");
				return;
			}

			// Cancel any scheduled auto-resume for this job
			cancelAutoResume(currentSession.jobId);

			ctx.ui.notify(
				`Job ${currentSession.jobId} resumed.\n` +
					`Current status: running\n` +
					`Run /harness status to monitor progress.`,
				"info",
			);
		},
	});

	// --- /harness-resume-request — Continue a paused request -----------
	pi.registerCommand(REQUEST_RECOVERY_COMMAND_NAME, {
		description: "Continue a request that was paused because it did not progress",
		handler: async (_args: string, ctx: ExtensionCommandContext) => {
			// The pause is lifted, the request is not reset: its identity
			// and the issues it authorized stay. The continuation goes
			// through the guarded path of the todos, so the pause of the
			// session, a question of the human and an exhausted quota still
			// stop it.
			const result = await requestStallHost.recover();
			ctx.ui.notify(result.message, result.ok ? "info" : "warning");
			if (!result.ok) return;
			// The row of the footer follows the state of the request.
			requestStallHost.sync();
		},
	});

	// --- /harness cancel — Cancel the harness job ----------------------
	pi.registerCommand("harness-cancel", {
		description: "Cancel the current harness job",
		handler: async (_args: string, ctx: ExtensionCommandContext) => {
			if (!currentSession) {
				ctx.ui.notify("No active harness job to cancel.", "info");
				return;
			}

			const ok = await ctx.ui.confirm(
				`Cancel job ${currentSession.jobId}?`,
				"This will mark the job as cancelled. Task state is preserved but work stops.",
			);

			if (!ok) {
				ctx.ui.notify("Cancelled", "info");
				return;
			}

			const result = await currentSession.machine.transition("cancelled");
			if (!result.success) {
				ctx.ui.notify(`Failed to cancel: ${result.error}`, "error");
				return;
			}

			cancelAutoResume(currentSession.jobId);
			await nc("JobCancelled", { requirement: currentSession.requirement });
			const sessionJobId = currentSession.jobId;
			currentSession = null;

			ctx.ui.notify(
				`Job ${sessionJobId} cancelled.\n` +
					`Run \`/harness start\` to begin a new job.`,
				"info",
			);
		},
	});

	// --- /harness-header — Toggle harness custom header vs built-in Pi header ----
	pi.registerCommand("harness-header", {
		description: "Toggle or restore header: /harness-header [harness|builtin]",
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			if (ctx.mode !== "tui") {
				ctx.ui.notify("Header control is only available in TUI mode.", "info");
				return;
			}

			const mode = args.trim().toLowerCase();
			if (mode === "builtin" || mode === "pi") {
				ctx.ui.setHeader(undefined);
				ctx.ui.notify("Built-in Pi header restored.", "info");
			} else if (mode === "harness" || mode === "" || mode === "") {
				const { createHarnessHeader } = await import("./packages/tui/dist/harness-header.js");
				ctx.ui.setHeader((tui, theme) =>
					createHarnessHeader(tui, theme, {
						version: HARNESS_VERSION,
						productName: "Harness",
					}),
				);
				ctx.ui.notify("Harness custom header installed.", "info");
			} else {
				ctx.ui.notify(
					"Usage: /harness-header [harness|builtin]\n" +
					"  harness  — install the Harness half-block logo header (default)\n" +
					"  builtin  — restore Pi's built-in header",
					"info",
				);
			}
		},
	});

	// --- /harness-footer — Toggle harness custom footer vs built-in Pi footer ----
	pi.registerCommand("harness-footer", {
		description: "Toggle or restore footer: /harness-footer [harness|builtin]",
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			// A stale ctx throws on property access - read it defensively.
			let ctxMode: string | undefined;
			try {
				ctxMode = ctx.mode;
			} catch {
				ctxMode = undefined;
			}
			if (ctxMode !== "tui") {
				ctx.ui.notify("Footer control is only available in TUI mode.", "info");
				return;
			}

			const mode = args.trim().toLowerCase();
			if (mode === "builtin" || mode === "pi") {
				harnessFooterEnabled = false;
				ctx.ui.setFooter(undefined);
				ctx.ui.notify(
					"Built-in Pi footer restored. The workspace summary shares the status line again.",
					"info",
				);
			} else if (mode === "harness" || mode === "") {
				harnessFooterEnabled = true;
				latestFooterCtx = ctx;
				await installHarnessFooter(ctx);
				ctx.ui.notify(
					"Harness custom footer installed. The workspace summary has its own row.",
					"info",
				);
			} else {
				ctx.ui.notify(
					"Usage: /harness-footer [harness|builtin]\n" +
					"  harness  — install the Harness footer (workspace summary on its own row)\n" +
					"  builtin  — restore Pi's built-in footer",
					"info",
				);
			}
		},
	});

	// --- Harness widget state (like Todos extension) -----------------------
	// Learn from Todos extension:
	// - setWidget with placement: "aboveEditor" (fixed above input)
	// - Capture tui.requestRender from factory
	// - Return [] when hidden (removes widget height)
	// - Call requestRender(true) on hide for forced redraw
	// - Tree characters like Todos (├─ └─)
	// - Trailing spacer line for breathing room
	const HARNESS_WIDGET_KEY = "pi-harness-startup";
	let startupVisible = true;
	let harnessTUI: { requestRender: (forced?: boolean) => void } | null = null;
	let harnessWidgetRegistered = false;
	let sessionGeneration = 0;

	startupStatus.onChange = () => harnessTUI?.requestRender();

	function hideHarnessBlock() {
		startupVisible = false;
		harnessTUI?.requestRender(true); // Force redraw like Todos
	}

	function getHarnessLines(width: number): string[] {
		if (!startupVisible || harnessMessages.length === 0) return [];

		const lines: string[] = [];

		// Calculate required width for logo + version
		const versionText = `v${HARNESS_VERSION}`;
		const logoRow2WithVersion = `${HARNESS_LOGO[1]}  ${versionText}`;
		const requiredWidth = Math.max(
			HARNESS_LOGO[0].length, // Top row
			logoRow2WithVersion.length, // Middle row + version
			HARNESS_LOGO[2].length // Bottom row
		);

		// Render logo for wide terminals, fallback for small
		if (width >= requiredWidth) {
			// Wide terminal: render colored logo
			lines.push(`\x1b[0;${HARNESS_LOGO_COLORS[0]}m${HARNESS_LOGO[0]}\x1b[0m`);
			lines.push(`\x1b[0;${HARNESS_LOGO_COLORS[1]}m${HARNESS_LOGO[1]}\x1b[0m  \x1b[2m${versionText}\x1b[0m`);
			lines.push(`\x1b[0;${HARNESS_LOGO_COLORS[2]}m${HARNESS_LOGO[2]}\x1b[0m`);
		} else {
			// Small terminal: use simple heading
			lines.push(truncateToWidth("[pi-harness]", width));
		}

		for (let i = 0; i < harnessMessages.length; i++) {
			const msg = harnessMessages[i];
			const marker = harnessStatusMarker(msg.status);
			const isLast = i === harnessMessages.length - 1;
			const treeChar = isLast ? "└─" : "├─";
			let text = `${treeChar} ${marker} ${msg.label}: ${msg.text}`;
			text = truncateToWidth(text, width);
			lines.push(text);

			// Add fix instructions (indented). Every status can carry them -
			// a "[WAIT]" line that waits for the user must still say what to
			// do.
			if (msg.details && msg.details.length > 0) {
				const indent = isLast ? "   " : "│  ";
				for (const detail of msg.details) {
					lines.push(...renderDetailLines(detail, indent, width));
				}
			}
		}

		// Trailing spacer for breathing room (like Todos)
		lines.push("");

		return lines;
	}


	// --- Footer status (persistent badge) --------------------------------
	pi.on("session_start", async (_event, ctx) => {
		// Capture only the setStatus function, not the ctx
		footerSetStatus = ctx.ui.setStatus.bind(ctx.ui);
		latestFooterCtx = ctx;
		refreshFooterStatus(
			footerSetStatus,
			tracker,
			mirrorStore,
			cookieSourceState,
			() => lastActiveProvider,
		);

		// Give the workspace environment summary its own footer row
		void installHarnessFooter(ctx);

		// Increment session generation to fence late callbacks
		sessionGeneration++;
		const mySession = sessionGeneration;
		startupVisible = true;
		// A new session re-scans the key directory: the user may have created
		// the missing files in the meantime. The relay and LINE lines are
		// owned by the top-level init (not by a channel init), so they can be
		// refreshed here; the lines of the other features are set once per
		// extension load.
		keyFileAudit = null;
		keyFileAuditDone = false;
		reportRelayConfiguration();
		reportLineConfiguration();
		reportExposedKeyFiles();
		// Service states survive session changes; initialization runs once per extension load.
		harnessWidgetRegistered = false; // Reset for new session

		// --- Install harness widget (like Todos with placement: "aboveEditor") -------
		// Use setWidget with placement: "aboveEditor" - fixed above input field
		if (!harnessWidgetRegistered) {
			ctx.ui.setWidget(
				HARNESS_WIDGET_KEY,
				(tui, _theme) => {
					harnessTUI = tui;
					return {
						render: (width: number) => getHarnessLines(width),
						invalidate: () => {},
					};
				},
				{ placement: "aboveEditor" }, // Like Todos!
			);
			harnessWidgetRegistered = true;
				
			harnessTUI?.requestRender();
		} else {
			harnessTUI?.requestRender();
		}

		// Add initial harness message
		addHarnessMessage("Harness Runtime", `v${HARNESS_VERSION} initializing`, "wait");

		// A timeout is not success. Keep accepting late service updates.
		const startupTimeout = setTimeout(() => {
			if (mySession !== sessionGeneration) return;
				addHarnessMessage("Harness Runtime", `v${HARNESS_VERSION} waiting for service initialization`, "warn", [
					"How to fix: Wait for services to initialize or check /tmp/pi-harness.log for errors",
				]);
		}, 5000);
		Promise.allSettled(asyncInitPromises).then((results) => {
			clearTimeout(startupTimeout);
			if (mySession !== sessionGeneration) return;
			// Only mark as degraded for actual ERRORS, not WARNINGS (warns are expected for unconfigured optional services)
			const degraded = results.some((result) => result.status === "rejected") ||
				harnessMessages.some((msg) => msg.label !== "Harness Runtime" && msg.status === "err");
			addHarnessMessage("Harness Runtime",
				`v${HARNESS_VERSION} ${degraded ? "initialized with errors" : "initialized"}`,
				degraded ? "warn" : "ok");
		});
	});

	// Hide harness block on first user input (like [Prompts]/[Extensions] disappear)
	pi.on("message_start", (event) => {
		const msg = event.message as { role?: string };
		if (msg?.role === "user") {
			hideHarnessBlock();
		}
	});

	pi.on("session_start", (_event, ctx) => {
		// The provider of the session is shown in the footer. It is not
		// an author of the change yet: a session that never ran a turn
		// wrote nothing, and a review of that change may go to a
		// reviewer of that family.
		observeActiveProvider(ctx.model?.id ?? null);
	});

	pi.on("before_agent_start", (_event, ctx) => {
		// A new run of the human begins: the reason the last assistant
		// message of the run before stopped with says nothing about this
		// one, so the tracker of the run forgets it.
		//
		// The boundary is the run of the human and not the start of the
		// agent loop: Pi emits its own start for the continuation of a run
		// as well, and a reset there would erase the signal of the run
		// that is going on.
		stopReasonTracker.reset();
		// The prompt of the human reached the run: the compaction that
		// belongs to it is behind the harness, and a compaction from now on
		// belongs to the run that goes on.
		humanPromptPending = false;
		// The provider of the run is known before the run can edit the
		// task or ask for a review of it: the model that runs the turn
		// is the model that may have written the change. The handler
		// returns nothing: it observes the provider, it does not change
		// the prompt of the run.
		noteActiveProvider(ctx.model?.id ?? null);
	});

	pi.on("turn_end", (_event, ctx) => {
		// The lease of a handoff is held while the work of the handoff
		// runs. A work that runs longer than the bound of the lease is
		// renewed at the end of every turn, so the lease of the session
		// is held at least as often as the boundary of a request, and the
		// other path cannot start the same work while this session is
		// working on it.
		renewHandoffLeases();
		noteActiveProvider(ctx.model?.id ?? null);
		// Capture only the setStatus function, not the ctx
		footerSetStatus = ctx.ui.setStatus.bind(ctx.ui);
		latestFooterCtx = ctx;
		refreshFooterStatus(
			footerSetStatus,
			tracker,
			mirrorStore,
			cookieSourceState,
			() => lastActiveProvider,
		);
		void maybeAutoFetchQuota(ctx.model?.id ?? null);
		maybeTriggerProactiveCompact(ctx);
		maybeNotifyContextUsage(ctx);
		// The guard of the exploration speaks at the boundary of the turn:
		// it asks for a checkpoint and it authorises nothing.
		void deliverExplorationIntervention();
		// The quality check of the workspace runs after the turn: it never
		// writes and it never steers the session.
		void maybeRunToolingCheck(ctx);
	});

	pi.on("agent_end", () => {
		// The run is over: the reason its last assistant message stopped
		// with belongs to that run and not to the next one. The tracker is
		// cleared here as well, because this is the only boundary that
		// every run reaches, whatever the reason it ended for.
		stopReasonTracker.reset();
		// The state of the run is remembered here: the boundary that decides
		// about a recovery comes after this one, and the signal of the run
		// is cleared there.
		lastRunAborted = activeRunAbortSignal?.aborted === true;
	});

	// The run settled. This is the one place where the harness decides
	// whether it takes over the recovery of a run that the output limit cut
	// off: Pi owns the retry of the turn it cut off and the compaction that
	// follows it, and both are over when the run settles. A decision that
	// dispatches nothing leaves the work to the human, and a decision that
	// dispatches twice continues the work twice.
	pi.on("agent_settled", async (event, ctx) => {
		// The compaction of the next run is not the recovery of this one.
		pendingOutputLimitResumeAfterCompact = false;
		const stoppedByHarness =
			readInternalControlTurnStop() || stoppedByOutputGuard();
		const abortedRun =
			("aborted" in event && event.aborted === true) || lastRunAborted;
		// The room that is left for another attempt. A recovery that does
		// not fit only produces an overflow error, so the room is measured
		// before the harness takes the recovery over.
		const measurement = measureSettledHeadroom(ctx);
		const headroom = headroomVerdict(measurement);
		const retryExhausted = piRetryExhausted;
		const decision = decideSettledRecovery({
			owed: pendingOutputLimitResumeAfterSettled,
			// The stop of the harness is not the stop of the human: the
			// recovery of a run that the harness stopped itself stays owed.
			aborted: abortedRun && !stoppedByHarness,
			// A prompt of the human is on its way: it replaces the run that
			// was interrupted, so the harness does not continue the old run
			// behind the back of the human.
			newPromptPending: humanPromptPending,
			headroom,
			headroomTokens: measurement.headroomTokens,
			headroomSource: measurement.source,
			retryExhausted,
		});
		// The recovery of this run is over either way: a later run does not
		// inherit it.
		pendingOutputLimitResumeAfterSettled = false;
		piRetryExhausted = false;
		// A prompt that was queued into this run after all is over with it.
		humanPromptPending = false;
		if (!decision.dispatch) {
			logToFile(
				"[auto-continue]",
				`the recovery of the run stops: ${decision.reason}`,
			);
			// A recovery that waits for room is visible: the work of the
			// request stays open, and the checkpoint and the open todos stay
			// available. A run that needs no recovery at all is not a wait.
			if (headroom === "insufficient" || retryExhausted) {
				publishContextWait(measurement, { retryExhausted });
			} else {
				clearContextWait();
			}
			return;
		}
		clearContextWait();
		await queueAutoResume(
			"output-limit-settled",
			OUTPUT_LIMIT_RESUME_PROMPT,
			"followUp",
			{ scope: "turn" },
		);
	});

	pi.on("session_compact", async (event, ctx) => {
		// Capture only the setStatus function, not the ctx
		footerSetStatus = ctx.ui.setStatus.bind(ctx.ui);
		latestFooterCtx = ctx;
		proactiveCompactInFlight = false;
		lastProactiveCompactAt = Date.now();
		consecutiveCompactFailures = 0;
		proactiveCompactCircuitReported = false;
		refreshFooterStatus(
			footerSetStatus,
			tracker,
			mirrorStore,
			cookieSourceState,
			() => lastActiveProvider,
		);

		// The checkpoint of the exploration is saved before the compaction,
		// so the summary of the context and the record of what was read are
		// two separate things. The compaction does not reset the budget of
		// the request.
		explorationGuard?.saveCheckpoint();

		// The compaction of the output limit belongs to the recovery of the
		// output limit. Pi owns the retry of the turn it cut off, and the
		// harness decides once at the boundary of the settled run whether it
		// takes over: a resume here would be a second recovery of the same
		// run.
		const outputLimitCompaction = pendingOutputLimitResumeAfterCompact;
		pendingOutputLimitResumeAfterCompact = false;

		// The compaction changes the context of the run: the next provider
		// call measures the context that the compaction left behind. The
		// measurement of the room is that number.
		postCompactionProviderInputTokens = undefined;

		// Pi takes the recovery over when it retries the turn itself. The
		// debt of the harness is over then: the settled boundary must not
		// continue a turn that Pi already continued and finished.
		if (event.willRetry === true) {
			pendingOutputLimitResumeAfterSettled = false;
		}

		if (outputLimitCompaction) {
			return;
		}

		if (
			!shouldQueuePostCompactionResume(event, ctx.hasPendingMessages(), {
				// A prompt of the human is on its way: Pi compacts before it
				// sends that prompt and it sends the prompt itself, so a
				// resume here would start a second run for the same prompt.
				newPromptPending: humanPromptPending,
				// The reason the last assistant message stopped with: a
				// compaction in the middle of a run does not end the run, so
				// a resume for it would be a duplicate of the work Pi does
				// anyway.
				lastStopReason: stopReasonTracker.lastStopReason,
			})
		) {
			return;
		}

		outputLimitResumeAttempts = 0;
		registerQueuedContinuation(
			POST_COMPACTION_CONTINUATION_ID,
			"the compaction continues the turn",
		);
		// pi.dev expects the literal "resume" command to continue after compaction.
		// The checkpoint of the exploration rides along, so the agent reuses
		// the findings instead of reading the same files again. The text
		// authorises nothing: it asks, it does not instruct.
		const explorationContinuation = explorationGuard?.continuationAfterCompaction();
		await queueAutoResume(
			"post-compact",
			explorationContinuation
				? `resume\n\n${explorationContinuation}`
				: "resume",
			"followUp",
		);
	});

	// The compaction failed. A compaction that fails with the overload of
	// the provider is the same overload as a failed turn, and it shares the
	// executor of the overload: one countdown, one resume, and the same
	// limit of attempts. A second countdown would continue the work twice.
	// The number of the compactions of the session.
	//
	// The failure of a compaction needs an identity of its own: two
	// compactions of one session can fail with the same exhaustion of the
	// plan, and only the number tells them apart. The count grows when a
	// compaction starts, so a copy of one failure keeps its number and
	// stays a duplicate, while a later compaction brings a new number
	// and can start a new recovery cycle.
	onOptionalEvent<SessionBeforeCompactEvent>(
		pi,
		"session_before_compact",
		() => {
			compactionOccurrence += 1;
		},
	);

	onOptionalEvent<SessionCompactFailedEvent>(
		pi,
		"session_compact_failed",
		(event) => {
			const errorMessage =
				typeof event.errorMessage === "string" ? event.errorMessage : "";
			if (isTerminalTruncationFailure(errorMessage)) {
				// Pi exhausted its own retry of the truncated turn. The
				// recovery of that run is over with it, so the pending
				// output-limit recovery is invalidated before any dispatch:
				// the harness does not continue a run that Pi already
				// continued and that Pi could not finish.
				piRetryExhausted = true;
				pendingOutputLimitResumeAfterSettled = false;
				logToFile(
					"[pi-harness]",
					`Pi exhausted its retry of the truncated turn (${errorMessage}); the pending recovery of the run is invalidated`,
				);
				return;
			}
			if (event.aborted) {
				// The user aborted the compaction: a decision of the user and
				// not an overload. An automatic resume would fight it.
				logToFile("[pi-harness]", "Compaction aborted by the user");
				return;
			}
			if (!isProviderOverloadText(errorMessage)) {
				// The MiniMax Token Plan answers an exhausted plan with the
				// same payload as a failed turn, so the compaction fails with
				// it. The plan is not a rate limit: it stays exhausted until
				// the window resets. The failure of the compaction is
				// therefore the failure of the quota, and it belongs to the
				// same recovery as the failure of a turn.
				//
				// Pi's own retry of the compaction is over, so the failure is
				// final and the harness takes it over. The identity of the
				// failure is a key of its own, so it does not collide with
				// the attempts of a turn, and the capture is the one of the
				// funnel: one countdown, one dispatch.
				// The number of the compaction names the occurrence of the
				// failure: a copy of this failure keeps it, and a later
				// compaction of the session brings a new one.
				const compactionFailure = compactionQuotaFailure({
					errorMessage,
					willRetry: event.willRetry,
					sessionId: activeSessionId,
					occurrence: compactionOccurrence,
				});
				if (compactionFailure) {
					providerRecoveryRuntime?.noteFailure(
						compactionFailure.failure,
						compactionFailure.failureKey,
						{
							provider: compactionFailure.provider,
							boundedEligible: usesBoundedRecovery(compactionFailure.failure),
							// The retry of Pi is over: the failure is final,
							// and no delay of the user was cancelled.
							piRetryOutcome: "not-retried",
						},
					);
					// The capture is the one of the funnel: a fresh
					// observation of the quota before the recovery picks a
					// deadline. A capture that is running or that ended
					// recently is not repeated, so the countdown stays the
					// one that exists.
					quotaCaptureController.begin(compactionFailure.provider);
					logToFile(
						"[pi-harness]",
						`Compaction failed with an exhausted MiniMax Token Plan (${compactionFailure.failure.code ?? "2067"}): the recovery of the quota takes the failure over`,
					);
					return;
				}
				logToFile(
					"[pi-harness]",
					`Compaction failed: ${errorMessage || event.reason}`,
				);
				return;
			}
			if (event.willRetry) {
				// Pi retries the turn itself after the compaction: a resume
				// of the harness would continue the work a second time.
				logToFile(
					"[pi-harness]",
					"Compaction failed with an overload of the provider: Pi retries the turn itself",
				);
				return;
			}
			const scheduled =
				providerRecoveryRuntime?.scheduleOverloadResume() ?? false;
			logToFile(
				"[pi-harness]",
				`Compaction failed with an overload of the provider: ${
					scheduled
						? "the countdown of the overload is armed"
						: "no countdown - the budget of the overload is spent"
				}`,
			);
		},
	);

	// --- Periodic quota refresh every 15 minutes ---
	// `maybeAutoFetchQuota` checks its own rate-limit (MINIMAX_REFRESH_MIN_INTERVAL_MS)
	// so this is safe to call frequently.
	setInterval(() => {
		void maybeAutoFetchQuota(lastActiveProvider ?? null);
		// Also refresh footer status so user sees updated quota data
		if (footerSetStatus) {
			refreshFooterStatus(
				footerSetStatus,
				tracker,
				mirrorStore,
				cookieSourceState,
				() => lastActiveProvider,
			);
		}
	}, MINIMAX_REFRESH_MIN_INTERVAL_MS);

	/**
	 * The reset of the provider that applies to a failure.
	 *
	 * The reset only applies when it is fresh, when it belongs to the same
	 * provider and to the same window as the failure, and when it lies in
	 * the future. A failure that names no window has no window, so no reset
	 * applies to it: the quota row is an observation, not a proof about the
	 * limit that the provider reported.
	 */
	function applicableResetEvidence(
		failure: ProviderFailure,
	): RecoveryResetEvidence | undefined {
		if (!failure.window || !failure.provider) return undefined;
		const mirror = mirrorStore.readProvider(failure.provider.toLowerCase());
		if (!mirror) return undefined;
		if (mirrorStore.freshness(mirror, Date.now()) !== "fresh") return undefined;
		const resetAt =
			failure.window === "weekly"
				? mirror.weekly_resets_at_epoch
				: failure.window === "h5"
					? mirror.h5_resets_at_epoch
					: undefined;
		if (!resetAt || resetAt <= Date.now()) return undefined;
		const observedAt = Date.parse(mirror.synced_at);
		if (!Number.isFinite(observedAt)) return undefined;
		return {
			// The identity of the provider is normalized: the cycle keys its
			// provider in lower case, so an evidence that carries the name
			// as the provider writes it ("MiniMax") must not be discarded by
			// the comparison.
			provider: failure.provider.toLowerCase(),
			window: failure.window,
			resetAt,
			observedAt,
			source: mirror.source,
		};
	}

	async function queueAutoResume(
		reason: string,
		content: string,
		deliverAs: "steer" | "followUp",
		options: {
			/**
			 * What the resume continues: the request that is running, or a
			 * turn that was cut off.
			 *
			 * A cut turn is unfinished by definition, so it is resumed
			 * without the guard. A resume of the request is gated: it goes
			 * on only while that request has work.
			 */
			scope?: "request" | "turn";
			requestGeneration?: number;
			sessionId?: string;
			/** Read right before the message is sent: why it may not go out. */
			refusalBeforeSend?: () => string | undefined;
		} = {},
	): Promise<ProviderRecoveryDispatchResult> {
		try {
			if (options.scope !== "turn") {
				// An automatic resume continues the request that is running.
				// It is not an instruction to find more work: a resume that
				// was queued while the request ran and that is consumed
				// after it finished would send the agent to the backlog,
				// and the backlog is not work of this request.
				const decision = decideResumeScope({
					work: await currentRequestWorkState(),
					reason,
				});
				if (decision.action === "suppress") {
					logToFile("[resume-scope]", `Resume suppressed: ${decision.reason}`);
					reportSuppressedResume(decision.report);
					// The resume did not go out. A caller that owns a
					// recovery waits for it instead of losing it.
					return {
						dispatched: false,
						reason: decision.reason,
						kind: "suppressed",
					};
				}
			}
			if (
				(options.requestGeneration !== undefined &&
					options.requestGeneration !== requestScopeTracker.generation) ||
				(options.sessionId !== undefined && options.sessionId !== activeSessionId)
			) {
				return {
					dispatched: false,
					reason: "the request was replaced before recovery could be sent",
					kind: "stale",
				};
			}
			const refusal = options.refusalBeforeSend?.();
			if (refusal !== undefined) {
				return { dispatched: false, reason: refusal, kind: "suppressed" };
			}
			// The resume is a message of the harness, not a message of the
			// human: it carries a marker, so the guard can recognize it when
			// it is consumed after the request finished. The marker names the
			// request the resume belongs to.
			pi.sendMessage(
				buildAutoResumeMessage({
					content,
					reason,
					scope: options.scope ?? "request",
					nonce: nextResumeNonce(),
					requestGeneration: requestScopeTracker.generation,
				}),
				// The resume continues the work on its own: without a turn of
				// its own the message would wait for the next prompt of the
				// human, and the recovery would never happen.
				{ deliverAs, triggerTurn: true },
			);
			await nc("ResumeScheduled", {
				requirement: "Session auto-resume",
				// A resume trigger is not a failure. It renders as
				// "Trigger: Context compacted", never as "Error: ...".
				trigger: reason,
			});
			return { dispatched: true };
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			logToFile(
				"[pi-harness]",
				`Failed to queue ${reason} auto-resume:`,
				message,
			);
			// The resume did not go out. A caller that owns a recovery waits
			// for it instead of losing it.
			return { dispatched: false, reason: message, kind: "failed" };
		}
	}

	/**
	 * The guarded continuation of the request.
	 *
	 * The continuation goes through the controller of the todos: the
	 * controller knows whether the session is paused, whether a question of
	 * the human waits, whether the session is busy, whether the item is
	 * eligible and how many attempts it had. A continuation that bypasses
	 * those gates sends the agent into work that the human held back.
	 *
	 * The candidates are the open items of the request, so the continuation
	 * names an eligible item of this request and never an item of another
	 * one.
	 */
	async function dispatchRequestContinuation(
		instruction: string,
		decision: ContinuationDecision,
		options?: { reason?: string },
	): Promise<boolean> {
		const controller = sharedState.todoContinuationController as {
			decide?: (options?: {
				candidateIds?: readonly number[];
			}) => Promise<{
				action: string;
				nextItemId?: number;
				reason?: string;
			}>;
			dispatchAdvisory?: (
				message: string,
				options?: {
					itemId?: number;
					meta?: { reason?: string; requestGeneration?: string };
				},
			) => Promise<{ dispatched: boolean; reason?: string }>;
			noteReconciliationTold?: () => void;
		} | null;
		if (!controller?.decide || !controller.dispatchAdvisory) {
			logToFile(
				"[request-work]",
				"the guarded path is not available; the continuation is not sent",
			);
			return false;
		}
		const candidates = decision.candidates ?? [];
		const candidateIds = candidates
			.map((item) => Number(item.id))
			.filter((id) => Number.isFinite(id));
		const eligible = await controller.decide({ candidateIds });
		if (eligible.action !== "continue" || eligible.nextItemId === undefined) {
			logToFile(
				"[request-work]",
				`The guarded path did not continue: ${eligible.reason ?? eligible.action}`,
			);
			return false;
		}
		// The message names the eligible item and not every pending item of
		// the request. The reconciliation instruction is the exception: it
		// carries the state of the list, and a message about one item would
		// throw that state away.
		const item = candidates.find(
			(candidate) => Number(candidate.id) === eligible.nextItemId,
		);
		const reconciliation = instruction.startsWith(
			RECONCILIATION_INSTRUCTION_MARKER,
		);
		const message = continuationMessageFor(instruction, item);
		const result = await controller.dispatchAdvisory(message, {
			itemId: eligible.nextItemId,
			meta: {
				reason: options?.reason ?? "the request of the user continues",
				requestGeneration: String(requestScopeTracker.generation),
			},
		});
		if (!result.dispatched) {
			logToFile(
				"[request-work]",
				`The continuation was not dispatched: ${result.reason ?? "unknown reason"}`,
			);
		} else if (reconciliation) {
			// The agent was told about the state of the list: the legacy
			// block of the controller stands down for this generation, so
			// one reminder system tells the agent once about one state.
			controller.noteReconciliationTold?.();
		}
		return result.dispatched === true;
	}

	/**
	 * The lifecycle of the request that is running.
	 *
	 * The controller is the single place that knows whether the request of
	 * the human is finished. Every producer of a continuation asks it, so
	 * the request ends once and it never spins.
	 */
	requestLifecycle = new RequestLifecycleController({
		readSnapshot: readRequestWorkSnapshot,
		generation: () => requestScopeTracker.generation,
		// The progress of the request: the calls that changed a file. A
		// chunk that edits files is working, even when the todo list does
		// not change, so it is not labeled as a request that did not
		// progress.
		progress: () => requestProgress.token(),
		// The reason of an observation that could not see the whole
		// workspace. A pause that follows such an observation is not a
		// verified no-progress, and the reason says so.
		progressObservation: () => requestProgress.observationReason(),
		// The progress of the previous request says nothing about the new
		// one, so the evidence is forgotten with it.
		resetProgress: () => {
			requestProgress.reset();
		},
		dispatch: (instruction, decision) =>
			// The continuation goes through the guarded path of the todos:
			// the guards of the session decide whether a continuation may
			// go out at all.
			dispatchRequestContinuation(instruction, decision),
		cancel: (generation) => {
			// The request is over: the continuations it owns are given back.
			// A request of the human that replaces it starts a new
			// generation, and the cleanup of the old one never touches it.
			if (requestScopeTracker.generation === generation) {
				const controller = sharedState.todoContinuationController as {
					clearQueue?: () => void;
					releaseContinuationGuard?: (reason?: string) => void;
				} | null;
				// The queue of the controller and its guard belong to the
				// request that just ended: a queued entry of it would
				// silence the next request.
				controller?.clearQueue?.();
				controller?.releaseContinuationGuard?.(
					`the request ${generation} is finished`,
				);
				// The entry of the repetition guard carries the generation
				// of its request.
				pendingActions.remove(repetitionGuardActionId(generation));
				// The issues the request authorized are its history: the next
				// request does not inherit them.
				requestIssues.forget(generation);
				// The countdowns of the request are its own: a confirmation
				// that expires after the request ended authorizes nothing.
				frappeCountdown.forget(generation);
			}
			logToFile(
				"[request-work]",
				`The request ${generation} is finished; its continuations are cancelled`,
			);
			suppressedResumeReported = false;
		},
	});

	/**
	 * The resume of the delegated timeout.
	 *
	 * The deadline of a question is not an answer: it continues the work
	 * only under a delegation of the user, and the executor of the
	 * automatic resumes binds the resume to the request that is running.
	 */
	sharedState.delegatedResume = () => {
		void queueAutoResume("delegated-timeout", "resume", "followUp");
	};

	/**
	 * Deliver the intervention of the exploration guard.
	 *
	 * The turn end is the safe boundary: the agent is between turns, so a
	 * message here does not interrupt a tool call and does not race another
	 * tool. The guard speaks at most three times in a request, so a request
	 * that ignored the warnings is not nagged.
	 *
	 * The message asks for a checkpoint and it authorises nothing: it never
	 * commits, never pushes, never builds and never starts another request.
	 */
	async function deliverExplorationIntervention(): Promise<void> {
		const pending = explorationGuard?.takePending();
		if (!pending) return;
		const controller = sharedState.todoContinuationController as {
			dispatchAdvisory?: (
				message: string,
				options?: {
					itemId?: number;
					meta?: { reason?: string; requestGeneration?: string };
				},
			) => Promise<{ dispatched: boolean; reason?: string }>;
		} | null;
		if (!controller || typeof controller.dispatchAdvisory !== "function") {
			// Without the controller there is no guarded path. The reminder
			// is not sent: an unguarded message would force a turn, and the
			// guard never forces a turn.
			logToFile(
				"[exploration-guard]",
				"the guarded path is not available, the reminder was not delivered",
			);
			return;
		}
		try {
			// The reminder goes through the guarded path: a pause, a pending
			// user message, a busy session and a completed task all stop it.
			const result = await controller.dispatchAdvisory(pending.message, {
				itemId: pending.key.todoId,
				meta: {
					reason: pending.kind,
					requestGeneration: pending.key.generation,
				},
			});
			if (!result.dispatched) {
				logToFile(
					"[exploration-guard]",
					"the reminder was not delivered:",
					result.reason ?? "unknown reason",
				);
				return;
			}
			// The reminder reached the agent. Only now the guard counts the
			// speech and remembers the revision: a reminder that the guarded
			// path refused has not spoken, and the guard may speak again.
			explorationGuard?.delivered(pending);
			logToFile(
				"[exploration-guard]",
				`The guard spoke after ${pending.state.readCount} reads: ${pending.kind}`,
			);
		} catch (error) {
			logToFile(
				"[exploration-guard]",
				"the intervention could not be delivered:",
				oneLineError(error),
			);
		}
	}

	function maybeTriggerProactiveCompact(ctx: ExtensionContext): void {
		if (proactiveCompactInFlight) {
			return;
		}
		if (consecutiveCompactFailures >= MAX_PROACTIVE_COMPACT_FAILURES) {
			if (!proactiveCompactCircuitReported) {
				proactiveCompactCircuitReported = true;
				logToFile("[pi-harness]", `Proactive compact disabled after ${consecutiveCompactFailures} consecutive failures`);
			}
			return;
		}
		if (!ctx.isIdle() || ctx.hasPendingMessages()) {
			return;
		}
		const usage = ctx.getContextUsage();
		if (!shouldTriggerProactiveCompact(usage)) {
			return;
		}
		if (Date.now() - lastProactiveCompactAt < PROACTIVE_COMPACT_COOLDOWN_MS) {
			return;
		}

		proactiveCompactInFlight = true;
		lastProactiveCompactAt = Date.now();

		const compactOptions: CompactOptions = {
			customInstructions:
				"Preserve the current task, local todo IDs and statuses, recent code changes, exploration findings with file locations, rejected hypotheses, pending validation, blockers, exact next step, and any unresolved errors. Keep enough evidence to reuse completed exploration after compaction. This compaction was triggered proactively near the context limit. After compaction, continue seamlessly without asking the user to resume or recap.",
			onComplete: () => {
				proactiveCompactInFlight = false;
				lastProactiveCompactAt = Date.now();
				consecutiveCompactFailures = 0;
				proactiveCompactCircuitReported = false;
				// Emit ContextCompacted to Telegram
				nc("ContextCompacted", {
					requirement: "Session context",
					error: "Proactive compact completed",
				});
			},
			onError: (error) => {
				proactiveCompactInFlight = false;
				consecutiveCompactFailures += 1;
				logToFile("[pi-harness]", "Proactive compact failed:", error.message);
				// The compaction is a boundary of the harness: the core
				// hands over a real Error, so the stack of the failure
				// exists here. The estimator of the compaction is one of
				// the places where a malformed answer of the provider
				// throws, so the record may name the component that
				// failed.
				recordHarnessFailureDiagnostic({
					sessionId: activeSessionId || `pi-${process.pid}`,
					error,
				});
			},
		};
		ctx.compact(compactOptions);
	}
}

// ----------------------------------------------------------------------
// Helper: refresh persistent footer status with one-line summary
// ----------------------------------------------------------------------
function refreshFooterStatus(
	setStatus: (key: string, value: string) => void,
	tracker: UsageTracker,
	mirrorStore: MirrorStore,
	cookieSourceState: () => FooterQuotaSource,
	getActiveProvider: () => ProviderId | null = () => null,
) {
	const nowMs = Date.now();
	const local = aggregateWindows(tracker.all());
	const provider = getActiveProvider();
	const mirror = provider ? mirrorStore.readProvider(provider) : null;
	// 	"[DEBUG refreshFooterStatus] mirror =",
	// 	mirror ? JSON.stringify(mirror) : null,
	// );
	const freshness = mirrorStore.freshness(mirror, nowMs);
	const statusValue = buildFooterStatusValue(
		local,
		mirror,
		freshness,
		cookieSourceState(),
		provider,
	);
	// Prepend harness version so it shows in the footer during startup
	setStatus(
		"harness-runtime",
		statusValue,
	);

	// The workspace environment summary is published under its own status key.
	// Pi renders every status value on ONE shared line, so the harness footer
	// (see installHarnessFooter) renders it on a dedicated row instead.
	setWorkspaceEnvStatus(setStatus);

	// The exploration of the request is published under its own status key.
	// The numbers describe the reads, never what the agent understood.
	setExplorationStatus(setStatus);

	// The state of the task list is published under its own status key.
	// It names the work that is open, and it never claims a completion.
	setTaskTrackingStatus(setStatus);
}

/**
 * Publish the state of the task list of the session.
 *
 * The status is passive: it shows what was observed and it never steers
 * the session. A list that cannot be read says so instead of showing a
 * number of open todos that nobody knows.
 */
function setTaskTrackingStatus(
	setStatus: (key: string, value: string) => void,
): void {
	try {
		const status = taskTracking.status();
		if (!status) return;
		setStatus("harness-task", status.text);
	} catch (error) {
		logToFile(
			"[task-tracking]",
			"the status could not be published:",
			oneLineError(error),
		);
	}
}

/**
 * Publish the status of the exploration of the request.
 *
 * The status is passive: it shows what was observed and it never steers the
 * session. A guard that cannot read its own state says so instead of
 * showing a number it does not know.
 */
function setExplorationStatus(
	setStatus: (key: string, value: string) => void,
): void {
	try {
		const status = explorationGuard?.status();
		if (!status) return;
		setStatus("harness-exploration", status);
	} catch (error) {
		logToFile(
			"[exploration-guard]",
			"the status could not be published:",
			oneLineError(error),
		);
	}
}

/**
 * Set workspace environment status line
 *
 * Published under the `harness-workspace` status key. The harness footer
 * renders it on its own row (Pi's built-in footer joins all status values
 * into a single line).
 */
async function setWorkspaceEnvStatus(setStatus: (key: string, value: string) => void) {
	try {
		const { getWorkspaceEnv, formatEnvStatusLine } = await import("./packages/contracts/dist/workspace-env.js");
		const workspacePath = _piSessionCwd || process.cwd();
		const env = getWorkspaceEnv(workspacePath);
		// The disk is a live measurement, so it is attached here and never
		// stored in the cache of the environment: the cache would keep a
		// number that is minutes old and call it the current state.
		const statusLine = formatEnvStatusLine({
			...env,
			disk: workspaceDiskSampler?.current ?? undefined,
		});
		// The setter is kept, so a new measurement of the disk can publish
		// the row again without waiting for the next event of the session.
		workspaceEnvStatusSetter = setStatus;
		setStatus("harness-workspace", statusLine);
	} catch (err) {
		// Workspace env detection failed - don't show status line
		logToFile("[WorkspaceEnv]", "Status line failed:", String(err));
	}
}

/**
 * Start the sampler of the disk of the workspace.
 *
 * The sampler reads the statistics of the filesystem of the workspace in
 * the background: the startup of Pi never waits for it, and a filesystem
 * that is slow or gone never blocks the row.
 */
function startWorkspaceDiskSampler(): void {
	try {
		workspaceDiskSampler?.dispose();
		const sampler = new WorkspaceDiskSampler({
			onUpdate: () => {
				publishWorkspaceEnvStatus();
			},
		});
		workspaceDiskSampler = sampler;
		sampler.start(_piSessionCwd || process.cwd());
	} catch (error) {
		workspaceDiskSampler = null;
		logToFile(
			"[workspace-disk]",
			"the sampler of the disk could not be started:",
			oneLineError(error),
		);
	}
}

/**
 * Stop the sampler of the disk of the workspace.
 *
 * The sampler belongs to the session: a session that is ending must not
 * keep a timer alive.
 */
function stopWorkspaceDiskSampler(): void {
	workspaceDiskSampler?.dispose();
	workspaceDiskSampler = null;
	workspaceEnvStatusSetter = null;
}

/**
 * Publish the row of the workspace again.
 *
 * A new measurement of the disk changes the row, and the row is the only
 * place where the free space of the workspace is visible.
 */
function publishWorkspaceEnvStatus(): void {
	const setter = workspaceEnvStatusSetter;
	if (!setter) return;
	try {
		void setWorkspaceEnvStatus(setter);
	} catch (error) {
		logToFile(
			"[workspace-disk]",
			"the row of the workspace could not be published:",
			oneLineError(error),
		);
	}
}

/**
 * The automatic setup of the Codex bridge, as the fallback of the install.
 *
 * The install hook of the package registers the bridge when the package is
 * installed. A machine whose Codex was missing at that moment is covered by
 * the next launch of Pi: the check runs in the background, once per
 * process, and the session never waits for it.
 *
 * The check never fails the session. The script itself exits with 0 in
 * every case, and a failure of the check is only written to the local log.
 */
const codexAutosetup = createCodexAutosetupScheduler({
	// The check runs in a child process: the Codex commands of the script
	// are slow, and the main thread of Pi must keep serving the session.
	run: createCodexAutosetupChildRunner(),
	log: (message) => logToFile("[codex-autosetup]", message),
	notify: (message) => activeExtensionContext?.ui.notify(message, "info"),
});
