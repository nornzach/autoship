import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { Project } from '../../../packages/contracts/src/index.js';
import { errorText } from './api.js';
import { Icon } from './icons.js';

export function Projects({ projects, pending, fetching, error, refresh }: { projects: Project[]; pending: boolean; fetching: boolean; error: unknown; refresh: () => void }) {
  const [search, setSearch] = useState('');
  const filtered = projects.filter(project => project.name.toLowerCase().includes(search.toLowerCase()));
  return <div className="management-content"><header className="page-heading"><div><p className="eyebrow">PROJECTS</p><h1>项目管理</h1><p className="muted">把仓库与执行方式连接起来，让每一项需求都有可追踪的结果。</p></div><Link className="primary" to="/projects/new"><Icon name="plus" size={16} />新建项目</Link></header>
    {error != null && <div className="notice warning" role="alert">{errorText(error)} 已有内容可能不是最新。<button className="text-button" disabled={fetching} onClick={refresh}>重新读取项目</button></div>}
    {pending ? <div className="empty-state" role="status">正在读取项目…</div> : projects.length === 0 && error == null ? <section className="setup-card onboarding-empty"><div className="empty-mark"><Icon name="code" size={28} /></div><p className="eyebrow">YOUR FIRST PROJECT</p><h2>从连接一个仓库开始</h2><p className="muted">工作区已准备好。添加 GitHub 与模型 Key，检查仓库规则后，即可创建第一个项目。</p><div className="form-actions"><Link className="primary" to="/projects/new">新建项目</Link><Link className="quiet" to="/connections">配置 Git 与模型连接</Link></div><ol className="getting-started"><li><strong>添加连接</strong><span>GitHub Token、Jev 与 DeepSeek Key</span></li><li><strong>接入仓库</strong><span>从 GitHub 选择仓库并识别工具链</span></li><li><strong>检查并启用</strong><span>预算、真实组合探针与仓库基线</span></li></ol></section> : projects.length > 0 && <>
      <div className="project-list-tools"><label><span className="sr-only">搜索项目</span><input placeholder="搜索项目…" value={search} onChange={event => setSearch(event.target.value)} /></label><span className="muted">{projects.length} 个项目</span><button className="quiet" disabled={fetching} onClick={refresh}>刷新</button></div>
      <div className="project-grid">{filtered.map(project => <article key={project.id} className="project-card"><div className="project-card-mark"><Icon name="code" /></div><h2><Link to={`/projects/${project.id}/tasks`}>{project.name}</Link></h2><p className="field-help">需求、运行记录与历史证据</p><code className="project-id">{project.id}</code><div className="form-actions"><Link to={`/projects/${project.id}/tasks`}>进入任务 <Icon name="arrow" size={14} /></Link><Link to={`/projects/${project.id}/settings`}>设置与就绪检查</Link></div></article>)}</div>{filtered.length === 0 && <p className="empty-state">没有匹配的项目。</p>}
    </>}
  </div>;
}
