import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Channel, ChannelKind, NotifyEvent, Project } from '../../../../packages/contracts/src/index.js';
import { channelKinds, notifyEvents } from '../../../../packages/contracts/src/index.js';
import { api, errorText } from '../api.js';
import { Field, Pill } from '../ui.js';

type Draft = Pick<Channel, 'kind' | 'name' | 'config' | 'events' | 'enabled'>;

const kinds = Object.keys(channelKinds) as ChannelKind[];
const blank = (kind: ChannelKind): Draft => ({
  kind, name: channelKinds[kind].label, config: {}, enabled: true, events: notifyEvents.filter(event => event.initial).map(event => event.id),
});

function ChannelForm({ project, channel, onDone }: { project: Project; channel: Channel | null; onDone: () => void }) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<Draft>(channel ?? blank(kinds[0]!));
  const definition = channelKinds[draft.kind];
  const save = useMutation({
    mutationFn: () => api<Channel[]>(`/projects/${project.id}/channels${channel ? `/${channel.id}` : ''}`, { method: channel ? 'PATCH' : 'POST', body: draft }),
    onSuccess: list => { queryClient.setQueryData(['channels', project.id], list); onDone(); },
  });
  const toggle = (event: NotifyEvent, on: boolean) => setDraft({ ...draft, events: on ? [...draft.events, event] : draft.events.filter(entry => entry !== event) });
  return <div className="card pad form">
    <div className="grid-2">
      <Field label="渠道">{channel ? <input readOnly value={definition.label} /> : <select value={draft.kind} onChange={event => setDraft(blank(event.target.value as ChannelKind))}>
        {kinds.map(kind => <option key={kind} value={kind}>{channelKinds[kind].label}</option>)}</select>}</Field>
      <Field label="名称" hint="自己看的，比如：维护群"><input value={draft.name} onChange={event => setDraft({ ...draft, name: event.target.value })} /></Field>
    </div>
    {definition.fields.map(field => <Field key={field.key} label={field.label} hint={field.hint}>
      <input className={field.type === 'url' ? 'code' : ''} type={field.secret ? 'password' : 'text'} autoComplete="off"
        placeholder={field.secret && channel?.secrets.includes(field.key) ? '已设置，留空不改' : field.placeholder}
        value={draft.config[field.key] ?? ''} onChange={event => setDraft({ ...draft, config: { ...draft.config, [field.key]: event.target.value } })} />
    </Field>)}
    <Field label="什么时候推送"><div className="row wrap" style={{ gap: 16 }}>
      {notifyEvents.map(event => <label key={event.id} className="check"><input type="checkbox" checked={draft.events.includes(event.id)} onChange={change => toggle(event.id, change.target.checked)} />{event.label}</label>)}
    </div></Field>
    <div className="form-actions">
      <button className="primary" disabled={save.isPending || !draft.name.trim()} onClick={() => save.mutate()}>保存</button>
      <button className="ghost" onClick={onDone}>取消</button>
      {save.error && <span className="error-text">{errorText(save.error)}</span>}
    </div>
  </div>;
}

function ChannelRow({ project, channel, onEdit }: { project: Project; channel: Channel; onEdit: () => void }) {
  const queryClient = useQueryClient();
  const set = (list: Channel[]) => queryClient.setQueryData(['channels', project.id], list);
  const test = useMutation({ mutationFn: () => api<{ ok: boolean; message: string }>(`/projects/${project.id}/channels/${channel.id}/test`, { body: {} }) });
  const toggle = useMutation({ mutationFn: () => api<Channel[]>(`/projects/${project.id}/channels/${channel.id}`, { method: 'PATCH', body: { ...channel, enabled: !channel.enabled } }), onSuccess: set });
  const remove = useMutation({ mutationFn: () => api<Channel[]>(`/projects/${project.id}/channels/${channel.id}`, { method: 'DELETE' }), onSuccess: set });
  const result = test.data;
  return <div className="provider-row">
    <div className="grow stack tight">
      <div className="row"><strong>{channel.name}</strong><Pill>{channelKinds[channel.kind].label}</Pill>{!channel.enabled && <Pill tone="gray">已停用</Pill>}</div>
      <p className="faint small-text">{channel.events.length ? notifyEvents.filter(event => channel.events.includes(event.id)).map(event => event.label).join('、') : '没有选择推送时机'}</p>
      {result && <p className={result.ok ? 'saved' : 'error-text'}>{result.message}</p>}
      {test.error && <p className="error-text">{errorText(test.error)}</p>}
    </div>
    <button className="small" disabled={test.isPending} onClick={() => test.mutate()}>{test.isPending ? '发送中…' : '发测试消息'}</button>
    <button className="small ghost" onClick={onEdit}>编辑</button>
    <button className="small ghost" onClick={() => toggle.mutate()}>{channel.enabled ? '停用' : '启用'}</button>
    <button className="small ghost" onClick={() => { if (confirm(`删除通知渠道「${channel.name}」？`)) remove.mutate(); }}>删除</button>
  </div>;
}

export function NotifyTab({ project }: { project: Project }) {
  const channels = useQuery({ queryKey: ['channels', project.id], queryFn: () => api<Channel[]>(`/projects/${project.id}/channels`) }).data ?? [];
  const [editing, setEditing] = useState<string | null>(null);
  return <div className="stack">
    <p className="subtle">运行停下来时（需要你处理、出错、完成），把简报推送到这些渠道，带一个打开运行的链接。一个项目可以配多个渠道。
      链接用的地址在 <Link to="/settings/system">设置 → 系统</Link> 里改。</p>
    {channels.length > 0 && <div className="card list">{channels.map(channel => editing === channel.id
      ? <div key={channel.id} style={{ padding: 12 }}><ChannelForm project={project} channel={channel} onDone={() => setEditing(null)} /></div>
      : <ChannelRow key={channel.id} project={project} channel={channel} onEdit={() => setEditing(channel.id)} />)}</div>}
    {editing === 'new' ? <ChannelForm project={project} channel={null} onDone={() => setEditing(null)} />
      : <div><button onClick={() => setEditing('new')}>＋ 添加通知渠道</button></div>}
    {!channels.length && editing !== 'new' && <p className="faint small-text">还没有通知渠道，运行结果只在页面上看得到。</p>}
  </div>;
}
