// Offline only. Input is limited to generated questions and answer text.
// No account IDs, request headers, provider settings or CLI history are needed.
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { webcrypto, createHash } from "node:crypto";
import { generateChallenges } from "./dubias/challenges.js";
import { parseNumbers } from "./dubias/fpd-gbqws3kn.js";
import { analyzeSharedOutputs, supportsSharedDetector } from "./dubias/fpd-r7exp63t.js";
import { decodeDetector } from "./dubias/fpd-v7qh6e8w.js";

globalThis.crypto ??= webcrypto;
const read = name => readFileSync(new URL("./dubias/" + name, import.meta.url));
const bank = JSON.parse(read("bank.json"));
const bytes = gunzipSync(read("shared_detector.bin.gz"));
const revision = createHash("sha256").update(bytes).digest("hex");
const detector = decodeDetector(bytes);
if (revision !== "5c4d26ea355a49dc4833cd3ad6054e5d1007be6bb1c86fc9f498d0ab064d5457" ||
    !supportsSharedDetector(bank, detector)) throw Error("Dubias detector/bank mismatch");

function rank(samples, partial = false) {
  return analyzeSharedOutputs(samples, bank, detector, { allowPartial: partial });
}

function scoreRound(questions, answers) {
  const samples = questions.map(({ expected_count }, i) => ({
    text: answers[i] || "", expected_count,
  }));
  const out = rank(samples, true);
  const probes = out.diagnostics.map((d, i) => ({
    validNumbers: d.parsed_numbers, minimum: d.minimum_numbers, valid: d.accepted,
    uniqueNumbers: new Set(parseNumbers(samples[i].text)).size,
  }));
  const candidates = out.results.slice(0, 5).map(({model, probability, score}) => ({model, probability, score}));
  if (!candidates.length) return {
    status: out.decision === "not_model" ? "NOT_MODEL" : "INSUFFICIENT",
    reason: out.evidence.reason, probes, candidates, usedProbes: out.used_outputs, partial: false,
  };
  const model = candidates[0].model;
  const partial = out.decision === "partial";
  const dropOne = out.used_outputs >= 2
    ? samples.map((_, i) => probes[i].valid ? (rank(samples.filter((_, j) => j !== i), true).results[0]?.model ?? null) : null)
    : [];
  const stable = !partial && dropOne.length === samples.length && dropOne.every(m => m === model);
  return {
    status: partial ? "PARTIAL" : "RANKED",
    partial, usedProbes: out.used_outputs,
    ...(partial ? { reason: out.evidence.reason } : {}),
    model, candidates, probes, dropOne, stable,
  };
}

function scoreTarget(questions, answers) {
  const rounds = questions.map((q, i) => scoreRound(q, answers.slice(i * 3, i * 3 + 3)));
  const votes = new Map();
  let scoredRounds = 0;
  for (const r of rounds) {
    if (r.model) {
      scoredRounds++;
      votes.set(r.model, (votes.get(r.model) || 0) + 1);
    }
  }
  const [model, hits] = [...votes].sort((a, b) => b[1] - a[1])[0] || [null, 0];
  const ranked = scoredRounds > 0 && hits > scoredRounds / 2;
  const hasPartial = rounds.some(r => r.partial) || scoredRounds < rounds.length;
  return {
    method: detector.schema, revision, bankSize: bank.models.length,
    status: ranked ? (hasPartial ? "PARTIAL" : "RANKED") : rounds.length === 1 ? rounds[0].status : "NO_MAJORITY",
    model: ranked ? model : null, hits, scoredRounds, partial: ranked && hasPartial, rounds,
    stable: ranked && !hasPartial && rounds.every(r => r.model === model && r.stable),
  };
}

// Read from a pipe asynchronously so large replays also work with nonblocking stdin.
let payload = "";
for await (const chunk of process.stdin.setEncoding("utf8")) payload += chunk;
const input = JSON.parse(payload);
const output = input.generate
  ? Array.from({length:input.generate}, () => generateChallenges())
  : input.answers.map(rows => scoreTarget(input.questions, rows));
process.stdout.write(JSON.stringify(output));
