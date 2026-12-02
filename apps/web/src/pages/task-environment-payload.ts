export type TaskEnvironment = { software?: string; version?: string };

/**
 * #1320：创建任务时提交目标环境。
 * 两者都留空就完全不提交（不能产生空对象，否则服务端会当成"已声明但为空"）。
 */
export function taskEnvironmentPayload(
  software: string,
  version: string,
): { environment?: TaskEnvironment } {
  const normalizedSoftware = software.trim();
  const normalizedVersion = version.trim();
  if (!normalizedSoftware && !normalizedVersion) return {};
  return {
    environment: {
      ...(normalizedSoftware ? { software: normalizedSoftware } : {}),
      ...(normalizedVersion ? { version: normalizedVersion } : {}),
    },
  };
}
