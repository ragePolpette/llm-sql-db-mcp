// Masach gateway backend: reversible placeholders ([PERSONA_3], [PIVA_7]) shared with every other
// system that uses the same gateway (memory server, Jira proxy, Persona), instead of one-way hashes.
//
// Two directions:
// - out: the anonymizer decides which cells are sensitive exactly as with hashes; the masker swaps
//   each sensitive value for a temporary marker, then `flush` sends all values to the gateway in one
//   request and puts the placeholders in place of the markers. Fail closed: no placeholder, no rows.
// - in: a placeholder written by the client inside a string literal becomes a bound parameter whose
//   value the gateway resolves (`rewriteQueryPlaceholders`). The value never enters the SQL text, so
//   a stored value with a quote cannot break or inject into the statement, and it never goes back to
//   the client: results are masked again on the way out.

import { tokenizeSql } from "../sql-guard.js";

// Anonymizer kinds -> gateway kinds.
export const GATEWAY_KINDS = Object.freeze({
  name: "PERSONA",
  org: "AZIENDA",
  address: "INDIRIZZO",
  city: "INDIRIZZO",
  email: "EMAIL",
  phone: "TELEFONO",
  iban: "IBAN",
  date: "ALTRO",
  text: "ALTRO",
  cf: "CF",
  piva: "PIVA"
});

const PLACEHOLDER_KINDS = "PERSONA|AZIENDA|EMAIL|TELEFONO|IBAN|CF|PIVA|INDIRIZZO|URL|ALTRO";
const PLACEHOLDER_REGEX = new RegExp(`\\[(?:${PLACEHOLDER_KINDS})_\\d+\\]`, "g");
const PLACEHOLDER_EXACT = new RegExp(`^\\[(?:${PLACEHOLDER_KINDS})_\\d+\\]$`);
const MARKER_REGEX = /\uE000(\d+)\uE001/g;
const PARAM_PREFIX = "masach_";

export class GatewayError extends Error {
  constructor(message, { code = "gateway_error", ...details } = {}) {
    super(message);
    this.name = "GatewayError";
    this.code = code;
    this.details = details;
  }
}

// "sql:<target_id>": the source the gateway records surfaces under, so a value resolved for a query
// on this target is written the way this database writes it.
export function sourceForTarget(targetId) {
  const clean = String(targetId || "").toLowerCase().replace(/[^a-z0-9._:-]+/g, "-").replace(/^-+|-+$/g, "");
  return `sql:${clean || "target"}`.slice(0, 64);
}

export function createGatewayClient({ url, token, namespace = "default", timeoutMs = 5000, fetchImpl = globalThis.fetch }) {
  if (!url || !token) {
    throw new GatewayError("MASACH_URL and MASACH_TOKEN are required for targets with anonymization_backend \"gateway\".", {
      code: "gateway_not_configured"
    });
  }
  const base = String(url).replace(/\/+$/, "");

  async function post(path, body) {
    let response;
    try {
      response = await fetchImpl(`${base}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ namespace, ...body }),
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (error) {
      throw new GatewayError("Anonymization gateway unreachable.", { code: "gateway_unreachable", cause: error?.name });
    }
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      // Gateway errors are value-free by design; still, keep only the status and the error code text.
      throw new GatewayError(`Anonymization gateway refused the request (${response.status}).`, {
        code: "gateway_refused",
        status: response.status,
        gateway_error: typeof payload?.error === "string" ? payload.error.slice(0, 200) : null
      });
    }
    return payload;
  }

  return {
    namespace,

    // [{ text, kind }] -> [placeholder text], in order. `kind` is a gateway kind (PERSONA, PIVA...).
    async pseudonymizeValues(items, source) {
      if (items.length === 0) return [];
      const payload = await post("/v1/pseudonymize", {
        source,
        segments: items.map((item, index) => ({ id: `v${index}`, text: item.text, column_kind: item.kind }))
      });
      const byId = new Map((payload?.segments ?? []).map(segment => [segment.id, segment.text]));
      return items.map((_, index) => {
        const text = byId.get(`v${index}`);
        if (typeof text !== "string") {
          throw new GatewayError("Anonymization gateway returned an incomplete answer.", { code: "gateway_incomplete" });
        }
        return text;
      });
    },

    // [placeholder] -> Map(placeholder -> value | null)
    async resolve(placeholders, source) {
      if (placeholders.length === 0) return new Map();
      const payload = await post("/v1/resolve", { source, placeholders });
      return new Map((payload?.values ?? []).map(item => [item.placeholder, item.value ?? null]));
    }
  };
}

// The anonymizer calls `replace(kind, value)` where it would compute a hash token; `flush` swaps the
// markers for gateway placeholders. Identical (kind, value) pairs share one marker.
export function createGatewayMasker(client, source) {
  const items = [];
  const index = new Map();

  return {
    replace(kind, value) {
      const gatewayKind = GATEWAY_KINDS[kind];
      const raw = String(value ?? "");
      if (!gatewayKind || raw.trim() === "") return raw;
      const key = `${gatewayKind}\u0000${raw}`;
      let id = index.get(key);
      if (id === undefined) {
        id = items.length;
        items.push({ text: raw, kind: gatewayKind });
        index.set(key, id);
      }
      return `\uE000${id}\uE001`;
    },

    async flush(rows) {
      if (items.length === 0) return rows;
      const placeholders = await client.pseudonymizeValues(items, source);
      const swap = text =>
        text.replace(MARKER_REGEX, (_, id) => {
          const placeholder = placeholders[Number(id)];
          if (placeholder === undefined) {
            throw new GatewayError("Unknown anonymization marker.", { code: "gateway_incomplete" });
          }
          return placeholder;
        });
      return rows.map(row => {
        if (!row || typeof row !== "object") return row;
        const out = {};
        for (const [key, value] of Object.entries(row)) {
          out[key] = typeof value === "string" ? swap(value) : value;
        }
        return out;
      });
    }
  };
}

// Placeholders in string literals -> bound parameters with the original values.
//   WHERE piva = '[PIVA_3]'            -> WHERE piva = @masach_0      (@masach_0 = 'IT03714820598')
//   WHERE note LIKE '%[PERSONA_2]%'    -> WHERE note LIKE @masach_1   (@masach_1 = '%Mario Rossi%')
// Placeholders in the caller's own parameter values are resolved too. A placeholder written as a
// bracketed identifier ([PIVA_3] without quotes) is refused: T-SQL would read it as a column name.
export async function rewriteQueryPlaceholders({ sql, parameters = {}, client, source }) {
  const tokens = tokenizeSql(sql);
  const literals = [];
  const wanted = new Set();

  for (const token of tokens) {
    if (token.type === "quoted" && PLACEHOLDER_EXACT.test(`[${token.value}]`)) {
      throw new GatewayError(
        `Placeholder [${token.value}] must be written as a string literal: '[${token.value}]'.`,
        { code: "placeholder_not_quoted" }
      );
    }
    if (token.type === "string") {
      const found = token.value.match(PLACEHOLDER_REGEX);
      if (found) {
        literals.push(token);
        found.forEach(placeholder => wanted.add(placeholder));
      }
    }
  }
  for (const value of Object.values(parameters)) {
    if (typeof value === "string") {
      (value.match(PLACEHOLDER_REGEX) ?? []).forEach(placeholder => wanted.add(placeholder));
    }
  }

  if (wanted.size === 0) {
    return { sql, parameters, placeholders: [], resolvedValues: [] };
  }

  const resolved = await client.resolve([...wanted], source);
  const unknown = [...wanted].filter(placeholder => typeof resolved.get(placeholder) !== "string");
  if (unknown.length > 0) {
    throw new GatewayError(`Unknown placeholder(s): ${unknown.join(", ")}.`, { code: "placeholder_unknown", placeholders: unknown });
  }
  const restore = text => text.replace(PLACEHOLDER_REGEX, placeholder => resolved.get(placeholder));

  const nextParameters = {};
  for (const [name, value] of Object.entries(parameters)) {
    if (name.startsWith(PARAM_PREFIX)) {
      throw new GatewayError(`Parameter names starting with "${PARAM_PREFIX}" are reserved.`, { code: "invalid_parameters" });
    }
    nextParameters[name] = typeof value === "string" ? restore(value) : value;
  }

  let rewritten = "";
  let cursor = 0;
  literals.forEach((token, position) => {
    const name = `${PARAM_PREFIX}${position}`;
    nextParameters[name] = restore(token.value);
    rewritten += `${sql.slice(cursor, token.start)}@${name}`;
    cursor = token.end;
  });
  rewritten += sql.slice(cursor);

  return {
    sql: rewritten,
    parameters: nextParameters,
    placeholders: [...wanted],
    resolvedValues: [...wanted].map(placeholder => [placeholder, resolved.get(placeholder)])
  };
}

export function containsPlaceholder(sql, parameters = {}) {
  const has = text => typeof text === "string" && new RegExp(PLACEHOLDER_REGEX.source).test(text);
  return has(sql) || Object.values(parameters ?? {}).some(has);
}

// Last line of defence for messages that go back to the client or into logs: any original value
// resolved for this query is put back as its placeholder.
export function scrubResolvedValues(text, resolvedValues = []) {
  let out = String(text ?? "");
  const ordered = [...resolvedValues].sort((a, b) => b[1].length - a[1].length);
  for (const [placeholder, value] of ordered) {
    if (value && value.length >= 2) {
      out = out.split(value).join(placeholder);
    }
  }
  return out;
}
