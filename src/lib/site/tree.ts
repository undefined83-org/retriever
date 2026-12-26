// Sidebar tree: a project's pages nested by their path segments.
export type TreePage = { path: string; title: string; href: string };
export type TreeNode = { label: string; key: string; page?: TreePage; children: TreeNode[] };

/** "getting-started" → "Getting started"; "api" → "API". */
export function humanize(segment: string) {
  const words = segment.replace(/[-_]+/g, ' ').trim().split(/\s+/);
  return words
    .map((w, i) => {
      const lower = w.toLowerCase();
      if (['api', 'ci', 'mcp', 'faq', 'http', 'ui', 'sdk', 'crds'].includes(lower))
        return lower === 'crds' ? 'CRDs' : lower.toUpperCase();
      return i === 0 ? lower.charAt(0).toUpperCase() + lower.slice(1) : lower;
    })
    .join(' ');
}

/** Section order the docs standard uses; anything else follows alphabetically. */
const ORDER = [
  'getting-started',
  'using',
  'guides',
  'features',
  'integrations',
  'operations',
  'reference',
  'developer',
];
const rank = (key: string) => {
  const i = ORDER.indexOf(key);
  return i < 0 ? ORDER.length : i;
};

export function buildTree(pages: TreePage[]): TreeNode[] {
  const root: TreeNode = { label: '', key: '', children: [] };
  for (const page of pages) {
    if (page.path === '') continue;
    const parts = page.path.split('/');
    let node = root;
    parts.forEach((part, i) => {
      const key = parts.slice(0, i + 1).join('/');
      let child = node.children.find((c) => c.key === key);
      if (!child) {
        child = { label: humanize(part), key, children: [] };
        node.children.push(child);
      }
      if (i === parts.length - 1) {
        child.page = page;
        child.label = page.title;
      }
      node = child;
    });
  }
  const sort = (nodes: TreeNode[], depth: number) => {
    nodes.sort((a, b) => {
      const folderA = a.children.length > 0 && !a.page;
      const folderB = b.children.length > 0 && !b.page;
      if (depth === 0) {
        if (folderA !== folderB) return folderA ? 1 : -1;
        if (folderA) return rank(a.key) - rank(b.key) || a.key.localeCompare(b.key);
      } else if (folderA !== folderB) return folderA ? 1 : -1;
      return a.label.localeCompare(b.label, 'en', { sensitivity: 'base' });
    });
    for (const n of nodes) sort(n.children, depth + 1);
  };
  sort(root.children, 0);
  return root.children;
}

/** "3 min ago", "5 h ago", "2 days ago"; computed on the server at load time. */
export function ago(iso: string | null, now = Date.now()) {
  if (!iso) return 'never';
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}
