/**
 * The reminder of the task list.
 *
 * The reminder asks the agent to record the work of a request. It is sent
 * once per request: a second reminder of the same work arrives as a new
 * request of the work, and the list of the session fills with the copies.
 */
import { test, expect } from "bun:test";
import { TaskIntakeController } from "../src/task-intake.js";

/** A controller that records the reminders it dispatches. */
function controllerWith(
	dispatched: string[],
	generation?: () => number | undefined,
): TaskIntakeController {
	return new TaskIntakeController({
		providers: [],
		dispatch: async (content: string) => {
			dispatched.push(content);
		},
		requestGeneration: generation,
	});
}

test("the reminder of a request is sent once", async () => {
	const dispatched: string[] = [];
	const controller = controllerWith(dispatched, () => 7);
	await controller.requestCapture("fix the phase of the workflow");
	await controller.requestCapture("fix the phase of the workflow");
	expect(dispatched.length).toBe(1);
});

test("a new request of the human is reminded again", async () => {
	const dispatched: string[] = [];
	let generation = 1;
	const controller = controllerWith(dispatched, () => generation);
	await controller.requestCapture("fix the phase of the workflow");
	generation = 2;
	await controller.requestCapture("fix the phase of the workflow");
	expect(dispatched.length).toBe(2);
});

test("another work of the same request is reminded", async () => {
	const dispatched: string[] = [];
	const controller = controllerWith(dispatched, () => 7);
	await controller.requestCapture("fix the phase of the workflow");
	await controller.requestCapture("and write the tests for it");
	expect(dispatched.length).toBe(2);
});

test("without a known request every reminder is sent", async () => {
	const dispatched: string[] = [];
	const controller = controllerWith(dispatched);
	await controller.requestCapture("fix the phase of the workflow");
	await controller.requestCapture("fix the phase of the workflow");
	expect(dispatched.length).toBe(2);
});

test("a reminder that could not be sent is sent again", async () => {
	const dispatched: string[] = [];
	let failures = 1;
	const controller = new TaskIntakeController({
		providers: [],
		dispatch: async (content: string) => {
			if (failures > 0) {
				failures -= 1;
				throw new Error("the channel is closed");
			}
			dispatched.push(content);
		},
		requestGeneration: () => 7,
	});

	// The first attempt fails: the request must keep its reminder.
	await expect(
		controller.requestCapture("fix the phase of the workflow"),
	).rejects.toThrow("the channel is closed");
	expect(dispatched.length).toBe(0);

	// The next attempt of the same request sends it.
	await controller.requestCapture("fix the phase of the workflow");
	expect(dispatched.length).toBe(1);

	// A reminder that was sent is not sent twice.
	await controller.requestCapture("fix the phase of the workflow");
	expect(dispatched.length).toBe(1);
});

/**
 * The coverage of the request.
 *
 * The completed work of a request proves that the work was recorded. The
 * completed work of an earlier request proves nothing, and an unknown
 * coverage is neither a recorded work nor a missing one.
 */

/** A snapshot of the task list. */
function snapshotWith(
	items: Array<{ id: number; subject: string; status: string }>,
) {
	return { getSnapshot: async () => ({ items }) };
}

test("the completed work of the request needs no capture", async () => {
	const dispatched: string[] = [];
	const controller = controllerWith(dispatched, () => 7);
	const result = await controller.evaluateWithTodos(
		"Please fix the startup parsing",
		snapshotWith([
			{ id: 3, subject: "Fix the startup parsing", status: "completed" },
		]),
		{ missingSteps: [], itemIds: [3] },
	);
	expect(result.actionable).toBe(false);
	expect(result.action).toBe("skip");
	expect(result.coverageUnknown).toBeUndefined();
});

test("the completed work of an earlier request does not cover this one", async () => {
	const dispatched: string[] = [];
	const controller = controllerWith(dispatched, () => 7);
	const result = await controller.evaluateWithTodos(
		"Please fix the startup parsing",
		snapshotWith([
			{ id: 3, subject: "Fix the startup parsing", status: "completed" },
		]),
		{ missingSteps: ["Fix the startup parsing"], itemIds: [] },
	);
	expect(result.actionable).toBe(true);
	expect(result.action).toBe("create");
});

test("an unknown coverage creates nothing", async () => {
	const dispatched: string[] = [];
	const controller = controllerWith(dispatched, () => 7);
	const result = await controller.evaluateWithTodos(
		"Please fix the startup parsing",
		snapshotWith([]),
		null,
	);
	expect(result.actionable).toBe(false);
	expect(result.action).toBe("skip");
	expect(result.coverageUnknown).toBe(true);
});

test("the advisory names the missing steps and not the whole request", async () => {
	const dispatched: string[] = [];
	const controller = controllerWith(dispatched, () => 7);
	await controller.requestCapture("Please fix the startup parsing", {
		customType: "harness:task-capture",
		coverage: {
			missingSteps: ["Fix the startup parsing", "Write the test for it"],
			itemIds: [7],
		},
		reference: "Please fix the startup parsing",
	});
	expect(dispatched.length).toBe(1);
	const advisory = dispatched[0];
	expect(advisory).toContain("Fix the startup parsing");
	expect(advisory).toContain("Write the test for it");
	expect(advisory).toContain("#7");
	expect(advisory).toContain("Please record the work of this request in the task list");
	expect(advisory.length).toBeLessThan(2000);
});

test("the advisory stays bounded with a long diff payload", async () => {
	const dispatched: string[] = [];
	const controller = controllerWith(dispatched, () => 7);
	const diff = Array.from(
		{ length: 600 },
		(_, index) => `+ diff --git a/file-${index}.ts b/file-${index}.ts`,
	).join("\n");
	await controller.requestCapture(`Please fix the startup parsing\n${diff}`, {
		coverage: { missingSteps: ["Fix the startup parsing"], itemIds: [] },
	});
	expect(dispatched.length).toBe(1);
	const advisory = dispatched[0];
	expect(advisory.length).toBeLessThan(2000);
	expect(advisory).not.toContain("diff --git");
});

test("the advisory counts the steps that it does not name", async () => {
	const dispatched: string[] = [];
	const controller = controllerWith(dispatched, () => 7);
	const steps = Array.from({ length: 14 }, (_, index) => `Step ${index}`);
	await controller.requestCapture("Please fix the startup parsing", {
		coverage: { missingSteps: steps, itemIds: [] },
	});
	const advisory = dispatched[0];
	expect(advisory).toContain("(14)");
	expect(advisory).toContain("and 4 more steps");
});

test("the reminder of a captured request is keyed by the captured generation", async () => {
	const dispatched: string[] = [];
	const controller = controllerWith(dispatched, () => 5);
	// The capture was decided for the request 4, and the request that runs
	// now is the request 5: the reminder belongs to the request 4.
	await controller.requestCapture("fix the phase of the workflow", {
		generation: 4,
	});
	// The reminder of the request that runs now is still owed.
	await controller.requestCapture("fix the phase of the workflow");
	expect(dispatched.length).toBe(2);
	// The same captured request is reminded once.
	await controller.requestCapture("fix the phase of the workflow", {
		generation: 4,
	});
	await controller.requestCapture("fix the phase of the workflow");
	expect(dispatched.length).toBe(2);
});

test("the dispatch of a capture carries the request that was captured", async () => {
	const dispatched: Array<{
		content: string;
		generation?: number | undefined;
		session?: string | undefined;
	}> = [];
	const controller = new TaskIntakeController({
		providers: [],
		dispatch: async (
			content: string,
			options?: { generation?: number | undefined; session?: string | undefined },
		) => {
			dispatched.push({
				content,
				generation: options?.generation,
				session: options?.session,
			});
		},
		requestGeneration: () => 5,
	});
	await controller.requestCapture("fix the phase of the workflow", {
		generation: 4,
		session: "session-a",
	});
	expect(dispatched.length).toBe(1);
	expect(dispatched[0].generation).toBe(4);
	expect(dispatched[0].session).toBe("session-a");
});
