# Ontology Anything pilot

A local, opt-in pilot that asks one question: does an extracted knowledge
graph make the answers of the context compiler better, correctly cited, and
free of new unsupported claims?

Everything the pilot needs lives in this folder and in the package. Nothing
is written into the knowledge store of the harness, no credential is stored
in the repository, and the pilot can be deleted without a trace.

## The pinned CLI

The pilot never discovers the CLI: the path is given by the caller, and the
version and the contract of the output are checked before anything is
admitted.

| Fact                    | Value                                                                 |
| ----------------------- | --------------------------------------------------------------------- |
| Name                    | `ontology-anything`                                                   |
| Version                 | `0.1.0`                                                               |
| Output contract         | `ontology-anything-property-graph`                                    |
| Contract version        | `1.2`                                                                 |
| Default path            | `~/.pi-harness-runtime/pilot/ontology-anything/bin/ontology-anything` |
| Binary SHA-256          | `5ffba2b9e19074ab3f6bdadfe5ce1677229a18268064a481e1fd678c54a75eff`    |
| Release tarball SHA-256 | `7daccc1b2a466e73023b76978c584f3bbfd401267f955da53988951c4ff6a72f`    |

A run that reports another version, another contract or another contract
version is refused with a short reason; the pilot does not fall back to an
unpinned binary.

```bash
sha256sum ~/.pi-harness-runtime/pilot/ontology-anything/bin/ontology-anything
~/.pi-harness-runtime/pilot/ontology-anything/bin/ontology-anything --version
```

## The invocation

The pilot has four entry points.

```bash
# The extraction, the validation and the lookup of one entity.
bun packages/context-compiler/src/run-ontology-pilot.ts --query INC-17

# The evaluation: the twenty labelled questions, answered twice.
bun packages/context-compiler/src/run-ontology-evaluation.ts \
  --answerer model --repeat 3 --out ~/.pi-harness-runtime/pilot/ontology-anything/runs/model-3x.json

# The blinded review: the packet for the reviewer, and the verdict.
bun packages/context-compiler/src/run-ontology-review.ts build \
  --artifact ~/.pi-harness-runtime/pilot/ontology-anything/runs/model-3x.json \
  --out ~/.pi-harness-runtime/pilot/ontology-anything/review
bun packages/context-compiler/src/run-ontology-review.ts apply \
  --artifact ~/.pi-harness-runtime/pilot/ontology-anything/runs/model-3x.json \
  --key ~/.pi-harness-runtime/pilot/ontology-anything/review/key.json \
  --judgments ~/.pi-harness-runtime/pilot/ontology-anything/review/judgments.json \
  --out ~/.pi-harness-runtime/pilot/ontology-anything/review/review.json

# The result section of this document, written from the score artifact.
bun packages/context-compiler/src/run-ontology-report.ts \
  --artifact ~/.pi-harness-runtime/pilot/ontology-anything/runs/model-3x.json \
  --review ~/.pi-harness-runtime/pilot/ontology-anything/review/review.json
```

| Flag            | Meaning                                                                    |
| --------------- | -------------------------------------------------------------------------- |
| --cli PATH      | The pinned binary.                                                         |
| --corpus DIR    | The root of the corpus.                                                    |
| --budget N      | The total context budget of both arms. Default `8000`.                     |
| --repeat N      | How many times every arm answers every question. Default `3`.              |
| --answerer NAME | `model` for the answer model, `extractive` for the deterministic fallback. |
| --revision NAME | The revision of the exports, for example `rev2`.                           |
| --out FILE      | Where the score artifact is written.                                       |

The entry point of the pilot takes the same flags and adds `--query ID`
(the entity of the relationship lookup), `--raw` (run with the raw documents
only), `--state FILE` (the file that holds the fact ids of the last run) and
`--help`.

The entry point of the report takes `--artifact FILE` (the score artifact of
a run) and `--readme FILE` (the document to write, default this file). It
writes the two sections that the markers of the document name (the result
section and the worked example) and refuses a document that has no such
section, so that the numbers of the document and the numbers of the verdict
are always the same.

The model answerer reads its credential from the key file of the harness
(`PI_ONTOLOGY_PILOT_KEY_FILE`, default
`~/.pi-harness-runtime/keys/minimax-api-key.txt`) and falls back to the agent
store. The credential is never written into an artifact or into the
repository. The endpoint is the Anthropic-compatible one of the model, and
the model is `MiniMax-M2.7`.

## The schema

`corpus/schema.yaml` names the types the pilot admits. A fact of a type
that the schema does not name stays out, and so does a relation that points
at an entity the graph does not contain.

```yaml
entity_types:
  - name: Incident
    keys: [incident_id]
  - name: Component
    keys: [component_id]
  - name: Runbook
    keys: [runbook_id]
relation_types:
  - {name: AFFECTS, source: Incident, target: Component}
  - {name: COVERS, source: Component, target: Runbook}
```

The corpus holds the tables of the exports (`exports/*.csv`), the documents
of the incidents, runbooks, postmortems, notes and an archive
(`docs/**/*.md`) and the twenty labelled questions (`questions.json`).

## The limits

The extraction is bounded on every side.

| Limit                     | Value                                           |
| ------------------------- | ----------------------------------------------- |
| Deadline of the whole run | 60,000 ms, absolute and monotonic               |
| Output of one CLI call    | 8 MiB, the bytes beyond the cap are counted     |
| Input files of one run    | 64                                              |
| Size of one input file    | 2 MiB                                           |
| Calls at the same time    | 1                                               |
| Environment               | minimal, no credential, no network of the shell |
| Schema mode               | strict                                          |
| Mode                      | offline                                         |
| Output format             | `property_graph`                                |

A run that passes the deadline, writes too much, fails, or answers with the
wrong contract returns a short reason instead of hanging. The child runs in
its own process group, and the group is ended and reaped by the pilot, so a
run that hangs leaves nothing behind.

## The output shape

The CLI answers with the `property_graph` contract: a `meta` section with
the contract and its version, a `schema` section, `entities` and `relations`
with their provenance, and `held` for the facts the extractor keeps back.

The pilot turns a fact into a context candidate of the existing compiler:

```json
{
  "id": "oa-fact-f_05592efa59682ba4",
  "kind": "okf_concept",
  "source": "exports/incidents.csv",
  "priority": 0,
  "required": false,
  "trust": "generated"
}
```

The facts are optional candidates of the lowest priority: the compiler may
leave them out, and the answer never depends on them. The source path, the
character range, the line range and the quoted evidence stay in the
candidate, so every generated statement keeps the citation of the row it
came from.

## The rubric

Both arms are scored with the same labels, and a claim of a label names
every entity of the claim, so that a passage which names one part of a
relation cannot carry it.

An answer of an answerable question is **correct** when

- the answer names every keyword of the claim,
- no clause of the answer denies the claim,
- a cited block of an allowed source carries the whole claim, and
- every citation names a block that exists and a source that the claims
  allow.

A citation id that names no block is counted as a wrong citation, and a
passage that carries only one keyword of the claim does not support it. A
citation to a block of a source that the claims of the question do not allow
is counted as a wrong citation as well, even when the passage carries the
claim: the score asks for the sources of the label, the blinded review asks
whether the passage states the claim. The report also counts the unsupported
claims, the contradicted claims, the missing citations and the wrong
citations, so a wrong answer is never only "wrong".

An answer of an unanswerable question is **false** when it names a concrete
answer or when it does not say that the answer is not documented.

## The blinded review

The automatic score cannot see a claim that names no entity: an answer like
`INC-19 affected CMP-4. The Moon team owns it.` carries a claim in its
second sentence that a keyword check cannot see. The pilot therefore asks a
second opinion before it adopts anything.

The review runs in three steps.

1. `run-ontology-review.ts build` writes the **packet**: the twenty
   questions, every claim of every question, the answers of every group and
   the cited passage of every citation with its source and its lines. The
   groups are shuffled with a fixed seed and carry a neutral id, so the
   packet names no arm: the reviewer reads the answers without the label of
   the group, and the arm of every group stays in the **key**, a separate
   file. The content of a passage can still show which arm it came from,
   because the arm with the facts receives the extracted facts. The packet
   also carries its **identity**: a fingerprint of its groups with their
   neutral ids, their claims and their cited passages.
2. The reviewer judges every answer claim by claim and writes the
   **judgments**: one line per answer with the group, the index, the state
   of every claim (`supported`, `unsupported` or `absent`) and the material
   claims that no cited passage carries. The file names the packet it
   belongs to, so the judgments of one shuffle cannot be read against the
   groups of another one. A claim is supported when a cited
   passage of the group states it; a claim that names no entity is judged
   against the meaning of the passage, not against a keyword list. The
   judgments of a group have to cover every answer of the group: a group
   with fewer judgments is reported and is not counted. Exactly one
   judgment per answer is needed, so an index outside the group does not
   cover an answer of it, and the claim ids of a judgment have to be the
   claims of the question: a judgment with an empty claim map cannot
   support an answer to an answerable question.
3. `run-ontology-review.ts apply` reads the judgments and the key and
   writes the **verdict**: the correctly cited questions of each arm, the
   gain, and the recommendation of the pilot. The key has to belong to the
   artifact, so a key of another run is refused, and the judgments have to
   name the packet of the run, so the judgments of another shuffle are
   refused before anything is scored. The binding covers the threshold and
   the automatic decision as well: a run with another required gain is
   another run, and its verdict has to be computed again. A review that
   does not cover every answer of every group is **inconclusive**: it can
   never approve the pilot, whatever its gain is.

The pilot adopts only when the automatic score and the blinded review agree
and both reach the threshold. When they disagree, the pilot stays
experimental and the section of the result names both gains.

The automatic score alone never publishes a verdict: without a review the
section of the result names it provisional, and with a review the command
refuses a review file that does not belong to the artifact, so a verdict of
another run cannot be published with this one.

The artifacts of the review live next to the packet:

| Artifact                     | Path                                                             |
| ---------------------------- | ---------------------------------------------------------------- |
| The packet of the reviewer   | `~/.pi-harness-runtime/pilot/ontology-anything/review/packet.json` |
| The key of the arms          | `~/.pi-harness-runtime/pilot/ontology-anything/review/key.json`  |
| The judgments of the reviewer | `~/.pi-harness-runtime/pilot/ontology-anything/review/judgments.json` |
| The verdict of the review    | `~/.pi-harness-runtime/pilot/ontology-anything/review/review.json` |

## The artifacts

| Artifact                            | Path                                                                                             |
| ----------------------------------- | ------------------------------------------------------------------------------------------------ |
| The fact ids of the last run        | `~/.pi-harness-runtime/pilot/ontology-anything/state.json`                                       |
| The score artifact of an evaluation | the `--out` path, for example `~/.pi-harness-runtime/pilot/ontology-anything/runs/model-3x.json` |

The artifacts hold the questions, the answers, the scores and the counts.
They hold no credential.

## A worked example

```bash
$ bun packages/context-compiler/src/run-ontology-pilot.ts --query INC-17
[ontology-pilot] corpus: .../packages/context-compiler/pilot/ontology-anything/corpus
[P] facts: 24 admitted, 1 excluded
[P] lookup: key INC-17 -> 2 hops, 5 facts
[P] compiled: 24 items, 1834 tokens, 0 omitted
[P] timings: extraction 29 ms, compile 3 ms
[I] excluded ambiguous_merge: entity component_8ff2f0b63f21 merges the rows CMP-1, CMP-2 that share the display name Checkout API; the ids stay distinct (exports/components-ambiguous.csv)
```

The five facts are the incident `INC-17`, the component `CMP-1`, the
runbook `RB-01`, the relation `INC-17 AFFECTS CMP-1` and the relation
`CMP-1 COVERS RB-01`. The excluded fact is the component that carries the
display name `Checkout API` in two rows at once; the validator names it and
the run continues.

```bash
$ bun packages/context-compiler/src/run-ontology-evaluation.ts --answerer model --repeat 3
<!-- ontology-example:start -->
[ontology-evaluation] answerer: model
[ontology-evaluation] extraction: ok, 24 facts, 1 excluded, 29 ms
[raw] correctly cited: 14/20 (answered with support: 18/20, repetitions: 3, per repetition: 12, 14, 15)
[raw] unsupported claims: 9
[raw] missing citations: 1
[raw] wrong citations: 9
[raw] false answers to unanswerable questions: 1
[raw] context tokens: 32640
[raw] model calls: 60
[raw] cost: $0.008926
[facts] correctly cited: 16/20 (answered with support: 19/20, repetitions: 3, per repetition: 15, 15, 15)
[facts] unsupported claims: 10
[facts] missing citations: 1
[facts] wrong citations: 5
[facts] false answers to unanswerable questions: 0
[facts] context tokens: 53540
[facts] model calls: 60
[facts] cost: $0.008633
[ontology-evaluation] gain: 2 (needed 3), unsupported ok: false, false answers ok: true
[ontology-evaluation] automatic recommendation: keep_experimental (provisional: the final recommendation of the pilot comes from the blinded review of the same run)
<!-- ontology-example:end -->
```

## The result of the pilot

<!-- ontology-result:start -->
The threshold of the plan asks for 3 more correctly cited answers out of 20, with no rise in unsupported claims and no rise in false answers to the unanswerable questions.

| Measure                                 | Raw documents | With facts |
| --------------------------------------- | ------------- | ---------- |
| Correctly cited answers                 | 14/20         | 16/20      |
| Answers with support                    | 18/20         | 19/20      |
| Unsupported claims                      | 9             | 10         |
| Contradicted claims                     | 4             | 2          |
| Missing citations                       | 1             | 1          |
| Wrong citations                         | 9             | 5          |
| False answers to unanswerable questions | 1             | 0          |
| Context tokens                          | 32,640        | 53,540     |
| Model calls                             | 60            | 60         |
| Cost                                    | $0.008926     | $0.008633  |

The answerer was the model answerer, every arm answered every question 3 times, and the correctly cited answers of the repetitions were 12, 14, 15 for the raw arm and 15, 15, 15 for the arm with the facts. The extraction produced 24 facts in 29 ms and excluded 1.

The gain is 2 answers against the 3 the plan asks for.

A reviewer then judged the same answers claim by claim against their cited passages, without the label of the group: the packet names no arm and the groups are shuffled. The content of a passage can still show which arm it came from, because the arm with the facts receives the extracted facts. 120 answers of 20 questions were judged, and the review found 20 of 20 correctly cited questions in the raw arm and 20 of 20 in the arm with the facts, a gain of 0 against the 3 the plan asks for. The automatic score counts more strictly than the review, because it also requires that every cited block is a source the question allows and that every material clause of the answer is carried, so the two counts differ; the verdict is the same.

The pilot adopts only when the automatic score and the blinded review agree, and neither of them does: the metric did not reach the threshold (gain 2, needed 3); the review did not reach the threshold (gain 0, needed 3). The recommendation of the pilot is **keep experimental**.
<!-- ontology-result:end -->

The variance of the model is about two answers: one single repetition of the
same corpus measured a gain of 3 and the verdict `adopt`. The plan therefore
asks for three repetitions and a majority, and the run above is such a
majority. Two independent runs of the repaired pilot measured a gain of 1 and
a gain of 0, so the facts of the extraction did not pay for the context they
cost.

The table above is the whole comparison. Both arms received the same
documents and the same rows of the exports, and only the arm with the facts
received the generated facts, so the difference between the two is the value
of the extraction and not a difference of the files. The numbers are written
by `bun packages/context-compiler/src/run-ontology-report.ts --artifact
<path to the score artifact>`, so this section always reports the artifact
that the verdict was taken from.

## What the pilot does not do

- It writes nothing into the knowledge store of the harness and nothing
  outside the folder of the pilot.
- It stores no credential and no answer content in the repository.
- It never calls the CLI without a pinned version, a pinned contract and a
  schema.
- It never admits a fact without a source location and a quote.
