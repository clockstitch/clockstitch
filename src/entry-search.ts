import type { DatabaseSync, SQLInputValue, SQLOutputValue, StatementSync } from 'node:sqlite';
import type { Entry, Project } from './model';

export type SearchQuery = {
  text: string;
  projectId?: number;
  // The first and the exclusive last instant an entry can start.
  from?: number;
  until?: number;
  // Continue below the last entry of the previous page.
  before?: { start: number; id: number };
  limit: number;
};
export type SearchPage = {
  entries: Entry[];
  more: boolean;
  // Only the first page counts every match. Running timers are listed by
  // start time, so the window can add their time as it passes.
  totals?: { count: number; tracked: number; running: number[] };
};
export const searchPageSize = 100;
export const maxSearchPage = 500;

// Letters that Unicode does not decompose into a base letter and an accent.
const letters: Record<string, string> = {
  ß: 'ss',
  æ: 'ae',
  œ: 'oe',
  ø: 'o',
  đ: 'd',
  ð: 'd',
  ł: 'l',
  ħ: 'h',
  ı: 'i',
  þ: 'th',
  ς: 'σ',
};
const ascii = (text: string) => !/[^\p{ASCII}]/u.test(text);
// SQLite only ignores case for A to Z. Compare a lowercase form without Latin,
// Greek and Cyrillic accents instead, so "resume" finds "Résumé" and the reverse.
export function fold(text: string) {
  const plain = text.toLowerCase();
  if (ascii(plain)) return plain;
  return plain
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[ßæœøđðłħıþς]/g, (letter) => letters[letter]);
}
export function searchWords(text: string) {
  return [...new Set(fold(text).split(/\s+/).filter(Boolean))];
}
// Every word must appear, in any order.
export function matchesName(name: string, words: string[]) {
  const folded = fold(name);
  return words.every((word) => folded.includes(word));
}

type Row = Record<string, SQLOutputValue>;

export class EntrySearch {
  constructor(
    db: DatabaseSync,
    private stmt: (sql: string) => StatementSync,
  ) {
    db.function('note_has', { deterministic: true }, (note, word) =>
      Number(fold(String(note)).includes(String(word))),
    );
  }
  // Each word can match the note or the project name. SQLite compares plain
  // ASCII notes itself. Only other notes need the slower JavaScript comparison.
  private filter(query: SearchQuery, projects: Project[]) {
    const conditions = ['1'];
    const params: Record<string, SQLInputValue> = {};
    if (query.projectId !== undefined) {
      conditions.push('s.projectId=:project');
      params.project = query.projectId;
    }
    if (query.from !== undefined) {
      conditions.push('s.start>=:from');
      params.from = query.from;
    }
    if (query.until !== undefined) {
      conditions.push('s.start<:until');
      params.until = query.until;
    }
    searchWords(query.text).forEach((word, i) => {
      const named = projects.filter((p) => matchesName(p.name, [word])).map((p) => p.id);
      const ways = [`(octet_length(s.note)>length(s.note) AND note_has(s.note,:word${i}))`];
      params['word' + i] = word;
      if (ascii(word)) {
        ways.unshift(`s.note LIKE :like${i} ESCAPE '\\'`);
        params['like' + i] = '%' + word.replace(/[\\%_]/g, '\\$&') + '%';
      }
      if (named.length) {
        ways.unshift(`s.projectId IN (SELECT value FROM json_each(:named${i}))`);
        params['named' + i] = JSON.stringify(named);
      }
      conditions.push('(' + ways.join(' OR ') + ')');
    });
    return { where: conditions.join(' AND '), params };
  }
  private rows(sql: string, params: Record<string, SQLInputValue>) {
    return this.stmt(sql).all(params) as Row[];
  }
  // Call inside a read transaction so that both statements see one revision.
  find(query: SearchQuery, projects: Project[]): SearchPage {
    const { where, params } = this.filter(query, projects);
    const ctes = query.before
      ? `page AS MATERIALIZED (
           SELECT s.id, NULL AS count, NULL AS tracked FROM sessions s
           WHERE (s.start,s.id)<(:beforeStart,:beforeId) AND ${where}
           ORDER BY s.start DESC, s.id DESC LIMIT :limit)`
      : `hits AS MATERIALIZED (SELECT s.id, s.start, s.end FROM sessions s WHERE ${where}),
         page AS MATERIALIZED (
           SELECT h.id, t.count, t.tracked
           FROM (SELECT id FROM hits ORDER BY start DESC, id DESC LIMIT :limit) h
           CROSS JOIN (SELECT COUNT(*) AS count, COALESCE(SUM(end-start),0) AS tracked FROM hits) t)`;
    const found = this.rows(
      `WITH ${ctes}
       SELECT s.id, s.projectId, s.start, s.end, s.note, o.minutes, page.count, page.tracked
       FROM page JOIN sessions s ON s.id=page.id LEFT JOIN billing_overrides o ON o.entryId=s.id
       ORDER BY s.start DESC, s.id DESC`,
      {
        ...params,
        ...(query.before && { beforeStart: query.before.start, beforeId: query.before.id }),
        // Read one extra row to learn whether another page exists.
        limit: query.limit + 1,
      },
    );
    const entries = found.slice(0, query.limit).map((row): Entry => ({
      id: Number(row.id),
      projectId: Number(row.projectId),
      start: Number(row.start),
      end: row.end === null ? null : Number(row.end),
      note: String(row.note),
      ...(row.minutes !== null && { billableMinutes: Number(row.minutes) }),
    }));
    const more = found.length > query.limit;
    if (query.before) return { entries, more };
    const running = found.length
      ? this.rows(`SELECT s.start FROM sessions s WHERE s.end IS NULL AND ${where}`, params)
      : [];
    return {
      entries,
      more,
      totals: {
        count: Number(found[0]?.count ?? 0),
        tracked: Number(found[0]?.tracked ?? 0),
        running: running.map((row) => Number(row.start)),
      },
    };
  }
}
