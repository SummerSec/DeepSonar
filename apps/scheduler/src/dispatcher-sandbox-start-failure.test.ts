import assert from "node:assert/strict";
import test from "node:test";
import { classifyDispatcherFailure } from "./dispatcher.js";
import { classifySandboxStartFailure } from "./sandbox-start-failure.js";

test("#1473 端口证据齐全时归为 egress_port_conflict", () => {
  const observed = 'Egress sidecar container failed to start. (500; DOCKER::SANDBOX_START_FAILED) '
    + 'ports are not available: exposing port TCP 0.0.0.0:43397 -> 127.0.0.1:0: '
    + 'listen tcp4 0.0.0.0:43397: bind: An attempt was made to access a socket in a way forbidden by its access permissions.';
  assert.equal(classifySandboxStartFailure(observed), "egress_port_conflict");
  assert.equal(classifyDispatcherFailure(new Error(observed)).reason, "egress_port_conflict");
});

test("#1473 只有起沙箱失败、没有端口证据时归为 sandbox_start_failed", () => {
  const observed = "Egress sidecar container failed to start. (500; DOCKER::SANDBOX_START_FAILED)";
  assert.equal(classifySandboxStartFailure(observed), "sandbox_start_failed");
  assert.equal(classifyDispatcherFailure(new Error(observed)).reason, "sandbox_start_failed");
});

test("#1473 出站端口暴露被占也算端口冲突证据", () => {
  const observed = "create sandbox failed: SANDBOX_START_FAILED; exposing port TCP 0.0.0.0:43397; "
    + "listen tcp4 0.0.0.0:43397: bind: address already in use";
  assert.equal(classifySandboxStartFailure(observed), "egress_port_conflict");
});

test("#1473 没有出站上下文的监听冲突不算 egress 端口冲突", () => {
  const observed = "create sandbox failed: SANDBOX_START_FAILED; listen tcp4 0.0.0.0:43397: bind: address already in use";
  assert.equal(classifySandboxStartFailure(observed), "sandbox_start_failed", "业务容器的监听冲突不能指向 egress 恢复方式");
});

test("#1473 只有 exposing port 上下文而无端口冲突证据时归为 sandbox_start_failed", () => {
  const observed = "create sandbox failed: SANDBOX_START_FAILED; exposing port TCP 0.0.0.0:43397 failed: context canceled";
  assert.equal(classifySandboxStartFailure(observed), "sandbox_start_failed");
  assert.equal(classifyDispatcherFailure(new Error(observed)).reason, "sandbox_start_failed");
});

test("#1473 认不出来的错误仍是通用 exception，不猜", () => {
  assert.equal(classifySandboxStartFailure("provider returned 502"), null);
  assert.equal(classifyDispatcherFailure(new Error("provider returned 502")).reason, "exception");
  assert.equal(classifyDispatcherFailure(new Error("SANDBOX_START_FAILED but nothing about sockets")).reason, "sandbox_start_failed");
});
