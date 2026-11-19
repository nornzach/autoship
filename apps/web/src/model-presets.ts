import type { CredentialKind } from '../../../packages/contracts/src/connections.js';
import type { ModelRoute } from '../../../packages/contracts/src/delivery.js';

export const modelPresets: { id: string; name: string; role: ModelRoute['role']; provider: 'typesafe' | 'openai'; model: string; endpoint: string; kind: CredentialKind }[] = [
  { id: 'jev', name: 'TypeSafe Jev 1.14', role: 'decision', provider: 'typesafe', model: 'jev-1.14.0', endpoint: 'https://api.typesafe.ai', kind: 'typesafe' },
  { id: 'deepseek', name: 'DeepSeek Flash', role: 'coding', provider: 'openai', model: 'deepseek-flash', endpoint: 'https://api.deepseek.com', kind: 'deepseek' },
];
