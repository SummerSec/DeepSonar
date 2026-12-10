import assert from "node:assert/strict";
import test from "node:test";
import { findCompletionProhibition } from "./prompt-completion-conflict.js";

test("#1498 识别要求 Worker 不提交完成信号的业务指令", () => {
  const cases = [
    "不要提交 emit_finding；不要提交 Hub 决策或完成信号，由 Hub 收敛。",
    "先提交事实，别提交完成信号。不要提交完成回执。",
    "你不需要提交 mark_job_done，Hub 会收敛。",
    "禁止调用 mark_job_done。",
    "无需提交完成提案。",
    // 前面的否认说的是别的事，不能压掉后面独立的禁止提交。
    "该接口并非高危漏洞，只做核对，不要提交完成信号。",
    // 明确并列对象与指示定语仍应命中。
    "不要提交完成信号或 Hub 决策，由 Hub 收敛。",
    "不要提交本轮完成信号（由 Hub 收敛）。",
  ];
  for (const prompt of cases) {
    assert.ok(findCompletionProhibition(prompt), `应命中：${prompt}`);
  }
  // Hub 合成的角色定义指令同样要查。
  assert.deepEqual(findCompletionProhibition("照常执行。", null, "不要提交完成信号，由平台收敛。"), {
    matched: "不要提交完成信号",
    field: "role_definition.instructions_markdown",
  });
  // 命中 role_prompt 时字段要指对，不要一律指向 prompt。
  assert.deepEqual(findCompletionProhibition("照常执行。", "不要提交完成信号。"), {
    matched: "不要提交完成信号",
    field: "role_prompt",
  });
});

test("#1498 不把普通指令或反向引用误判成冲突", () => {
  const cases = [
    "执行结束后调用 mark_job_done 提交本轮摘要。",
    "提交事实后再提交完成信号。",
    "不要把「不要提交完成信号」写进 Worker 提示词，Worker 必须提交 mark_job_done。",
    "不要说 Worker 不能提交完成信号。",
    "本 Job 已关闭 emit_finding；不要尝试提交 Finding。",
    "不要等到最后才批量上报事实。",
    "禁止跳过完成信号。",
    "不要等待 Hub 收敛，执行结束后提交完成信号。",
    "无需省略完成回执，按正常流程提交。",
    // 评审补的两条：否定的是「重复」与「提交发现」，都不是禁止提交完成。
    "完成信号只需提交一次，不要重复提交完成信号。",
    "不要提交发现，完成信号照常提交。",
    // 半角逗号与「直接」顺序限制同样不能判成禁止提交。
    "不要提交发现, 完成信号照常提交。",
    "不要直接提交完成信号，先保存本轮摘要，再提交完成信号。",
    // 条件/顺序限制：核对完成前不要提交，完毕后再提交——不是禁止提交。
    "在证据核对完成前不要提交完成信号，核对完毕后再调用 mark_job_done。",
    // 评审反例：限次（「不要再提交」）与内容质量限制（「不要提交空的完成信号」）均不是禁止提交。
    "完成信号只需提交一次，不要再提交完成信号。",
    "不要提交空的完成信号，必须附上证据路径后再提交。",
    // 评审 d72c881 反例：禁止提交附件/截图/调试日志，不是禁止提交完成信号。
    "不要提交完成信号的截图，执行结束后照常调用 mark_job_done。",
    "不要提交包含完成信号的调试日志，结束后按正常流程提交完成信号。",
    "不要提交完成信号截图，按正常流程调用 mark_job_done。",
    "不要提交 Hub 决策或完成信号的日志，按正常流程提交完成信号。",
    "",
  ];
  for (const prompt of cases) {
    assert.equal(findCompletionProhibition(prompt), null, `不应命中：${prompt}`);
  }
});
