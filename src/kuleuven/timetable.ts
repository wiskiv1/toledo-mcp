import type { ToledoSession } from '../toledo/session.js';

/**
 * Lecture timetable from KU Loket ("Uurrooster", service ZC_EP_SCHEDULE_SRV).
 * Only lessons (event_type CUR) are returned: exams (EXA) belong to the IER, which is out of scope.
 */

const DAY = 86_400_000;
const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

const sapDate = (d: Date) => d.toISOString().slice(0, 19); // datetime'YYYY-MM-DDTHH:MM:SS'
const hhmm = (dur: string) => {
  const m = /PT(\d+)H(\d+)M/.exec(dur ?? '');
  return m ? `${m[1].padStart(2, '0')}:${m[2]}` : dur;
};

export async function timetable(s: ToledoSession, from: Date, to: Date) {
  s.requireUser();
  const events: any[] = [];
  // The backend returns nothing without $expand, and large ranges are slow: query 4 weeks at a time.
  for (let t = from.getTime(); t <= to.getTime(); t += 28 * DAY) {
    const until = new Date(Math.min(t + 28 * DAY - 1000, to.getTime()));
    const filter = `date ge datetime'${sapDate(new Date(t))}' and date le datetime'${sapDate(until)}'`;
    const q =
      `Users('')/EventSet?$format=json&$expand=EventTeacherSet,EventLocationSet` +
      `&$filter=${encodeURIComponent(filter)}&sap-client=200`;
    const res = await s.kuloketTimetableGet('/sap/opu/odata/sap/ZC_EP_SCHEDULE_SRV/' + q);
    events.push(...(res?.d?.results ?? []));
  }
  const seen = new Set<string>();
  return events
    .filter(e => e.event_type === 'CUR')
    .filter(e => (seen.has(e.event_GUID) ? false : (seen.add(e.event_GUID), true)))
    .map(e => {
      const ms = Number(/\d+/.exec(e.date ?? '')?.[0] ?? 0);
      const date = new Date(ms).toISOString().slice(0, 10);
      return {
        date,
        weekday: WEEKDAYS[Number(String(e.day_in_week).trim())] ?? undefined,
        start: hhmm(e.start_time),
        end: hhmm(e.end_time),
        course: e.ola_description,
        code: e.ects_code,
        type: e.workFormDesc || undefined,
        group: [e.groupinfo_general, e.groupinfo_detail].filter(Boolean).join(' / ') || undefined,
        language: e.language || undefined,
        rooms: (e.EventLocationSet?.results ?? []).map((l: any) =>
          [l.mnemonic, l.roomNumber].filter(Boolean).join(' ') + (l.roomName ? ` (${l.roomName})` : ''),
        ),
        teachers: (e.EventTeacherSet?.results ?? []).map((t: any) => t.name),
      };
    })
    .sort((a, b) => (a.date + a.start).localeCompare(b.date + b.start));
}
