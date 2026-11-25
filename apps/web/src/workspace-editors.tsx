import { useState } from 'react';
import type { ReactNode } from 'react';
import { absoluteLocalPath, type WorkspaceConfig } from '../../../packages/contracts/src/workspace.js';
import { Field, Modal, Textarea } from './ui.js';

type Config = WorkspaceConfig;
type Controls = { workspace: Config; onApply: (workspace: Config) => void; onClose: () => void };

function EntryForm({ title, onClose, apply, children }: { title: string; onClose: () => void; apply: () => void; children: ReactNode }) {
  const [error, setError] = useState('');
  return <Modal title={title} onClose={onClose} footer={<><button onClick={onClose}>取消</button><button className="primary" type="submit" form="environment-entry">应用到草稿</button></>}>
    <form id="environment-entry" className="stack" onSubmit={event => { event.preventDefault(); try { apply(); onClose(); } catch (caught) { setError((caught as Error).message); } }}>
      {children}{error && <p className="error-text" role="alert">{error}</p>}
    </form>
  </Modal>;
}

export function ServiceEditor({ workspace, name, onApply, onClose }: Controls & { name?: string }) {
  const service = name ? workspace.services[name] : undefined;
  const test = service?.healthcheck?.test;
  const [key, setKey] = useState(name ?? ''), [image, setImage] = useState(service?.image ?? '');
  const [memory, setMemory] = useState(String(service?.memoryMiB ?? 512));
  const [probe, setProbe] = useState(test ? test[0] === 'CMD-SHELL' && test.length === 2 ? test[1]! : JSON.stringify(test) : '');
  const [variables, setVariables] = useState(Object.entries(service?.environment ?? {}));
  const [command, setCommand] = useState(service?.command ? JSON.stringify(service.command) : '');
  return <EntryForm title={name ? '编辑测试服务' : '添加测试服务'} onClose={onClose} apply={() => {
    const nextName = key.trim();
    if (nextName !== name && Object.hasOwn(workspace.services, nextName)) throw new Error('服务名已被使用');
    const services = { ...workspace.services };
    if (name) delete services[name];
    let health: NonNullable<Config['services'][string]['healthcheck']>['test'] = ['CMD-SHELL', probe];
    if (/^\s*\[\s*"CMD(?:-SHELL)?"/.test(probe)) { try { health = JSON.parse(probe); } catch { throw new Error('请检查健康检查参数数组的 JSON 格式'); } }
    let args: string[] | undefined;
    if (command.trim()) { try { args = JSON.parse(command); } catch { throw new Error('请把启动参数填写为 JSON 字符串数组'); } }
    if (variables.some(([key]) => !key.trim()) || new Set(variables.map(([key]) => key.trim())).size !== variables.length) throw new Error('请给每个环境变量填写不同的名称');
    onApply({ ...workspace, services: { ...services, [nextName]: { ...service, image: image.trim(), memoryMiB: Number(memory), command: args,
      environment: variables.length ? Object.fromEntries(variables.map(([key, value]) => [key.trim(), value])) : undefined, healthcheck: probe.trim() ? { ...service?.healthcheck, test: health } : undefined } } });
  }}>
    <Field label="服务名" hint="其他容器通过这个名字连接服务。"><input required autoFocus placeholder="postgres" value={key} onChange={event => setKey(event.target.value)} /></Field>
    <Field label="服务镜像"><input required className="code" placeholder="postgres:17-alpine" value={image} onChange={event => setImage(event.target.value)} /></Field>
    <Field label="健康检查" hint="可填容器内的命令或 Docker 检查参数。留空沿用镜像设置。镜像未提供检查时，可在验收脚本里等待服务可用。"><input className="code" placeholder="沿用镜像设置" value={probe} onChange={event => setProbe(event.target.value)} /></Field>
    <Field label="内存上限（MiB）"><input type="number" min="1" required value={memory} onChange={event => setMemory(event.target.value)} /></Field>
    <div className="stack tight">{variables.map(([name, value], index) => <div className="env-var-row" key={index}>
      <input aria-label="变量名" placeholder="变量名" value={name} onChange={event => setVariables(variables.map((pair, pos) => pos === index ? [event.target.value, value] : pair))} />
      <Textarea aria-label="测试变量值" rows={1} placeholder="测试值" value={value} onChange={event => setVariables(variables.map((pair, pos) => pos === index ? [name, event.target.value] : pair))} />
      <button type="button" className="ghost small" onClick={() => setVariables(variables.filter((_, pos) => pos !== index))}>移除</button></div>)}
      <div><button type="button" className="small" onClick={() => setVariables([...variables, ['', '']])}>添加环境变量</button></div></div>
    <Field label="启动参数（选填）"><input className="code" placeholder='["--option", "value"]' value={command} onChange={event => setCommand(event.target.value)} /></Field>
  </EntryForm>;
}

export function RepositoryEditor({ workspace, entry, primary, onApply, onClose }: Controls & { entry?: Config['repositories'][number]; primary?: boolean }) {
  const previous = primary ? workspace.primary : entry?.path;
  const [directory, setDirectory] = useState(previous ?? ''), [source, setSource] = useState(entry?.repo ?? entry?.localPath ?? '');
  const [branch, setBranch] = useState(entry?.baseBranch ?? ''), [ref, setRef] = useState(entry?.ref ?? ''), [writable, setWritable] = useState(entry?.writable ?? false);
  return <EntryForm title={primary ? '来源仓库位置' : entry ? '编辑联合仓库' : '添加联合仓库'} onClose={onClose} apply={() => {
    const path = directory.trim();
    const pins = workspace.pins.map(pin => ({ ...pin, consumer: pin.consumer === previous ? path : pin.consumer, dependency: pin.dependency === previous ? path : pin.dependency }));
    if (primary) { onApply({ ...workspace, primary: path, pins }); return; }
    const remote = source.trim();
    const repo = { path, ...(absoluteLocalPath(remote) ? { localPath: remote } : { repo: remote }), ...(branch.trim() ? { baseBranch: branch.trim() } : {}), ...(ref.trim() ? { ref: ref.trim() } : {}), writable };
    onApply({ ...workspace, pins, repositories: entry ? workspace.repositories.map(item => item.path === previous ? repo : item) : [...workspace.repositories, repo] });
  }}>
    {!primary && <Field label="仓库来源"><input required autoFocus className="code" placeholder="owner/repo 或本地仓库绝对路径" value={source} onChange={event => setSource(event.target.value)} /></Field>}
    <Field label="检出目录" hint="相对于工作区根目录，填 . 表示根目录。"><input required className="code" placeholder="packages/library" value={directory} onChange={event => setDirectory(event.target.value)} /></Field>
    {!primary && <><div className="grid-2"><Field label="基础分支"><input placeholder="自动识别来源分支" value={branch} onChange={event => setBranch(event.target.value)} /></Field>
      <Field label="检出版本"><input placeholder="默认跟随基础分支" value={ref} onChange={event => setRef(event.target.value)} /></Field></div>
      <label className="check"><input type="checkbox" checked={writable} onChange={event => setWritable(event.target.checked)} />允许向这个仓库交付改动</label></>}
  </EntryForm>;
}

export function PinEditor({ workspace, index, onApply, onClose }: Controls & { index?: number }) {
  const existing = index === undefined ? undefined : workspace.pins[index];
  const paths = [workspace.primary, ...workspace.repositories.map(repo => repo.path)];
  const [pin, setPin] = useState(existing ?? { consumer: paths[0]!, dependency: paths[1]!, file: '', key: '' });
  return <EntryForm title="版本引用" onClose={onClose} apply={() => onApply({ ...workspace,
    pins: index === undefined ? [...workspace.pins, pin] : workspace.pins.map((current, pos) => pos === index ? pin : current) })}>
    {(['consumer', 'dependency'] as const).map(field => <Field key={field} label={field === 'consumer' ? '提供版本文件的仓库' : '按该版本检出的仓库'}>
      <select value={pin[field]} onChange={event => setPin({ ...pin, [field]: event.target.value })}>{paths.map(path => <option key={path}>{path}</option>)}</select></Field>)}
    <Field label="版本文件"><input required className="code" placeholder="versions.json" value={pin.file} onChange={event => setPin({ ...pin, file: event.target.value })} /></Field>
    <Field label="保存提交 SHA 的 JSON 字段"><input required className="code" value={pin.key} onChange={event => setPin({ ...pin, key: event.target.value })} /></Field>
  </EntryForm>;
}
