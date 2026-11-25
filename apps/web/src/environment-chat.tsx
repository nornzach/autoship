import { useEffect, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Send } from 'lucide-react';
import type { EnvironmentChatRequest, EnvironmentDraft, EnvironmentMessage, EnvironmentReply } from '../../../packages/contracts/src/environment.js';
import { api, errorText } from './api.js';
import { Markdown, Setting, Textarea } from './ui.js';

export type EnvironmentContext = Pick<EnvironmentChatRequest, 'project' | 'agent' | 'model' | 'execution'>;

export function EnvironmentChat({ context, draft, onDraft }: { context: EnvironmentContext; draft: EnvironmentDraft | null; onDraft: (draft: EnvironmentDraft) => void }) {
  const [messages, setMessages] = useState<EnvironmentMessage[]>([]);
  const [input, setInput] = useState(''), [notice, setNotice] = useState('');
  const latest = useRef(''), controller = useRef<AbortController | null>(null), log = useRef<HTMLDivElement>(null);
  latest.current = JSON.stringify([context, draft]);
  useEffect(() => () => controller.current?.abort(), []);
  const chat = useMutation({ mutationKey: ['environment-draft'], mutationFn: (request: EnvironmentChatRequest) => {
    controller.current = new AbortController();
    return api<EnvironmentReply>('/projects/environment-draft', { body: request, signal: controller.current.signal });
  } });
  useEffect(() => { if (log.current) log.current.scrollTop = log.current.scrollHeight; }, [messages, chat.isPending]);
  const suggestFromRepo = !messages.length && !input.trim();
  function send() {
    const content = suggestFromRepo ? '根据仓库建议环境，保留当前已配置的服务、仓库、版本引用和脚本，只补齐缺项。' : input.trim();
    if (!content || !draft || chat.isPending) return;
    const before = latest.current, conversation: EnvironmentMessage[] = [...messages, { role: 'user', content }];
    setNotice('');
    chat.mutate({ ...context, draft, messages: conversation, suggestFromRepository: suggestFromRepo }, { onSuccess: reply => {
      if (latest.current !== before) { setNotice('生成期间表单发生了变化。重新发送即可按当前配置修改。'); return; }
      onDraft(reply.draft);
      setMessages([...conversation, { role: 'assistant', content: reply.message }]);
      setInput('');
    } });
  }
  return <Setting stacked label="和 Agent 配置环境" description="说出仓库、依赖或想验证的行为，可以继续追问和修改。建议会填入下方表单，保存后生效。">
    {messages.length > 0 && <div className="environment-chat" role="log" aria-label="环境对话记录" ref={log}>{messages.map((turn, index) => <div key={index} className={`env-turn ${turn.role}`}>
      <strong className="tiny faint">{turn.role === 'user' ? '你' : 'Agent'}</strong><Markdown>{turn.content}</Markdown>
    </div>)}</div>}
    <Textarea aria-label="环境需求" rows={2} placeholder={messages.length ? '继续描述要调整的地方…' : '描述项目需要怎样的开发和测试环境…'} value={input} disabled={chat.isPending}
      onChange={event => setInput(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); send(); } }} />
    <div className="row wrap"><button className="small" disabled={!draft || chat.isPending || (!input.trim() && !suggestFromRepo)} onClick={send}><Send size={14} />{chat.isPending ? 'Agent 正在整理…' : suggestFromRepo ? '根据仓库建议' : '发送给 Agent'}</button></div>
    {(notice || chat.error) && <p className="error-text" role="alert">{notice || errorText(chat.error)}</p>}
  </Setting>;
}
