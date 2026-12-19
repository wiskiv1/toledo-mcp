import { OfficeParser } from 'officeparser';
import { htmlToText } from './blackboard.js';
import type { ToledoSession } from './session.js';
import { ToledoApiError } from './session.js';

/** Hard cap on downloads: course files beyond this are opened in Toledo instead. */
export const MAX_FILE_BYTES = 40 * 1024 * 1024;
/** Raw files above this are not returned inline to the MCP client. */
export const MAX_INLINE_BYTES = 12 * 1024 * 1024;

const enc = (id: string) => encodeURIComponent(id);

export interface DownloadedFile {
  fileName: string;
  mimeType: string;
  bytes: Buffer;
}


/** Download an attachment of a file item through the public API. */
export async function downloadAttachment(s: ToledoSession, courseId: string, contentId: string, attachmentId: string): Promise<DownloadedFile> {
  const base = `/v1/courses/${enc(courseId)}/contents/${enc(contentId)}/attachments/${enc(attachmentId)}`;
  const meta = await s.api<any>(base);
  refuseVideo(meta.fileName, meta.mimeType);
  const bytes = await s.download(`/learn/api/public${base}/download`, MAX_FILE_BYTES);
  return { fileName: meta.fileName ?? attachmentId, mimeType: meta.mimeType ?? 'application/octet-stream', bytes };
}

/**
 * Download a file embedded in an Ultra document body. `fileRef` is the "xid-..." id shown in
 * toledo_get_content; the signed URL is looked up fresh from the item's HTML (signatures expire).
 */
export async function downloadEmbedded(s: ToledoSession, courseId: string, contentId: string, fileRef: string): Promise<DownloadedFile> {
  if (!/^xid-\d+_\d+$/.test(fileRef)) throw new ToledoApiError(400, `file_ref must look like "xid-12345_1", got "${fileRef}"`);
  const base = `/v1/courses/${enc(courseId)}/contents/${enc(contentId)}`;
  const item = await s.api<any>(base);
  const htmls: string[] = [item.body ?? ''];
  if (item.hasChildren) {
    const kids = await s.api<any>(`${base}/children`, { limit: 200 });
    for (const k of kids.results ?? []) if (k.title === 'ultraDocumentBody') htmls.push(k.body ?? '');
  }
  for (const html of htmls) {
    for (const m of html.matchAll(/<a\b[^>]*>/gi)) {
      const tag = m[0];
      const href = decodeAttr(/\shref\s*=\s*"([^"]*)"/i.exec(tag)?.[1] ?? '');
      if (!href.includes(`/${fileRef}`) || !href.includes('/bbcswebdav/')) continue;
      const bbfile = decodeAttr(/\sdata-bbfile\s*=\s*"([^"]*)"/i.exec(tag)?.[1] ?? '');
      let name = fileRef;
      let mime = 'application/octet-stream';
      try {
        const f = JSON.parse(bbfile);
        name = f.linkName || f.displayName || name;
        mime = f.mimeType || mime;
      } catch {
        /* no metadata */
      }
      refuseVideo(name, mime);
      const bytes = await s.download(href, MAX_FILE_BYTES);
      return { fileName: name, mimeType: mime, bytes };
    }
  }
  throw new ToledoApiError(404, `No embedded file ${fileRef} in content ${contentId}`);
}

/** Videos are watched in Toledo: never download them (they are often hundreds of MB). */
function refuseVideo(name: string, mime: string | undefined): void {
  if (/^(video|audio)\//.test(mime ?? '') || /\.(mp4|mov|m4v|webm|mkv|avi|mp3|m4a)$/i.test(name)) {
    throw new ToledoApiError(415, `${name} is a video/audio file: watch it in Toledo (use the item's toledoUrl from toledo_get_content).`);
  }
}

function decodeAttr(s: string): string {
  return s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

const OFFICE_MIME: Record<string, string> = {
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.oasis.opendocument.text': 'odt',
  'application/vnd.oasis.opendocument.presentation': 'odp',
  'application/vnd.oasis.opendocument.spreadsheet': 'ods',
  'application/rtf': 'rtf',
};

/** Looks like UTF-8 text: no NUL bytes and (almost) no invalid sequences in the first 64 KB. */
function looksLikeText(bytes: Buffer): boolean {
  const head = bytes.subarray(0, 65536);
  if (head.includes(0)) return false;
  const decoded = head.toString('utf8');
  const bad = (decoded.match(/\uFFFD/g) ?? []).length;
  return bad <= Math.max(2, decoded.length / 1000);
}

function notebookText(raw: string): string | undefined {
  try {
    const nb = JSON.parse(raw);
    if (!Array.isArray(nb.cells)) return undefined;
    return nb.cells
      .map((c: any) => {
        const src = Array.isArray(c.source) ? c.source.join('') : String(c.source ?? '');
        return c.cell_type === 'code' ? '```python\n' + src + '\n```' : src;
      })
      .join('\n\n');
  } catch {
    return undefined;
  }
}

/** Best-effort text extraction. Returns undefined for formats we cannot read (video, images, zip, old .xls...). */
export async function extractText(file: DownloadedFile): Promise<string | undefined> {
  const name = file.fileName.toLowerCase();
  const ext = /\.([a-z0-9]+)$/.exec(name)?.[1];
  if (/^(image|video|audio)\//.test(file.mimeType)) return undefined;

  if (ext === 'ipynb') return notebookText(file.bytes.toString('utf8'));
  if (ext === 'html' || ext === 'htm' || file.mimeType === 'text/html') return htmlToText(file.bytes.toString('utf8'));

  const officeType = (ext && /^(pdf|docx|pptx|xlsx|odt|odp|ods|rtf)$/.test(ext) ? ext : undefined) ?? OFFICE_MIME[file.mimeType];
  if (officeType) {
    try {
      const ast = await OfficeParser.parseOffice(file.bytes, { ocr: false, extractAttachments: false } as any);
      const out = await ast.to('text');
      return String((out as any).value ?? '').replace(/\n{3,}/g, '\n\n').trim();
    } catch {
      return undefined; // corrupt or unsupported variant
    }
  }
  // Source code, data files, markdown, csv... anything that is plain text.
  if (looksLikeText(file.bytes)) return file.bytes.toString('utf8');
  return undefined;
}
