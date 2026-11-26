/**
 * MapVot v3 read models over a story's claims: who joined, what's trending, the issue's
 * history per 12-hour cycle and per country, and a country's month of headlines.
 */
import { getOrRotateActiveCycle } from "./cycle";
import { prisma } from "./db";
import { HISTORY_SIMILARITY, listLinks, zeroFeelings, zeroMarks, type LinkSummary } from "./links";
import { MARKS, type Mark, type Stance } from "./links.schema";
import { EMOTIONS, type Emotion } from "./voices.schema";

const HOUR = 3_600_000;
const hourStart = (t: number) => new Date(Math.floor(t / HOUR) * HOUR);

/* ---------------- who joined ---------------- */

export interface Participants {
  /** Everyone who added, marked, reported or spoke on a claim. */
  total: number;
  /** Those whose client never sent a home country. */
  unknown: number;
  /** By home country, most first; shares are of those with a known country. */
  countries: { countryCode: string; count: number; share: number }[];
}

export async function getParticipants(clusterId: string): Promise<Participants> {
  const rows = await prisma.participant.groupBy({ by: ["countryCode"], where: { clusterId }, _count: { _all: true } });
  const unknown = rows.find((r) => r.countryCode === null)?._count._all ?? 0;
  const known = rows.filter((r) => r.countryCode !== null);
  const knownTotal = known.reduce((a, r) => a + r._count._all, 0);
  return {
    total: knownTotal + unknown,
    unknown,
    countries: known
      .map((r) => ({ countryCode: r.countryCode!, count: r._count._all, share: knownTotal ? r._count._all / knownTotal : 0 }))
      .sort((a, b) => b.count - a.count || a.countryCode.localeCompare(b.countryCode)),
  };
}

/* ---------------- what's trending ---------------- */

export interface Activity {
  votes: number;
  voices: number;
  /** New claims answering it (or, for the story, new claims anywhere on its map). */
  links: number;
}

export interface TrendingLink {
  link: LinkSummary;
  /** In the last hour. Voices are counted per clock hour, so theirs can reach back up to two. */
  hour: Activity;
  /** votes + voices×3 + claims×8 in the last hour. */
  hot: number;
  /** Hotter than in the hour before. */
  rising: boolean;
}

/** The hottest claims on a story right now, and the whole story's activity in the last hour. */
export async function getTrending(clusterId: string, limit = 5, now = Date.now()): Promise<{ activity: Activity; links: TrendingLink[] }> {
  const h1 = new Date(now - HOUR);
  const h2 = new Date(now - 2 * HOUR);
  const b1 = hourStart(now - HOUR);
  const b2 = hourStart(now - 2 * HOUR);
  const rows = await prisma.$queryRaw<
    { id: string; votes: number; votesPrev: number; voices: number; voicesPrev: number; links: number; linksPrev: number }[]
  >`
    SELECT l.id,
      (SELECT COUNT(*) FROM "LinkMark" m WHERE m."linkId" = l.id AND m."updatedAt" >= ${h1})::int AS "votes",
      (SELECT COUNT(*) FROM "LinkMark" m WHERE m."linkId" = l.id AND m."updatedAt" >= ${h2} AND m."updatedAt" < ${h1})::int AS "votesPrev",
      (SELECT COALESCE(SUM(t.count), 0) FROM "VoiceTally" t WHERE t."linkId" = l.id AND t.hour >= ${b1})::int AS "voices",
      (SELECT COALESCE(SUM(t.count), 0) FROM "VoiceTally" t WHERE t."linkId" = l.id AND t.hour >= ${b2} AND t.hour < ${b1})::int AS "voicesPrev",
      (SELECT COUNT(*) FROM "SourceLink" c WHERE c."parentId" = l.id AND c."createdAt" >= ${h1})::int AS "links",
      (SELECT COUNT(*) FROM "SourceLink" c WHERE c."parentId" = l.id AND c."createdAt" >= ${h2} AND c."createdAt" < ${h1})::int AS "linksPrev"
    FROM "SourceLink" l
    WHERE l."clusterId" = ${clusterId}`;
  const [newLinks] = await prisma.$queryRaw<{ n: number }[]>`
    SELECT COUNT(*)::int AS n FROM "SourceLink" WHERE "clusterId" = ${clusterId} AND "createdAt" >= ${h1}`;

  const score = (v: number, c: number, l: number) => v + c * 3 + l * 8;
  const activity: Activity = { votes: 0, voices: 0, links: newLinks?.n ?? 0 };
  const scored = rows.map((r) => {
    activity.votes += r.votes;
    activity.voices += r.voices;
    return { r, hot: score(r.votes, r.voices, r.links), prev: score(r.votesPrev, r.voicesPrev, r.linksPrev) };
  });
  const top = scored.filter((x) => x.hot > 0).sort((a, b) => b.hot - a.hot).slice(0, limit);
  if (top.length === 0) return { activity, links: [] };
  const summaries = new Map((await listLinks(clusterId)).map((l) => [l.id, l]));
  return {
    activity,
    links: top
      .filter((x) => summaries.has(x.r.id))
      .map((x) => ({
        link: summaries.get(x.r.id)!,
        hour: { votes: x.r.votes, voices: x.r.voices, links: x.r.links },
        hot: x.hot,
        rising: x.hot > x.prev,
      })),
  };
}

/* ---------------- history per cycle and per country ---------------- */

export interface CycleHistory {
  cycleId: string;
  startsAt: string;
  endsAt: string;
  /** This issue's story in that cycle. */
  clusterId: string;
  title: string;
  sentiment: number;
  articles: number;
  /** Marks (votes) on its claims, its claims by side, and the feelings of voices on them. */
  marks: Record<Mark, number>;
  claims: Record<Stance, number>;
  feelings: Record<Emotion, number>;
  /** The same three by country: where voters and speakers are from, and who added each claim. */
  byCountry: {
    marks: Record<string, Record<Mark, number>>;
    claims: Record<string, Record<Stance, number>>;
    feelings: Record<string, Record<Emotion, number>>;
  };
}

/** The same issue's stories in earlier cycles: same country, embedding close to this one's. */
async function sameIssue(clusterId: string, days: number) {
  const since = new Date(Date.now() - days * 86_400_000);
  return prisma.$queryRaw<
    { id: string; title: string; sentiment: number; articles: number; cycleId: string; startsAt: Date; endsAt: Date }[]
  >`
    WITH me AS (SELECT embedding, "countryCode" FROM "ClusterNode" WHERE id = ${clusterId})
    SELECT c.id, c."l1Theme" AS title, c."sentimentScore" AS sentiment, c."articleCount" AS articles,
           c."cycleId", y."startsAt", y."endsAt"
    FROM "ClusterNode" c JOIN "Cycle" y ON y.id = c."cycleId", me
    WHERE c."countryCode" = me."countryCode"
      AND c."createdAt" >= ${since}
      AND (c.id = ${clusterId} OR 1 - (c.embedding <=> me.embedding) >= ${HISTORY_SIMILARITY})
    ORDER BY y."startsAt", c."createdAt"`;
}

/**
 * The issue cycle by cycle over the last `days` days: one entry per 12-hour cycle it was a story
 * in (each cycle's map starts empty; only these numbers carry over), oldest first.
 */
export async function getCycleHistory(clusterId: string, days: number): Promise<CycleHistory[] | null> {
  const exists = await prisma.clusterNode.findUnique({ where: { id: clusterId }, select: { id: true } });
  if (!exists) return null;
  const stories = await sameIssue(clusterId, days);
  // One story per cycle: the most-covered one if the issue split in two.
  const byCycle = new Map<string, (typeof stories)[number]>();
  for (const s of stories) {
    const was = byCycle.get(s.cycleId);
    if (!was || s.id === clusterId || (was.id !== clusterId && s.articles > was.articles)) byCycle.set(s.cycleId, s);
  }
  const picked = [...byCycle.values()];
  const ids = picked.map((s) => s.id);
  if (ids.length === 0) return [];

  const [markRows, claimRows, voiceRows] = await Promise.all([
    prisma.$queryRaw<{ clusterId: string; mark: Mark; cc: string | null; n: number }[]>`
      SELECT l."clusterId", m.mark::text AS mark, m."countryCode" AS cc, COUNT(*)::int AS n
      FROM "LinkMark" m JOIN "SourceLink" l ON l.id = m."linkId"
      WHERE l."clusterId" = ANY(${ids})
      GROUP BY 1, 2, 3`,
    prisma.$queryRaw<{ clusterId: string; stance: Stance; cc: string | null; n: number }[]>`
      SELECT l."clusterId", l.stance::text AS stance,
             (SELECT a."countryCode" FROM "LinkAdd" a WHERE a."linkId" = l.id ORDER BY a."createdAt" LIMIT 1) AS cc,
             COUNT(*)::int AS n
      FROM "SourceLink" l
      WHERE l."clusterId" = ANY(${ids})
      GROUP BY 1, 2, 3`,
    prisma.$queryRaw<{ clusterId: string; emotion: string; cc: string; n: number }[]>`
      SELECT l."clusterId", t.emotion, t."countryCode" AS cc, SUM(t.count)::int AS n
      FROM "VoiceTally" t JOIN "SourceLink" l ON l.id = t."linkId"
      WHERE l."clusterId" = ANY(${ids})
      GROUP BY 1, 2, 3`,
  ]);

  const out = new Map<string, CycleHistory>(
    picked.map((s) => [
      s.id,
      {
        cycleId: s.cycleId,
        startsAt: s.startsAt.toISOString(),
        endsAt: s.endsAt.toISOString(),
        clusterId: s.id,
        title: s.title,
        sentiment: s.sentiment,
        articles: s.articles,
        marks: zeroMarks(),
        claims: { against: 0, support: 0 },
        feelings: zeroFeelings(),
        byCountry: { marks: {}, claims: {}, feelings: {} },
      },
    ]),
  );
  for (const r of markRows) {
    const h = out.get(r.clusterId)!;
    h.marks[r.mark] += r.n;
    if (r.cc) (h.byCountry.marks[r.cc] ??= zeroMarks())[r.mark] += r.n;
  }
  for (const r of claimRows) {
    const h = out.get(r.clusterId)!;
    h.claims[r.stance] += r.n;
    if (r.cc) (h.byCountry.claims[r.cc] ??= { against: 0, support: 0 })[r.stance] += r.n;
  }
  for (const r of voiceRows) {
    if (!(EMOTIONS as readonly string[]).includes(r.emotion)) continue;
    const e = r.emotion as Emotion;
    const h = out.get(r.clusterId)!;
    h.feelings[e] += r.n;
    (h.byCountry.feelings[r.cc] ??= zeroFeelings())[e] += r.n;
  }
  return [...out.values()];
}

/* ---------------- a country's month ---------------- */

export interface MonthIssue {
  /** The issue's latest story: open its map or history with this id. */
  clusterId: string;
  title: string;
  firstAt: string;
  lastAt: string;
  /** Calendar days (UTC) it was a story on, and 12-hour cycles it ran in. */
  days: number;
  cycles: number;
  /** Its latest story is in the active cycle. */
  live: boolean;
  /** People who joined any of its stories. */
  joined: number;
  marks: Record<Mark, number>;
}

/**
 * Every issue in a country over the last `days` days, newest first. Stories of the same issue
 * across cycles (embeddings at least HISTORY_SIMILARITY alike) are one row.
 */
export async function getCountryMonth(countryCode: string, days: number): Promise<MonthIssue[]> {
  const since = new Date(Date.now() - days * 86_400_000);
  const rows = await prisma.$queryRaw<{ id: string; title: string; createdAt: Date; cycleId: string; root: string }[]>`
    WITH m AS (
      SELECT id, "l1Theme", "createdAt", "cycleId", embedding
      FROM "ClusterNode"
      WHERE "countryCode" = ${countryCode} AND "createdAt" >= ${since}
      ORDER BY "createdAt" DESC
      LIMIT 600
    )
    SELECT a.id, a."l1Theme" AS title, a."createdAt", a."cycleId",
      (SELECT b.id FROM m b
        WHERE b.id = a.id OR 1 - (a.embedding <=> b.embedding) >= ${HISTORY_SIMILARITY}
        ORDER BY b."createdAt", b.id LIMIT 1) AS root
    FROM m a`;
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const [active, joinRows, markRows] = await Promise.all([
    getOrRotateActiveCycle(),
    prisma.participant.findMany({ where: { clusterId: { in: ids } }, select: { clusterId: true, raterHash: true } }),
    prisma.$queryRaw<{ clusterId: string; mark: Mark; n: number }[]>`
      SELECT l."clusterId", m.mark::text AS mark, COUNT(*)::int AS n
      FROM "LinkMark" m JOIN "SourceLink" l ON l.id = m."linkId"
      WHERE l."clusterId" = ANY(${ids})
      GROUP BY 1, 2`,
  ]);

  const groups = new Map<string, typeof rows>();
  for (const r of rows) groups.set(r.root, [...(groups.get(r.root) ?? []), r]);
  const joiners = new Map<string, Set<string>>();
  for (const j of joinRows) (joiners.get(j.clusterId) ?? joiners.set(j.clusterId, new Set()).get(j.clusterId)!).add(j.raterHash);
  const marksOf = new Map<string, Record<Mark, number>>();
  for (const m of markRows) (marksOf.get(m.clusterId) ?? marksOf.set(m.clusterId, zeroMarks()).get(m.clusterId)!)[m.mark] += m.n;

  const out: MonthIssue[] = [];
  for (const g of groups.values()) {
    g.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    const latest = g[g.length - 1];
    const people = new Set<string>();
    const marks = zeroMarks();
    for (const s of g) {
      for (const p of joiners.get(s.id) ?? []) people.add(p);
      const m = marksOf.get(s.id);
      if (m) for (const k of MARKS) marks[k] += m[k];
    }
    out.push({
      clusterId: latest.id,
      title: latest.title,
      firstAt: g[0].createdAt.toISOString(),
      lastAt: latest.createdAt.toISOString(),
      days: new Set(g.map((s) => s.createdAt.toISOString().slice(0, 10))).size,
      cycles: new Set(g.map((s) => s.cycleId)).size,
      live: latest.cycleId === active.id,
      joined: people.size,
      marks,
    });
  }
  return out.sort((a, b) => b.lastAt.localeCompare(a.lastAt));
}
