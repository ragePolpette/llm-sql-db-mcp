# Changelog

All notable changes to this project are documented in this file.

The format loosely follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). The versioning policy is described in [docs/VERSIONING_POLICY.md](./docs/VERSIONING_POLICY.md).

## [Unreleased]

### Added
- Gateway backend (`anonymization_backend: "gateway"`, `MASACH_URL`, `MASACH_TOKEN`, `MASACH_NAMESPACE`): results are masked with reversible placeholders from a local Masach gateway, shared with the other systems on it, instead of salted hashes. The masking decision (catalog, heuristics, provider, value floor) is unchanged. `db_read` accepts placeholders inside string literals (`WHERE piva = '[PIVA_3]'`) and binds the original value as a parameter, written as this target's database writes it; logs and responses keep the placeholders, error messages are scrubbed of resolved values, and an unreachable gateway is an error (fail closed). `db_write` refuses placeholders. `tokenizeSql` tokens carry `start`/`end` offsets.
- On-demand schema classification (`anon-catalog classify --target <id>`), never on the query path: reads metadata only (`sys.columns`: schema, table, column, SQL type, sibling columns), decides what it can with deterministic rules (dates, birth dates, file names, system objects, recognized column names), asks a local model (Ollama or LM Studio) independent questions per column (person names, contact info, personal free text, credential, technical code, kind), validates the answer strictly and applies an asymmetric policy in code (`proposed-sensitive` easily, `proposed-safe` only with a strong technical signal and low personal signals, otherwise `review`). Results are proposals in `<catalog>.proposals.json` with model, prompt version and input hash; `proposals`, `accept` and `reject` manage them and `accept` writes human verdicts to the catalog. `--eval <n>` runs on columns that already have a human verdict and reports the precision of safe proposals without storing anything. Options: `ANON_CLASSIFIER_MODEL`, `ANON_CLASSIFIER_PROVIDER`, `ANON_CLASSIFIER_TIMEOUT_MS`.

### Security
- VAT numbers are no longer returned in clear: the value floor masks every checksum-valid VAT number (11 digits, with or without `IT`), in any column, free text or file name, as `PIVA_<digest>` (or `[PIVA_n]` with the gateway). A VAT number can identify a sole trader or a professional, i.e. a natural person. The provider prompt no longer calls VAT numbers not sensitive.
- Personal fiscal codes are no longer returned in clear. The value floor now replaces every checksum-valid 16-character fiscal code (omocodia included, upper or lower case) with `CF_<digest>`, in any column and inside free text or file names. VAT numbers and 11-digit company fiscal codes stay in clear. The provider prompt no longer calls personal fiscal codes not sensitive.
- SQL guard rewritten as a single-pass T-SQL tokenizer. The previous regex chain stripped comments before string literals, so `SELECT '--'; DROP TABLE t` and `SELECT 1 AS [a']; DROP TABLE t; SELECT ']'` passed the read guard. Multi-statement batches (any `;` followed by more code, or a second top-level statement without `;`), `GO`, unterminated literals or comments, unbalanced parentheses, transaction control, `DECLARE`, `SET` in reads, `WAITFOR`, `OPENROWSET`/`OPENQUERY`/`OPENDATASOURCE` and other non-DML statements are now rejected. Queries that used one of these keywords as a bare identifier must quote it (`[name]`).
- Production fence is enforced in code: `environment` must be one of `dev`, `test`, `qa`, `uat`, `staging`, `prod` (case-insensitive, aliases `development` and `production`); other values now fail at startup. On `prod` targets `write_enabled` is forced to `false`, `db_write` is removed from `allowed_tools`, the policy engine always denies `db_write`, and `TARGET_<ID>_WRITE_ENABLED=true` / `TARGET_<ID>_ANONYMIZATION_ENABLED=false` are ignored with a warning. A prod target with `anonymization_enabled=false` in the registry is still accepted, with a startup warning. `db_write` was removed from the prod target in `targets.json`.
- Rows returned by `db_write` (an `OUTPUT` clause) are now anonymized when the target requires anonymization; `db_write` responses include the `anonymization_*` fields.
- The in-memory cache of provider field verdicts is keyed by `target_id` as well as by query sources, so a verdict obtained on one target is never reused on another.
- Optional static token at the HTTP edge: when `DB_MCP_API_KEY` is set, every request needs `Authorization: Bearer <token>` or `x-api-key: <token>` (timing-safe comparison). Starting with a non-loopback `HOST` and no `DB_MCP_API_KEY` is now refused. The Express app now receives the configured host, so the SDK localhost Host-header check applies only to loopback binds.
- `ANON_HASH_SALT` is validated at startup when any active target has anonymization enabled; previously the server started and failed on the first masked value.
- Documented that raw sample values are sent to the local LLM provider during classification and that fiscal codes and VAT numbers are treated as safe identifiers by design (SECURITY.md).

### Changed
- `anonymization_mode: "deterministic"` never calls the provider (`provider.status: skipped:deterministic`) and accepts `llm_provider: "none"` with an empty model; the other modes still require a provider. `anonymization_provider` in responses reports the provider actually consulted (`none` when the mode or `ANON_FIELD_IDENTIFICATION=heuristic` skips it). Closes #51.
- Numeric SQL columns (`int`, `bigint`, `smallint`, `tinyint`, `decimal`, `numeric`, `money`, `smallmoney`, `float`, `real`, `bit`) are never masked. The check uses the SQL type reported in `columns[].type`, not the JSON value, so `bigint` values (serialized as strings) no longer become `TEXT_` (`kept:numeric-type`).
- System metadata is returned in clear: columns whose origin is in `sys`, `INFORMATION_SCHEMA` or the `msdb` database (`safe:system-object`), and every column of a query whose sources are all system objects (`safe:system-query`, decided with the T-SQL tokenizer; any user table, bare name, CTE, temp table, variable or non-system multi-part function call disables it). Objects that carry user data in clear stay masked: query text and plans (`dm_exec_sql_text`, `dm_exec_input_buffer`, `dm_exec_query_plan`, Query Store text and plans), Database Mail, job history and job steps, audit and Extended Events files. The value floor still applies. Column origins now include `source_database`.
- Provider classification requests carry, for each column, its source table (`schema.table`, from SQL Server column origins; `null` for computed columns) and a `computed` flag. The prompt tells the model to read the column name together with its table and to use `date` only for birth dates.
- Provider failures are no longer silent: the `anonymizer_decisions` log event carries `provider` (`ok` with `duration_ms` and `classified`, `failed:timeout`, `failed:invalid-json`, `failed:error`, or `skipped:*`), never the error text. A local model slower than `ANON_TIMEOUT_MS` (5 s by default) used to turn every unknown column into `TEXT_` without a trace.
- File-name columns (`nomefile`, `filename`, `nome_file_originale`, ...) are no longer classified as person names, and source columns holding only ISO dates or datetimes are no longer masked as text (`safe:file-name`, `safe:datetime`). Both rules take precedence over provider verdicts and automatic `auto-sensitive` catalog entries, never over a human verdict, a birth-date name heuristic, or computed columns.
- `db_read` streams the first result set and stops at `max_rows + 1` rows or at `max_result_bytes`, instead of loading the whole result in memory. `total_rows_before_limits` now counts rows read (at most `max_rows + 1`), not the full result size.
- `db_read` runs in an explicit `READ COMMITTED` transaction that is always rolled back.
- Concurrent first requests to a target share a single connection pool; a failed connection attempt is no longer cached.
- LM Studio and Ollama share one HTTP client with per-provider adapters. Timeouts now abort with a recognizable `AbortError` and also cover reading the response body.
- Shutdown forces a flush of the anonymization catalog and logs `anon.catalog_flush_failed` with the catalog error.
- Output byte clamping after anonymization is linear instead of quadratic.
- A single `zod` import style is used across the code base.
- The logger gained a `warn` level.

### Added
- ESLint (flat config, `@eslint/js` recommended) with `npm run lint`, included in `npm run check` and therefore in CI.

### Added
- Anonymization catalog (phase B): when `ANON_CATALOG_PATH` is set, every anonymized `db_read` records, per `target_id` and per source column (`schema.table.column`), which verdict was applied plus hashed evidence (no raw values; file mode 0600). Unknown columns start `pending`; a column is auto-promoted to `auto-safe` only after >=3 uses / >=30 cells of a closed, repeated, short, non-Title-Case, PII-free value set, and is re-checked on every result. Machine `auto-safe` evidence is never shared across targets.
- `npm run anon:catalog` CLI to review (`list`, `human`) and decide (`set <col> safe|sensitive --kind`, `unset`). Human verdicts are shared by all targets and override heuristics; they are deliberately not exposed through MCP tools. The running server reloads them without restart.
- Driver reports `source_schema` for column origins (catalog keys are `schema.table.column`).

### Security
- `db_read` on anonymized targets redacts data values echoed by SQL Server error messages (conversion, JSON, overflow, duplicate-key, driver JSON errors) in both the response and `db.query_failed` logs. Compile-time errors (invalid column, syntax, ...) are kept verbatim because they occur before any row is read; unknown error numbers are redacted. Targets without anonymization are unchanged.
- SECURITY.md: login hardening checklist for anonymized targets (views in a separate schema, no base-table SELECT, no server/database state, no SHOWPLAN, `public`/`guest` review) with a T-SQL example and verification steps.
- Documented the anonymization threat model (README, SECURITY.md): output anonymization covers accidental exposure, not inference by a hostile caller (`ASCII(SUBSTRING(...))`, `YEAR(...)`, `COUNT(*)` with predicates on sensitive columns). Recommended mitigation: a DB login restricted to views without sensitive columns. A `KNOWN LIMITATION` test pins the current behaviour.
- Column-origin resolution now reads describe errors reported as rows by `sys.dm_exec_describe_first_result_set` (it usually reports errors that way rather than raising).

### Added
- `db.anonymizer_decisions` reports `origins_status` / `origins_reason` (raw SQL Server message only at `debug`).
- `db_read` (and the `run_diagnostic_query` summary) returns `anonymization_notes` when column origins are unavailable, with the reason and how to rewrite the query.
- Computed columns whose values are only `0`/`1`/`true`/`false` are returned in clear (`safe:binary-flag`); single letters are still masked.
- Anonymization: when column origins cannot be resolved (a `null` SQL parameter, temp tables, unsupported parameter types, permission or SQL Server errors) every column is now treated as computed: nothing is exempted by name and provider "none" verdicts are ignored. Previously the anonymizer fell back to trusting output names, so `SELECT cognome AS tipo ... WHERE x = @p` with `p = null` returned names in clear. `null` parameters are also declared as `nvarchar(max)` so they no longer prevent metadata resolution.
- Anonymization (phase A): per-column decision reasons are logged as `db.anonymizer_decisions` (aggregate counts at `info`, per-column detail at `debug`, never values).
- Anonymization: new per-target `anonymization_trust` (`corroborated` default, `strict`; env override `TARGET_<ID>_ANONYMIZATION_TRUST`). `strict` never accepts a provider `none` verdict on unknown columns; `corroborated` also rejects it when the column visibly contains e-mails, IBANs or phone numbers.
- Anonymization: `ANON_FAIL_OPEN` now applies only to explicitly non-production environments (`dev`, `test`, `staging`); a missing or unknown `environment` is treated as production. Targets with anonymization disabled are unchanged (results pass through).
- Anonymization: a provider `none` verdict can no longer downgrade a strong heuristic hit (email, phone, name, iban, date) and is ignored for computed columns.
- Anonymization: on SQL Server the driver resolves each output column to its source column (`sys.dm_exec_describe_first_result_set`), so aliasing (`SELECT cognome AS tipo`) no longer bypasses masking. Computed columns and UNION queries lose the technical-name exemption.
- Anonymization: e-mail addresses and checksum-valid IBANs are masked in every string value, even in columns judged technical; birth-date and IBAN columns are masked by name.
- Anonymization: the provider is asked for a confidence; a `none` verdict below `ANON_MIN_CONFIDENCE` (default 0.8) is ignored and the column stays masked. Prompt now flags sample values as untrusted.

### Added
- `run_diagnostic_query` now accepts an optional explicit `target_id` override, allowing deterministic diagnostic reads even when multiple active targets share the same environment.

## [0.1.0] - 2026-03-27

### Added
- dynamic target registry as a file-based source of truth with target-aware policy
- strict guard rails for `environment=prod` targets
- configurable per-target anonymization
- minimal public product documentation: `README`, `SECURITY`, `CONTRIBUTING`, roadmap, and operational notes

### Changed
- runtime logging reduced to safe metadata with explicit levels, `request_id`, and a configurable format
- server lifecycle with SQL pool shutdown, DB timeouts, separate readiness, and unambiguous diagnostics
- test suite extended to cover SQL guard rails, the dynamic registry, and reasonable security invariants
