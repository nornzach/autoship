import type { CredentialKind } from '../../../packages/contracts/src/connections.js';
import type { ModelProtocol, ModelRoute } from '../../../packages/contracts/src/delivery.js';
import { isPrivateModelHost } from '../../../packages/contracts/src/configuration.js';

export interface ModelPreset {
  id: string; name: string; role: ModelRoute['role']; provider: 'typesafe' | 'openai'; model: string; endpoint: string;
  kind: CredentialKind; protocol: ModelProtocol; inputUsdPerMtok: number | null; outputUsdPerMtok: number | null;
}

// Presets only prefill the form. Jev is the single supported decision model; any coding endpoint
// can be entered as a custom route, which then has to pass its own probe before it is used.
export const modelPresets: ModelPreset[] = [
  { id: 'jev', name: 'TypeSafe Jev 1.14', role: 'decision', provider: 'typesafe', model: 'jev-1.14.0', endpoint: 'https://api.typesafe.ai', kind: 'typesafe', protocol: 'openai_chat', inputUsdPerMtok: null, outputUsdPerMtok: null },
  { id: 'deepseek', name: 'DeepSeek Flash', role: 'coding', provider: 'openai', model: 'deepseek-flash', endpoint: 'https://api.deepseek.com', kind: 'deepseek', protocol: 'openai_chat', inputUsdPerMtok: null, outputUsdPerMtok: null },
];
export const customPresetId = 'custom';

export const protocolOptions: { value: ModelProtocol; label: string; hint: string; path: string }[] = [
  { value: 'openai_chat', label: 'OpenAI Chat Completions', hint: 'OpenAI / DeepSeek / OpenRouter / vLLM / Ollama 等兼容网关', path: '/chat/completions' },
  { value: 'anthropic_messages', label: 'Anthropic Messages', hint: 'Claude 官方或兼容网关', path: '/v1/messages' },
  { value: 'openai_responses', label: 'OpenAI Responses', hint: '兼容 /responses 网关', path: '/responses' },
];
export const protocolLabel = (protocol: ModelProtocol | undefined) => protocolOptions.find(item => item.value === (protocol ?? 'openai_chat'))?.label ?? '未知协议';

// A custom route is saved with an explicit, conservative price: it drives budget reservation and settlement.
export const priceProblem = (input: string, output: string): string | null => {
  const valid = (value: string) => value.trim() !== '' && Number.isFinite(Number(value)) && Number(value) > 0 && Number(value) <= 100000;
  return valid(input) && valid(output) ? null : '单价需大于 0（USD / 百万 token）';
};
// Build-time guard for what the form can submit; the server revalidates everything.
export const originOf = (endpoint: string): string | null => {
  try {
    const url = new URL(endpoint.trim());
    const plainOk = url.protocol === 'http:' && isPrivateModelHost(url.hostname);
    return (url.protocol === 'https:' || plainOk) && !url.username && !url.password && !url.search && !url.hash ? url.origin : null;
  } catch { return null; }
};
