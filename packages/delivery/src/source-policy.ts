import { parse } from 'acorn';
import type { FileEdit } from '../../contracts/src/delivery.js';

export class SourcePolicyDenied extends Error {
  constructor(readonly rule: string, readonly nodeType: string | null = null) { super('source_policy_denied'); }
}

// This is a bounded arithmetic/string pilot, not a general JavaScript sandbox.
// Parse syntax with Acorn; reject capabilities before verification and GitHub CI.
export function validatePilotEdits(edits: FileEdit[], fixture: string): void {
  if (!['sum', 'greet'].includes(fixture) || edits.length !== 1 || edits[0]?.path !== `src/${fixture}.mjs`) throw new SourcePolicyDenied('approved_path_only');
  type Ast = { type: string; [key: string]: unknown };
  let tree: Ast;
  try { tree = parse(edits[0].content, { ecmaVersion: 2023, sourceType: 'module' }) as unknown as Ast; }
  catch { throw new SourcePolicyDenied('valid_javascript_required'); }
  const nodes: Ast[] = [];
  function collect(value: unknown) {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) { value.forEach(collect); return; }
    const node = value as Ast;
    if (typeof node.type === 'string') nodes.push(node);
    for (const [key, item] of Object.entries(node)) if (!['start', 'end'].includes(key)) collect(item);
  }
  collect(tree);
  const permitted = new Set(['Program', 'ExportNamedDeclaration', 'FunctionDeclaration', 'BlockStatement', 'ReturnStatement',
    'VariableDeclaration', 'VariableDeclarator', 'Identifier', 'Literal', 'BinaryExpression', 'LogicalExpression', 'ConditionalExpression',
    'TemplateLiteral', 'TemplateElement', 'CallExpression', 'MemberExpression', 'UnaryExpression', 'IfStatement', 'EmptyStatement']);
  const declarations = nodes.filter(node => node.type === 'FunctionDeclaration');
  if (declarations.length !== 1 || (declarations[0]?.id as Ast)?.name !== fixture) throw new SourcePolicyDenied('single_contract_function');
  const names = new Set<string>([fixture]);
  for (const node of nodes) {
    if (node.type === 'VariableDeclarator') {
      if ((node.id as Ast)?.type !== 'Identifier') throw new SourcePolicyDenied('plain_local_identifier', (node.id as Ast)?.type);
      names.add(String((node.id as Ast).name));
    }
  }
  for (const param of declarations[0]!.params as Ast[]) {
    if (param.type !== 'Identifier') throw new SourcePolicyDenied('plain_parameter', param.type); names.add(String(param.name));
  }
  for (const node of nodes) {
    if (!permitted.has(node.type)) throw new SourcePolicyDenied('syntax_not_allowed', node.type);
    if (node.type === 'Identifier' && !names.has(String(node.name)) && !['trim', 'length'].includes(String(node.name))) throw new SourcePolicyDenied('global_identifier_denied', node.type);
    if (node.type === 'MemberExpression' && (node.computed || !['trim', 'length'].includes(String((node.property as Ast)?.name)))) throw new SourcePolicyDenied('property_not_allowed', node.type);
    if (node.type === 'CallExpression') {
      const callee = node.callee as Ast;
      if (callee.type !== 'MemberExpression' || (callee.property as Ast)?.name !== 'trim' || (node.arguments as unknown[])?.length !== 0) throw new SourcePolicyDenied('only_zero_argument_trim_call', node.type);
    }
  }
}
