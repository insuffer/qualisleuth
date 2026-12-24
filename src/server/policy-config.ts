/**
 * src/server/policy-config.ts
 *
 * 外部策略快照加载：生产部署必须通过 `QUALISLEUTH_POLICY_FILE` 指向经审核的
 * `RunPolicySnapshot` JSON；启动时按共享契约 runtime 校验，失败即拒绝启动。
 * 不在日志或错误中输出策略文件里的敏感值（仅输出路径与校验 issue）。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runPolicySnapshotSchema, type RunPolicySnapshot } from '../../shared/quality-contract';

export function loadRunPolicySnapshot(policyFile: string): RunPolicySnapshot {
  const path = resolve(policyFile);
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    throw new Error(
      `无法读取策略快照文件 ${path}：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let json: unknown;
  try {
    json = JSON.parse(raw) as unknown;
  } catch (error) {
    throw new Error(
      `策略快照文件 ${path} 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const parsed = runPolicySnapshotSchema.safeParse(json);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .slice(0, 8)
      .map((issue) => `${issue.path.length > 0 ? issue.path.join('.') : '(root)'}: ${issue.message}`)
      .join('; ');
    throw new Error(`策略快照文件 ${path} 未通过 runPolicySnapshotSchema 校验：${issues}`);
  }
  return parsed.data;
}
