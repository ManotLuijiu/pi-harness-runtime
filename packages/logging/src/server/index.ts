/**
 * Server side of the logging pipeline.
 *
 * The server is the only component that writes to the archive: clients ship
 * batches to the ingest endpoint, the server derives the tenant from the
 * credential, queues the batch durably and a worker uploads it.
 */

export {
	DEFAULT_TENANT_ID,
	LOG_ADMIN_SCOPE,
	LOG_READ_SCOPE,
	LOG_WRITE_SCOPE,
	LogCredentialStore,
	hashToken,
	readBearerToken,
} from "./credentials.js";
export type {
	AuthenticatedCredential,
	CredentialFilters,
	IssueCredentialOptions,
	IssuedCredential,
	LogCredential,
	LogCredentialStoreOptions,
} from "./credentials.js";

export {
	DEFAULT_INVITATION_TTL_SECONDS,
	PAIRING_INVITATIONS_FILE,
	PairingInvitationStore,
	generateInvitationId,
	generateInvitationSecret,
	hashInvitationSecret,
} from "./pairing.js";
export type {
	IssuedInvitation,
	IssueInvitationOptions,
	PairingInvitation,
	PairingInvitationFile,
	PairingInvitationStoreOptions,
	RedeemFailure,
	RedeemResult,
} from "./pairing.js";

export { LogOutbox, outboxKey, safeSegment } from "./outbox.js";
export type {
	EnqueueResult,
	LogOutboxOptions,
	OutboxBatch,
	OutboxEntry,
	OutboxStats,
} from "./outbox.js";

export { LogOutboxWorker } from "./outbox-worker.js";
export type { LogOutboxWorkerOptions, WorkerRunResult } from "./outbox-worker.js";

export { ReceiverRetentionWorker, createReceiverStores } from "./receiver.js";
export type {
	ReceiverPaths,
	ReceiverRetentionWorkerOptions,
	ReceiverStores,
} from "./receiver.js";

export { LogIndexStore } from "./index-store.js";
export type {
	LogIndexEntry,
	LogIndexStoreOptions,
	LogQueryParams,
	LogQueryResult,
} from "./index-store.js";

export { serverObjectKey } from "./keys.js";
export type { ObjectKeyInput } from "./keys.js";

export { LogIngestService } from "./service.js";
export type {
	IngestFailure,
	IngestResult,
	IngestSuccess,
	LogIngestServiceOptions,
	QuerySuccess,
} from "./service.js";

export { createLogHttpHandler } from "./http.js";
export type { LogHttpHandler, LogHttpOptions } from "./http.js";

export {
	DEFAULT_SERVER_RETENTION,
	appendBoundedLine,
	countLines,
	pruneLogDirectory,
	pruneLogDirectoryThrottled,
	resolveServerRetention,
	trimLogFile,
	trimLogFileToEntries,
} from "./retention.js";
export type {
	RetentionResult,
	ServerRetentionLimits,
} from "./retention.js";

export { IncidentStore } from "./incident-store.js";
export type {
	IncidentQueryParams,
	IncidentQueryResult,
	IncidentStoreOptions,
} from "./incident-store.js";

export {
	INCIDENT_COLLECTION_NAME,
	IncidentQdrantWriter,
	incidentPointId,
	incidentVector,
	tenantFilter,
	toIncidentPayload,
} from "./incident-qdrant.js";
export type {
	IncidentPayload,
	IncidentPoint,
	QdrantLike,
} from "./incident-qdrant.js";
