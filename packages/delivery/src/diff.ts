export function changeHunks(before: string, after: string): string {
  const b = before.split('\n'), a = after.split('\n');
  let start = 0; while (start < b.length && start < a.length && b[start] === a[start]) start++;
  let endB = b.length, endA = a.length;
  while (endB > start && endA > start && b[endB - 1] === a[endA - 1]) { endB--; endA--; }
  if (start === endB && start === endA) return '';
  const context = 4, lines: string[] = [];
  for (let i = Math.max(0, start - context); i < start; i++) lines.push(`  ${b[i]}`);
  for (let i = start; i < endB; i++) lines.push(`- ${b[i]}`);
  for (let i = start; i < endA; i++) lines.push(`+ ${a[i]}`);
  for (let i = endB; i < Math.min(b.length, endB + context); i++) lines.push(`  ${b[i]}`);
  const diff = lines.join('\n');
  if (Buffer.byteLength(diff) > 16000) throw new Error('review_evidence_too_large');
  return diff;
}