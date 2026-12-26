import { describe, it, expect } from 'vitest';
import { definitions } from '../src/lib/server/tools';

// retriever#32 P0: a singular `collection` was stripped silently, so search ran over every
// granted collection. Unknown keys must fail validation on every tool.
describe('tool input schemas', () => {
  it('reject unknown keys on every tool', () => {
    for (const [name, def] of Object.entries(definitions)) {
      const issues = def.input.safeParse({ unexpected_key: 1 }).error?.issues ?? [];
      expect(issues.some((i) => i.code === 'unrecognized_keys'), name).toBe(true);
    }
  });
  it('reject a singular collection on search instead of searching everything', () => {
    const parsed = definitions.search.input.safeParse({ query: 'release', collection: 'product-docs' });
    expect(parsed.success).toBe(false);
  });
  // The MCP SDK validates arguments before the handler and prints each issue's message, so the
  // hint must be in the schema's own message (it was missing live on 18 Dec).
  it('name the plural parameter in the unknown-key message', () => {
    const issue = definitions.search.input.safeParse({ query: 'release', collection: 'product-docs' }).error!.issues[0];
    expect(issue.message).toBe('unknown parameters: `collection` (did you mean `collections`, an array?)');
    const other = definitions.search.input.safeParse({ query: 'release', colour: 1 }).error!.issues[0];
    expect(other.message).toBe('unknown parameters: `colour`');
  });
  it('still accept the plural collections array', () => {
    expect(definitions.search.input.safeParse({ query: 'release', collections: ['product-docs'] }).success).toBe(true);
  });
});
