import type { ToledoSession } from './session.js';
import { ToledoApiError } from './session.js';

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
      if (isBbFile(href)) return ` [file: ${label || embeddedFileName(tag) || 'unnamed'}] `;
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

function summarizeContent(item: any) {
  return {
    id: item.id,
    title: isUltraBody(item) ? '(document text)' : item.title,
    type: isUltraBody(item) ? 'ultra-document-text' : item.contentHandler?.id,
    hasChildren: item.hasChildren ?? false,
    available: item.availability?.available,
    modified: item.modified,
    link: item.contentHandler?.url,
    summary: clip(htmlToText(item.description ?? item.body), 200) || undefined,
  };
}

export async function listContents(s: ToledoSession, courseId: string, parentId?: string) {
  const path = parentId
    ? `/v1/courses/${enc(courseId)}/contents/${enc(parentId)}/children`
    : `/v1/courses/${enc(courseId)}/contents`;
  const items = await paginate<any>(s, path, { limit: 200 });
  return items.map(summarizeContent);
}

export async function getContent(s: ToledoSession, courseId: string, contentId: string) {
  const base = `/v1/courses/${enc(courseId)}/contents/${enc(contentId)}`;
  const item = await s.api<any>(base);

  let attachments: Array<{ id: string; fileName: string; mimeType?: string }> = [];
  if (!isContainer(item)) {
    try {
      const att = await s.api<Paged<any>>(`${base}/attachments`);
      attachments = (att.results ?? []).map(a => ({ id: a.id, fileName: a.fileName, mimeType: a.mimeType }));
    } catch (err) {
      // Most content types have no attachments endpoint; that is a 4xx, not a failure.
      if (!(err instanceof ToledoApiError)) throw err;
    }
  }

  // An Ultra "document" is a folder whose text lives in ultraDocumentBody children:
  // inline that text and list the remaining children.
  let body = htmlToText(item.body);
  let children: ReturnType<typeof summarizeContent>[] | undefined;
  if (isContainer(item)) {
    const kids = await paginate<any>(s, `${base}/children`, { limit: 200 }, 3);
    const texts = kids.filter(isUltraBody).map(k => htmlToText(k.body)).filter(Boolean);
    body = [body, ...texts].filter(Boolean).join('\n\n');
    children = kids.filter(k => !isUltraBody(k)).map(summarizeContent);
  }

  return {
    ...summarizeContent(item),
    summary: undefined,
    description: htmlToText(item.description) || undefined,
    body: clip(body, 20_000) || undefined,
    created: item.created,
    attachments: attachments.length ? attachments : undefined,
    children,
  };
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
