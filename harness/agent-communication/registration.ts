/**
 * The registration of the consultations.
 *
 * The harness may consult a worker of another vendor. The registration
 * builds the runtime of the consultations, keeps the identity of the
 * session and gives the tools of the agent.
 *
 * The registration is off by default. A user who wants the consultation
 * switches it on with `PI_AGENT_COMMUNICATION=1`: the tools reach a CLI of
 * the machine and the answer of that CLI comes back into the session, and
 * a session that does not ask for that does not get it.
 */

import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { AgentCommunicationRuntime } from "./runtime.ts";
import type { ConsultJobEvent } from "./runtime.ts";
import { AuthorshipRegistry } from "./review/authorship.ts";
import { ReviewRuntime } from "./review/runtime.ts";
import { RoundStore } from "./review/rounds.ts";
import type { ReviewScopeReader } from "./review/runtime.ts";
import { writeReviewVerdictToGate, ownerReleaseOf, writeOwnerReleaseToGate } from "./review/gate.ts";
import { ReviewStore } from "./review/store.ts";
import { JobStore } from "./store.ts";
import type { AgentCommunicationToolOptions } from "./tools.ts";
import type { ConsultSender } from "./types.ts";
import { ReviewAutoStarter } from "./review/auto-starter.ts";
import { codeDigestOfCommit, codeDigestOfRepository } from "../code-digest.ts";
import { AgentEventEmitter } from "../agent-events.ts";
import { AvailabilityTracker } from "./review/availability.ts";
import { ReviewQueue } from "./review/queue.ts";
import {
	MAX_OPEN_UNREVIEWED_PUSHES,
	UnreviewedPushStore,
} from "./review/unreviewed.ts";
import { UnreviewedPushService } from "./review/unreviewed-push.ts";
import {
	OwnerReleaseService,
	OwnerReleaseStore,
} from "./review/owner-release.ts";
import { harnessRoot } from "../harness-root.ts";
import {
	changedFilesOfCommit,
	classifyChange,
	type ChangedFile,
	type RiskVerdict,
} from "./review/risk.ts";
import type {
	FinalRun,
	OpenWorkItem,
	SatisfactionValidation,
} from "./review/auto-start.ts";

/**
 * The switch of the consultation.
 */
export const AGENT_COMMUNICATION_ENV = "PI_AGENT_COMMUNICATION";

/**
 * The options of the registration.
 */
export interface AgentCommunicationRegistrationOptions {
	/** The canonical absolute path of the workspace of the session. */
	workspace: () => string;
	/** The id of the session, when the session has one. */
	sessionId: () => string | undefined;
	/** The log of the harness. */
	log?: (message: string) => void;
	/** The root of the store of the jobs. */
	root?: string;
	/** The runtime, for the tests. */
	runtime?: AgentCommunicationRuntime;
	/**
	 * The state of the task of the session.
	 *
	 * The review of a change needs to know what the task changed. The
	 * session reads it from the state of the workflow, and a session
	 * without a task has no review to ask for.
	 */
	scope?: ReviewScopeReader;
	/**
	 * The family of the model of the session.
	 *
	 * The family names the author of the change. A reviewer of the same
	 * family may not review it, and a session whose family is unknown
	 * says so in the review.
	 */
	sessionFamily?: () => string | undefined;
	/** The runtime of the reviews, for the tests. */
	review?: ReviewRuntime;
	/**
	 * The facts of the satisfaction of the writer.
	 *
	 * The review of a task starts by itself when the writer is satisfied
	 * with its own work. The session reads the facts of that check, and
	 * the registration turns them into the decision of the check and
	 * into the service that starts the review.
	 */
	satisfaction?: {
		/** The work items of the task that are still open. */
		openWorkItems: () => Promise<OpenWorkItem[]>;
		/** The state of the validation of the task. */
		validation: (taskId: string) => Promise<SatisfactionValidation>;
		/** The last run of the final tier of the task. */
		finalRun: (taskId: string) => Promise<FinalRun | undefined>;
		/** Whether a test or a subagent still runs. */
		running: () => boolean;
		/** The requirements of the task. */
		requirements: () => string | Promise<string>;
	};
	/**
	 * The owner of the row of a job.
	 *
	 * The owner shows the row while the worker answers and removes it when
	 * the job is over. A row that outlives its job is a lie.
	 */
	onJobStart?: (job: ConsultJobEvent) => void;
	onJobEnd?: (job: ConsultJobEvent) => void;
	/**
	 * The channels of the events of the work.
	 *
	 * A channel is a function that shows the event. A channel that fails
	 * does not stop the work: the event waits in the local file of the
	 * events, and it goes out when the channel is back.
	 */
	eventChannels?: readonly ((event: import("../agent-events.ts").AgentEvent) => void | Promise<void>)[];
	/**
	 * The project the events belong to.
	 */
	project?: string;
}

/**
 * The registration of the consultations.
 */
export interface AgentCommunicationRegistration {
	/** The runtime of the consultations. */
	runtime: AgentCommunicationRuntime;
	/** The options of the tools of the agent. */
	tools: AgentCommunicationToolOptions;
	/**
	 * The runtime of the outside reviews.
	 *
	 * It is nothing when the consultation is switched off: the review
	 * reaches a CLI of the machine, and the consultation is the switch.
	 */
	review?: ReviewRuntime;
	/**
	 * The service that starts the review when the writer is satisfied.
	 *
	 * It is nothing when the session does not read the facts of the
	 * satisfaction.
	 */
	autoStart?: ReviewAutoStarter;
	/**
	 * The records of the pushes that no reviewer saw.
	 *
	 * The records live outside the repository: a restart does not lose
	 * them, and a release waits while one of them is open.
	 */
	unreviewed?: UnreviewedPushStore;
	/**
	 * The verdict of the classifier of the risk of a change.
	 *
	 * The lists come from `origin/develop`: a change may not write the
	 * rules that judge it.
	 */
	classify?: (files: readonly ChangedFile[]) => RiskVerdict;
	/**
	 * The service of the pushes that no reviewer saw.
	 *
	 * The service decides and records. It never pushes: the caller that
	 * owns the commit pushes it and names the commit here.
	 */
	unreviewedPush?: UnreviewedPushService;
	/**
	 * The service of the pushes that the rule of the owner released.
	 *
	 * The service decides and records. It never pushes: the caller that
	 * owns the commit pushes it and names the commit here.
	 */
	ownerRelease?: OwnerReleaseService;
	/**
	 * The records of the pushes that the rule of the owner released.
	 */
	ownerReleases?: OwnerReleaseStore;
	/**
	 * Who the session is.
	 *
	 * The write lane asks the worker with the same sender as the tools.
	 */
	sender: () => ConsultSender;
	/** Stop every worker of the session. */
	stop: () => Promise<void>;
}

/**
 * The runtime of the reviews, or nothing.
 *
 * The service of an unreviewed push reads the runtime, and the runtime
 * holds the service: the reference is filled after the runtime exists.
 * A world that cannot read the runtime refuses the push instead of
 * guessing that nothing is open.
 */
function runtimeOf(
	review: ReviewRuntime | undefined,
): ReviewRuntime {
	if (!review) {
		throw new Error(
			"the runtime of the reviews is not there: the push of a change without a reviewer is refused",
		);
	}
	return review;
}

/**
 * Is the consultation switched on?
 */
export function agentCommunicationEnabled(
	env: Record<string, string | undefined> = process.env,
): boolean {
	const value = env[AGENT_COMMUNICATION_ENV];
	return value === "1" || value === "true";
}

/**
 * The canonical path of a workspace.
 *
 * The path of the session is canonical, so the worker of another vendor
 * looks at the same directory as the harness and not at a link to it.
 */
export function canonicalWorkspace(path: string): string {
	const value = (path ?? "").trim();
	if (value.length === 0) return process.cwd();
	try {
		return realpathSync(value);
	} catch {
		return value;
	}
}

/**
 * Register the consultations of the session.
 *
 * The registration is nothing when the consultation is switched off: no
 * runtime, no tools, no worker.
 */
export function registerAgentCommunication(
	options: AgentCommunicationRegistrationOptions,
): AgentCommunicationRegistration | undefined {
	if (!agentCommunicationEnabled()) return undefined;
	const root = harnessRoot({ root: options.root });
	const agentId = randomUUID();
	const runtime =
		options.runtime ??
		new AgentCommunicationRuntime({
			store: new JobStore(root),
			log: options.log,
			onJobStart: options.onJobStart,
			onJobEnd: options.onJobEnd,
		});
	const sender = (): ConsultSender => ({
		agentId,
		sessionId: options.sessionId() ?? "unknown-session",
		generation: 1,
	});
	// The events of the work: the rounds of the reviews are facts that
	// the channels of the machine show.
	const emitter = new AgentEventEmitter({
		project: options.project ?? "pi-harness-runtime",
		channels: options.eventChannels ?? [],
		spoolPath: join(root, "agent-events.ndjson"),
		log: options.log,
	});
	// The availability of the workers and the queue of the reviews that
	// could not run: both are files outside the repository, so a restart
	// does not lose them.
	const availability = new AvailabilityTracker();
	const queue = new ReviewQueue(root);
	// The records of the pushes that no reviewer saw: they live outside
	// the repository, and a release waits while one of them is open.
	const unreviewed = new UnreviewedPushStore(root);
	// The records of the pushes that the rule of the owner released:
	// they live outside the repository too, and they carry their own
	// kind, so that a push of the rule is never an approval.
	const ownerReleases = new OwnerReleaseStore(root);
	// The state of the rounds of the tasks: the runtime counts the
	// rounds of a task and the service of an unreviewed push reads the
	// verdict of Codex of the same task. One store, one state.
	const rounds = new RoundStore(root);
	// The runtime of the reviews. The service of an unreviewed push
	// reads the findings of the own reviewer and the decision of the
	// satisfaction, and both live in the runtime: the reference is
	// filled when the runtime exists.
	let reviewRuntime: ReviewRuntime | undefined = options.review;
	// The service of the pushes that no reviewer saw. It decides and it
	// records, and it never pushes: the caller that owns the commit
	// pushes it and names the commit.
	const unreviewedPush = new UnreviewedPushService({
		store: unreviewed,
		log: options.log,
		world: {
			// The validation of the todo: the run of the final tier and
			// the digest of the code it measured. The decision of the
			// satisfaction holds both, and it belongs to the task.
			validation: (todoId: string) => {
				const decision = runtimeOf(reviewRuntime).satisfactionOf(todoId);
				return {
					digest: decision?.validatedDigest ?? "",
					passed: decision?.validationPassed === true,
				};
			},
			// The digest of the code that would be pushed: the files the
			// repository has changed, in the same terms as the digest
			// that the ledger recorded.
			pushDigest: () =>
				codeDigestOfRepository(canonicalWorkspace(options.workspace())),
			// The digest of the code that a commit carries: the push
			// carries the tree of the commit, and the tree is not the
			// worktree.
			pushDigestOfCommit: (commit: string, paths: readonly string[]) =>
				codeDigestOfCommit(
					canonicalWorkspace(options.workspace()),
					commit,
					paths,
				),
			// The findings of the own reviewer of the writer that are
			// still open: they belong to the todo of the task.
			ownOpenFindings: (todoId: string) =>
				runtimeOf(reviewRuntime).openFindingsOf(todoId).length,
			// Whether Codex already asked for changes on this todo: the
			// verdict of the rounds of the task.
			codexRequestedChanges: (todoId: string) =>
				rounds.read(todoId).rounds.some(
					(round) => round.verdict === "changes_requested",
				),
			// The pushes that wait for the review of Codex. A state that
			// cannot be read is not an empty state: it refuses.
			openUnreviewedPushes: () => {
				const state = unreviewed.state();
				if (state.unreadable) return MAX_OPEN_UNREVIEWED_PUSHES;
				return state.open.length;
			},
			// The risk of the change: the lists come from
			// `origin/develop`.
			risk: (files: readonly ChangedFile[]) =>
				classifyChange(canonicalWorkspace(options.workspace()), files),
			// The availability of the reviewer, as the machine tracks
			// it: the authorization reads it when it decides, so a
			// caller cannot open the path while the reviewer is there.
			reviewerAvailability: () => {
				const state = availability.of("codex");
				return {
					unavailable: state?.unavailable === true,
					...(state?.detail ? { detail: state.detail } : {}),
					...(state?.backAt ? { backAt: state.backAt } : {}),
				};
			},
			// The files of the candidate commit, from Git relative to the
			// destination: the change that goes is the change of the
			// commit, and not the description of the caller.
			candidateFiles: (commit: string, target: string) =>
				changedFilesOfCommit(
					canonicalWorkspace(options.workspace()),
					commit,
					target,
				),
		},
	});
	// The service of a push that the rule of the owner released. It
	// reads the release of the task and the digest of the code that the
	// commit carries, and it records the push with its own kind.
	const ownerRelease = new OwnerReleaseService({
		store: ownerReleases,
		log: options.log,
		world: {
			// The release of the task: the rule of the owner released it
			// after the third round, and the record of the rounds holds
			// it.
			release: (taskId: string) => rounds.read(taskId).release,
			// The digest of the code that a commit carries: the push
			// carries the tree of the commit, and the tree is not the
			// worktree.
			pushDigestOfCommit: (commit: string, paths: readonly string[]) =>
				codeDigestOfCommit(
					canonicalWorkspace(options.workspace()),
					commit,
					paths,
				),
		},
	});
	// The reviews are part of the consultation: they reach the same CLIs
	// of the machine, and the same switch opens them.
	const review =
		options.review ??
		new ReviewRuntime({
			consult: runtime,
			store: new ReviewStore(root),
			authors: new AuthorshipRegistry(root),
			// The state of the rounds of the tasks: it counts the rounds
			// and refuses a fourth one.
			rounds,
			scope: options.scope ?? (() => undefined),
			// The digest of the code of the workspace: the decision of the
			// satisfaction is a fact of a moment, and the runtime refuses
			// a review of a code that changed after the decision.
			codeDigest: () =>
				codeDigestOfRepository(canonicalWorkspace(options.workspace())),
			// The workspace of the session: the file of the queue of the
			// reviews is shared by the sessions of the machine, so a
			// queued review of another workspace waits for its own
			// session.
			workspace: () => canonicalWorkspace(options.workspace()),
			sessionFamily: options.sessionFamily,
			log: options.log,
			// The verdict of the reviewer reaches the gate of the write
			// review: the code copies it, and the agent has no tool that
			// writes it.
			gate: (verdict, meta) => {
				// The scope of the review travels with the verdict: an
				// approval of a part of the task does not approve the
				// whole task. The writer of the gate is the production
				// one, so the tests of the gate read what the
				// registration writes.
				writeReviewVerdictToGate(options.workspace(), verdict, meta);
			},
			// A release by the rule of the owner reaches the gate of the
			// write review beside the verdict of the reviewer: it is
			// recorded as a release, and never as an approval.
			ownerRelease: (release) => {
				writeOwnerReleaseToGate(
					options.workspace(),
					ownerReleaseOf(release),
				);
			},
			// The gate of the satisfaction: a reviewer of another vendor
			// reads the change only after the writer is satisfied with
			// its own work.
			enforceSatisfaction: options.satisfaction !== undefined,
			// The events of the rounds go to the channels of the
			// machine. A channel that fails does not stop the work: the
			// event waits in the local file of the events.
			events: (event) =>
				emitter.send(event).then(() => undefined),
			// The availability of the workers: a worker that could not
			// run twice is not available, and the review waits in the
			// queue until the worker is back.
			availability,
			queue,
			// The rule of the owner for a time without the reviewer: the
			// runtime asks the service, and the service reads the world
			// of the moment.
			unreviewedPush,
		});
	reviewRuntime = review;
	// The service that starts the review by itself.
	const autoStart = options.satisfaction
		? new ReviewAutoStarter({
				review,
				workspace: () => canonicalWorkspace(options.workspace()),
				scope: () => {
					const source = options.scope?.();
					return source ? { taskId: source.taskId } : undefined;
				},
				sender,
				// The digest of the code now, in the same terms as the
				// digest that the ledger recorded: the same function over
				// the same paths.
				codeDigest: () => codeDigestOfRepository(canonicalWorkspace(options.workspace())),
				// The findings of the own reviewer of the task that are
				// still open: the runtime knows the rounds of the task.
				openFindings: (taskId: string) => review.openFindingsOf(taskId),
				...options.satisfaction,
			})
		: undefined;
	const tools: AgentCommunicationToolOptions = {
		runtime,
		sender,
		workspace: () => canonicalWorkspace(options.workspace()),
		// The status of a job shows the review of that job, when the job
		// is a review: the review is the answer of the job.
		review: {
			status: (jobId: string) => review.status(jobId),
		},
	};
	return {
		runtime,
		tools,
		review,
		/**
		 * The records of the pushes that no reviewer saw.
		 *
		 * The agent does not write the verdict of a review, and it does
		 * not decide the risk of a change: the machine does. The records
		 * of the pushes live outside the repository, so a restart does
		 * not lose them.
		 */
		unreviewed,
		/**
		 * The service of the pushes that no reviewer saw.
		 *
		 * The service decides and records, and it never pushes: the
		 * caller that owns the commit pushes it and names the commit.
		 */
		unreviewedPush,
		/**
		 * The records of the pushes that the rule of the owner
		 * released.
		 */
		ownerReleases,
		/**
		 * The service of the pushes that the rule of the owner
		 * released.
		 *
		 * The service decides and records, and it never pushes: the
		 * caller that owns the commit pushes it and names the commit.
		 */
		ownerRelease,
		/**
		 * The verdict of the classifier of the risk of a change.
		 *
		 * The lists come from `origin/develop`: a change may not write
		 * the rules that judge it.
		 */
		classify: (files: readonly ChangedFile[]) =>
			classifyChange(canonicalWorkspace(options.workspace()), files),
		/**
		 * The service that starts the review when the writer is
		 * satisfied. It is nothing when the session does not read the
		 * facts of the satisfaction.
		 */
		autoStart,
		sender,
		stop: async () => {
			await runtime.stop();
		},
	};
}
