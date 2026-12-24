import {
  ArrowRight,
  BookOpen,
  FileText,
  GitBranch,
  History,
  Lightbulb,
  PlayCircle,
  Route,
  ShieldCheck,
} from 'lucide-react';
import { PageHeader } from '../components/PageHeader';
import { STAGES } from '../lib/labels';
import { navigate } from '../lib/router';

const CONCEPTS = [
  {
    term: 'Pi Session',
    owner: 'Runtime 执行侧',
    desc: '一段 Agent 对话 / 运行上下文。它承载推理与工具调用，但不是业务事实源，可重建、可替换。',
  },
  {
    term: 'Investigation Case',
    owner: '业务案件',
    desc: '跨多个 Pi Session、重试与人工动作持续存在的调查案件，拥有稳定的 Case ID 与 S0–S7 阶段。',
  },
  {
    term: 'Harness Run',
    owner: '受控执行',
    desc: '某一次受控调查执行，具有预算、阶段、事件序号、取消与恢复信息；同一个 Case 可以经历多个 Run。',
  },
  {
    term: 'Trace',
    owner: '不可变审计流',
    desc: '只增事件流，是状态变更的事实源。当前 Case、假设账本与 UI 都按 seq 折叠事件重建。',
  },
  {
    term: 'Evidence',
    owner: '可引用材料',
    desc: '源系统查询或人工验证形成的可核查材料，带来源、记录 ID、时间口径、样本量与限制；不等同于模型消息。',
  },
];

const HOW_TO = [
  {
    step: '1',
    title: '先看结论与审批',
    text: '主案件初始停在 S2 范围界定。右侧待审批卡要求填写必填意见后批准 / 退回 / 拒绝；超时自动拒绝。点击“继续调查”或下一步建议会提示先完成审批。',
  },
  {
    step: '2',
    title: '批准范围，推进假设检验',
    text: '批准范围后案件进入 S3，可点顶部“继续调查”进入 S4，再执行 3 个探针：SPI 锡厚（自动）、炉温复测（现场录入）、相似历史案例（自动）。每次结果写入 Evidence 与 Trace。',
  },
  {
    step: '3',
    title: '跟踪假设账本与证据口径',
    text: '切换“假设 / 证据 / 事实清单”页签；点击任意 EV-xxx 查看来源、记录 ID、限制与关联假设。也可以人工添加假设，或向 Agent 输入补充信息。',
  },
  {
    step: '4',
    title: '完成根因、措施与报告签核',
    text: '全部探针完成后进入 S5 并生成根因确认审批；批准后进入 S6，再点“继续调查”生成措施审批，最后自动生成 8D D1–D4 签核审批，形成完整 S0–S7 闭环。',
  },
];

export function HelpPage() {
  return (
    <div className="page page-scroll">
      <div className="page-inner">
        <PageHeader
          title="帮助中心"
          description="QualiSleuth 产品设计原型：按 S0–S7 调查状态机与 Harness 控制环，把一次质量异常调查变成可解释、可回溯、可恢复的过程。"
        />

        <section className="help-hero">
          <div className="help-hero-text">
            <span className="help-hero-badge">
              <Lightbulb size={13} />
              设计原型使用指南
            </span>
            <h2>从受理到结案，<br />每一步都有证据、门禁与 Trace。</h2>
            <p>
              Pi 负责理解问题、规划调查与综合证据；Harness 负责状态、权限、预算、证据完整性、恢复与人审边界。
              本版本（P0-8 接线）的主案件闭环由服务端 Harness 与哈希链 Trace 裁决，页面状态来自 SQLite 投影与 SSE 实时更新。
            </p>
            <div className="help-hero-actions">
              <button type="button" className="btn btn-primary-dark" onClick={() => navigate('/cases/QE-2025-0318')}>
                <PlayCircle size={14} />
                打开主案件工作台
              </button>
              <button type="button" className="btn help-btn-ghost" onClick={() => navigate('/trace')}>
                <History size={14} />
                查看 Trace 回放
              </button>
            </div>
          </div>
          <div className="help-hero-steps" aria-label="调查阶段概览">
            {STAGES.map((stage) => (
              <div key={stage.key} className="hero-step-chip">
                <span>{stage.code}</span>
                {stage.label}
              </div>
            ))}
          </div>
        </section>

        <section className="help-section">
          <div className="help-section-head">
            <h2>S0–S7 调查阶段</h2>
            <p>阶段是业务调查状态，不是 Pi 的消息轮次；一个阶段可以跨多个 Run，状态改变由 Harness 领域命令产生并落 Trace。</p>
          </div>
          <div className="stage-guide-grid">
            {STAGES.map((stage) => (
              <article key={stage.key} className="card stage-guide-card">
                <div className="stage-guide-head">
                  <span className="stage-guide-code">{stage.code}</span>
                  <h3>{stage.label}</h3>
                </div>
                <div className="stage-guide-block">
                  <span>主要产物</span>
                  <p>{stage.product}</p>
                </div>
                <div className="stage-guide-block exit">
                  <span>进入下一阶段的最低条件</span>
                  <p>{stage.exit}</p>
                </div>
              </article>
            ))}
          </div>
        </section>

        <section className="help-section">
          <div className="help-section-head">
            <h2>五个不能混淆的概念</h2>
            <p>它们通过稳定 ID 关联，但不合并成一个聊天记录对象。</p>
          </div>
          <div className="concept-grid">
            {CONCEPTS.map((concept) => (
              <article key={concept.term} className="card concept-card">
                <span className="concept-owner">{concept.owner}</span>
                <h3>{concept.term}</h3>
                <p>{concept.desc}</p>
              </article>
            ))}
          </div>
        </section>

        <section className="help-section">
          <div className="help-section-head">
            <h2>用 4 步走完整个原型</h2>
            <p>从 S2 范围审批开始，经过 S3–S5 假设检验与根因确认，到 S6–S7 措施和 8D 签核。</p>
          </div>
          <div className="how-grid">
            {HOW_TO.map((item) => (
              <article key={item.step} className="card how-card">
                <span className="how-num">{item.step}</span>
                <h3>{item.title}</h3>
                <p>{item.text}</p>
              </article>
            ))}
          </div>
        </section>

        <section className="help-section">
          <div className="help-section-head">
            <h2>边界与设计原则</h2>
          </div>
          <div className="card principles-card">
            <div className="principle-item">
              <ShieldCheck size={18} />
              <div>
                <strong>不替代质量工程师判断</strong>
                <p>Agent 只提交候选根因、建议与草稿；根因确认、措施批准与报告签核必须由人工完成。</p>
              </div>
            </div>
            <div className="principle-item">
              <GitBranch size={18} />
              <div>
                <strong>先追加事件，再更新投影</strong>
                <p>Trace 只增；恢复时校验 seq、schema 版本与证据引用，不一致则 fail closed 并提示人工。</p>
              </div>
            </div>
            <div className="principle-item">
              <FileText size={18} />
              <div>
                <strong>未经校验不写入事实</strong>
                <p>流式文本不是事实。只有工具取证或人工验证、且绑定 Evidence ID 的陈述才能进入事实清单。</p>
              </div>
            </div>
            <div className="principle-item">
              <Route size={18} />
              <div>
                <strong>证据不足就保持未定位</strong>
                <p>不把相关性当因果，不把“无数据”当“无异常”，也不把置信度自动转换为放行或召回动作。</p>
              </div>
            </div>
          </div>
        </section>

        <div className="help-footer-card">
          <BookOpen size={17} />
          <div>
            <strong>相关设计文档</strong>
            <p>
              产品与交互设计见 <code>docs/01-product-design.md</code>，架构映射见 <code>docs/02-architecture.md</code>，
              数据与接口契约见 <code>docs/04-api-and-data-model.md</code>，视觉规范见 <code>docs/03-ui-design-spec.md</code>。
            </p>
          </div>
          <button type="button" className="link-btn" onClick={() => navigate('/cases')}>
            浏览全部案件
            <ArrowRight size={13} />
          </button>
        </div>
      </div>
    </div>
  );
}
