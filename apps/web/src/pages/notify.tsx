import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bell, Pencil, Plus, Send, Trash } from 'lucide-react';
import type { Channel, ChannelKind, NotifyEvent, Project } from '../../../../packages/contracts/src/index.js';
import { channelKinds, notifyEvents } from '../../../../packages/contracts/src/index.js';
import { api, errorText } from '../api.js';
import { Badge, ConfirmModal, Empty, Field, toast } from '../ui.js';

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
    onSuccess: list => { queryClient.setQueryData(['channels', project.id], list); toast(channel ? '已保存' : '已添加，发条测试消息看看'); onDone(); },
  });
  const toggle = (event: NotifyEvent, on: boolean) => setDraft({ ...draft, events: on ? [...draft.events, event] : draft.events.filter(entry => entry !== event) });
  return <div className="form" style={{ padding: 16 }}>
    <div className="grid-2">
      <Field label="渠道">{channel ? <input readOnly value={definition.label} /> : <select value={draft.kind} onChange={event => setDraft(blank(event.target.value as ChannelKind))}>
        {kinds.map(kind => <option key={kind} value={kind}>{channelKinds[kind].label}</option>)}</select>}</Field>
      <Field label="名称"><input value={draft.name} placeholder="比如：维护群" onChange={event => setDraft({ ...draft, name: event.target.value })} /></Field>
    </div>
    {definition.fields.map(field => <Field key={field.key} label={field.label} hint={field.hint}>
      <input className={field.type === 'url' ? 'code' : ''} type={field.secret ? 'password' : 'text'} autoComplete="off"
        placeholder={field.secret && channel?.secrets.includes(field.key) ? '已设置，留空不改' : field.placeholder}
        value={draft.config[field.key] ?? ''} onChange={event => setDraft({ ...draft, config: { ...draft.config, [field.key]: event.target.value } })} />
    </Field>)}
    <Field label="什么时候推送"><div className="row wrap" style={{ gap: 16 }}>
      {notifyEvents.map(event => <label key={event.id} className="check"><input type="checkbox" checked={draft.events.includes(event.id)} onChange={change => toggle(event.id, change.target.checked)} />{event.label}</label>)}
    </div></Field>
    <div className="row">
      <button className="primary" disabled={save.isPending || !draft.name.trim()} onClick={() => save.mutate()}>{channel ? '保存' : '添加'}</button>
      <button className="ghost" onClick={onDone}>取消</button>
      {save.error && <span className="error-text">{errorText(save.error)}</span>}
    </div>
  </div>;
}

function ChannelRow({ project, channel, onEdit }: { project: Project; channel: Channel; onEdit: () => void }) {
  const queryClient = useQueryClient();
  const [confirmRemove, setConfirmRemove] = useState(false);
  const set = (list: Channel[]) => queryClient.setQueryData(['channels', project.id], list);
  const test = useMutation({ mutationFn: () => api<{ ok: boolean; message: string }>(`/projects/${project.id}/channels/${channel.id}/test`, { body: {} }),
    onSuccess: result => toast(result.ok ? result.message : `发送失败：${result.message}`, !result.ok), onError: error => toast(errorText(error), true) });
  const toggle = useMutation({ mutationFn: () => api<Channel[]>(`/projects/${project.id}/channels/${channel.id}`, { method: 'PATCH', body: { ...channel, enabled: !channel.enabled } }),
    onSuccess: list => { set(list); toast(channel.enabled ? '已停用' : '已启用'); } });
  const remove = useMutation({ mutationFn: () => api<Channel[]>(`/projects/${project.id}/channels/${channel.id}`, { method: 'DELETE' }), onSuccess: list => { setConfirmRemove(false); set(list); toast('已删除'); } });
  return <div className="item-row">
    <Bell size={16} className={channel.enabled ? '' : 'faint'} />
    <div className="grow stack tight">
      <div className="row"><strong>{channel.name}</strong><Badge>{channelKinds[channel.kind].label}</Badge>{!channel.enabled && <Badge tone="muted">已停用</Badge>}</div>
      <p className="faint small">{channel.events.length ? notifyEvents.filter(event => channel.events.includes(event.id)).map(event => event.label).join('、') : '没有选择推送时机'}</p>
      {test.data && !test.data.ok && <p className="error-text">{test.data.message}</p>}
    </div>
    <div className="actions">
      <button className="small" disabled={test.isPending} onClick={() => test.mutate()}><Send size={13} />{test.isPending ? '发送中…' : '测试'}</button>
      <button className="ghost small" onClick={() => toggle.mutate()}>{channel.enabled ? '停用' : '启用'}</button>
      <button className="ghost icon small" title="编辑" aria-label="编辑" onClick={onEdit}><Pencil size={14} /></button>
      <button className="ghost icon small" title="删除" aria-label="删除" onClick={() => setConfirmRemove(true)}><Trash size={14} /></button>
    </div>
    {confirmRemove && <ConfirmModal title={`删除通知渠道「${channel.name}」？`} message="删除后该渠道不再收到项目运行简报。" confirmLabel="删除" danger busy={remove.isPending}
      onConfirm={() => remove.mutate()} onClose={() => setConfirmRemove(false)} />}
  </div>;
}

export function NotifyTab({ project }: { project: Project }) {
  const channels = useQuery({ queryKey: ['channels', project.id], queryFn: () => api<Channel[]>(`/projects/${project.id}/channels`) }).data ?? [];
  const [editing, setEditing] = useState<string | null>(null);
  return <div className="stack">
    <div className="row" style={{ alignItems: 'flex-start' }}>
      <p className="muted grow" style={{ maxWidth: 620 }}>运行停下来时（需要你处理、出错、完成），把总结推送到这些渠道，带一个打开运行的链接。链接地址在 <Link className="link" to="/settings/system">设置 → 系统</Link> 里改。</p>
      {editing !== 'new' && channels.length > 0 && <button onClick={() => setEditing('new')}><Plus size={15} />添加渠道</button>}
    </div>
    {editing === 'new' && <div className="panel"><ChannelForm project={project} channel={null} onDone={() => setEditing(null)} /></div>}
    {channels.length > 0 ? <div className="panel panel-list">{channels.map(channel => editing === channel.id
      ? <ChannelForm key={channel.id} project={project} channel={channel} onDone={() => setEditing(null)} />
      : <ChannelRow key={channel.id} project={project} channel={channel} onEdit={() => setEditing(channel.id)} />)}</div>
      : editing !== 'new' && <Empty icon={Bell} title="还没有通知渠道"><p className="muted">现在运行结果只在页面上看得到。</p>
        <button className="primary" style={{ marginTop: 4 }} onClick={() => setEditing('new')}><Plus size={15} />添加渠道</button></Empty>}
  </div>;
}
