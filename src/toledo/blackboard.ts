import type { ToledoSession } from './session.js';
import { ToledoApiError } from './session.js';
import { config } from '../config.js';

/**
 * Thin wrappers around the Blackboard Learn public REST API
 * (https://docs.blackboard.com/rest-apis/learn/), authenticated with the
 * browser session cookies. Responses are trimmed to what an agent needs.
 */

const enc = (id: string) => encodeURIComponent(id);

interface Paged<T> {
  results: T[];
  paging?: { nextPage?: string };
}

async function paginate<T>(s: ToledoSession, path: string, params: Record<string, string | number | undefined>, maxPages = 10): Promise<T[]> {
  const out: T[] = [];
  let next: string | undefined = path;
  let p: typeof params | undefined = params;
  for (let i = 0; next && i < maxPages; i++) {
    const page: Paged<T> = await s.api<Paged<T>>(next, p);
    out.push(...(page.results ?? []));
    next = page.paging?.nextPage;
    p = undefined; // nextPage already carries the query string
  }
  return out;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&');
}

function attr(tag: string, name: string): string | undefined {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(tag);
  return m ? decodeEntities(m[1] ?? m[2] ?? '') : undefined;
}

/** Name of a file embedded by the Ultra editor (data-bbfile='{"linkName":...}'), if any. */
function embeddedFileName(tag: string): string | undefined {
  const raw = attr(tag, 'data-bbfile');
  if (raw) {
    try {
      const f = JSON.parse(raw);
      const name = f.linkName || f.displayName || f.fileName || f.alternativeText;
      if (name) return String(name);
    } catch {
      /* not JSON */
    }
  }
  return attr(tag, 'title') || attr(tag, 'aria-label') || attr(tag, 'alt') || undefined;
}

/** Signed, cookie-bound file URLs: useless to the agent, so show the file name instead. */
const isBbFile = (href: string) => /\/bbcswebdav\//.test(href);

export function htmlToText(html: string | undefined | null): string {
  if (!html) return '';
  const text = html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<a\b[^>]*>([\s\S]*?)<\/a>/gi, (whole, inner: string) => {
      const tag = whole.slice(0, whole.indexOf('>') + 1);
      const href = attr(tag, 'href') ?? '';
      const label = inner.replace(/<[^>]+>/g, '').trim();
      if (isBbFile(href) && /^https?:\/\//.test(href) && !href.startsWith(config.toledoBaseUrl + '/')) {
        // Links into the pre-Ultra Toledo (p.cygnus.cc.kuleuven.be) left behind by course migration.
        return ` [${label || embeddedFileName(tag) || 'file'}: legacy link to the old Toledo, no longer available] `;
      }
      if (isBbFile(href)) {
        const ref = /\/(xid-\d+_\d+)/.exec(href)?.[1];
        return ` [file: ${label || embeddedFileName(tag) || 'unnamed'}${ref ? ` | file_ref: ${ref}` : ''}] `;
      }
      if (!href || href.startsWith('#') || href.startsWith('javascript:')) return label;
      return label && decodeEntities(label) !== href ? `${label} (${href})` : href;
    })
    .replace(/<img\b[^>]*>/gi, tag => {
      const src = attr(tag, 'src') ?? '';
      const name = embeddedFileName(tag);
      return isBbFile(src) || name ? ` [image${name ? `: ${name}` : ''}] ` : '';
    })
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr|blockquote)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, '');
  return decodeEntities(text)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + '…' : s);

export async function listCourses(s: ToledoSession, opts: { query?: string; includeUnavailable?: boolean }) {
  const userId = s.requireUser().id;
  const memberships = await paginate<any>(s, `/v1/users/${enc(userId)}/courses`, { expand: 'course', limit: 100 });
  let courses = memberships.map(m => ({
    id: m.course?.id ?? m.courseId,
    code: m.course?.courseId,
    name: m.course?.name,
    term: m.course?.termId,
    role: m.courseRoleId,
    available: m.availability?.available === 'Yes' && m.course?.availability?.available !== 'No',
    lastAccessed: m.lastAccessed,
    url: m.course?.externalAccessUrl,
  }));
  if (!opts.includeUnavailable) courses = courses.filter(c => c.available);
  if (opts.query) {
    const q = opts.query.toLowerCase();
    courses = courses.filter(c => `${c.name ?? ''} ${c.code ?? ''}`.toLowerCase().includes(q));
  }
  courses.sort((a, b) => String(b.lastAccessed ?? '').localeCompare(String(a.lastAccessed ?? '')));
  return courses;
}

export async function getCourse(s: ToledoSession, courseId: string) {
  const c = await s.api<any>(`/v3/courses/${enc(courseId)}`);
  return {
    id: c.id,
    code: c.courseId,
    name: c.name,
    description: htmlToText(c.description),
    term: c.termId,
    ultraStatus: c.ultraStatus,
    available: c.availability?.available,
    created: c.created,
    modified: c.modified,
    url: c.externalAccessUrl,
  };
}

/** Ultra stores a document's text in a hidden child item with this title. */
const ULTRA_BODY_TITLE = 'ultraDocumentBody';
const isUltraBody = (item: any) => item?.title === ULTRA_BODY_TITLE;
const isContainer = (item: any) => item?.hasChildren || /x-bb-(folder|lesson)/.test(item?.contentHandler?.id ?? '');
const VIDEO_MIME = /^video\//;

export type ContentKind =
  | 'folder' | 'document' | 'document text' | 'file' | 'link' | 'course link'
  | 'video' | 'video gallery' | 'assignment' | 'external tool' | 'other';

function kindOf(item: any): ContentKind {
  const h: string = item?.contentHandler?.id ?? '';
  if (isUltraBody(item)) return 'document text';
  if (/x-bb-(folder|lesson)/.test(h)) return 'folder';
  if (h === 'resource/x-bb-document') return 'document';
  if (h === 'resource/x-bb-file') return 'file';
  if (h === 'resource/x-bb-externallink') return 'link';
  if (h === 'resource/x-bb-courselink') return 'course link';
  if (/Kaltura/i.test(h)) return 'video gallery';
  if (h === 'resource/x-bb-blti-link') return /kaltura/i.test(item.contentHandler?.url ?? '') ? 'video' : 'external tool';
  if (/x-bb-asmt|assignment/i.test(h)) return 'assignment';
  return 'other';
}

function toledoUrl(item: any, courseId: string): string | undefined {
  const href = (item.links ?? []).find((l: any) => l.rel === 'alternate')?.href;
  if (href && href.startsWith('/')) return config.toledoBaseUrl + href;
  return `${config.toledoBaseUrl}/ultra/courses/${enc(courseId)}/outline`;
}

function summarizeContent(item: any, courseId: string) {
  const kind = kindOf(item);
  const h = item.contentHandler ?? {};
  return {
    id: item.id,
    title: kind === 'document text' ? '(document text)' : item.title,
    kind,
    type: h.id,
    hasChildren: item.hasChildren ?? false,
    available: item.availability?.available,
    modified: item.modified,
    link: kind === 'link' ? h.url : undefined,
    kalturaEntryId: kind === 'video' ? /entryid\/([^/]+)/i.exec(h.url ?? '')?.[1] : undefined,
    linksTo: kind === 'course link' ? { type: h.targetType, id: h.targetId } : undefined,
    toledoUrl: kind === 'document text' ? undefined : toledoUrl(item, courseId),
    summary: clip(htmlToText(item.description ?? item.body ?? h.instructions), 200) || undefined,
  };
}

export async function listContents(s: ToledoSession, courseId: string, parentId?: string) {
  const path = parentId
    ? `/v1/courses/${enc(courseId)}/contents/${enc(parentId)}/children`
    : `/v1/courses/${enc(courseId)}/contents`;
  const items = await paginate<any>(s, path, { limit: 200 });
  return items.map(i => summarizeContent(i, courseId));
}

export async function getContent(s: ToledoSession, courseId: string, contentId: string) {
  const base = `/v1/courses/${enc(courseId)}/contents/${enc(contentId)}`;
  const item = await s.api<any>(base);
  const summary = summarizeContent(item, courseId);
  const h = item.contentHandler ?? {};
  const extra: Record<string, unknown> = {};

  let attachments: Array<{ id: string; fileName: string; mimeType?: string; video?: boolean }> = [];
  if (summary.kind === 'file' || summary.kind === 'document') {
    try {
      const att = await s.api<Paged<any>>(`${base}/attachments`);
      attachments = (att.results ?? []).map(a => ({ id: a.id, fileName: a.fileName, mimeType: a.mimeType, video: VIDEO_MIME.test(a.mimeType ?? '') || undefined }));
    } catch (err) {
      // Most content types have no attachments endpoint; that is a 4xx, not a failure.
      if (!(err instanceof ToledoApiError)) throw err;
    }
    if (attachments.some(a => a.video)) {
      (summary as { kind: ContentKind }).kind = 'video';
      extra.note = 'This is a video file: watch it in Toledo (toledoUrl).';
    }
  }

  if (summary.kind === 'assignment') {
    extra.instructions = htmlToText(h.instructions) || undefined;
    if (h.gradeColumnId) {
      try {
        // Only the deadline and attempt rules are read from the column: never scores or grades.
        const col = await s.api<any>(`/v2/courses/${enc(courseId)}/gradebook/columns/${enc(h.gradeColumnId)}`);
        extra.due = col.grading?.due;
        extra.attemptsAllowed = col.grading?.attemptsAllowed === 0 ? 'unlimited' : col.grading?.attemptsAllowed;
      } catch (err) {
        if (!(err instanceof ToledoApiError)) throw err;
      }
    }
    if (h.isLateAttemptCreationDisallowed) extra.lateSubmissions = 'not allowed';
  }

  if (summary.kind === 'course link' && h.targetType === 'Content' && h.targetId) {
    try {
      const target = await s.api<any>(`/v1/courses/${enc(courseId)}/contents/${enc(h.targetId)}`);
      extra.target = summarizeContent(target, courseId);
    } catch (err) {
      if (!(err instanceof ToledoApiError)) throw err;
    }
  }

  if (summary.kind === 'video gallery') extra.note = 'Kaltura media gallery: the videos are listed only inside Toledo (toledoUrl).';
  if (summary.kind === 'video') extra.note = 'Kaltura video: watch it in Toledo (toledoUrl).';

  // An Ultra "document" is a folder whose text lives in ultraDocumentBody children:
  // inline that text and list the remaining children.
  let body = htmlToText(item.body);
  let children: ReturnType<typeof summarizeContent>[] | undefined;
  if (isContainer(item)) {
    const kids = await paginate<any>(s, `${base}/children`, { limit: 200 }, 3);
    const texts = kids.filter(isUltraBody).map(k => htmlToText(k.body)).filter(Boolean);
    body = [body, ...texts].filter(Boolean).join('\n\n');
    children = kids.filter(k => !isUltraBody(k)).map(k => summarizeContent(k, courseId));
  }

  return {
    ...summary,
    summary: undefined,
    description: htmlToText(item.description) || undefined,
    body: clip(body, 20_000) || undefined,
    created: item.created,
    ...extra,
    attachments: attachments.length ? attachments : undefined,
    children,
  };
}

/**
 * Walk a course's content tree (breadth-first, a few requests in parallel) and return items
 * matching a title query and/or kind. Capped so a huge course cannot run away.
 */
export async function findInCourse(s: ToledoSession, courseId: string, opts: { query?: string; kind?: ContentKind; maxItems?: number }) {
  const q = opts.query?.toLowerCase();
  const max = opts.maxItems ?? 3000;
  const found: Array<ReturnType<typeof summarizeContent> & { path: string }> = [];
  let queue: Array<{ parentId?: string; path: string }> = [{ path: '' }];
  let visited = 0;
  const fileCandidates: typeof found = [];
  while (queue.length && visited < max) {
    const batch = queue.splice(0, 4);
    const results = await Promise.all(batch.map(async b => ({ b, items: await listContents(s, courseId, b.parentId).catch(() => []) })));
    for (const { b, items } of results) {
      for (const it of items) {
        visited++;
        const path = b.path ? `${b.path} / ${it.title}` : it.title;
        const matchQ = !q || `${it.title} ${it.summary ?? ''}`.toLowerCase().includes(q);
        const matchK = !opts.kind || it.kind === opts.kind;
        if (matchQ && matchK && it.kind !== 'document text') found.push({ ...it, path });
        else if (matchQ && opts.kind === 'video' && it.kind === 'file') fileCandidates.push({ ...it, path });
        if (it.hasChildren) queue.push({ parentId: it.id, path });
      }
    }
  }
  // Videos are often uploaded as plain files: check the attachments of file items.
  if (opts.kind === 'video') {
    const files: typeof found = [];
    for (const f of fileCandidates.slice(0, 400)) {
      const att = await s.api<Paged<any>>(`/v1/courses/${enc(courseId)}/contents/${enc(f.id)}/attachments`).catch(() => ({ results: [] }) as Paged<any>);
      if ((att.results ?? []).some(a => VIDEO_MIME.test(a.mimeType ?? ''))) files.push({ ...f, kind: 'video' });
    }
    found.push(...files);
  }
  return { searched: visited, truncated: queue.length > 0, items: found };
}

export async function listAnnouncements(s: ToledoSession, courseId: string, limit: number) {
  const items = await paginate<any>(s, `/v1/courses/${enc(courseId)}/announcements`, { limit: 100 }, 3);
  return items
    .filter(a => !a.draft)
    .sort((a, b) => String(b.created ?? '').localeCompare(String(a.created ?? '')))
    .slice(0, limit)
    .map(a => ({
      id: a.id,
      title: a.title,
      created: a.created,
      modified: a.modified,
      body: clip(htmlToText(a.body), 4000),
    }));
}

/** Newest announcements across all available courses. */
export async function recentAnnouncements(s: ToledoSession, limit: number, sinceDays: number) {
  const courses = await listCourses(s, {});
  const since = new Date(Date.now() - sinceDays * 86_400_000).toISOString();
  const all: any[] = [];
  for (let i = 0; i < courses.length; i += 4) {
    const chunk = courses.slice(i, i + 4);
    const res = await Promise.all(chunk.map(c => listAnnouncements(s, c.id, 50).then(a => a.map(x => ({ ...x, course: c.name, courseId: c.id })), () => [])));
    all.push(...res.flat());
  }
  return all
    .filter(a => String(a.created ?? '') >= since)
    .sort((a, b) => String(b.created ?? '').localeCompare(String(a.created ?? '')))
    .slice(0, limit);
}

const CAL_TYPES: Record<string, string> = {
  GradebookColumn: 'deadline',
  Course: 'course event',
  Personal: 'personal',
  Institution: 'institution',
  OfficeHours: 'office hours',
};

/** Toledo calendar: assignment/test deadlines and course events. Blackboard caps one query at 16 weeks. */
export async function calendar(s: ToledoSession, from: Date, to: Date) {
  s.requireUser();
  const items: any[] = [];
  const step = 16 * 7 * 86_400_000;
  for (let t = from.getTime(); t < to.getTime(); t += step) {
    const until = new Date(Math.min(t + step, to.getTime()));
    const page = await paginate<any>(s, '/v1/calendars/items', { since: new Date(t).toISOString(), until: until.toISOString(), limit: 200 }, 5);
    items.push(...page);
  }
  const seen = new Set<string>();
  return items
    .filter(i => (seen.has(i.id) ? false : (seen.add(i.id), true)))
    .sort((a, b) => String(a.start).localeCompare(String(b.start)))
    .map(i => ({
      kind: CAL_TYPES[i.type] ?? i.type,
      title: i.title,
      course: i.type === 'GradebookColumn' || i.type === 'Course' ? String(i.calendarName ?? '').replace(/^ULTRA-[^:]*:\s*/, '') : undefined,
      courseId: i.type === 'GradebookColumn' || i.type === 'Course' ? i.calendarId : undefined,
      start: i.start,
      end: i.end !== i.start ? i.end : undefined,
      location: i.location || undefined,
      description: clip(htmlToText(i.description), 500) || undefined,
    }));
}
