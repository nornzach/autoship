import { modelBudgetAvailable, modelBudgetLimits } from '../../../packages/contracts/src/connections.js';
import { Icon } from './icons.js';
import { useModelRoutes } from './model-management.js';
import { useBudget, useConnections, useOnboarding, useSetupChecks } from './onboarding.js';
import './setup-guide.css';

// First-run checklist for the Connections page. It only reflects what the control plane has recorded
// (credentials, probed routes, budget, executor heartbeat, harness probe receipts); it never marks a
// step done on the strength of a form having been filled in.
interface Step { id: string; title: string; done: boolean; detail: string; target: string }

const jump = (target: string) => document.getElementById(target)?.scrollIntoView({ behavior: 'smooth', block: 'start' });

export function SetupGuide({ token }: { token: string }) {
  const credentials = useConnections(token), routes = useModelRoutes(token), budget = useBudget(token), onboarding = useOnboarding(token), checks = useSetupChecks(token);
  const loading = [credentials, routes, budget, onboarding, checks].some(query => query.isPending);
  const failed = [credentials, routes, budget, onboarding, checks].some(query => query.isError);
  const keys = credentials.data?.credentials ?? [];
  const readyRoutes = (role: string) => routes.data?.routes.filter(route => route.role === role && route.probeStatus === 'ready') ?? [];
  const executors = onboarding.data?.executors.filter(item => item.status === 'active') ?? [];
  const online = executors.filter(item => item.online);
  const harnessPassed = checks.data?.checks.some(check => check.kind === 'harness' && check.status === 'succeeded') ?? false;
  const steps: Step[] = [
    { id: 'credentials', title: '保存凭据', target: 'section-credentials',
      done: keys.some(item => item.kind === 'github') && keys.some(item => item.kind === 'typesafe') && keys.some(item => item.kind === 'model_key' || item.kind === 'deepseek'),
      detail: 'GitHub Token、决策模型 Jev 的 TypeSafe Key、编码模型的 API Key（任意 OpenAI / Anthropic / Responses 兼容服务）。' },
    { id: 'routes', title: '配置并探测模型路线', target: 'section-models',
      done: readyRoutes('decision').length > 0 && readyRoutes('coding').length > 0,
      detail: '决策路线固定为 Jev；编码路线可自定义协议、地址与单价，必须通过连接探针后才会被使用。' },
    { id: 'budget', title: '设置模型预算', target: 'section-budget',
      done: modelBudgetAvailable(budget.data?.budget, modelBudgetLimits.limitMicrousd.minimum),
      detail: '所有付费请求先在 MySQL 预留额度；额度不足时任务会进入有原因的等待。' },
    { id: 'executor', title: '选择执行主机', target: 'section-executors',
      done: online.length > 0,
      detail: executors.length <= 1 ? '目前只有内置主执行服务器；要在自己的电脑或其他机器上跑 Agent，请注册新的执行主机。' : `${online.length} / ${executors.length} 台主机在线。` },
    { id: 'harness', title: '验证 Agent 组合', target: 'section-harness',
      done: harnessPassed,
      detail: '用所选路线、Agent 与镜像在执行主机上跑一次组合探针；只证明该组合，不代表其他组合可用。' },
  ];
  const next = steps.find(step => !step.done);
  const doneCount = steps.filter(step => step.done).length;
  return <section className="setup-card setup-guide" aria-label="接入进度">
    <div className="section-heading"><div><p className="eyebrow">GETTING STARTED</p><h2>接入进度</h2></div>
      <span className={`status ${!loading && !failed && !next ? 'succeeded' : 'queued'}`}>{loading ? '读取中' : failed ? '部分状态未读取' : `${doneCount} / ${steps.length} 已完成`}</span></div>
    <ol className="guide-steps">{steps.map((step, index) => <li key={step.id} className={step.done ? 'done' : step === next ? 'current' : ''}>
      <span className="guide-mark" aria-hidden="true">{step.done ? <Icon name="check" size={12} /> : index + 1}</span>
      <div><strong>{step.title}</strong><p className="field-help">{step.detail}</p></div>
      {!step.done && <button className="quiet" onClick={() => jump(step.target)}>{step === next ? '去完成' : '查看'}</button>}
    </li>)}</ol>
    {failed && <p className="field-help">个别状态读取失败时，清单不会把对应步骤显示为完成；请刷新后重试。</p>}
    <details className="guide-hosts"><summary>本机运行还是远端运行？</summary>
      <div className="guide-host-grid">
        <div><strong>内置主执行服务器</strong><p className="field-help">与控制服务同一环境，无需额外注册，适合先跑通主链路。</p></div>
        <div><strong>本机或任意远端主机</strong><p className="field-help">在“执行主机”中注册并复制一次性凭据，在该机器启动 executor worker。创建项目时选择它；同一项目绑定一台主机，不同项目可分到不同主机。</p></div>
        <div><strong>模型怎么注入</strong><p className="field-help">Agent 不持有上游 Key：worker 向控制服务请求模型，由控制服务按已探测的路线协议转发并计费。</p></div>
      </div>
    </details>
  </section>;
}
