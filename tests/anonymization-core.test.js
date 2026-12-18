import test from "node:test";
import assert from "node:assert/strict";
import { anonymizeRows, __anonymizationCoreTestUtils } from "../src/lib/anonymizer.js";

// Column origins as the SQL Server driver reports them for plain, non-aliased columns. Name-based
// exemptions only apply when origins are known; without them every column is treated as computed.
function resolvedOrigins(...columns) {
  return Object.fromEntries(columns.map(column => [column, { schema: "dbo", table: "t", column }]));
}

test("anonymizeRows masks valid VAT numbers, personal fiscal codes and real sensitive keys", async () => {
  const rows = await anonymizeRows(
    [
      {
        Id: 1,
        Email: "mario.rossi@example.com",
        PartitaIva: "03714820598",
        CodiceFiscale: "RSSMRA80A01H501U",
        Telefono: "+39 333 1234567"
      }
    ],
    {
      provider: "none",
      mode: "deterministic",
      fieldIdentification: "heuristic",
      hashSalt: "Super-Secret-Hash-Salt-123!",
      failOpen: false,
      timeoutMs: 5000,
      model: "",
      baseUrl: ""
    },
    { columnOrigins: resolvedOrigins("Id", "Email", "PartitaIva", "CodiceFiscale", "Telefono") }
  );

  assert.equal(rows[0].Id, 1);
  assert.match(rows[0].Email, /^user_[a-f0-9]{10}@example\.invalid$/);
  assert.match(rows[0].PartitaIva, /^PIVA_[A-F0-9]{10}$/, "a VAT number can belong to a natural person");
  assert.match(rows[0].CodiceFiscale, /^CF_[A-F0-9]{10}$/);
  assert.match(rows[0].Telefono, /^\+39\d{10}$/);
});

test("anonymizeRows preserves technical flags and generated references", async () => {
  const rows = await anonymizeRows(
    [
      {
        Estero: "0",
        numrif: "OQ00000009"
      }
    ],
    {
      provider: "none",
      mode: "deterministic",
      fieldIdentification: "heuristic",
      hashSalt: "Super-Secret-Hash-Salt-123!",
      failOpen: false,
      timeoutMs: 5000,
      model: "",
      baseUrl: ""
    },
    { columnOrigins: resolvedOrigins("Estero", "numrif") }
  );

  assert.equal(rows[0].Estero, "0");
  assert.equal(rows[0].numrif, "OQ00000009");
});

test("anonymizeRows preserves structured operational codes", async () => {
  const rows = await anonymizeRows(
    [
      {
        codice_ordine: "OQ00000010"
      }
    ],
    {
      provider: "none",
      mode: "deterministic",
      fieldIdentification: "heuristic",
      hashSalt: "Super-Secret-Hash-Salt-123!",
      failOpen: false,
      timeoutMs: 5000,
      model: "",
      baseUrl: ""
    },
    { columnOrigins: resolvedOrigins("codice_ordine") }
  );

  assert.equal(rows[0].codice_ordine, "OQ00000010");
});

test("anonymizeRows uses LM classification and keeps deterministic output", async () => {
  const rows = await anonymizeRows(
    [
      {
        Conto: "1213628",
        Descrizione: "Cliente principale"
      }
    ],
    {
      provider: "lmstudio",
      mode: "hybrid",
      fieldIdentification: "hybrid",
      hashSalt: "Super-Secret-Hash-Salt-123!",
      failOpen: false,
      timeoutMs: 5000,
      model: "google/gemma-3-4b",
      baseUrl: "http://127.0.0.1:1234/v1"
    },
    {
      sqlText: "SELECT Conto, Descrizione FROM dbo.DocPdc",
      columnOrigins: resolvedOrigins("Conto", "Descrizione"),
      fetchImpl: async () => ({
        ok: true,
        async json() {
          return {
            choices: [
              {
                message: {
                  content: "{\"fields\":{\"Conto\":\"none\",\"Descrizione\":\"none\"}}"
                }
              }
            ]
          };
        }
      })
    }
  );

  assert.equal(rows[0].Conto, "1213628");
  assert.equal(rows[0].Descrizione, "Cliente principale");
});

test("anonymizeRows fails closed in llm-strict when field identification fails", async () => {
  await assert.rejects(
    () =>
      anonymizeRows(
        [{ Nome: "Mario" }],
        {
          provider: "ollama",
          mode: "llm-strict",
          fieldIdentification: "llm",
          hashSalt: "Super-Secret-Hash-Salt-123!",
          failOpen: false,
          timeoutMs: 5000,
          model: "gemma3:4b",
          baseUrl: "http://127.0.0.1:11434"
        },
        {
          fetchImpl: async () => {
            throw new Error("provider down");
          }
        }
      ),
    /Field identification LLM failed/
  );
});

test("anonymizeRows caches field decisions per SQL source scope", async () => {
  __anonymizationCoreTestUtils.resetKindCache();

  await anonymizeRows(
    [{ RiferimentoAmministrazione: "Ufficio Appalti" }],
    {
      provider: "lmstudio",
      mode: "hybrid",
      fieldIdentification: "hybrid",
      hashSalt: "Super-Secret-Hash-Salt-123!",
      failOpen: false,
      timeoutMs: 5000,
      model: "google/gemma-3-4b",
      baseUrl: "http://127.0.0.1:1234/v1"
    },
    {
      sqlText: "SELECT RiferimentoAmministrazione FROM dbo.Fat_Clienti_dettaglio",
      fetchImpl: async () => ({
        ok: true,
        async json() {
          return {
            choices: [
              {
                message: {
                  content: "{\"fields\":{\"RiferimentoAmministrazione\":\"none\"}}"
                }
              }
            ]
          };
        }
      })
    }
  );

  const cacheKeys = __anonymizationCoreTestUtils.getKindCacheKeys();
  assert.equal(cacheKeys.length, 1);
  assert.match(cacheKeys[0], /dbo\.fat_clienti_dettaglio\|riferimento_amministrazione/);
});

const BASE_CFG = {
  provider: "none",
  mode: "deterministic",
  fieldIdentification: "heuristic",
  hashSalt: "Super-Secret-Hash-Salt-123!",
  failOpen: false,
  timeoutMs: 5000,
  model: "",
  baseUrl: ""
};

function llmCfg() {
  return { ...BASE_CFG, provider: "ollama", mode: "hybrid", fieldIdentification: "hybrid", model: "m", baseUrl: "http://127.0.0.1:11434" };
}

function llmFetch(fields) {
  return async () => ({
    ok: true,
    async json() {
      return { message: { content: JSON.stringify({ fields }) } };
    }
  });
}

test("a provider none verdict cannot downgrade a strong heuristic hit", async () => {
  __anonymizationCoreTestUtils.resetKindCache();
  const [row] = await anonymizeRows(
    [{ email: "mario@x.it", cognome: "Rossi" }],
    llmCfg(),
    { sqlText: "SELECT email, cognome FROM dbo.u", fetchImpl: llmFetch({ email: "none", cognome: "none" }) }
  );
  assert.match(row.email, /@example\.invalid$/);
  assert.match(row.cognome, /^NAME_/);
});

test("a low-confidence none is ignored, a high-confidence none is honoured", async () => {
  __anonymizationCoreTestUtils.resetKindCache();
  const [row] = await anonymizeRows(
    [{ Sicuro: "abc", Dubbio: "Mario Rossi" }],
    llmCfg(),
    {
      sqlText: "SELECT Sicuro, Dubbio FROM dbo.t",
      columnOrigins: resolvedOrigins("Sicuro", "Dubbio"),
      fetchImpl: llmFetch({
        Sicuro: { kind: "none", confidence: 0.99 },
        Dubbio: { kind: "none", confidence: 0.3 }
      })
    }
  );
  assert.equal(row.Sicuro, "abc");
  assert.match(row.Dubbio, /^TEXT_/);
});

test("aliasing a sensitive column to a technical name does not bypass masking", async () => {
  const sqlText = "SELECT cognome AS tipo, nome AS stato, email AS id, COUNT(*) AS total FROM dbo.u";
  const rows = [{ tipo: "Rossi", stato: "Mario", id: "mario@x.it", total: 7 }];

  const [unresolved] = await anonymizeRows(rows, BASE_CFG, { sqlText });
  assert.match(unresolved.tipo, /^TEXT_/, "without origins an alias is never trusted");
  assert.match(unresolved.stato, /^TEXT_/);
  assert.match(unresolved.id, /^TEXT_/);
  assert.equal(unresolved.total, 7);

  const [row] = await anonymizeRows(rows, BASE_CFG, {
    sqlText,
    columnOrigins: {
      tipo: { table: "u", column: "cognome" },
      stato: { table: "u", column: "nome" },
      id: { table: "u", column: "email" },
      total: null
    }
  });
  assert.match(row.tipo, /^NAME_/);
  assert.match(row.stato, /^NAME_/);
  assert.match(row.id, /@example\.invalid$/);
  assert.equal(row.total, 7);
});

test("computed string columns lose the technical-name exemption", async () => {
  const [row] = await anonymizeRows(
    [{ tipo: "Rossi", id: 5 }],
    BASE_CFG,
    { sqlText: "SELECT LEFT(cognome, 5) AS tipo, id FROM dbo.u", columnOrigins: { tipo: null, id: { table: "u", column: "id" } } }
  );
  assert.match(row.tipo, /^TEXT_/);
  assert.equal(row.id, 5);
});

test("UNION queries treat every column as computed", async () => {
  const [row] = await anonymizeRows(
    [{ tipo: "Rossi" }],
    BASE_CFG,
    { sqlText: "SELECT tipo FROM a UNION SELECT cognome FROM b", columnOrigins: { tipo: { table: "a", column: "tipo" } } }
  );
  assert.match(row.tipo, /^TEXT_/);
});

test("a provider none verdict is ignored for computed columns", async () => {
  __anonymizationCoreTestUtils.resetKindCache();
  const [row] = await anonymizeRows(
    [{ tipo: "Rossi" }],
    llmCfg(),
    {
      sqlText: "SELECT cognome AS tipo FROM dbo.u",
      columnOrigins: { tipo: null },
      fetchImpl: llmFetch({ tipo: "none" })
    }
  );
  assert.match(row.tipo, /^TEXT_/);
});

test("emails and valid IBANs are masked even in technical columns", async () => {
  const [row] = await anonymizeRows(
    [{ id: "mario@x.it", stato: "IT60X0542811101000000123456", tipo: "IT60X0542811101000000123457" }],
    BASE_CFG,
    { columnOrigins: resolvedOrigins("id", "stato", "tipo") }
  );
  assert.match(row.id, /@example\.invalid$/);
  assert.match(row.stato, /^IBAN_/);
  assert.equal(row.tipo, "IT60X0542811101000000123457", "invalid checksum is not an IBAN");
});

test("birth dates and IBAN columns are masked by name", async () => {
  const [row] = await anonymizeRows(
    [{ data_nascita: "1980-01-01T00:00:00.000Z", Iban: "x" }],
    BASE_CFG
  );
  assert.match(row.data_nascita, /^DATE_/);
  assert.match(row.Iban, /^IBAN_/);
});

test("onReport explains every decision per column and never contains values", async () => {
  __anonymizationCoreTestUtils.resetKindCache();
  let report;
  await anonymizeRows(
    [{ email: "mario@x.it", Estero: "0", tipo: "Rossi", ignoto: "abc", importo: 12.5 }],
    BASE_CFG,
    { sqlText: "SELECT * FROM dbo.t", columnOrigins: resolvedOrigins("email", "Estero", "tipo", "ignoto", "importo"), onReport: r => { report = r; } }
  );
  const reasons = Object.fromEntries(report.columns.map(c => [c.column, Object.keys(c.reasons)[0]]));
  assert.equal(reasons.email, "heuristic:email");
  assert.equal(reasons.Estero, "safe:technical");
  assert.equal(reasons.ignoto, "fallback:unknown-text");
  assert.equal(reasons.importo, "kept:non-string");
  assert.ok(report.by_reason["heuristic:email"] >= 1);
  assert.equal(JSON.stringify(report).includes("mario@x.it"), false);
  assert.equal(JSON.stringify(report).includes("Rossi"), false);
});

test("a throwing onReport callback does not break anonymization", async () => {
  const [row] = await anonymizeRows([{ email: "a@b.it" }], BASE_CFG, { onReport() { throw new Error("boom"); } });
  assert.match(row.email, /@example\.invalid$/);
});

test("trust=strict ignores a provider none verdict on unknown columns", async () => {
  __anonymizationCoreTestUtils.resetKindCache();
  const [row] = await anonymizeRows(
    [{ Descrizione: "Cliente principale" }],
    { ...llmCfg(), trust: "strict" },
    { sqlText: "SELECT Descrizione FROM dbo.t", fetchImpl: llmFetch({ Descrizione: "none" }) }
  );
  assert.match(row.Descrizione, /^TEXT_/);
});

test("trust=corroborated rejects a provider none verdict when the column contains phone numbers", async () => {
  __anonymizationCoreTestUtils.resetKindCache();
  let report;
  const [clean, dirty] = await anonymizeRows(
    [{ Contatto: "ufficio acquisti" }, { Contatto: "chiamare +39 333 1234567" }],
    llmCfg(),
    {
      sqlText: "SELECT Contatto FROM dbo.t",
      columnOrigins: resolvedOrigins("Contatto"),
      fetchImpl: llmFetch({ Contatto: "none" }),
      onReport: r => { report = r; }
    }
  );
  assert.match(clean.Contatto, /^TEXT_/);
  assert.match(dirty.Contatto, /^TEXT_/);
  assert.ok(report.by_reason["provider-none-rejected:pii-pattern>fallback:text"] >= 1);
});

test("trust=corroborated still honours a clean confident none and says so in the report", async () => {
  __anonymizationCoreTestUtils.resetKindCache();
  let report;
  const [row] = await anonymizeRows(
    [{ Causale: "Fattura gennaio" }],
    llmCfg(),
    { sqlText: "SELECT Causale FROM dbo.t", columnOrigins: resolvedOrigins("Causale"), fetchImpl: llmFetch({ Causale: "none" }), onReport: r => { report = r; } }
  );
  assert.equal(row.Causale, "Fattura gennaio");
  assert.equal(report.by_reason["provider-none"], 1);
});

test("without column origins nothing is exempted by name and provider none is ignored", async () => {
  __anonymizationCoreTestUtils.resetKindCache();
  let report;
  const [row] = await anonymizeRows(
    [{ tipo: "Rossi", stato: "Mario", Causale: "Fattura gennaio", id: 42, Telefono: "+39 333 1234567" }],
    llmCfg(),
    {
      sqlText: "SELECT cognome AS tipo, nome AS stato, Causale, id, Telefono FROM dbo.t WHERE x = @p",
      fetchImpl: llmFetch({ tipo: "none", stato: "none", Causale: "none" }),
      onReport: r => { report = r; }
    }
  );
  assert.match(row.tipo, /^TEXT_/);
  assert.match(row.stato, /^TEXT_/);
  assert.match(row.Causale, /^TEXT_/, "a provider none is not trusted when the alias cannot be verified");
  assert.equal(row.id, 42, "non-string values are left as they are");
  assert.match(row.Telefono, /^\+39\d{10}$/, "name heuristics still add masking");
  assert.ok(report.columns.every(column => column.derived), "the report marks every column as unverified");
});

test("computed 0/1/true/false columns pass, computed letters and alias heuristics do not", async () => {
  let report;
  const [first, second] = await anonymizeRows(
    [
      { is_cliente: "1", iniziale: "S", flag_nome: "1" },
      { is_cliente: "0", iniziale: "N", flag_nome: "0" }
    ],
    BASE_CFG,
    {
      sqlText: "SELECT CASE WHEN x THEN '1' ELSE '0' END AS is_cliente, LEFT(cognome, 1) AS iniziale, ... AS flag_nome FROM dbo.t",
      columnOrigins: { is_cliente: null, iniziale: null, flag_nome: null },
      onReport: r => { report = r; }
    }
  );
  assert.equal(first.is_cliente, "1");
  assert.equal(second.is_cliente, "0");
  assert.match(first.iniziale, /^TEXT_/, "single letters are not treated as flags");
  assert.match(first.flag_nome, /^NAME_/, "a name heuristic on the alias still wins");
  assert.equal(report.by_reason["safe:binary-flag"], 2);
});

test("KNOWN LIMITATION: non-string values derived from sensitive columns are returned in clear", async () => {
  // Output anonymization cannot stop inference by a hostile caller: ASCII(SUBSTRING(cognome, n, 1)) or
  // YEAR(data_nascita) are numbers, and numbers are never masked, so repeating the query rebuilds the
  // value. The same holds for WHERE <sensitive column> ... with COUNT(*). See SECURITY.md (threat model):
  // the mitigation is a DB login that can only read views without the sensitive columns.
  // If this test starts failing because these values get masked, update SECURITY.md and README too.
  const [row] = await anonymizeRows(
    [{ x: 82, anno: 1980, n: 3 }],
    BASE_CFG,
    {
      sqlText: "SELECT ASCII(SUBSTRING(cognome, 1, 1)) AS x, YEAR(data_nascita) AS anno, COUNT(*) AS n FROM dbo.u WHERE cognome LIKE 'R%'",
      columnOrigins: { x: null, anno: null, n: null }
    }
  );
  assert.equal(row.x, 82, "ASCII('R') leaks the first letter of the surname");
  assert.equal(row.anno, 1980, "the birth year leaks");
  assert.equal(row.n, 3, "COUNT(*) over a sensitive predicate leaks");
});

test("a provider verdict cached for one target is not reused for another target", async () => {
  __anonymizationCoreTestUtils.resetKindCache();
  const sqlText = "SELECT Descrizione FROM dbo.Movimenti";
  const columnOrigins = { Descrizione: { schema: "dbo", table: "Movimenti", column: "Descrizione" } };
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return {
      ok: true,
      async json() {
        return { message: { content: JSON.stringify({ fields: { Descrizione: { kind: "none", confidence: 0.99 } } }) } };
      }
    };
  };

  const [devRow] = await anonymizeRows([{ Descrizione: "Pagamento fattura" }], llmCfg(), { sqlText, columnOrigins, targetId: "dev-main", fetchImpl });
  assert.equal(devRow.Descrizione, "Pagamento fattura");
  assert.equal(calls, 1);

  const failingFetch = async () => {
    calls += 1;
    throw new Error("provider down");
  };
  const [prodRow] = await anonymizeRows([{ Descrizione: "Mario Rossi" }], llmCfg(), { sqlText, columnOrigins, targetId: "prod-main", fetchImpl: failingFetch });
  assert.equal(calls, 2, "the prod target must ask the provider instead of reusing the dev verdict");
  assert.match(prodRow.Descrizione, /^TEXT_/);

  const keys = __anonymizationCoreTestUtils.getKindCacheKeys();
  assert.equal(keys.length, 1);
  assert.ok(keys[0].startsWith('"dev-main"|'));
});

test("cache scopes keep case-distinct target ids apart", () => {
  const { buildCacheScope } = __anonymizationCoreTestUtils;
  assert.notEqual(buildCacheScope("client-a", "SELECT 1 FROM t"), buildCacheScope("CLIENT-A", "SELECT 1 FROM t"));
});

test("personal fiscal codes are masked in cf columns; 11-digit codes only when they are valid VAT numbers", async () => {
  const rows = await anonymizeRows(
    [
      { cf: "RSSMRA80A01H501U", piva: "12345678901" },
      { cf: "RSSMRA80A01H50MM", piva: null },
      { cf: "rssmra80a01h501u", piva: null },
      { cf: "12345678901", piva: null },
      { cf: "RSSMRA80A01H501A", piva: null }
    ],
    BASE_CFG,
    { columnOrigins: resolvedOrigins("cf", "piva") }
  );
  assert.match(rows[0].cf, /^CF_[A-F0-9]{10}$/);
  assert.match(rows[1].cf, /^CF_[A-F0-9]{10}$/, "omocodia");
  assert.equal(rows[2].cf, rows[0].cf, "case does not change the pseudonym");
  assert.equal(rows[3].cf, "12345678901", "not a personal fiscal code, and not a valid VAT number either");
  assert.equal(rows[4].cf, "RSSMRA80A01H501A", "an invalid control character is not a fiscal code");
  assert.equal(rows[0].piva, "12345678901");
});

test("personal fiscal codes inside file names and free text are masked, the rest is kept", async () => {
  const [row] = await anonymizeRows(
    [{ nomefile: "ITVRDGPP85T10F205R_00001.xml", stato: "cliente VRDGPP85T10F205R ok" }],
    BASE_CFG,
    { columnOrigins: resolvedOrigins("nomefile", "stato") }
  );
  assert.match(row.nomefile, /^ITCF_[A-F0-9]{10}_00001\.xml$/);
  assert.match(row.stato, /^cliente CF_[A-F0-9]{10} ok$/);
});

test("mixed-case blobs are not mistaken for fiscal codes", async () => {
  const blob = "QmFzZTY0VRDGPP85t10F205RbG9i";
  const [row] = await anonymizeRows([{ stato: blob, tipo: "VRDGPP85T10F205RX" }], BASE_CFG, {
    columnOrigins: resolvedOrigins("stato", "tipo")
  });
  assert.equal(row.stato, blob);
  assert.equal(row.tipo, "VRDGPP85T10F205RX", "a longer alphanumeric run is not a fiscal code");
});

test("file names are not person names, even when the provider says so", async () => {
  __anonymizationCoreTestUtils.resetKindCache();
  const rows = [{ nomefile: "IT01234567890_00001.xml", NomeFileOriginale: "fattura marzo.pdf", file_name: "a.zip" }];
  const [heuristic] = await anonymizeRows(rows, BASE_CFG, {
    columnOrigins: resolvedOrigins("nomefile", "NomeFileOriginale", "file_name")
  });
  assert.deepEqual(heuristic, rows[0]);

  __anonymizationCoreTestUtils.resetKindCache();
  const [llm] = await anonymizeRows(rows, llmCfg(), {
    sqlText: "SELECT nomefile, NomeFileOriginale, file_name FROM dbo.t",
    columnOrigins: resolvedOrigins("nomefile", "NomeFileOriginale", "file_name"),
    fetchImpl: llmFetch({ nomefile: "name", nome_file_originale: "name", file_name: "text" })
  });
  assert.deepEqual(llm, rows[0]);
});

test("file names stay masked when the column is computed", async () => {
  const [row] = await anonymizeRows([{ nomefile: "Rossi" }], BASE_CFG, {
    sqlText: "SELECT cognome AS nomefile FROM dbo.t",
    columnOrigins: { nomefile: null }
  });
  assert.notEqual(row.nomefile, "Rossi");
});

test("plain date/time columns stay in clear, birth dates and computed columns are masked", async () => {
  __anonymizationCoreTestUtils.resetKindCache();
  const rows = [
    {
      DataCreazione: "2026-11-05T10:31:00.000Z",
      data_scadenziario: "2026-12-31",
      datainvio: "2026-11-05 10:31:00",
      data_nascita: "1980-01-01T00:00:00.000Z"
    }
  ];
  const [llm] = await anonymizeRows(rows, llmCfg(), {
    sqlText: "SELECT DataCreazione, data_scadenziario, datainvio, data_nascita FROM dbo.t",
    columnOrigins: resolvedOrigins("DataCreazione", "data_scadenziario", "datainvio", "data_nascita"),
    fetchImpl: llmFetch({ data_creazione: "date", data_scadenziario: "text", datainvio: "date", data_nascita: "none" })
  });
  assert.equal(llm.DataCreazione, "2026-11-05T10:31:00.000Z");
  assert.equal(llm.data_scadenziario, "2026-12-31");
  assert.equal(llm.datainvio, "2026-11-05 10:31:00");
  assert.match(llm.data_nascita, /^DATE_/);

  const [derived] = await anonymizeRows([{ x: "1980-01-01T00:00:00.000Z" }], BASE_CFG, {
    sqlText: "SELECT data_nascita AS x FROM dbo.t",
    columnOrigins: { x: null }
  });
  assert.notEqual(derived.x, "1980-01-01T00:00:00.000Z", "aliases cannot unlock dates");
});

test("a column mixing dates and other text is not treated as a date column", async () => {
  const [, second] = await anonymizeRows(
    [{ riferimento_cliente: "2026-11-05" }, { riferimento_cliente: "Mario Rossi" }],
    BASE_CFG,
    { columnOrigins: resolvedOrigins("riferimento_cliente") }
  );
  assert.notEqual(second.riferimento_cliente, "Mario Rossi");
});

test("the provider receives each column with its source table, never for computed columns", async () => {
  __anonymizationCoreTestUtils.resetKindCache();
  let sent;
  const fetchImpl = async (_url, init) => {
    sent = JSON.parse(init.body);
    return { ok: true, async json() { return { message: { content: JSON.stringify({ fields: {} }) } }; } };
  };
  await anonymizeRows([{ Descrizione: "x", y: "z" }], llmCfg(), {
    sqlText: "SELECT f.Descrizione, UPPER(f.Altro) AS y FROM dbo.Fat_PA f",
    columnOrigins: { Descrizione: { schema: "dbo", table: "Fat_PA", column: "Descrizione" }, y: null },
    fetchImpl
  });
  const messages = sent.messages ?? [];
  const system = messages.find(m => m.role === "system")?.content ?? "";
  const user = JSON.parse(messages.find(m => m.role === "user")?.content ?? "{}");
  const byKey = Object.fromEntries(user.fields.map(f => [f.key, f]));
  assert.equal(byKey.Descrizione.table, "dbo.Fat_PA");
  assert.equal(byKey.Descrizione.computed, false);
  assert.equal(byKey.y.table, null);
  assert.equal(byKey.y.computed, true);
  assert.match(system, /Use date only for birth dates/);
});

test("the report says when and why provider classification failed", async () => {
  __anonymizationCoreTestUtils.resetKindCache();
  let report;
  const slow = async () => {
    throw new DOMException("Ollama provider request timed out after 5000ms.", "AbortError");
  };
  const [row] = await anonymizeRows([{ Descrizione: "Mario Rossi" }], llmCfg(), {
    sqlText: "SELECT Descrizione FROM dbo.t",
    columnOrigins: resolvedOrigins("Descrizione"),
    fetchImpl: slow,
    onReport: r => { report = r; }
  });
  assert.match(row.Descrizione, /^TEXT_/, "fail-closed default still applies");
  assert.equal(report.provider.status, "failed:timeout");
  assert.equal(JSON.stringify(report).includes("Mario"), false);

  __anonymizationCoreTestUtils.resetKindCache();
  await anonymizeRows([{ Descrizione: "consegna" }], llmCfg(), {
    sqlText: "SELECT Descrizione FROM dbo.t2",
    columnOrigins: resolvedOrigins("Descrizione"),
    fetchImpl: llmFetch({ Descrizione: { kind: "none", confidence: 0.95 } }),
    onReport: r => { report = r; }
  });
  assert.equal(report.provider.status, "ok");
  assert.equal(report.provider.classified, 1);

  await anonymizeRows([{ x: "a" }], BASE_CFG, { onReport: r => { report = r; } });
  assert.equal(report.provider.status, "skipped:deterministic", "BASE_CFG is deterministic: no provider call");
});

test("deterministic mode never calls the provider, even with hybrid field identification", async () => {
  __anonymizationCoreTestUtils.resetKindCache();
  let called = false;
  let report;
  await anonymizeRows([{ Descrizione: "x" }], { ...llmCfg(), mode: "deterministic" }, {
    sqlText: "SELECT Descrizione FROM dbo.t",
    columnOrigins: resolvedOrigins("Descrizione"),
    fetchImpl: async () => { called = true; throw new Error("must not be called"); },
    onReport: r => { report = r; }
  });
  assert.equal(called, false);
  assert.equal(report.provider.status, "skipped:deterministic");
});

