/**
 * The proxy that loses one acknowledgement.
 *
 * It forwards every request to the receiver, but the FIRST answer of a
 * `POST /api/logs` never reaches the client: the socket is closed without
 * an answer. The receiver has taken the batch, the client cannot know it,
 * and the armed retry of the client posts the same batch again. The views
 * of the receiver have to stay at one entry for that batch.
 *
 * It runs on the target with Bun and the `node:http` module of Bun.
 */
import { createServer, request as httpRequest } from "node:http";
import { writeFileSync } from "node:fs";

const listen = Number.parseInt(process.env.PROXY_PORT || "18098", 10);
const target = process.env.PROXY_TARGET || "http://127.0.0.1:18099";
const statsFile = process.env.PROXY_STATS || "/tmp/drop-ack-proxy.stats";

/** Writes a line of the report of the proxy. */
function report(line: string): void {
	process.stdout.write(`[DropAck] ${line}\n`);
}

let dropped = 0;

// The proxy has to survive a faulty request: a crash would look like an
// outage of the receiver and would hide the behaviour under test.
process.on("uncaughtException", (error: Error) => {
	report(`the proxy caught an error: ${error.message}`);
});

const server = createServer((req, res) => {
	const chunks: Buffer[] = [];
	req.on("data", (chunk: Buffer) => chunks.push(chunk));
	req.on("end", () => {
		const body = Buffer.concat(chunks);
		const path = req.url ?? "/";
		const isIngest = req.method === "POST" && path.startsWith("/api/logs");

		// The headers of the client are forwarded, but the ones that
		// belong to the connection of the client are not: the upstream
		// request has its own host and its own length.
		const headers: Record<string, string> = {};
		for (const [key, value] of Object.entries(req.headers)) {
			if (value === undefined) continue;
			if (key === "host" || key === "connection") continue;
			if (key === "content-length" || key === "transfer-encoding") continue;
			headers[key] = Array.isArray(value) ? value.join(", ") : value;
		}
		headers["content-length"] = String(body.length);

		const upstream = httpRequest(
			`${target}${path}`,
			{
				method: req.method,
				headers,
			},
			(upstreamResponse) => {
				const parts: Buffer[] = [];
				upstreamResponse.on("data", (chunk: Buffer) => parts.push(chunk));
				upstreamResponse.on("end", () => {
					const payload = Buffer.concat(parts);
					if (isIngest && dropped === 0) {
						dropped += 1;
						writeFileSync(statsFile, `dropped=${dropped}\n`);
						// The acknowledgement is lost: the socket of the
						// client is closed without an answer.
						res.socket?.destroy();
						return;
					}
					res.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
					res.end(payload);
				});
			},
		);
		upstream.on("error", (error: Error) => {
			res.writeHead(502, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: { code: "upstream_error", message: error.message } }));
		});
		if (body.length > 0) upstream.write(body);
		upstream.end();
	});
});

server.listen(listen, "127.0.0.1", () => {
	report(`the proxy listens on 127.0.0.1:${listen} and drops the first answer of ${target}/api/logs`);
});
