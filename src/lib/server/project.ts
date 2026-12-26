/**
 * The repository a source came from, read from its origin (retriever#25): `group/sub/repo` for a
 * GitLab blob URL (the path before `/-/`) and `owner/repo` for GitHub; null for any other origin.
 * Lower-cased, so a filter matches whatever case the caller types.
 */
export const projectSql = (origin: string) =>
  `lower(CASE WHEN ${origin} ~ '^https?://[^/]+/[^/]+.*?/-/' THEN split_part(regexp_replace(${origin},'^https?://[^/]+/',''),'/-/',1)
 ELSE substring(${origin} from '^https://github\\.com/([^/]+/[^/]+)/') END)`;

/** A project path as callers write it: no host, no slashes at either end, any case. */
export const normalizeProject = (p: string) =>
  p
    .trim()
    .replace(/^https?:\/\/[^/]+\//, '')
    .replace(/^\/+|\/+$/g, '')
    .toLowerCase();
