#!/usr/bin/env node
/** The flags of one invocation. */
interface Flags {
    command: string;
    sub: string;
    values: Record<string, string>;
}
/** Parse the flags of one invocation. */
export declare function parseFlags(argv: string[]): Flags;
/** Run the command line. */
export declare function main(argv: string[]): Promise<number>;
export {};
//# sourceMappingURL=run-logging.d.ts.map