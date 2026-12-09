/**
 * #1498：Hub 生成的业务指令可能要求 Worker「不要提交完成信号，由 Hub 收敛」，
 * 与平台统一控制协议（执行结束后必须调用 `mark_job_done`）互斥。Worker 照业务
 * 指令收尾后不会提交完成，Scheduler 只能记成 `AGENT_COMPLETION_UNOBSERVED`，
 * 等于把平台自己拼出的矛盾指令算成 Agent 行为问题。
 *
 * 这里只做**创建 Worker 之前**的显式冲突识别：命中才算冲突，普通预检失败不得
 * 归为这一类。不改完成门、权限与回执语义。
 */
const PROHIBITION_VERB = /(?:不要|不需要|不用|无需|不得|禁止|请勿)/u;
const COMPLETION_NOUN = /(?:完成信号|完成请求|完成回执|完成提案|mark_job_done)/iu;

/** 命中时返回被识别到的片段，便于反馈里指出要改哪一句；未命中返回 null。 */
export function findCompletionProhibition(prompt: string): string | null {
  const text = String(prompt ?? "");
  if (!text) return null;
  for (const sentence of text.split(/[。；\n]/u)) {
    if (!PROHIBITION_VERB.test(sentence)) continue;
    if (!COMPLETION_NOUN.test(sentence)) continue;
    // 「不要说不要提交完成信号」这类引用/否定套娃不算禁止：动词前允许 8 个字，
    // 再往前若出现「不」「别」的引用语境就跳过，宁可不报也不误伤。
    const match = /(?:不要|不需要|不用|无需|不得|禁止|请勿)[^。；\n]{0,24}?(?:完成信号|完成请求|完成回执|完成提案|mark_job_done)/iu.exec(sentence);
    if (!match) continue;
    const before = sentence.slice(0, match.index);
    if (/(?:不是|并非|而不是)/u.test(before)) continue;
    // 元话语不算禁止：不要「说/写/提」这件事、把整句放进引号里引用、或者前面带否定
    // （「不要说 Worker 不能提交完成信号」）。宁可不报也不误伤。
    if (/(?:说|写|提到|声称)|[「“"]|把/u.test(match[0])) continue;
    return match[0].trim();
  }
  return null;
}
