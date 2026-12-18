import { getCatalog } from "./anonymization/catalog.js";
import { createGatewayMasker, GatewayError, sourceForTarget } from "./anonymization/gateway.js";
import {
  anonymizeRows,
  extractJsonFromText,
  parseProviderJson,
  __anonymizationCoreTestUtils
} from "./anonymization/core.js";

const NON_PROD_ENVIRONMENTS = new Set(["dev", "test", "staging"]);

function normalizeMode(mode) {
  const value = String(mode || "hybrid").trim().toLowerCase();
  if (value === "direct") {
    return "llm-strict";
  }
  return value;
}

function computeRowsByteLength(rows) {
  return Buffer.byteLength(JSON.stringify(rows), "utf8");
}

// Mirrors JSON.stringify(rows): "[" + rows joined by "," + "]", measured one row at a time.
function clampRowsToByteLimit(rows, maxResultBytes) {
  if (maxResultBytes === null || maxResultBytes === undefined) return rows;
  const acceptedRows = [];
  let resultBytes = 2;

  for (const row of rows) {
    const rowBytes = Buffer.byteLength(JSON.stringify(row) ?? "null", "utf8");
    const separatorBytes = acceptedRows.length === 0 ? 0 : 1;
    if (resultBytes + separatorBytes + rowBytes > maxResultBytes) {
      break;
    }

    resultBytes += separatorBytes + rowBytes;
    acceptedRows.push(row);
  }

  return acceptedRows;
}

function resolveFailOpen(target, providerConfig) {
  if (!providerConfig?.failOpen) {
    return false;
  }

  // Fail-open is an explicit opt-in for known non-production environments; a missing or
  // unrecognised environment label is treated as production.
  const environment = String(target?.environment || "").trim().toLowerCase();
  return NON_PROD_ENVIRONMENTS.has(environment);
}

// The provider actually consulted for this target: "none" when the mode or the field identification
// strategy never calls it, so responses do not suggest an LLM was involved.
function effectiveProvider(target, providerConfig) {
  const mode = normalizeMode(target.anonymization_mode);
  const strategy = String(providerConfig?.fieldIdentification || "hybrid").toLowerCase();
  if (mode === "deterministic") return "none";
  if (strategy === "heuristic" && mode !== "llm-strict") return "none";
  return target.llm_provider || "none";
}

function buildAnonymizerConfig(target, providerConfig) {
  const provider = String(target.llm_provider || "none").toLowerCase();
  const baseUrl = provider === "lmstudio"
    ? providerConfig.lmstudioBaseUrl
    : provider === "ollama"
      ? providerConfig.ollamaBaseUrl
      : "";

  return {
    provider,
    mode: normalizeMode(target.anonymization_mode),
    fieldIdentification: providerConfig.fieldIdentification,
    hashSalt: providerConfig.hashSalt,
    minConfidence: providerConfig.minConfidence,
    trust: target.anonymization_trust === "strict" ? "strict" : "corroborated",
    failOpen: resolveFailOpen(target, providerConfig),
    timeoutMs: providerConfig.timeoutMs,
    model: target.llm_model,
    baseUrl
  };
}

function splitOriginFields(queryResult) {
  const {
    column_origins: columnOrigins,
    column_origins_status: status,
    column_origins_reason: reason,
    column_origins_detail: detail,
    ...publicQueryResult
  } = queryResult;
  const resolved = status === "resolved" && columnOrigins && typeof columnOrigins === "object";
  return {
    publicQueryResult,
    columnOrigins: resolved ? columnOrigins : undefined,
    origins: {
      status: resolved ? "resolved" : "unavailable",
      reason: resolved ? null : reason ?? "not_provided",
      detail: resolved ? null : detail ?? null
    }
  };
}

function describeOriginReason(reason) {
  if (reason?.startsWith("unsupported_param_type:")) {
    const name = reason.slice("unsupported_param_type:".length);
    return `parameter @${name} has a type that cannot be described; pass a string, number, boolean, date or null`;
  }
  if (reason?.startsWith("describe_error") || reason === "describe_failed") {
    return "SQL Server could not describe the result set (for example temporary objects or constructs it cannot compile ahead of time); simplify the query";
  }
  if (reason === "describe_empty") {
    return "SQL Server returned no result-set description for this query";
  }
  return "column metadata was not available";
}

// Tells the calling client why its result is more masked than usual, so it can rewrite the query.
export function buildAnonymizationNotes(origins) {
  if (origins.status === "resolved") return [];
  return [
    `Column origins unavailable (${origins.reason}): ${describeOriginReason(origins.reason)}. ` +
      "Aliases cannot be verified, so every text column is masked."
  ];
}

export async function anonymizeQueryResult({
  target,
  queryResult,
  providerConfig,
  fetchImpl = globalThis.fetch,
  onReport
}) {
  if (!target.anonymization_enabled) {
    return {
      ...splitOriginFields(queryResult).publicQueryResult,
      anonymization_applied: false,
      anonymization_provider: "none",
      anonymization_mode: target.anonymization_mode
    };
  }

  // Column origins are an internal classification input: never forward schema details to the client.
  const { publicQueryResult, columnOrigins, origins } = splitOriginFields(queryResult);
  queryResult = publicQueryResult;
  const notes = buildAnonymizationNotes(origins);

  const anonymizerConfig = buildAnonymizerConfig(target, providerConfig);
  if (target.anonymization_backend === "gateway") {
    if (!providerConfig?.gatewayClient) {
      throw new GatewayError("Target uses the anonymization gateway but MASACH_URL/MASACH_TOKEN are not configured.", {
        code: "gateway_not_configured"
      });
    }
    anonymizerConfig.masker = createGatewayMasker(providerConfig.gatewayClient, sourceForTarget(target.target_id));
  }
  const maskedRows = await anonymizeRows(queryResult.rows, anonymizerConfig, {
    sqlText: queryResult.sql_text,
    columnOrigins,
    columnTypes: Array.isArray(queryResult.columns)
      ? Object.fromEntries(queryResult.columns.filter(column => column?.name).map(column => [column.name, column.type]))
      : null,
    catalog: getCatalog(providerConfig.catalogPath),
    targetId: target.target_id,
    onReport: typeof onReport === "function" ? report => onReport({ ...report, origins }) : undefined,
    fetchImpl
  });
  const boundedRows = clampRowsToByteLimit(maskedRows, queryResult.max_result_bytes_applied);

  return {
    ...queryResult,
    rows: boundedRows,
    row_count: boundedRows.length,
    result_bytes: computeRowsByteLength(boundedRows),
    truncated: queryResult.truncated || boundedRows.length < maskedRows.length,
    anonymization_applied: true,
    anonymization_provider: effectiveProvider(target, providerConfig),
    anonymization_mode: normalizeMode(target.anonymization_mode),
    anonymization_backend: target.anonymization_backend === "gateway" ? "gateway" : "hash",
    ...(notes.length > 0 ? { anonymization_notes: notes } : {})
  };
}

export {
  anonymizeRows,
  extractJsonFromText,
  parseProviderJson,
  __anonymizationCoreTestUtils
};

export const __anonymizerTestUtils = {
  clampRowsToByteLimit,
  normalizeMode,
  resolveFailOpen
};
