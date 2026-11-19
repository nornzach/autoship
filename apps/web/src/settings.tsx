import { useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Link, NavLink, useLocation } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import type { ConfigurationEntry, ConfigurationKey, ConfigurationValues, ConfigurationView } from '../../../packages/contracts/src/configuration.js';
import type { ModelRoute } from '../../../packages/contracts/src/delivery.js';
import { api, errorText } from './api.js';
import { Icon } from './icons.js';
import { GateFields, NodeFields, RuntimeFields, WorkflowFields } from './configuration-fields.js';
import { ConfigurationDiff, ConfigurationHistoryPanel, configurationTime } from './configuration-history.js';
import { useConfiguration } from './use-configuration.js';
import type { SettingsLeaveGuard } from './use-configuration.js';

const groups: { slug: string; key: ConfigurationKey; title: string; description: string; icon: 'activity' | 'connections' | 'code' | 'shield' }[] = [
  { slug: 'runtime', key: 'runtime', title: '运行资源', description: '并发、同步与固定镜像', icon: 'activity' },
  { slug: 'workflow', key: 'workflow', title: '自动化流程', description: '全部开放 Issue / PR · 验证与审计', icon: 'connections' },
  { slug: 'nodes', key: 'ai.nodes', title: 'AI 节点', description: '模型路线与节点提示词', icon: 'code' },
  { slug: 'gates', key: 'ai.gates', title: 'AI 门控', description: '语义判断、阈值与修复', icon: 'shield' },
];
type SettingsProps = { token: string; leaveGuard: SettingsLeaveGuard; projectId?: string; projectName?: string; overview?: ReactNode; execution?: ReactNode; repository?: ReactNode };

export function Settings({ token, projectId, projectName, overview, execution, repository, leaveGuard }: SettingsProps) {
  const location = useLocation();
  const workspace = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { workspace.current?.scrollTo(0, 0); }, [location.pathname]);
  const root = projectId ? `/projects/${projectId}/settings` : '/settings';
  const slug = location.pathname.slice(root.length).replace(/^\/+|\/+$/g, '') || (projectId ? 'overview' : 'runtime');
  const group = groups.find(item => item.slug === slug);
  const legacy = projectId ? { overview, execution, repository } : {};
  const legacyPanel = legacy[slug as keyof typeof legacy];
  const base = projectId ? `/projects/${encodeURIComponent(projectId)}/settings` : '/settings';
  const query = useQuery({ queryKey: ['configuration', base], queryFn: () => api<ConfigurationView>(token, base), enabled: !!group });
  const entry = query.data?.entries.find(item => item.key === group?.key);
  const legacyNav = [
    { slug: 'overview', title: '概览与接入', description: '就绪检查与仓库基线', icon: 'projects' as const },
    { slug: 'execution', title: '模型与执行', description: '项目默认路线与 Agent', icon: 'terminal' as const },
    { slug: 'repository', title: '仓库规则', description: '源码范围、验收与 CI', icon: 'file' as const },
  ];
  const link = (item: { slug: string; title: string; description: string; icon: 'projects' | 'terminal' | 'file' | 'activity' | 'connections' | 'code' | 'shield' }) => <NavLink key={item.slug} to={item.slug === (projectId ? 'overview' : 'runtime') ? root : `${root}/${item.slug}`} end className={slug === item.slug ? 'selected' : ''}><Icon name={item.icon} size={18} /><span><strong>{item.title}</strong><small>{item.description}</small></span><Icon name="chevron" size={13} /></NavLink>;
  return <div ref={workspace} className="configuration-workspace settings-page"><div className="configuration-container">
    <header className="configuration-page-heading"><div><p className="eyebrow">CONFIGURATION WORKSPACE</p><h1>{projectId ? '项目设置' : '全局设置'}</h1><p>{projectId ? '独立管理这个项目的执行方式与策略。' : '建立默认策略，为所有继承项目提供一致的起点。'}</p></div><span className="configuration-scope"><Icon name={projectId ? 'projects' : 'settings'} size={15} />{projectId ? projectName ?? projectId : '全局作用域'}</span></header>
    <div className="configuration-layout"><nav className="configuration-navigation" aria-label={projectId ? '项目二级设置导航' : '全局设置分组'}>
      {projectId && <><p className="configuration-nav-label">项目管理</p>{legacyNav.map(link)}</>}
      <p className="configuration-nav-label">{projectId ? '配置策略' : '全局默认'}</p>{groups.map(link)}
      <div className="configuration-nav-note"><Icon name="shield" size={16} /><p>设置只管理配置。历史任务保留冻结版本、独立证据与实际回执。</p></div>
    </nav><main className="configuration-main">
      {group ? <>
        {query.isPending && <div className="configuration-empty" role="status"><Icon name="settings" size={25} /><h2>正在读取配置</h2><p>从服务端读取本作用域的有效配置与版本。</p></div>}
        {query.error && <div className="configuration-notice warning" role="alert"><span>{errorText(query.error)} {entry ? '正在编辑的草稿不会被刷新覆盖。' : '未载入配置，不使用模拟默认值。'}</span><button className="quiet" disabled={query.isFetching} onClick={() => void query.refetch()}>重新读取</button></div>}
        {entry && <ConfigurationEditor key={`${base}/${group.key}`} token={token} base={base} entry={entry} title={group.title} description={group.description} project={!!projectId} leaveGuard={leaveGuard} />}
        {!query.isPending && !query.error && !entry && <div className="configuration-empty"><h2>缺少此组配置</h2><p>服务端未返回 {group.key}，不会自行补造有效值。</p><button className="quiet" disabled={query.isFetching} onClick={() => void query.refetch()}>重新读取配置</button></div>}
      </> : legacyPanel ? <div className="configuration-legacy"><header className="configuration-section-heading"><h2>{legacyNav.find(item => item.slug === slug)?.title}</h2><p>保留项目接入、执行配置与仓库契约的独立版本和就绪约束。</p></header>{legacyPanel}</div> : <div className="configuration-empty"><h2>没有这个设置分组</h2><Link to={root}>返回设置首页</Link></div>}
    </main></div>
  </div></div>;
}

function ConfigurationEditor({ token, base, entry, title, description, project, leaveGuard }: { token: string; base: string; entry: ConfigurationEntry; title: string; description: string; project: boolean; leaveGuard: SettingsLeaveGuard }) {
  const config = useConfiguration({ token, base, entry, leaveGuard });
  const [showHistory, setShowHistory] = useState(false);
  const historyButton = useRef<HTMLButtonElement>(null);
  const hasRoutes = entry.key.startsWith('ai.') || entry.key === 'workflow';
  const models = useQuery({ queryKey: ['models'], queryFn: () => api<{ routes: ModelRoute[] }>(token, '/models'), enabled: hasRoutes });
  const readOnly = project && entry.key === 'runtime';
  const locked = config.busy || config.reading;
  const inherited = project && config.baseline.source === 'system';
  const routes = models.data?.routes ?? [];
  const canRestore = !readOnly && !locked && !config.blocked && !config.dirty && !!config.reason.trim();
  const historyReason = readOnly ? '运行资源仅允许在全局设置中修改或恢复。' : config.dirty ? '先保存或取消当前草稿，再恢复历史。' : config.blocked ? '先完成版本对比，再恢复历史。' : !config.reason.trim() ? '先在编辑面板底部填写修改理由。' : '正在处理配置，请等待回执。';
  const fields = () => {
    switch (entry.key) {
      case 'runtime': return <RuntimeFields value={config.value as ConfigurationValues['runtime']} onChange={config.update} />;
      case 'workflow': return <WorkflowFields value={config.value as ConfigurationValues['workflow']} routes={routes} project={project} onChange={config.update} />;
      case 'ai.nodes': return <NodeFields value={config.value as ConfigurationValues['ai.nodes']} routes={routes} onChange={config.update} />;
      case 'ai.gates': return <GateFields value={config.value as ConfigurationValues['ai.gates']} routes={routes} onChange={config.update} />;
    }
  };
  return <div className={`configuration-editor-layout${showHistory ? ' with-history' : ''}`}>
    <form className="configuration-editor" data-configuration={entry.key} onSubmit={event => { event.preventDefault(); void config.write('save'); }} aria-busy={config.busy}>
      <header className="configuration-editor-heading"><div><p className="eyebrow">{entry.key.toUpperCase()}</p><h2>{title}</h2><p>{description}</p></div><button ref={historyButton} type="button" className="quiet" aria-expanded={showHistory} onClick={() => setShowHistory(!showHistory)}><Icon name="clock" size={15} /> 历史</button></header>
      <div className="configuration-source"><div className="configuration-badges"><span>{project ? '项目作用域' : '全局作用域'}</span><span className={inherited ? 'inherited' : 'owned'}>{inherited ? '继承全局' : project ? '项目覆盖' : '全局默认'}</span>{readOnly && <span>只读</span>}{config.dirty && <span className="unsaved">未保存草稿</span>}</div>
        <dl><div><dt>有效值来源</dt><dd>{config.baseline.source === 'system' ? `全局配置 v${config.baseline.globalRevision}` : `本项目 v${config.baseline.revision}`}</dd></div><div><dt>编辑基线</dt><dd>本作用域 v{config.baseline.revision} · 全局 v{config.baseline.globalRevision}</dd></div></dl>
        <p>{readOnly ? '运行资源由全局统一控制。项目不能覆盖或恢复这组配置。' : project ? inherited ? '保存后将创建整组项目覆盖，包含本组未修改的字段；后续全局变更不再影响这一组。' : '此组配置仅作用于当前项目；恢复继承后将跟随全局配置。' : '默认作用于所有继承项目；项目级整组覆盖不受本组全局修改影响。运行资源统一作用于执行服务。'}</p>
        {project && <Link to={readOnly ? '/settings' : `/settings/${groups.find(item => item.key === entry.key)?.slug ?? 'runtime'}`}>{readOnly ? '前往全局编辑运行资源' : '查看全局默认'} <Icon name="arrow" size={13} /></Link>}
      </div>
      <div className="configuration-editor-body">
        {config.remoteChanged && !config.latest && <div className="configuration-notice warning" role="status"><span>服务端版本已变化。当前草稿及编辑基线保持不变，保存前请读取并比较。</span></div>}
        {hasRoutes && <>
          {models.isPending && <p className="field-help" role="status">正在读取真实模型路线；不会填充演示选项。</p>}
          {models.error && <p className="error" role="alert">{errorText(models.error)} 路线信息未能刷新，草稿仍保留。<button type="button" className="text-button" disabled={models.isFetching} onClick={() => void models.refetch()}>重新读取路线</button></p>}
        </>}
        <fieldset className="configuration-fields" disabled={locked || readOnly}>{fields()}</fieldset>
        <details className="configuration-effective"><summary>查看完整有效值与修改信息</summary><p className="field-help">这是编辑基线的已保存有效值，不含未保存草稿。{config.baseline.updatedAt ? ` 更新时间：${configurationTime(config.baseline.updatedAt)}。` : ''} 操作者：{config.baseline.updatedBy ?? '系统 / 未记录账号'}。</p><pre>{JSON.stringify(config.baseline.value, null, 2)}</pre></details>
        {config.dirty && <details className="configuration-effective"><summary>预览本组未保存差异</summary><ConfigurationDiff before={config.baseline.value} after={config.value} beforeLabel="编辑基线" afterLabel="当前草稿" /></details>}
        <section className="configuration-compare" aria-label="远端版本比较">
          <button type="button" className="text-button" disabled={locked} onClick={() => void config.compare()}><Icon name="refresh" size={14} />{config.reading ? '正在读取最新配置…' : config.blocked ? '读取最新配置并比较（保留草稿）' : '检查最新版本'}</button>
          {config.readError && <p className="error" role="alert">{config.readError}</p>}
          {config.latest && <div className="configuration-conflict"><h3>最新配置已读取，尚未覆盖草稿</h3><p className="field-help">远端本作用域 v{config.latest.revision} · 全局 v{config.latest.globalRevision} · {config.latest.source === 'system' ? '全局来源' : '项目覆盖'}</p>
            <details open><summary>远端相对编辑基线的变化</summary><ConfigurationDiff before={config.baseline.value} after={config.latest.value} beforeLabel="原编辑基线" afterLabel="最新远端" /></details>
            <details><summary>草稿与最新远端的差异</summary><ConfigurationDiff before={config.latest.value} after={config.value} beforeLabel="最新远端" afterLabel="保留的草稿" /></details>
            <p className="field-help">不会自动合并或重试写入。保留草稿后仍需再次手动保存整组配置。</p>
            <div className="configuration-actions"><button type="button" className="quiet" disabled={locked} onClick={() => config.adopt(false)}>采用远端，放弃草稿</button>{!readOnly && <button type="button" className="quiet" disabled={locked} onClick={() => config.adopt(true)}>保留草稿，更新基线</button>}</div>
          </div>}
        </section>
      </div>
      {!readOnly ? <footer className={`configuration-savebar${config.dirty || config.blocked || config.busy || config.reason || config.feedback ? ' is-active' : ''}`}>
        <div className="configuration-save-state"><span className={config.dirty ? 'configuration-dirty-dot' : 'configuration-clean-dot'} /><strong>{config.busy ? '正在保存并核对回执…' : config.blocked ? '等待版本核对' : config.dirty ? '有未保存的更改' : '与编辑基线一致'}</strong><span>整组保存 · 不自动写入</span></div>
        <label className="configuration-reason">修改理由 <span>必填 · 写入审计历史</span><input required maxLength={1000} value={config.reason} disabled={locked} placeholder="说明这次调整的目的与预期影响" onChange={event => config.setReason(event.target.value)} /></label>
        {config.problem && <p className="error" role="alert">{config.problem}</p>}
        {config.feedback && <p className="configuration-feedback" role="status"><Icon name="check" size={15} />{config.feedback}</p>}
        <div className="configuration-save-bottom"><p>策略用于后续任务；保存不重跑旧判断，不改写历史快照，也不代表执行已就绪。</p><div className="configuration-actions">
          {project && config.baseline.source === 'project' && <button type="button" className="text-button" disabled={locked || config.blocked || config.dirty || !config.reason.trim()} onClick={() => void config.write('inherit')}>恢复全局继承…</button>}
          <button type="button" className="quiet" disabled={locked || config.needsReview || !!config.latest || (!config.dirty && !config.reason)} onClick={config.cancel}>取消修改</button>
          <button className="primary" disabled={locked || config.blocked || !config.dirty || !config.reason.trim()}>{config.busy ? '保存中…' : inherited ? '保存项目覆盖' : '保存更改'}</button>
        </div></div>
      </footer> : <footer className="configuration-readonly-footer"><Icon name="shield" size={16} /><span>项目运行资源只读继承。</span><Link to="/settings">前往全局设置 <Icon name="arrow" size={14} /></Link></footer>}
    </form>
    {showHistory && <ConfigurationHistoryPanel token={token} base={base} configKey={entry.key} currentValue={config.baseline.value} canRestore={canRestore} disabledReason={historyReason} onRestore={id => void config.write('restore', id)} onClose={() => { setShowHistory(false); requestAnimationFrame(() => historyButton.current?.focus()); }} />}
  </div>;
}
