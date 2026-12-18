import test from "node:test";
import assert from "node:assert/strict";
import { TargetRegistry } from "../src/lib/target-registry.js";
import { createHandlers } from "../src/lib/handlers.js";
import { anonymizeQueryResult } from "../src/lib/anonymizer.js";
import { anonymizeRows } from "../src/lib/anonymization/core.js";
import {
  containsPlaceholder,
  createGatewayClient,
  createGatewayMasker,
  GatewayError,
  rewriteQueryPlaceholders,
  scrubResolvedValues,
  sourceForTarget
} from "../src/lib/anonymization/gateway.js";

// In-memory stand-in for Masach: same HTTP contract (/v1/pseudonymize, /v1/resolve), one entity per
// (kind, compact value), surfaces remembered per source.
function createFakeMasach() {
  const entries = [];
  const calls = [];
  const counters = {};
  const canonical = (kind, text) => {
    const compact = text.replace(/[\s.\-/()]/g, "").toUpperCase();
    if (kind === "PIVA" && /^IT\d{11}$/.test(compact)) return compact.slice(2);
    return ["PIVA", "CF", "IBAN", "TELEFONO"].includes(kind) ? compact : text.toLowerCase();
  };
  const placeholderFor = (kind, text, source) => {
    const key = canonical(kind, text);
    let entry = entries.find(item => item.key === key);
    if (!entry) {
      counters[kind] = (counters[kind] ?? 0) + 1;
      entry = { key, kind, number: counters[kind], value: text, surfaces: {} };
      entries.push(entry);
    }
    entry.surfaces[source] ??= text;
    return `[${entry.kind}_${entry.number}]`;
  };
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body, headers: init.headers });
    if (url.endsWith("/v1/pseudonymize")) {
      const segments = body.segments.map(segment => ({
        id: segment.id,
        text: placeholderFor(segment.column_kind, segment.text, body.source)
      }));
      return Response.json({ segments, placeholders: [], new_entries: 0 });
    }
    if (url.endsWith("/v1/resolve")) {
      const values = body.placeholders.map(placeholder => {
        const entry = entries.find(item => `[${item.kind}_${item.number}]` === placeholder);
        return { placeholder, value: entry ? entry.surfaces[body.source] ?? entry.value : null };
      });
      return Response.json({ values, complete: values.every(item => item.value !== null) });
    }
    return Response.json({ error: "not found" }, { status: 404 });
  };
  const client = createGatewayClient({ url: "http://127.0.0.1:8765", token: "msc_test", fetchImpl });
  return { client, calls, placeholderFor, entries };
}

// -- query rewriting -------------------------------------------------------------------------

test("placeholders in string literals become bound parameters with the source's own value", async () => {
  const masach = createFakeMasach();
  masach.placeholderFor("PIVA", "03714820598", "jira");
  const piva = masach.placeholderFor("PIVA", "IT03714820598", "sql:prod-main");
  const person = masach.placeholderFor("PERSONA", "Hannah O'Rourke", "sql:prod-main");

  const rewrite = await rewriteQueryPlaceholders({
    sql: `SELECT id FROM dbo.Clienti WHERE piva = '${piva}' OR note LIKE N'%${person}%' OR codice = 'X1'`,
    parameters: { stato: "APERTO", referente: person },
    client: masach.client,
    source: "sql:prod-main"
  });

  assert.equal(rewrite.sql, "SELECT id FROM dbo.Clienti WHERE piva = @masach_0 OR note LIKE @masach_1 OR codice = 'X1'");
  assert.deepEqual(rewrite.parameters, {
    stato: "APERTO",
    referente: "Hannah O'Rourke",
    masach_0: "IT03714820598",
    masach_1: "%Hannah O'Rourke%"
  });
  assert.equal(rewrite.sql.includes("Rourke"), false, "the value never enters the SQL text");
});

test("a query without placeholders is left untouched and the gateway is not called", async () => {
  const masach = createFakeMasach();
  const sql = "SELECT TOP 5 * FROM dbo.Fatture WHERE anno = 2026 AND stato = 'OPEN'";
  const rewrite = await rewriteQueryPlaceholders({ sql, parameters: {}, client: masach.client, source: "sql:x" });
  assert.equal(rewrite.sql, sql);
  assert.equal(masach.calls.length, 0);
});

test("unknown placeholders, unquoted placeholders and reserved parameter names are refused", async () => {
  const masach = createFakeMasach();
  const piva = masach.placeholderFor("PIVA", "03714820598", "sql:x");
  await assert.rejects(
    rewriteQueryPlaceholders({ sql: "SELECT 1 FROM t WHERE p = '[PIVA_99]'", client: masach.client, source: "sql:x" }),
    error => error instanceof GatewayError && error.code === "placeholder_unknown"
  );
  await assert.rejects(
    rewriteQueryPlaceholders({ sql: `SELECT 1 FROM t WHERE p = ${piva}`, client: masach.client, source: "sql:x" }),
    error => error instanceof GatewayError && error.code === "placeholder_not_quoted"
  );
  await assert.rejects(
    rewriteQueryPlaceholders({
      sql: `SELECT 1 FROM t WHERE p = '${piva}'`,
      parameters: { masach_0: "x" },
      client: masach.client,
      source: "sql:x"
    }),
    error => error instanceof GatewayError && error.code === "invalid_parameters"
  );
});

test("placeholders inside comments are ignored", async () => {
  const masach = createFakeMasach();
  const sql = "SELECT 1 -- see [PIVA_3]\nFROM t";
  const rewrite = await rewriteQueryPlaceholders({ sql, client: masach.client, source: "sql:x" });
  assert.equal(rewrite.sql, sql);
  assert.equal(masach.calls.length, 0);
});

test("resolved values are scrubbed from messages, longest first", () => {
  const message = "Conversion failed when converting the nvarchar value 'IT03714820598' (Mario Rossi, Rossi) to int.";
  const scrubbed = scrubResolvedValues(message, [
    ["[PIVA_1]", "IT03714820598"],
    ["[PERSONA_2]", "Mario Rossi"],
    ["[PERSONA_3]", "Rossi"]
  ]);
  assert.equal(scrubbed, "Conversion failed when converting the nvarchar value '[PIVA_1]' ([PERSONA_2], [PERSONA_3]) to int.");
});

test("sources are derived from target ids", () => {
  assert.equal(sourceForTarget("Prod-Main"), "sql:prod-main");
  assert.equal(sourceForTarget("prod main/db"), "sql:prod-main-db");
});

test("containsPlaceholder looks at the SQL and the parameters", () => {
  assert.equal(containsPlaceholder("UPDATE t SET a = '[PIVA_1]'"), true);
  assert.equal(containsPlaceholder("UPDATE t SET a = @x", { x: "[PERSONA_2]" }), true);
  assert.equal(containsPlaceholder("UPDATE t SET a = 'x'", { x: 1 }), false);
});

// -- result masking -------------------------------------------------------------------------

test("with the gateway masker, sensitive cells and the value floor become shared placeholders", async () => {
  const masach = createFakeMasach();
  const masker = createGatewayMasker(masach.client, "sql:prod-main");
  const rows = await anonymizeRows(
    [
      { id: 1, cognome: "Rossi", email: "mario.rossi@acme.example", piva: "IT03714820598", note: "fattura ok" },
      { id: 2, cognome: "Rossi", email: "anna@acme.example", piva: "12345678901", note: "fattura ok" }
    ],
    { mode: "deterministic", hashSalt: "salt-salt-salt", fieldIdentification: "heuristic", masker },
    { columnOrigins: { id: { column: "id" }, cognome: { column: "cognome" }, email: { column: "email" }, piva: { column: "piva" }, note: { column: "note" } } }
  );
  assert.match(rows[0].cognome, /^\[PERSONA_\d+\]$/);
  assert.equal(rows[0].cognome, rows[1].cognome, "same value, same placeholder");
  assert.match(rows[0].email, /^\[EMAIL_\d+\]$/);
  assert.match(rows[0].piva, /^\[PIVA_\d+\]$/, "checksum-valid VAT numbers are masked");
  assert.equal(rows[1].piva, "12345678901", "an invalid checksum is not a VAT number");
  assert.equal(rows[0].id, 1);
  assert.equal(masach.calls.length, 1, "one gateway request per result");
  assert.equal(JSON.stringify(rows).includes("\uE000"), false, "no marker left behind");
});

test("the gateway masker fails closed", async () => {
  const client = {
    async pseudonymizeValues() {
      throw new GatewayError("Anonymization gateway unreachable.", { code: "gateway_unreachable" });
    }
  };
  await assert.rejects(
    anonymizeRows(
      [{ cognome: "Rossi" }],
      { mode: "deterministic", hashSalt: "salt-salt-salt", fieldIdentification: "heuristic", masker: createGatewayMasker(client, "sql:x") },
      { columnOrigins: { cognome: { column: "cognome" } } }
    ),
    error => error.code === "gateway_unreachable"
  );
});

test("hash backend: VAT numbers are masked by the value floor too", async () => {
  const rows = await anonymizeRows(
    [{ codice: "OQ00000009", riferimento: "fattura cliente IT03714820598 del mese", piva: "03714820598" }],
    { mode: "deterministic", hashSalt: "salt-salt-salt", fieldIdentification: "heuristic" },
    { columnOrigins: { codice: { column: "codice" }, riferimento: { column: "riferimento" }, piva: { column: "piva" } } }
  );
  assert.equal(JSON.stringify(rows).includes("03714820598"), false);
  assert.equal(rows[0].codice, "OQ00000009");
});

// -- db_read end to end -----------------------------------------------------------------------

function gatewayTarget(overrides = {}) {
  const base = {
    target_id: "prod-main",
    display_name: "Prod Main",
    environment: "prod",
    db_kind: "sqlserver",
    status: "active",
    connection_env_var: "DB_PROD_MAIN_CONNECTION_STRING",
    read_enabled: true,
    write_enabled: true,
    anonymization_enabled: true,
    anonymization_mode: "deterministic",
    anonymization_backend: "gateway",
    llm_provider: "none",
    llm_model: "",
    max_rows: 10,
    max_result_bytes: 65536,
    allowed_tools: ["db_read", "db_write"]
  };
  return { ...base, policy: { ...base }, declared: { ...base }, effective: { ...base }, ...overrides };
}

function createGatewayHandlers({ masach, executeSqlRead, events, target = gatewayTarget() }) {
  return createHandlers({
    targetRegistry: new TargetRegistry([target]),
    env: { DB_PROD_MAIN_CONNECTION_STRING: "Server=.;Database=Prod;" },
    executeSqlRead,
    executeSqlWrite: async () => {
      throw new Error("db_write must not reach the driver");
    },
    anonymizeQueryResult,
    providerConfig: {
      hashSalt: "salt-salt-salt",
      fieldIdentification: "heuristic",
      timeoutMs: 1000,
      gatewayClient: masach.client
    },
    logDbEvent: (event, payload) => events.push({ event, payload })
  });
}

test("db_read: a placeholder from an earlier result filters the query and comes back as the same placeholder", async () => {
  const masach = createFakeMasach();
  const piva = masach.placeholderFor("PIVA", "IT03714820598", "sql:prod-main");
  const events = [];
  const seen = {};
  const handlers = createGatewayHandlers({
    masach,
    events,
    executeSqlRead: async ({ sqlText, parameters }) => {
      seen.sqlText = sqlText;
      seen.parameters = parameters;
      return {
        columns: [],
        column_origins: { ragione_sociale: { column: "ragione_sociale" }, piva: { column: "piva" } },
        column_origins_status: "resolved",
        rows: [{ ragione_sociale: "Farmacia San Luca S.n.c.", piva: "IT03714820598" }],
        row_count: 1,
        max_result_bytes_applied: 65536,
        result_bytes: 64,
        truncated: false,
        duration_ms: 2
      };
    }
  });

  const result = await handlers.dbRead({
    target_id: "prod-main",
    sql: `SELECT ragione_sociale, piva FROM dbo.Clienti WHERE piva = '${piva}'`
  });

  assert.equal(result.isError, undefined);
  assert.equal(seen.sqlText, "SELECT ragione_sociale, piva FROM dbo.Clienti WHERE piva = @masach_0");
  assert.deepEqual(seen.parameters, { masach_0: "IT03714820598" });
  const [row] = result.structuredContent.rows;
  assert.equal(row.piva, piva, "the same placeholder the client wrote");
  assert.match(row.ragione_sociale, /^\[AZIENDA_\d+\]$/);
  assert.equal(result.structuredContent.sql.includes(piva), true, "the response echoes the client's SQL");
  assert.equal(result.structuredContent.anonymization_backend, "gateway");
  const logged = JSON.stringify(events);
  assert.equal(logged.includes("03714820598"), false, "no original value in the logs");
  assert.equal(logged.includes("Farmacia"), false);
});

test("db_read: a SQL error that echoes a resolved value gets the placeholder back", async () => {
  const masach = createFakeMasach();
  const piva = masach.placeholderFor("PIVA", "IT03714820598", "sql:prod-main");
  const events = [];
  const handlers = createGatewayHandlers({
    masach,
    events,
    executeSqlRead: async () => {
      // Not a SQL Server error object: the sanitizer leaves it alone, the scrubber must not.
      throw new Error("Validation failed for parameter 'masach_0'. Invalid string: IT03714820598");
    }
  });
  const result = await handlers.dbRead({ target_id: "prod-main", sql: `SELECT id FROM t WHERE piva = '${piva}'` });
  assert.equal(result.isError, true);
  const text = JSON.stringify(result);
  assert.equal(text.includes("03714820598"), false);
  assert.equal(JSON.stringify(events).includes("03714820598"), false);
});

test("db_read: unknown placeholders and an unreachable gateway are errors, never clear data", async () => {
  const masach = createFakeMasach();
  let driverCalls = 0;
  const handlers = createGatewayHandlers({
    masach,
    events: [],
    executeSqlRead: async () => {
      driverCalls += 1;
      return { columns: [], rows: [{ cognome: "Rossi" }], row_count: 1, max_result_bytes_applied: 1024, result_bytes: 20, truncated: false, duration_ms: 1 };
    }
  });
  const unknown = await handlers.dbRead({ target_id: "prod-main", sql: "SELECT 1 FROM t WHERE p = '[PIVA_42]'" });
  assert.equal(unknown.isError, true);
  assert.equal(JSON.parse(unknown.content[1].text).error.code, "placeholder_unknown");
  assert.equal(driverCalls, 0);

  const down = createGatewayHandlers({
    masach: { client: createGatewayClient({ url: "http://127.0.0.1:9", token: "t", fetchImpl: async () => { throw new TypeError("fetch failed"); } }) },
    events: [],
    executeSqlRead: async () => ({ columns: [], rows: [{ cognome: "Rossi" }], row_count: 1, max_result_bytes_applied: 1024, result_bytes: 20, truncated: false, duration_ms: 1 })
  });
  const result = await down.dbRead({ target_id: "prod-main", sql: "SELECT cognome FROM t" });
  assert.equal(result.isError, true);
  assert.equal(JSON.stringify(result).includes("Rossi"), false);
});

test("db_write refuses placeholders on gateway targets", async () => {
  const masach = createFakeMasach();
  const staging = gatewayTarget({ environment: "staging" });
  for (const view of ["policy", "declared", "effective"]) staging[view] = { ...staging[view], environment: "staging" };
  const handlers = createGatewayHandlers({ masach, events: [], executeSqlRead: async () => ({}), target: staging });
  const result = await handlers.dbWrite({ target_id: "prod-main", sql: "UPDATE dbo.Clienti SET piva = '[PIVA_1]' WHERE id = 1" });
  assert.equal(result.isError, true);
  assert.equal(JSON.parse(result.content[1].text).error.code, "placeholder_in_write");
});

test("targets file: the gateway backend needs anonymization and defaults to hash", async () => {
  const { mkdtemp, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { loadTargetRegistry } = await import("../src/lib/target-registry.js");
  const base = {
    target_id: "dev-main",
    display_name: "Dev",
    environment: "dev",
    db_kind: "sqlserver",
    status: "active",
    connection_env_var: "DB_DEV",
    read_enabled: true,
    write_enabled: false,
    anonymization_enabled: false,
    anonymization_mode: "off",
    llm_provider: "none",
    llm_model: "",
    max_rows: 10,
    max_result_bytes: null,
    allowed_tools: ["db_read"]
  };
  const dir = await mkdtemp(join(tmpdir(), "targets-"));
  const write = async (name, targets) => {
    const path = join(dir, name);
    await writeFile(path, JSON.stringify({ targets }));
    return path;
  };
  const plain = await loadTargetRegistry(await write("plain.json", [base]), { env: {} });
  assert.equal(plain.get("dev-main").anonymization_backend, "hash");
  await assert.rejects(loadTargetRegistry(await write("bad.json", [{ ...base, anonymization_backend: "gateway" }]), { env: {} }));
  const ok = await loadTargetRegistry(
    await write("ok.json", [{ ...base, anonymization_enabled: true, anonymization_mode: "deterministic", anonymization_backend: "gateway" }]),
    { env: {} }
  );
  assert.equal(ok.get("dev-main").anonymization_backend, "gateway");
});
