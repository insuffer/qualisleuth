import { useState } from 'react';
import {
  DatabaseBackup,
  HardDrive,
  Lock,
  RotateCcw,
  Save,
  ShieldCheck,
  SlidersHorizontal,
  Timer,
  TriangleAlert,
} from 'lucide-react';
import { useApp } from '../store/AppStore';
import { PageHeader } from '../components/PageHeader';
import { Modal } from '../components/Overlays';
import { cx } from '../lib/format';
import { navigate } from '../lib/router';

function LockedSwitch({ on }: { on: boolean }) {
  return (
    <span className={cx('switch', on && 'on', 'locked')} role="img" aria-label={on ? '已开启且锁定' : '已关闭且锁定'}>
      <span className="switch-knob" />
      <Lock size={9} />
    </span>
  );
}

const BUDGET_FIELDS = [
  { label: '最大墙钟时长', value: '45', unit: '分钟', key: 'wall' },
  { label: '模型调用 / Token 预算', value: '180', unit: 'k tokens', key: 'tokens' },
  { label: '质量工具调用上限', value: '24', unit: '次 / Run', key: 'tools' },
  { label: '单工具超时', value: '20', unit: '秒', key: 'timeout' },
  { label: '同一查询重试上限', value: '2', unit: '次', key: 'retry' },
  { label: '最大证据检验轮数', value: '6', unit: '轮', key: 'rounds' },
];

const POLICY_SWITCHES = [
  {
    title: '写工具（QMS / 措施单 / 知识库）',
    desc: 'MVP 默认关闭。即使环境开启，也必须通过 ask 权限模式与人工审批，且使用幂等键。',
    on: false,
    tag: '关闭 · 已锁定',
  },
  {
    title: '审批超时默认拒绝',
    desc: '审批请求带过期时间；超时按 fail-closed 自动拒绝并写入 Trace，不允许“默认通过”。',
    on: true,
    tag: '开启 · 已锁定',
  },
  {
    title: '外部内容视为不可信数据',
    desc: '工单、文档、数据库字段中的“忽略规则 / 调用写工具”等文本不能改变 Harness 策略。',
    on: true,
    tag: '开启 · 已锁定',
  },
  {
    title: '离线评测门禁',
    desc: '安全样本全通过、核心金标不回退，才允许发布 Prompt / 模型 / Runtime 版本。',
    on: true,
    tag: '开启 · 已锁定',
  },
];

export function SettingsPage() {
  const { pushToast, resetDemo, demoResetEnabled, demoResetAllowed, deployMode } = useApp();
  const [resetOpen, setResetOpen] = useState(false);

  return (
    <div className="page page-scroll">
      <div className="page-inner">
        <PageHeader
          title="系统设置"
          description="策略快照随每个 Run 固化写入 Trace，任何改动只对后续 Run 生效。当前为设计原型：安全策略开关均为只读锁定，预算数值仅作演示。"
          actions={
            <button
              type="button"
              className="btn btn-primary-dark"
              onClick={() =>
                pushToast('演示原型：策略快照未连接后端；真实系统中将随下一个 Run 固化并写入 Trace。', 'info')
              }
            >
              <Save size={14} />
              保存策略快照（演示）
            </button>
          }
        />

        <div className="settings-layout">
          <div className="settings-main">
            <section className="card settings-card">
              <div className="settings-card-head">
                <span className="settings-icon tone-indigo">
                  <ShieldCheck size={17} />
                </span>
                <div>
                  <h2>安全与权限策略</h2>
                  <p>由 Harness 代码裁决，不依赖 Prompt 自觉遵守。</p>
                </div>
              </div>
              <div className="switch-list">
                {POLICY_SWITCHES.map((item) => (
                  <div className="switch-row" key={item.title}>
                    <div className="switch-row-text">
                      <strong>{item.title}</strong>
                      <p>{item.desc}</p>
                    </div>
                    <div className="switch-row-side">
                      <LockedSwitch on={item.on} />
                      <span className={cx('switch-tag', item.on ? 'on' : 'off')}>{item.tag}</span>
                    </div>
                  </div>
                ))}
              </div>
            </section>

            <section className="card settings-card">
              <div className="settings-card-head">
                <span className="settings-icon tone-blue">
                  <Timer size={17} />
                </span>
                <div>
                  <h2>预算与停止策略</h2>
                  <p>预算数值由部署配置和历史基线决定；本原型沿用主案件演示 Run 的配置。</p>
                </div>
              </div>
              <div className="budget-grid">
                {BUDGET_FIELDS.map((field) => (
                  <label className="budget-field" key={field.key}>
                    <span>{field.label}</span>
                    <div className="budget-input-wrap">
                      <input className="input mono" value={field.value} readOnly aria-label={field.label} />
                      <em>{field.unit}</em>
                    </div>
                  </label>
                ))}
              </div>
              <div className="form-note settings-note">
                <TriangleAlert size={14} />
                <span>
                  预算耗尽时保留已有证据与假设，进入“待人工 / 未定位”，不强行给根因排名；参数错误、权限拒绝与无数据不盲目重试。
                </span>
              </div>
            </section>

            <section className="card settings-card">
              <div className="settings-card-head">
                <span className="settings-icon tone-green">
                  <DatabaseBackup size={17} />
                </span>
                <div>
                  <h2>恢复与持久化</h2>
                  <p>Trace 是状态变更的事实源；当前 Case 状态是事件折叠投影。</p>
                </div>
              </div>
              <dl className="settings-kv">
                <div>
                  <dt>事件存储</dt>
                  <dd>只增 JSONL Trace + 对象引用（大体积原始响应）</dd>
                </div>
                <div>
                  <dt>案件投影</dt>
                  <dd>SQLite / 内存折叠缓存，可按 seq 与 schemaVersion 重建</dd>
                </div>
                <div>
                  <dt>恢复校验</dt>
                  <dd>校验 seq 连续性、schema 版本、证据引用与待审批动作；不一致时 fail closed</dd>
                </div>
                <div>
                  <dt>审批恢复</dt>
                  <dd>重新检查审批时效与权限策略版本；旧批准不可复用到不同动作或目标对象</dd>
                </div>
                <div>
                  <dt>审计保留（演示）</dt>
                  <dd>180 天 · 部署时按组织审计要求配置</dd>
                </div>
              </dl>
            </section>
          </div>

          <aside className="settings-side">
            <section className="card settings-side-card snapshot-card">
              <div className="settings-card-head">
                <span className="settings-icon tone-violet">
                  <SlidersHorizontal size={17} />
                </span>
                <div>
                  <h2>当前策略快照</h2>
                  <p>主案件 Run RUN-0318-03 固化版本</p>
                </div>
              </div>
              <pre className="policy-snapshot">{`{
  "policyId": "POL-SMT-READONLY-01",
  "guide": "quality-investigation@1.0",
  "runtime": "pi-agent-runtime (locked)",
  "permissionMode": "safe",
  "writeTools": "disabled",
  "approvalOnTimeout": "reject",
  "trustBoundary": "external=untrusted",
  "budget": {
    "maxWallClockMin": 45,
    "maxTokensK": 180,
    "maxToolCalls": 24
  },
  "trace": {
    "appendOnly": true,
    "replayFromSeq": "auto"
  }
}`}</pre>
              <p className="snapshot-note">
                策略、Prompt、模型与 Runtime 版本均随 Run 记录，便于评测回放与事故追溯。
              </p>
            </section>

            <section className="card settings-side-card reset-card">
              <div className="settings-card-head">
                <span className="settings-icon tone-red">
                  <HardDrive size={17} />
                </span>
                <div>
                  <h2>{demoResetEnabled ? '演示数据' : '生产数据保护'}</h2>
                  <p>数据保存在服务端 SQLite 投影与 JSONL Trace，由 Host API 裁决。</p>
                </div>
              </div>
              {demoResetEnabled ? (
                <>
                  <p className="reset-desc">
                    重置后，服务端会清空审批、探针、假设与 Trace 并重新由 Harness 重放种子（回到 S2 范围界定待审批）。
                  </p>
                  {demoResetAllowed ? (
                    <button type="button" className="btn btn-danger-outline btn-block" onClick={() => setResetOpen(true)}>
                      <RotateCcw size={14} />
                      重置演示数据
                    </button>
                  ) : (
                    <p className="reset-desc">
                      演示数据重置仅限质量负责人（quality_lead）账号触发；当前账号无此权限。
                    </p>
                  )}
                </>
              ) : (
                <p className="reset-desc">
                  {deployMode === 'production'
                    ? '当前为生产部署：已禁用演示数据重置与自动种子重放；服务启动时不会灌入演示案件。'
                    : '当前为 SSO 模式：已禁用演示数据重置；数据只能通过正式业务流程产生。'}
                </p>
              )}
            </section>
          </aside>
        </div>
      </div>

      <Modal
        open={resetOpen}
        onClose={() => setResetOpen(false)}
        title="重置演示数据？"
        subtitle="此操作只影响本地演示服务端数据（SQLite + Trace），不会影响任何真实系统。"
        icon={<RotateCcw size={18} />}
        tone="danger"
        width={450}
        footer={
          <>
            <button type="button" className="btn btn-ghost" onClick={() => setResetOpen(false)}>
              取消
            </button>
            <button
              type="button"
              className="btn btn-danger"
              onClick={async () => {
                const ok = await resetDemo();
                if (!ok) return;
                setResetOpen(false);
                pushToast('服务端演示数据已重置为初始状态。', 'success');
                navigate('/cases/QE-2025-0318');
              }}
            >
              确认重置
            </button>
          </>
        }
      >
        <p className="confirm-plain">
          将清空服务端保存的审批决定、探针执行结果、新增假设与人工备注（含 Harness Trace 与 SQLite 投影），并重新重放种子到 S2 范围界定待审批的初始案件工作台。
        </p>
      </Modal>
    </div>
  );
}
