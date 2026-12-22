/**
 * The receipts of the intake of a plan.
 *
 * A receipt is the durable proof that the work of a handoff was written
 * into the task list of the session. It exists for one reason: the session
 * may die between the write and the acknowledgement of the delivery, and
 * the next attempt must not write the work a second time.
 *
 * The receipt is a file under the plan-handoff home, so it survives a
 * restart of the session and a restart of the process. It is written only
 * after the list of the session proved the write, so a receipt always
 * stands for a todo that exists.
 *
 * The receipt is never the list: it names the todo that was written, and
 * the list stays the truth about the work itself.
 */

import {
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";

/**
 * The longest name of a receipt.
 */
const MAX_NAME_LENGTH = 200;

/**
 * The receipt of one written todo.
 */
export interface PlanIntakeReceipt {
	/** The handoff the todo belongs to. */
	handoffId: string;
	/** The id of the todo that was written. */
	todoId: number;
	/** The subject of the todo that was written. */
	subject: string;
	/** When the write happened. */
	writtenAt: string;
}

/**
 * Is the value a name that may be a file of the store?
 *
 * A name is never a path: a handoff id is a name, and a name with a
 * separator in it would leave the store.
 */
export function isReceiptName(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= MAX_NAME_LENGTH &&
		value !== "." &&
		value !== ".." &&
		!value.includes("/") &&
		!value.includes("\\") &&
		!value.includes("\0")
	);
}

/**
 * The receipts of the intake.
 *
 * The store holds one file per handoff, so a receipt is written once and
 * read without reading the receipts of the other handoffs.
 */
export class PlanIntakeReceiptStore {
	private readonly directory: string;

	constructor(directory: string) {
		this.directory = directory;
	}

	/**
	 * Write the receipt of a written todo.
	 *
	 * The write is atomic: the receipt is written to a temporary file and
	 * renamed, so a receipt is never half written.
	 */
	write(receipt: PlanIntakeReceipt): boolean {
		if (!isReceiptName(receipt.handoffId)) return false;
		if (!Number.isInteger(receipt.todoId) || receipt.todoId < 1) return false;
		try {
			mkdirSync(this.directory, { recursive: true });
			const file = join(this.directory, `${receipt.handoffId}.json`);
			const temporary = `${file}.${process.pid}.tmp`;
			writeFileSync(temporary, `${JSON.stringify(receipt, null, 2)}\n`, {
				mode: 0o600,
			});
			renameSync(temporary, file);
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * The receipt of a handoff, when there is one.
	 *
	 * A receipt that cannot be read is not a receipt: the caller decides
	 * what an unknown receipt means, because a receipt that was never
	 * written and a receipt that could not be read are different facts.
	 */
	read(handoffId: string): PlanIntakeReceipt | undefined {
		if (!isReceiptName(handoffId)) return undefined;
		try {
			const parsed: unknown = JSON.parse(
				readFileSync(join(this.directory, `${handoffId}.json`), "utf8"),
			);
			if (!parsed || typeof parsed !== "object") return undefined;
			const receipt = parsed as Partial<PlanIntakeReceipt>;
			if (receipt.handoffId !== handoffId) return undefined;
			if (typeof receipt.todoId !== "number" || receipt.todoId < 1) {
				return undefined;
			}
			if (typeof receipt.subject !== "string") return undefined;
			return {
				handoffId: receipt.handoffId,
				todoId: receipt.todoId,
				subject: receipt.subject,
				writtenAt:
					typeof receipt.writtenAt === "string" ? receipt.writtenAt : "",
			};
		} catch {
			return undefined;
		}
	}

	/**
	 * Every receipt of the store.
	 */
	list(): PlanIntakeReceipt[] {
		let names: string[];
		try {
			names = readdirSync(this.directory);
		} catch {
			return [];
		}
		const receipts: PlanIntakeReceipt[] = [];
		for (const name of names) {
			if (!name.endsWith(".json")) continue;
			const handoffId = name.slice(0, -".json".length);
			const receipt = this.read(handoffId);
			if (receipt) receipts.push(receipt);
		}
		return receipts;
	}
}
