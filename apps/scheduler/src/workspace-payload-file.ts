import { isSafeWorkspacePayloadFile, WORKSPACE_PAYLOAD_FILE_MAX_BYTES } from "@deepsonar/shared-types";
import { ControlInputError, controlInputCodeForOperation } from "./control-input.js";

/** 从 /workspace 下的安全相对路径展开 payload_file，避免控制工具内联大 JSON 截断。 */
export async function expandWorkspacePayloadFile(
  tool: "emit_fact" | "emit_finding" | "submit_hub_decision",
  value: unknown,
  runtimeControl: { readWorkspaceFile(filePath: string, maxBytes: number): Promise<Buffer> },
): Promise<unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const payload = value as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(payload, "payload_file")) return value;
  const code = controlInputCodeForOperation(tool);
  if (Object.keys(payload).length !== 1 || !isSafeWorkspacePayloadFile(payload.payload_file)) {
    throw new ControlInputError(code, "payload_file 必须是唯一字段，并且是 /workspace 下的安全相对路径", "payload_file");
  }
  let bytes: Buffer;
  try {
    bytes = await runtimeControl.readWorkspaceFile(`/workspace/${payload.payload_file}`, WORKSPACE_PAYLOAD_FILE_MAX_BYTES);
  } catch {
    throw new ControlInputError(code, "无法读取 payload_file，文件必须存在于 /workspace 且不超过 256KiB", "payload_file");
  }
  let expanded: unknown;
  try {
    expanded = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new ControlInputError(code, "payload_file 不是合法 JSON", "payload_file");
  }
  if (!expanded || typeof expanded !== "object" || Array.isArray(expanded)) {
    throw new ControlInputError(code, "payload_file 根必须是对象", "payload_file");
  }
  if (Object.prototype.hasOwnProperty.call(expanded, "payload_file")) {
    throw new ControlInputError(code, "payload_file 内容不得再嵌套 payload_file", "payload_file");
  }
  return expanded;
}
