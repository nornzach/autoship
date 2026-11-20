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
      detail: 'GitHub Token · Jev TypeSafe Key · 编码模型 API Key' },
    { id: 'routes', title: '配置并探测模型路线', target: 'section-models',
      done: readyRoutes('decision').length > 0 && readyRoutes('coding').length > 0,
      detail: '决策用 Jev；编码路线自定义协议与单价，需探针通过' },
    { id: 'budget', title: '设置模型预算', target: 'section-budget',
      done: modelBudgetAvailable(budget.data?.budget, modelBudgetLimits.limitMicrousd.minimum),
      detail: '付费请求先预留额度，不足则等待' },
    { id: 'executor', title: '选择执行主机', target: 'section-executors',
      done: online.length > 0,
      detail: !online.length ? '尚无在线主机 · 本机或远端均可注册' : `${online.length} / ${executors.length} 台在线` },
    { id: 'harness', title: '验证 Agent 组合', target: 'section-harness',
      done: harnessPassed,
      detail: '路线 + Agent + 镜像组合探针，仅对该组合有效' },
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
    {failed && <p className="field-help">状态读取失败的步骤不计为完成</p>}
    <details className="guide-hosts"><summary>部署与模型注入</summary>
      <div className="guide-host-grid">
        <div><strong>控制面与执行分开</strong><p className="field-help">控制面无需 Docker 权限；执行器可同机或异机。</p></div>
        <div><strong>本机或任意远端主机</strong><p className="field-help">注册主机并复制一次性凭据，在该机启动 worker；项目绑定一台主机。</p></div>
        <div><strong>模型注入</strong><p className="field-help">Agent 不持有 Key，由控制服务按已探测路线转发并计费。</p></div>
      </div>
    </details>
  </section>;
}
