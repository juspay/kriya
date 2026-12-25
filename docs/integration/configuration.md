# Configuration reference

Kriya accepts configuration through constructors and typed requests. It has no automatic
NODE_ENV configuration merge, database connection or environment-file discovery. See the public
TypeScript declarations for the complete option shapes.

## Runtime versus development requirements

| Component             | Required setup                                                                 |
| --------------------- | ------------------------------------------------------------------------------ |
| Browser engine/bridge | Modern ES2020-capable browser with a mounted DOM                               |
| Node coordinator      | Node 22 or later; injected TaskHost and TaskDecider                            |
| TypeSafe adapter      | Node-side credential callback; HTTPS endpoint and permitted model prefix       |
| Playwright template   | Caller-installed Playwright/Chromium, dedicated authenticated context          |
| Repository tooling    | Node 24.22.1 or a compatible newer release; pnpm; Python for MkDocs            |
| Production package    | html2canvas for screenshot implementation; no React/ReScript peer installation |

## Coordinator and request

`createTaskAgent({ host, decider, policy?, options? })` injects the boundaries. `options.run`
sets application defaults; `run(request)` can supply request-specific options. Resume only tightens
saved limits. Use `options.verifier`, `resolvers`, `onEvent`, `beforeExecute`, `checkpointKey` and
`consumeApproval` for application integrations. The beforeExecute hook receives a redacted command;
it is not an authorization substitute.

| Setting                                                           | Library default        | Meaning                                                                 |
| ----------------------------------------------------------------- | ---------------------- | ----------------------------------------------------------------------- |
| Confidence action / argument / commitment / completion            | 0.5 / 0.6 / 0.5 / 0.75 | Independent stage floors; not calibrated task accuracy                  |
| maxSteps / maxModelCalls / maxWallTimeMs                          | 25 / 150 / 300000      | Work and accumulated active-time budgets                                |
| maxStaleRetries / maxNoProgress                                   | 3 / 4                  | Bounded recovery; no blind mutation retry                               |
| maxUncertainEffects / maxPrematureDone                            | 1 / 2                  | Uncertain commitments block immediately regardless of the general limit |
| maxInvalidDecisions / maxRejectedCommands                         | 3 / 3                  | Unusable choices versus valid commands refused by the host              |
| maxDeciderFailures / maxHostFailures                              | 2 / 2                  | Consecutive boundary failures                                           |
| executionTimeoutMs / observeTimeoutMs                             | 8000 / 10000           | Coordinator action/observation bounds                                   |
| approvalTtlMs                                                     | 900000                 | Expiry of the concrete approval request                                 |
| settle quietMs / maxMs                                            | 150 / 2000             | DOM quiet wait with a hard ceiling, not a persistence proof             |
| includePageText / inputPreviews                                   | true / true            | Non-sensitive context projection; declarations can restrict exposure    |
| captureTrace / captureExchanges / captureProgressDiagnostics      | false / false / false  | Optional redacted diagnostics; can contain personal data                |
| allowRunLoss / allowUnverifiedLocation / allowUncertainCompletion | false / false / false  | Explicit escape hatches, not deployment fixes                           |
| requireGroundedCompletion                                         | false                  | When true, refuses a model-only completion basis                        |

Work budgets are checked before starting work; occurrence budgets block when their allowed count
is exceeded. Wall time accumulates across resume. Confidence/profile precedence is described in
the contract; resume never lowers stored floors. Run results expose effective floors when an
explicit confidence profile is configured.

## TypeSafe adapter

| Setting                                          | Default                                               |
| ------------------------------------------------ | ----------------------------------------------------- |
| endpoint / model                                 | `https://api.typesafe.ai/v1/systemone` / `jev-latest` |
| timeoutMs                                        | 20000 per HTTP attempt, joined to the caller signal   |
| maxRequestBytes / maxOptions / evidenceQuestions | 30000 / 60 / 2                                        |
| allowedModelPrefixes                             | `['jev-']`                                            |
| maxRetries / baseDelayMs / maxDelayMs            | 2 / 500 / 5000                                        |
| jitter / maxRetryAfterMs                         | 0.25 / 60000                                          |
| confirmCommitment / rotateOptions                | true / true                                           |
| captureProbabilities                             | false                                                 |
| explicitQuestions                                | false                                                 |
| completionClauseSplit                            | `'punctuation'`                                       |

Use `apiKey: () => process.env.TYPESAFE_API_KEY ?? ''` in Node. A custom `http` implementation is
trusted code: the request carries a credential callback, not an Authorization header. The default
sender attaches Authorization; adapter validation/redaction also consults the reader. Serializing
the request omits the callback, but executing it reveals the credential to that trusted code.
Never record response bodies or raw errors without your own privacy boundary.

Retries cover 408, 429, 5xx, network failures and attempt timeouts. Other 4xx, invalid responses
and caller cancellation are not retryable. One model-call counter is not one physical HTTP send:
confirmation and the bounded coordinator classifier retry can add sends. The conservative default
classifier composition is at most 12 physical attempts before cancellation/deadlines shorten it.
Use physical-send instrumentation for provider cost accounting.

`explicitQuestions: true` is an opt-in adapter and request-builder option. It adds a fixed question
to action-target choices and to requirement and validation value choices. The value question refers to
`state.focus`, ties a quantity to its own item, and can choose an offered KEEP_CURRENT. The target
question asks which target should act next, so an intermediate form step is not mistaken for
finishing the whole task. The text holds no page data, routes or selectors. Every request still
carries the full goal, and source references, privacy, confidence floors, policy, budgets and
completion gates stay binding. Completion questions are unchanged. Omitted or false keeps the
previous request bytes. The added text uses part of `maxRequestBytes`, so under byte pressure fewer
candidates may be offered; truncation is still reported. The flag must be an own boolean data
property; anything else is refused as `INVALID_CONFIGURATION` before any host, model or HTTP access.

`completionClauseSplit` (builder option `clauseSplit`) controls how a state-change goal is cut into
completion clauses. The default `'punctuation'` splits at sentence ends and commas. `'conjunction'`
also splits at a standalone, case-insensitive `and` outside straight or curly double quotes. Answer
goals are never split. The split is an explicit caller choice, not a provider default: an unquoted
noun phrase such as "bread and butter" can be cut in two. With `'conjunction'` and more than one
clause, the request also carries one required whole-goal question. It checks the combined outcome,
including quantities tied to their items and preserved constraints, and offers only SATISFIED,
NOT_SATISFIED and UNCERTAIN, so `CALLER_CONTEXT_ONLY` cannot replace it. Its confidence joins the
minimum, and a negative or uncertain answer blocks completion. If the request is too large, byte
fitting keeps this question or refuses the request. Any other value is refused as
`INVALID_CONFIGURATION` before any host, model or HTTP access. At most eight clause questions are formed; overflow clauses are combined, never dropped.

## Observation and host options

Task observations default to at most 250 elements and 6000 page-text characters. TypeSafe model
projection is smaller and capped by request size. The goal itself is limited to 1500 UTF-8 bytes.
Observer predicates and sensitivity hooks belong to host/bridge construction. `includeOffscreen`
belongs to observe requests; wrap the host's observe method to set it application-wide if needed.
A larger observation does not guarantee every candidate reaches the model.

RemoteTaskHost offers callTimeoutMs, navigationTimeoutMs, cancelGraceMs and pollIntervalMs.
Its capability flags depend on the supplied transport; do not advertise authoritative location,
concurrent cancellation or fresh-state reads unless their implementations satisfy the contract.
