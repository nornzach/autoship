import { useState } from 'react';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { workbenchImage, type ProjectSettings, type WorkspaceConfig } from '../../../packages/contracts/src/index.js';
import type { EnvironmentDraft } from '../../../packages/contracts/src/environment.js';
import { workspaceSchema } from '../../../packages/contracts/src/workspace.js';
import { EnvironmentChat } from './environment-chat.js';
import type { EnvironmentContext } from './environment-chat.js';
import { Segmented, Setting, Textarea } from './ui.js';
import { PinEditor, RepositoryEditor, ServiceEditor } from './workspace-editors.js';

function checkedWorkspace(value: unknown): WorkspaceConfig {
  const parsed = workspaceSchema.safeParse(value);
  if (!parsed.success) throw new Error(parsed.error.issues.map(issue => [issue.path.join('.'), issue.message].filter(Boolean).join('：')).join('；'));
  return parsed.data;
}

export function parseWorkspace(value: string): WorkspaceConfig | null {
  if (!value.trim()) return null;
  let json: unknown;
  try { json = JSON.parse(value); } catch { throw new Error('工作区 JSON 格式不正确，请检查引号和逗号。'); }
  return checkedWorkspace(json);
}

const singleRepo = workspaceSchema.parse({});
const where = [{ value: 'docker' as const, label: 'Docker 容器' }, { value: 'host' as const, label: '宿主机' }];
type EnvironmentSettings = Pick<ProjectSettings, 'verifyExecution' | 'image' | 'environment' | 'verifyScript'>;
type Editor = { type: 'service'; name?: string } | { type: 'repo'; path?: string } | { type: 'primary' } | { type: 'pin'; index?: number };

function Entry({ name, detail, edit, remove }: { name: string; detail: string; edit: () => void; remove?: () => void }) {
  return <div className="config-item">
    <div className="config-item-main">
      <span className="config-item-name ellipsis" title={name}>{name}</span>
      <span className="mono small faint ellipsis" title={detail}>{detail}</span>
    </div>
    <div className="actions">
      <button className="ghost icon small" aria-label={`编辑 ${name}`} title={`编辑 ${name}`} onClick={edit}><Pencil size={14} /></button>
      {remove && <button className="ghost icon small" aria-label={`移除 ${name}`} title={`移除 ${name}`} onClick={remove}><Trash2 size={14} /></button>}
    </div>
  </div>;
}

export function EnvironmentFields({ value, onWorkspace, settings, onSettings, context }: {
  value: string; onWorkspace: (value: string) => void; settings: EnvironmentSettings; onSettings: (patch: Partial<EnvironmentSettings>) => void; context: EnvironmentContext;
}) {
  const [editor, setEditor] = useState<Editor | null>(null);
  let workspace = singleRepo, error = '';
  try { workspace = parseWorkspace(value) ?? singleRepo; } catch (caught) { error = (caught as Error).message; }
  const services = Object.entries(workspace.services);
  const update = (candidate: WorkspaceConfig) => {
    const next = checkedWorkspace(candidate);
    onWorkspace(next.primary === '.' && !next.repositories.length && !Object.keys(next.services).length ? '' : JSON.stringify(next, null, 2));
  };
  const draft: EnvironmentDraft = { workspace, image: settings.image, environment: settings.environment, verifyScript: settings.verifyScript };
  function applyDraft(next: EnvironmentDraft) {
    if (JSON.stringify(next.workspace) !== JSON.stringify(workspace)) update(next.workspace);
    const patch: Partial<EnvironmentSettings> = {};
    for (const field of ['image', 'environment', 'verifyScript'] as const) if (settings[field] !== next[field]) patch[field] = next[field];
    if (Object.keys(patch).length) onSettings(patch);
  }
  const controls = { workspace, onApply: update, onClose: () => setEditor(null) };
  return <>
    <EnvironmentChat context={context} draft={error ? null : draft} onDraft={applyDraft} />
    {error && <p className="error-text small" role="alert">下方工作区 JSON 存在语法或校验错误，修正后即可继续用可视化表单或 Agent 编辑。</p>}
    {!error && <><Setting label="测试服务" description={services.length ? `服务内存上限合计 ${services.reduce((sum, [, spec]) => sum + spec.memoryMiB, 0)} MiB。` : '可按需添加 Docker 服务。'}>
      {services.map(([name, service]) => <Entry key={name} name={name} detail={`${service.image} · ${service.memoryMiB} MiB`} edit={() => setEditor({ type: 'service', name })}
        remove={() => update({ ...workspace, services: Object.fromEntries(services.filter(([key]) => key !== name)) })} />)}
      <div><button className="small" onClick={() => setEditor({ type: 'service' })}><Plus size={14} />添加测试服务</button></div>
    </Setting>
    <Setting label="联合工作区" description="各仓库按配置的版本检出到同一个工作区。">
      <Entry name="来源仓库" detail={`${context.project.repo || context.project.localPath} → ${workspace.primary}`} edit={() => setEditor({ type: 'primary' })} />
      {workspace.repositories.map(repo => <Entry key={repo.path} name={repo.path} detail={`${repo.repo ?? repo.localPath} @ ${workspace.pins.some(pin => pin.dependency === repo.path) ? '版本引用' : repo.ref ?? repo.baseBranch ?? '来源 HEAD'} · ${repo.writable ? '可交付' : '仅验证'}`}
        edit={() => setEditor({ type: 'repo', path: repo.path })} remove={() => update({ ...workspace, repositories: workspace.repositories.filter(item => item.path !== repo.path),
          pins: workspace.pins.filter(pin => pin.consumer !== repo.path && pin.dependency !== repo.path) })} />)}
      {workspace.pins.map((pin, index) => <Entry key={pin.dependency} name={`${pin.dependency} 的版本引用`} detail={`${pin.consumer}/${pin.file} → ${pin.key}`}
        edit={() => setEditor({ type: 'pin', index })} remove={() => update({ ...workspace, pins: workspace.pins.filter((_, pos) => pos !== index) })} />)}
      <div className="actions"><button className="small" onClick={() => setEditor({ type: 'repo' })}><Plus size={14} />添加联合仓库</button>
        {workspace.repositories.length > 0 && <button className="small" onClick={() => setEditor({ type: 'pin' })}>添加版本引用</button>}</div>
    </Setting></>}
    <Setting stacked label="工作区配置">
      <details className="stack tight" open={error ? true : undefined}><summary className="small muted" style={{ cursor: 'pointer' }}>编辑完整 JSON</summary>
        <Textarea aria-label="联合工作区（JSON）" aria-invalid={Boolean(error)} className="code" rows={8} spellCheck={false} placeholder='{"primary":".","repositories":[],"pins":[],"services":{}}' value={value} onChange={event => onWorkspace(event.target.value)} />
      </details>{error && <p className="error-text" role="alert">{error}</p>}
    </Setting>
    <Setting label="验收环境">{services.length ? <span className="small">Docker 容器 · 与临时服务同网</span>
      : <div><Segmented value={settings.verifyExecution} options={where} onChange={verifyExecution => onSettings({ verifyExecution })} /></div>}</Setting>
    <Setting label="基础镜像" description="默认工作镜像含 Go、Node 和常用构建工具。">
      <input aria-label="基础镜像" className="code" placeholder={workbenchImage} value={settings.image} onChange={event => onSettings({ image: event.target.value })} />
    </Setting>
    <Setting stacked label="初始化脚本" description="构建镜像时执行，用于安装系统库和工具。">
      <Textarea aria-label="初始化脚本" className="code" rows={3} spellCheck={false} value={settings.environment} onChange={event => onSettings({ environment: event.target.value })} />
    </Setting>
    <Setting stacked label="独立验收脚本"><Textarea aria-label="独立验收脚本" className="code" rows={4} spellCheck={false} placeholder="sh scripts/acceptance.sh" value={settings.verifyScript} onChange={event => onSettings({ verifyScript: event.target.value })} /></Setting>
    {editor?.type === 'service' && <ServiceEditor {...controls} name={editor.name} />}
    {(editor?.type === 'repo' || editor?.type === 'primary') && <RepositoryEditor {...controls} primary={editor.type === 'primary'} entry={editor.type === 'repo' ? workspace.repositories.find(repo => repo.path === editor.path) : undefined} />}
    {editor?.type === 'pin' && <PinEditor {...controls} index={editor.index} />}
  </>;
}
