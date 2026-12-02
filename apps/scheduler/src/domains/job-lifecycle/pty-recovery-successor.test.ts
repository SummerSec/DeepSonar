import assert from "node:assert/strict";
import test from "node:test";

import { controlInputDigest } from "../event-ingestion/control-receipt.js";
import {
  issuePtySuccessorAuthorization,
  ptySuccessorDigest,
  readPtySuccessorAuthorization,
  PTY_SUCCESSOR_ACTION,
  PTY_SUCCESSOR_SCHEMA,
  type PtySuccessorAuthorization,
} from "./pty-recovery-successor.js";

const JOB = "11111111-1111-4111-8111-111111111111";
const PROJECT = "22222222-2222-4222-8222-222222222222";
const PREDECESSOR = "33333333-3333-4333-8333-333333333333";
const CHECKPOINT = "44444444-4444-4444-8444-444444444444";
// 封存凭据里的摘要必须是 canonical JSON 的摘要，而不是随手一个 64 位十六进制串。
const CHECKPOINT_SHA = sealedDigest();
const SNAPSHOT_SHA = "b".repeat(64);
const PAYLOAD_SHA = "c".repeat(64);

const input: PtySuccessorAuthorization = {
  job_id: JOB,
  project_id: PROJECT,
  predecessor_attempt_id: PREDECESSOR,
  successor_attempt_no: 2,
  checkpoint_id: CHECKPOINT,
  checkpoint_sha256: CHECKPOINT_SHA,
  snapshot_sha256: SNAPSHOT_SHA,
  payload_sha256: PAYLOAD_SHA,
  deadline: "2026-12-02T12:00:00.000Z",
};

type Tx = Parameters<typeof issuePtySuccessorAuthorization>[0];

function fakeTx(options: {
  predecessor?: Record<string, unknown> | null;
  sealed?: Array<Record<string, unknown>>;
  existing?: Array<Record<string, unknown>>;
  inserts?: Array<Record<string, unknown>>;
}): Tx {
  const tag = (strings: TemplateStringsArray) => {
    const text = strings.join("?");
    if (text.includes("FROM job_attempts a JOIN jobs j")) {
      return Promise.resolve(options.predecessor === null ? [] : [options.predecessor ?? { attempt_no: 1, status: "failed", project_id: PROJECT }]);
    }
    if (text.includes("FROM audit_logs") && text.includes("LIMIT 2") && !text.includes("predecessor_attempt_id")) {
      return Promise.resolve(options.sealed ?? [{ after_json: { manifest: sealedManifest(), manifest_sha256: CHECKPOINT_SHA } }]);
    }
    if (text.includes("predecessor_attempt_id")) return Promise.resolve(options.existing ?? []);
    if (text.includes("INSERT INTO audit_logs")) {
      options.inserts?.push({});
      return Promise.resolve([]);
    }
    return Promise.resolve([]);
  };
  return Object.assign(tag, { json: (value: unknown) => value }) as never as Tx;
}

function sealedDigest(): string {
  return controlInputDigest(reflectManifest());
}

function reflectManifest(): Record<string, unknown> {
  return { checkpoint_id: CHECKPOINT, job_id: JOB, attempt_id: PREDECESSOR, sandbox_id: "s", session_id: "x" };
}

function sealedManifest(): Record<string, unknown> {
  return reflectManifest();
}

test("#1181 后继授权一次签发、摘要可复算，重复签发被拒", async () => {
  const inserts: Array<Record<string, unknown>> = [];
  const issued = await issuePtySuccessorAuthorization(fakeTx({ inserts }), input);
  assert.equal(issued.authorization.successor_attempt_no, 2);
  assert.equal(issued.digest, ptySuccessorDigest(issued.authorization));
  assert.equal(inserts.length, 1, "恰好写一条授权审计");

  await assert.rejects(
    issuePtySuccessorAuthorization(fakeTx({ existing: [{ "?column?": 1 }] }), input),
    /PTY_SUCCESSOR_ALREADY_ISSUED/u,
    "同一前驱不得签发第二次",
  );
});

test("#1181 前驱状态、Attempt 跳号、封存凭据不符都必须拒绝", async () => {
  await assert.rejects(
    issuePtySuccessorAuthorization(fakeTx({ predecessor: { attempt_no: 1, status: "running", project_id: PROJECT } }), input),
    /PTY_SUCCESSOR_PREDECESSOR_NOT_TERMINAL/u,
  );
  await assert.rejects(
    issuePtySuccessorAuthorization(fakeTx({ predecessor: { attempt_no: 1, status: "failed", project_id: PROJECT } }), { ...input, successor_attempt_no: 3 }),
    /PTY_SUCCESSOR_ATTEMPT_JUMP/u,
    "只能紧接前驱的下一个 Attempt",
  );
  await assert.rejects(
    issuePtySuccessorAuthorization(fakeTx({ sealed: [] }), input),
    /PTY_SUCCESSOR_CHECKPOINT_AMBIGUOUS/u,
    "没有封存凭据不得签发",
  );
  await assert.rejects(
    issuePtySuccessorAuthorization(fakeTx({ sealed: [
      { after_json: { manifest: sealedManifest(), manifest_sha256: CHECKPOINT_SHA } },
      { after_json: { manifest: sealedManifest(), manifest_sha256: CHECKPOINT_SHA } },
    ] }), input),
    /PTY_SUCCESSOR_CHECKPOINT_AMBIGUOUS/u,
    "两条封存凭据属于歧义，不签发",
  );
  await assert.rejects(
    issuePtySuccessorAuthorization(fakeTx({ sealed: [{ after_json: { manifest: sealedManifest(), manifest_sha256: "d".repeat(64) } }] }), input),
    /PTY_SUCCESSOR_CHECKPOINT_MISMATCH/u,
  );
  await assert.rejects(
    issuePtySuccessorAuthorization(fakeTx({}), { ...input, snapshot_sha256: "not-a-sha" }),
    /PTY_SUCCESSOR_INVALID:snapshot_sha256/u,
  );
});

function fakeReader(rows: Array<Record<string, unknown>>) {
  const tag = (strings: TemplateStringsArray) => {
    const text = strings.join("?");
    if (text.includes(PTY_SUCCESSOR_ACTION) || text.includes("FROM audit_logs")) return Promise.resolve(rows);
    return Promise.resolve([]);
  };
  return tag as never as Parameters<typeof readPtySuccessorAuthorization>[0];
}

test("#1181 读取后继授权：缺失为 null，歧义与摘要篡改必须抛错", async () => {
  assert.equal(await readPtySuccessorAuthorization(fakeReader([]), { jobId: JOB, attemptNo: 2 }), null);

  const good = { schema: PTY_SUCCESSOR_SCHEMA, ...input, digest: ptySuccessorDigest(input) };
  const read = await readPtySuccessorAuthorization(fakeReader([{ after_json: good }]), { jobId: JOB, attemptNo: 2 });
  assert.equal(read?.checkpoint_id, CHECKPOINT);
  assert.equal(read?.successor_attempt_no, 2);

  await assert.rejects(
    readPtySuccessorAuthorization(fakeReader([{ after_json: good }, { after_json: good }]), { jobId: JOB, attemptNo: 2 }),
    /PTY_SUCCESSOR_AMBIGUOUS/u,
  );
  await assert.rejects(
    readPtySuccessorAuthorization(fakeReader([{ after_json: { ...good, checkpoint_sha256: "e".repeat(64) } }]), { jobId: JOB, attemptNo: 2 }),
    /PTY_SUCCESSOR_DIGEST_MISMATCH/u,
    "摘要被改过的授权不得被接受",
  );
  await assert.rejects(
    readPtySuccessorAuthorization(fakeReader([{ after_json: { ...good, job_id: "55555555-5555-4555-8555-555555555555" } }]), { jobId: JOB, attemptNo: 2 }),
    /PTY_SUCCESSOR_DIGEST_MISMATCH|PTY_SUCCESSOR_JOB_MISMATCH/u,
  );
});