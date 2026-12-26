import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { keyBase, originBase, pageFilter, repoLinkBase, skillMarkdown, skillPages, sync, toDocument } from '../scripts/ci/docs-sync.mjs';
import { configs } from '../scripts/ci/infra-sync.mjs';

const gitlab = 'https://gitlab.example.test';
const cfg = { repo: 'infra/ops', branch: 'main', dir: 'docs', product: 'Ops', collection: 'infra-runbooks', gitlab };

const skill = (files: string) => `apiVersion: nextao.example.org/v1alpha1
kind: Skill
metadata:
  name: queue-ops
spec:
  description: Restarts the Lumen queue. Use after a violet latch fault.
  files:
${files}`;

describe('docs-sync on a GitLab repository', () => {
  it('links pages to the GitLab blob and keys them by host, repository and folder', () => {
    expect(originBase(cfg)).toBe(`${gitlab}/infra/ops/-/blob/main/docs/`);
    expect(repoLinkBase(cfg)).toBe(`${gitlab}/infra/ops/-/blob/`);
    expect(keyBase(cfg)).toBe('gitlab.example.test/infra/ops/docs/');
    const doc = toDocument('run/restart.md', '# Restart the Lumen queue\n\nText.', cfg);
    expect(doc.origin).toBe(`${gitlab}/infra/ops/-/blob/main/docs/run/restart.md`);
    expect(doc.external_key).toBe('gitlab.example.test/infra/ops/docs/run/restart.md');
    expect(doc.title).toBe('Ops: Restart the Lumen queue');
  });

  it('keeps GitHub links for a config without gitlab', () => {
    const gh = { repo: 'o/r', branch: 'main', dir: 'docs', product: 'P', collection: 'c' };
    expect(originBase(gh)).toBe('https://github.com/o/r/blob/main/docs/');
    expect(keyBase(gh)).toBe('github.com/o/r/docs/');
  });

  it('rejects nested folders of one repository in one collection, which would prune each other', () => {
    const src = (dir: string, collection = 'c') => ({ repo: 'infra/ops', branch: 'main', dir, product: 'P', collection });
    expect(() => configs({ gitlab, sources: [src('docs'), src('docs/team/')] })).toThrow('overlap');
    expect(() => configs({ gitlab, sources: [src('docs'), src('docs-old')] })).not.toThrow();
    expect(() => configs({ gitlab, sources: [src('docs'), src('docs/team', 'other')] })).not.toThrow();
  });

  it('every sources entry is on our GitLab and names an existing kind', () => {
    const file = JSON.parse(readFileSync(new URL('../scripts/ci/infra-sources.json', import.meta.url), 'utf8'));
    const list = configs(file);
    expect(list.length).toBeGreaterThan(0);
    for (const c of list) {
      expect(c.gitlab).toBe('https://gitlab.example');
      expect([undefined, 'markdown', 'nextao-skill']).toContain(c.kind);
      expect(['infra-runbooks', 'org-skills']).toContain(c.collection);
    }
    // Two folders of one repository in one collection would share a link base; keys keep them apart.
    const keys = list.map((c) => `${c.collection} ${keyBase(c)}`);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe('NextAO skill manifests', () => {
  const skillCfg = { ...cfg, dir: 'nextao/skills', product: 'NextAO skill', collection: 'org-skills', kind: 'nextao-skill' as const };

  it('selects YAML manifests, not Markdown', () => {
    expect(pageFilter(skillCfg)('queue-ops.yaml')).toBe(true);
    expect(pageFilter(skillCfg)('README.md')).toBe(false);
    expect(pageFilter(cfg)('README.md')).toBe(true);
  });

  it('publishes SKILL.md with the skill name and description under its title', () => {
    const raw = skill(`    - path: scripts/run.sh
      content: echo hi
    - path: SKILL.md
      content: |
        ---
        name: queue-ops
        description: Restarts the Lumen queue. Use after a violet latch fault.
        ---

        # Lumen queue operations

        ## Restarting the Lumen queue
        Run \`lumenctl restart\`.
`);
    const doc = toDocument('queue-ops.yaml', raw, skillCfg);
    expect(doc.title).toBe('NextAO skill: Lumen queue operations');
    expect(doc.text).toBe(
      '# Lumen queue operations\n\nSkill `queue-ops`. Restarts the Lumen queue. Use after a violet latch fault.\n\n## Restarting the Lumen queue\nRun `lumenctl restart`.',
    );
    expect(doc.origin).toBe(`${gitlab}/infra/ops/-/blob/main/nextao/skills/queue-ops.yaml`);
  });

  it('fails a manifest that is not a Skill or has no SKILL.md instead of publishing it empty', () => {
    // retriever#32: a SKILL.md with no title and no heading must not be titled "SKILL".
    const named = skill('    - path: SKILL.md\n      content: |\n        ---\n        name: queue-restart\n        ---\n        Body text.\n');
    expect(skillMarkdown(named, 's.yaml#queue-ops')).toMatch(/^# queue-restart\n/);
    const bare = skill('    - path: SKILL.md\n      content: |\n        Body text.\n');
    expect(skillMarkdown(bare, 's.yaml#queue-ops')).toMatch(/^# queue-ops\n/);
    expect(() => skillMarkdown('kind: Workflow\n', 'w.yaml')).toThrow('w.yaml is not a Skill manifest');
    expect(() => skillMarkdown(skill('    - path: other.md\n      content: x\n'), 's.yaml')).toThrow('s.yaml has no SKILL.md');
  });

  const two = `kind: Skill
metadata: { name: alpha }
spec:
  description: Alpha skill.
  files:
    - { path: SKILL.md, content: "# Alpha\\n\\nAlpha text." }
---
kind: Workflow
metadata: { name: not-a-skill }
---
kind: Skill
metadata: { name: fetched }
spec:
  source: { git: https://example.test/skills, path: fetched }
---
kind: Skill
metadata: { name: beta }
spec:
  files:
    - { path: SKILL.md, content: "# Beta\\n\\nBeta text." }
`;

  it('makes one page per Skill in a file that holds several, and reads each one', () => {
    const pages = skillPages(['pack.yaml'], () => two);
    expect(pages).toEqual(['pack.yaml#alpha', 'pack.yaml#beta']);
    expect(skillMarkdown(two, 'pack.yaml#beta')).toBe('# Beta\n\nSkill `beta`.\n\nBeta text.');
    const doc = toDocument('pack.yaml#alpha', two, skillCfg);
    expect(doc.external_key).toBe('gitlab.example.test/infra/ops/nextao/skills/pack.yaml#alpha');
    expect(doc.origin).toBe(`${gitlab}/infra/ops/-/blob/main/nextao/skills/pack.yaml`);
    expect(() => skillPages(['dup.yaml'], () => `${two}---\n${two}`)).toThrow('repeated');
  });

  it('refuses a folder with an inline Skill whose SKILL.md is missing, so nothing is pruned', () => {
    const renamed = two.replace('{ path: SKILL.md, content: "# Beta', '{ path: skill.md, content: "# Beta');
    expect(() => skillPages(['pack.yaml'], () => renamed)).toThrow('Skill "beta" needs exactly one non-empty inline SKILL.md');
    const twice = two.replace('    - { path: SKILL.md, content: "# Beta\\n\\nBeta text." }\n', '    - { path: SKILL.md, content: "# B" }\n    - { path: SKILL.md, content: "# B" }\n');
    expect(twice).not.toBe(two);
    expect(() => skillPages(['pack.yaml'], () => twice)).toThrow('exactly one');
    expect(() => skillPages(['pack.yaml'], () => two.replace('"# Alpha\\n\\nAlpha text."', '"  "'))).toThrow('"alpha"');
    expect(() => skillPages(['pack.yaml'], () => 'kind: Skill\nmetadata: { name: bare }\nspec: {}\n')).toThrow('"bare"');
  });

  it('deletes a skill removed from a file that still exists, and keeps the others', async () => {
    const origin = `${gitlab}/infra/ops/-/blob/main/nextao/skills/pack.yaml`;
    const existing = ['alpha', 'beta', 'gone'].map((n) => ({ source_id: `src_${n}`, origin, external_key: `gitlab.example.test/infra/ops/nextao/skills/pack.yaml#${n}` }));
    const deleted: string[] = [];
    const call = async (name: string, args: Record<string, any>) => {
      if (name === 'ingest_text') return { job_id: 'j', status: 'succeeded' };
      if (name === 'list_sources') return { sources: existing.map((e) => ({ ...e, deleted: false })), next_cursor: null };
      if (name === 'get_source') return { ...existing.find((e) => e.source_id === args.source_id), deleted: false };
      if (name === 'delete_source') return deleted.push(args.source_id);
      throw new Error(name);
    };
    const r = await sync({ pages: skillPages(['pack.yaml'], () => two), read: () => two, call, cfg: skillCfg });
    expect(r.failures).toEqual([]);
    expect(deleted).toEqual(['src_gone']);
  });
});
