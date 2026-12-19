#!/usr/bin/env node
// Walk every course and content item through the MCP tools and report problems.
//   MCP_TOKEN=... node scripts/crawl.mjs [outFile.json] [courseIdFilter]
import { writeFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const out = process.argv[2] ?? 'crawl-report.json';
const only = process.argv[3];
const url = new URL(process.env.MCP_URL ?? 'http://127.0.0.1:8787/mcp');
const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${process.env.MCP_TOKEN}` } } });
const client = new Client({ name: 'toledo-crawler', version: '0.1.0' });
await client.connect(transport);

const report = { started: new Date().toISOString(), courses: [], errors: [], types: {}, kinds: {}, emptyItems: [], unnamedFiles: [], otherKinds: [], samples: {}, fileTests: [] };
const fileSamples = new Map(); // extension -> {course_id, content_id, attachment_id|file_ref, name}

async function call(name, args) {
  const t0 = Date.now();
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 });
  const txt = res.content.filter(c => c.type === 'text').map(c => c.text).join('\n');
  const ms = Date.now() - t0;
  if (res.isError) {
    report.errors.push({ tool: name, args, ms, error: txt.slice(0, 500) });
    return null;
  }
  const i = txt.indexOf('{');
  return { data: JSON.parse(txt.slice(i)), ms };
}

async function walk(course, parentId, depth, trail, stats) {
  if (depth > 10) return;
  const r = await call('toledo_list_contents', { course_id: course.id, ...(parentId ? { parent_id: parentId } : {}) });
  if (!r) return;
  for (const item of r.data.items) {
    stats.items++;
    report.types[item.type] = (report.types[item.type] ?? 0) + 1;
    report.kinds[item.kind] = (report.kinds[item.kind] ?? 0) + 1;
    if (item.kind === 'other') report.otherKinds.push({ course: course.id, id: item.id, type: item.type, title: item.title });
    const path = [...trail, item.title].join(' / ');
    if (!report.samples[item.type]) report.samples[item.type] = { course: course.id, id: item.id, path };
    const g = await call('toledo_get_content', { course_id: course.id, content_id: item.id });
    if (g) {
      const d = g.data;
      const hasSomething = d.body || d.description || d.link || d.attachments?.length || d.children?.length || d.hasChildren || d.instructions || d.due || d.target || d.kalturaEntryId || d.kind === "video gallery";
      if (!hasSomething) report.emptyItems.push({ course: course.id, id: item.id, type: item.type, path });
      if (/\[file: unnamed/.test(d.body ?? '')) report.unnamedFiles.push({ course: course.id, id: item.id, path });
      for (const a of d.attachments ?? []) {
        const ext = (a.fileName.split('.').pop() ?? '').toLowerCase();
        if (!fileSamples.has(ext)) fileSamples.set(ext, { course_id: course.id, content_id: item.id, attachment_id: a.id, name: a.fileName });
      }
      for (const m of (d.body ?? '').matchAll(/\[file: ([^|\]]+?) \| file_ref: (xid-[0-9_]+)\]/g)) {
        const ext = 'embedded.' + (m[1].split('.').pop() ?? '').toLowerCase();
        if (!fileSamples.has(ext)) fileSamples.set(ext, { course_id: course.id, content_id: item.id, file_ref: m[2], name: m[1] });
      }
      stats.slowest = Math.max(stats.slowest, g.ms);
    }
    if (item.hasChildren) await walk(course, item.id, depth + 1, [...trail, item.title], stats);
  }
}

const courses = await call('toledo_list_courses', { include_unavailable: process.env.CRAWL_ALL === 'true' });
for (const c of courses.data.courses) {
  if (only && c.id !== only) continue;
  const t0 = Date.now();
  const stats = { items: 0, slowest: 0 };
  const ann = await call('toledo_list_announcements', { course_id: c.id, limit: 50 });
  await call('toledo_get_course', { course_id: c.id });
  await walk(c, undefined, 0, [], stats);
  const entry = { id: c.id, name: c.name, available: c.available, announcements: ann?.data.count ?? 'error', items: stats.items, seconds: Math.round((Date.now() - t0) / 1000), slowestCallMs: stats.slowest };
  report.courses.push(entry);
  console.log(JSON.stringify(entry));
}
for (const [ext, f] of fileSamples) {
  const { name, ...args } = f;
  const t0 = Date.now();
  const res = await client.callTool({ name: 'toledo_read_file', arguments: { ...args, max_chars: 1000 } }, undefined, { timeout: 180_000 });
  const txt = res.content.filter(c => c.type === 'text').map(c => c.text).join('\n');
  const entry = { ext, name, args, ms: Date.now() - t0, isError: !!res.isError, preview: txt.replace(/^The data below[^\n]*\n\n/, '').slice(0, 160) };
  report.fileTests.push(entry);
  console.log('FILE', JSON.stringify(entry));
}
report.finished = new Date().toISOString();
writeFileSync(out, JSON.stringify(report, null, 1));
console.log(`errors=${report.errors.length} empty=${report.emptyItems.length} unnamedFiles=${report.unnamedFiles.length} other=${report.otherKinds.length}`);
console.log('kinds', report.kinds);
await client.close();
