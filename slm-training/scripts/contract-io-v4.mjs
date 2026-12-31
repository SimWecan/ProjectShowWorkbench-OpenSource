#!/usr/bin/env node
/** Shared V4 ChatML boundary. Only synthetic fixtures exercise the training path in --check. */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { buildContractPayload, productionPayload, V4_METADATA } from "../../server/secretary/contract-payloads.mjs";
import { INPUT_DIGEST, computeInputDigest, verifyInputDigest } from "../../server/secretary/contract-inputs.mjs";
import { CONTRACT_NAMES, PROMPT_DIGEST, getContractSystemPrompt } from "../../server/secretary/contract-prompts.mjs";
import { validTrainingOutput } from "../../server/secretary/lora-dataset.mjs";
import { assertTraceSanitized } from "../../server/secretary/trace.mjs";
import { FULL_BENCHMARK_COUNT, FULL_BENCHMARK_FILES, loadFullBenchmark } from "./evaluate.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
const hash = data => createHash("sha256").update(data).digest("hex");

function messages({ systemPrompt, messages }) {
  return [{ role: "system", content: systemPrompt }, ...messages];
}

// V4 training uses new facts only. Never enable the legacy V3 'expected' alias here.
export function buildTrainingMessages(contract, input) {
  return messages(buildContractPayload(contract, input, { source: "production" }));
}

export function buildTrainingExample({ contract, input, output, ...extra }) {
  if (Object.keys(extra).length || output?.schemaVersion !== contract || !validTrainingOutput(output)) {
    throw new TypeError("Invalid V4 SFT record");
  }
  const record = {
    messages: [...buildTrainingMessages(contract, input), { role: "assistant", content: JSON.stringify(output) }],
    metadata: { contract, ...V4_METADATA },
  };
  assertTraceSanitized(record);
  return record;
}

// Atomic in-memory export for T84–T86. Never skip invalid rows or generate an answer.
export function exportTrainingJsonl(records, options = {}) {
  verifyVersions(options);
  if (!Array.isArray(records) || !records.length) throw new Error("Empty SFT batch");
  return Array.from(records, row => JSON.stringify(buildTrainingExample(row)) + "\n").join("");
}

export function buildEvaluationMessages(contract, input, mode = "normalized") {
  if (mode === "raw") return [
    { role: "system", content: getContractSystemPrompt(contract) },
    { role: "user", content: JSON.stringify(input) },
  ];
  if (mode !== "normalized") throw new TypeError("Unknown input mode");
  return messages(buildContractPayload(contract, input, { source: "eval" }));
}

function verifyVersions({
  inputManifest, expectedInputDigest, expectedPromptDigest,
} = {}) {
  const schema = read(path.join(root, "schemas/v4-inputs.json"));
  const manifest = read(path.join(root, "live-v4/contract/input-manifest.json"));
  if (computeInputDigest(schema) !== INPUT_DIGEST || !verifyInputDigest(manifest).ok ||
      (inputManifest && !isDeepStrictEqual(read(inputManifest), manifest)) ||
      (expectedInputDigest !== undefined && expectedInputDigest !== INPUT_DIGEST)) {
    throw new Error("INPUT_DIGEST or input manifest mismatch");
  }
  if (expectedPromptDigest && expectedPromptDigest !== PROMPT_DIGEST) throw new Error("PROMPT_DIGEST mismatch");
}

export function verifyContractIO(options = {}) {
  verifyVersions(options);
  const audit = read(path.join(root, "live-v4/audit/round2.json")).repository;
  if (audit.promptDigest !== PROMPT_DIGEST) throw new Error("PROMPT_DIGEST mismatch");
  // Bind order as well as the content of each original suite, including assertions.
  const suites = FULL_BENCHMARK_FILES.map(name => "datasets/" + name);
  if (!isDeepStrictEqual(suites, Object.keys(audit.sha256).filter(name => name.startsWith("datasets/")))) {
    throw new Error("Frozen benchmark order mismatch");
  }
  for (const file of [...suites, "schemas/v2-contracts.json", "live-v3/dataset-v3/prompt-manifest.json"]) {
    if (hash(fs.readFileSync(path.join(root, file))) !== audit.sha256[file]) throw new Error("Frozen file drift: " + file);
  }
  return { ...V4_METADATA, benchmarkDigest: hash(JSON.stringify(suites.map(file => [file, audit.sha256[file]]))) };
}

function sameBytes(left, right) {
  return left.length === right.length && left.every(({ role, content }, index) =>
    role === right[index].role && Buffer.from(content).equals(Buffer.from(right[index].content)));
}

function attempt(build) {
  try {
    return { messages: build() };
  } catch (error) {
    if (!error.code || !error.path) throw error;
    return { code: error.code, path: error.path };
  }
}

export function checkParity(fixtures) {
  const keys = new Set();
  let rejected = 0;
  for (const { contract, scenario, input, expectedError, equivalent } of fixtures) {
    const key = contract + "/" + scenario;
    if (keys.has(key)) throw new Error("Duplicate fixture " + key);
    keys.add(key);
    const original = structuredClone(input);
    const production = attempt(() => messages(productionPayload(contract, input)));
    const train = attempt(() => buildTrainingMessages(contract, input));
    const evaluation = attempt(() => buildEvaluationMessages(contract, input));
    if (!isDeepStrictEqual(input, original)) throw new Error("Input mutated: " + key);
    if (expectedError) {
      if (production.code !== expectedError || !isDeepStrictEqual(production, train) ||
          !isDeepStrictEqual(production, evaluation)) throw new Error("Rejection mismatch: " + key);
      rejected++;
    } else if (!production.messages || !train.messages || !evaluation.messages ||
        !sameBytes(production.messages, train.messages) || !sameBytes(production.messages, evaluation.messages) ||
        (equivalent && !sameBytes(production.messages, buildTrainingMessages(contract, equivalent)))) {
      throw new Error("UTF-8 mismatch: " + key);
    }
  }
  for (const name of CONTRACT_NAMES) {
    for (const scenario of ["normal", "alias", "missing", "conflict", "long", "injection"]) {
      if (!keys.has(name + "/" + scenario)) throw new Error("Missing fixture: " + name + "/" + scenario);
    }
  }
  return { total: keys.size, equal: keys.size - rejected, rejected };
}

// The scorer keeps its original cases. Only the two message arrays cross the inference boundary.
export function prepareInputAblation(benchmark, options = {}) {
  const lock = verifyContractIO(options);
  const frozen = loadFullBenchmark({ datasetsDir: path.join(root, "datasets"),
    contractsPath: path.join(root, "schemas/v2-contracts.json") });
  if (benchmark && !isDeepStrictEqual(benchmark.cases, frozen.cases)) throw new Error("Frozen case or assertion mismatch");
  const rows = frozen.cases.map(({ id, contract, input }) => {
    const raw = buildEvaluationMessages(contract, input, "raw");
    let normalized;
    try {
      normalized = buildEvaluationMessages(contract, input);
    } catch (error) {
      return { id, contract, raw, normalized: null, error: error.code || "INVALID_INPUT" };
    }
    if (raw[0].content !== normalized[0].content ||
        !sameBytes(normalized, buildEvaluationMessages(contract, JSON.parse(normalized[1].content)))) {
      throw new Error("Unstable V4 request " + id);
    }
    return { id, contract, raw, normalized };
  });
  const differences = rows.map(({ id, contract, raw, normalized, error }) => ({
    id, contract, systemSha256: hash(raw[0].content), rawSha256: hash(raw[1].content),
    normalizedSha256: normalized ? hash(normalized[1].content) : null,
    rawBytes: Buffer.byteLength(raw[1].content),
    normalizedBytes: normalized ? Buffer.byteLength(normalized[1].content) : null,
    changed: normalized ? !sameBytes(raw, normalized) : null, error: error ?? null,
  }));
  const rejected = rows.filter(row => row.error).length;
  if (rows.length !== FULL_BENCHMARK_COUNT) throw new Error("Incomplete ablation");
  const preview = { ...lock, caseCount: rows.length, rejected,
    changed: differences.filter(d => d.changed).length, differences };
  // Include the original scoring cases, both serialized requests and their metadata.
  const fingerprint = plan => hash(JSON.stringify([plan.benchmark.cases, plan.rows, plan.preview]));
  const initial = fingerprint({ benchmark: frozen, rows, preview });
  return Object.freeze({ benchmark: frozen, rows, preview, assertUnchanged() {
    if (fingerprint(this) !== initial) throw new Error("Input ablation plan drift");
  } });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3 || process.argv[2] !== "--check") throw new Error("Usage: contract-io-v4.mjs --check");
  const { parityFixtures } = await import("../../test/fixtures/contract-parity-v4/cases.mjs");
  const parity = checkParity(parityFixtures);
  const { preview: { differences, ...preview } } = prepareInputAblation();
  console.log(JSON.stringify({ ...preview, parity, modelStarted: false, trainingStarted: false }, null, 2));
  if (preview.rejected) process.exitCode = 1;
}
