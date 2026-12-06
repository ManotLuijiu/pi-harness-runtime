/**
 * The entries of the metadata index.
 *
 * The index holds metadata and never content: a prompt, a response or the
 * output of a command never enters it. The builder of the entries lives
 * here, so the append and the rebuild can never disagree about what an
 * entry of a batch looks like.
 */
/**
 * The index entries of a batch.
 *
 * One entry per record of the batch. The entries carry no message text:
 * they are metadata, and the query never returns content.
 */
export function indexEntries(batch, r2Key) {
    const entries = [];
    if (!Array.isArray(batch.records) || batch.records.length === 0)
        return entries;
    for (const record of batch.records) {
        const entry = {
            tenantId: batch.tenantId,
            installationId: batch.installationId,
            ts: record.ts,
            level: record.level,
            source: record.source,
            event: record.event,
            batchId: batch.batchId,
        };
        if (batch.sessionId)
            entry.sessionId = batch.sessionId;
        else if (record.sessionId)
            entry.sessionId = record.sessionId;
        if (batch.project)
            entry.project = batch.project;
        if (r2Key)
            entry.r2Key = r2Key;
        entries.push(entry);
    }
    return entries;
}
/**
 * The identity of a batch in the index.
 *
 * The batch id alone is not enough: two machines of a tenant may use the
 * same batch id, and their entries are different.
 */
export function batchKey(installationId, batchId) {
    return `${installationId ?? ""}|${batchId ?? ""}`;
}
//# sourceMappingURL=index-entries.js.map