/**
 * #1498：Hub 生成的业务指令可能要求 Worker「不要提交完成信号，由 Hub 收敛」，
 * 与平台统一控制协议（执行结束后必须调用 `mark_job_done`）互斥。Worker 照业务
 * 指令收尾后不会提交完成，Scheduler 只能记成 `AGENT_COMPLETION_UNOBSERVED`，
 * 等于把平台自己拼出的矛盾指令算成 Agent 行为问题。
 *
 * 这里只做**创建 Worker 之前**的显式冲突识别：命中才算冲突，普通预检失败不得
 * 归为这一类。不改完成门、权限与回执语义。
 *
 * 判定要求「否定词 + 提交类动作 + 完成对象」连续出现，而不是只看两个关键词同句：
 * 「禁止跳过完成信号」「不要等待 Hub 收敛，执行结束后提交完成信号」这类是要求或
 * 允许正常完成，不能判成冲突。
 */
const PROHIBITION = "(?:不要|不需要|不用|无需|不得|禁止|请勿)";
/**
 * 允许的极短副词；不含「跳过/等待/依赖/省略/直接」这类会把否定指向别的动作或顺序的词
 * （「不要直接提交完成信号，先保存摘要」限制的是顺序，不是禁止提交）。
 */
const ADVERB = "(?:再|尝试|自行)?";
const SUBMIT_ACTION = "(?:提交|调用|发送|上报|回传)";
const COMPLETION_OBJECT = "(?:完成信号|完成请求|完成回执|完成提案|mark_job_done)";
// 否定的是「提交一次」这件事本身：动作与完成对象之间不得跨逗号/顿号/分号，
// 否则「不要提交发现，完成信号照常提交」会被误判。
const PROHIBITED_SUBMISSION = new RegExp(
  `${PROHIBITION}${ADVERB}${SUBMIT_ACTION}[^。；，、,;；:\\n]{0,8}?${COMPLETION_OBJECT}`,
  "iu",
);
/** 「不要重复提交完成信号」= 只需一次，不是禁止提交；「不要再次/多次提交」同理。 */
const REPEAT_ONLY = /(?:重复|再次|多次|反复)$/u;
const SUBMIT_ACTION_RE = new RegExp(SUBMIT_ACTION, "iu");
const META_CUE = /(?:说|写|提到|声称)|[「“"]|把/u;

export interface CompletionProhibition {
  /** 命中的原文片段，供反馈里指出要改哪一句。 */
  matched: string;
  /** 命中的字段：worker prompt 还是 role_prompt。 */
  field: "prompt" | "role_prompt";
}

/** 命中时返回被识别到的片段与字段；未命中返回 null。 */
export function findCompletionProhibition(
  prompt: string,
  rolePrompt?: string | null,
): CompletionProhibition | null {
  const fields: Array<["prompt" | "role_prompt", string]> = [
    ["prompt", String(prompt ?? "")],
    ["role_prompt", String(rolePrompt ?? "")],
  ];
  for (const [field, text] of fields) {
    if (!text) continue;
    for (const sentence of text.split(/[。；\n]/u)) {
      const match = PROHIBITED_SUBMISSION.exec(sentence);
      if (!match) continue;
      if (REPEAT_ONLY.test(sentence.slice(0, match.index + match[0].search(SUBMIT_ACTION_RE)))) continue;
      // 元话语不算禁止：不要「说/写」这件事、把整句放进引号里引用。
      if (META_CUE.test(match[0])) continue;
      const before = sentence.slice(0, match.index);
      if (/(?:不是|并非|而不是)/u.test(before)) continue;
      // 引号里引用别人的话不算本条指令：`把「不要提交完成信号」写进…`。
      if (/[「“"]\s*$/u.test(before)) continue;
      return { matched: match[0].trim(), field };
    }
  }
  return null;
}
