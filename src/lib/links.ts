import { randomUUID } from "crypto";
import { prisma } from "./db";
import { INDICATORS, type Indicator } from "./ratings.schema";
import { MARKS, MAX_LINK_DEPTH, MAX_LINKS_PER_STORY, REPORT_SINK_AT, topMark, zeroMarks, type Mark, type Stance } from "./links.schema";

export { topMark, zeroMarks };
import { EMOTIONS, type Emotion } from "./voices.schema";

export interface LinkSummary {
  id: string;
  clusterId: string;
  /** null: the link hangs off the headline. */
  parentId: string | null;
  stance: Stance;
  url: string;
  host: string;
  title: string | null;
  createdAt: string;
  /** Readers who added this link (re-linking the same source counts +1, once per reader). */
  adds: number;
  /** Readers who gave each status (one per reader), including "unrel" (Not related). */
  marks: Record<Mark, number>;
  /** Number of links that answer this one. */
  childCount: number;
  /** Readers who reported it. Nothing is deleted: reports only move it down. */
  reports: number;
  /** Reported REPORT_SINK_AT times or more, or marked Not related most: listed below the others. */
  sunk: boolean;
  /** Feelings of every voice ever posted on it, kept after each clip is deleted. */
  feelings: Record<Emotion, number>;
  /** Statuses voices were tagged with, counted apart from the marks (votes). */
  voiceMarks: Record<Indicator, number>;
  /** The asking reader's own add, mark and report, when the request named a reader. */
  mine?: { added: boolean; mark: Mark | null; reported: boolean };
}

const zeroIndicators = () => Object.fromEntries(INDICATORS.map((k) => [k, 0])) as Record<Indicator, number>;
export const zeroFeelings = () => Object.fromEntries(EMOTIONS.map((k) => [k, 0])) as Record<Emotion, number>;


/** Every link in a story's map, flat (parentId gives the tree), most-added first. */
export async function listLinks(clusterId: string, raterHash?: string): Promise<LinkSummary[]> {
  return summarize({ clusterId }, raterHash);
}

async function summarize(where: { clusterId?: string; id?: string }, raterHash?: string): Promise<LinkSummary[]> {
  const rows = await prisma.sourceLink.findMany({
    where,
    take: MAX_LINKS_PER_STORY,
    orderBy: { createdAt: "asc" },
    include: { _count: { select: { adds: true, children: true } } },
  });
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);

  const [markRows, reportRows, tallyRows, myAdds, myMarks, myReports] = await Promise.all([
    prisma.linkMark.groupBy({ by: ["linkId", "mark"], where: { linkId: { in: ids } }, _count: { _all: true } }),
    prisma.linkReport.groupBy({ by: ["linkId"], where: { linkId: { in: ids } }, _count: { _all: true } }),
    prisma.voiceTally.groupBy({ by: ["linkId", "emotion", "status"], where: { linkId: { in: ids } }, _sum: { count: true } }),
    raterHash ? prisma.linkAdd.findMany({ where: { linkId: { in: ids }, raterHash }, select: { linkId: true } }) : [],
    raterHash
      ? prisma.linkMark.findMany({ where: { linkId: { in: ids }, raterHash }, select: { linkId: true, mark: true } })
      : [],
    raterHash ? prisma.linkReport.findMany({ where: { linkId: { in: ids }, raterHash }, select: { linkId: true } }) : [],
  ]);

  const marks = new Map(ids.map((id) => [id, zeroMarks()]));
  for (const m of markRows) marks.get(m.linkId)![m.mark as Mark] = m._count._all;
  const reports = new Map(reportRows.map((r) => [r.linkId, r._count._all]));
  const feelings = new Map(ids.map((id) => [id, zeroFeelings()]));
  const voiceMarks = new Map(ids.map((id) => [id, zeroIndicators()]));
  for (const t of tallyRows) {
    const n = t._sum.count ?? 0;
    const f = feelings.get(t.linkId)!;
    if (t.emotion in f) f[t.emotion as Emotion] += n;
    const v = voiceMarks.get(t.linkId)!;
    if (t.status in v) v[t.status as Indicator] += n;
  }
  const added = new Set(myAdds.map((a) => a.linkId));
  const mine = new Map(myMarks.map((m) => [m.linkId, m.mark as Mark]));
  const reported = new Set(myReports.map((r) => r.linkId));

  return rows
    .map((r) => {
      const m = marks.get(r.id)!;
      const rep = reports.get(r.id) ?? 0;
      return {
        id: r.id,
        clusterId: r.clusterId,
        parentId: r.parentId,
        stance: r.stance as Stance,
        url: r.url,
        host: r.host,
        title: r.title,
        createdAt: r.createdAt.toISOString(),
        adds: r._count.adds,
        marks: m,
        childCount: r._count.children,
        reports: rep,
        sunk: rep >= REPORT_SINK_AT || topMark(m) === "unrel",
        feelings: feelings.get(r.id)!,
        voiceMarks: voiceMarks.get(r.id)!,
        ...(raterHash ? { mine: { added: added.has(r.id), mark: mine.get(r.id) ?? null, reported: reported.has(r.id) } } : {}),
      };
    })
    .sort((a, b) => Number(a.sunk) - Number(b.sunk) || b.adds - a.adds || totalMarks(b) - totalMarks(a));
}

export const totalMarks = (l: Pick<LinkSummary, "marks">) => Object.values(l.marks).reduce((a, b) => a + b, 0);

export async function getLink(id: string, raterHash?: string): Promise<LinkSummary | null> {
  return (await summarize({ id }, raterHash))[0] ?? null;
}

export type AddLinkResult =
  | { kind: "ok"; link: LinkSummary; created: boolean }
  | { kind: "parent_not_found" }
  | { kind: "too_deep" }
  | { kind: "story_full" };

/**
 * Adds a link to a story (or to one of its links). The same URL on the same parent and side
 * is the same link: adding it again counts that reader once more, never twice.
 */
export async function addLink(
  input: { clusterId: string; parentId: string | null; stance: Stance; url: string; host: string; title: string | null },
  raterHash: string,
  countryCode: string | null = null,
): Promise<AddLinkResult> {
  const { clusterId, parentId, stance, url, host, title } = input;

  if (parentId) {
    const depth = await depthOf(parentId, clusterId);
    if (depth === null) return { kind: "parent_not_found" };
    if (depth + 1 >= MAX_LINK_DEPTH) return { kind: "too_deep" };
  }

  const existing = await prisma.sourceLink.findFirst({ where: { clusterId, parentId, stance, url }, select: { id: true } });
  if (!existing && (await prisma.sourceLink.count({ where: { clusterId } })) >= MAX_LINKS_PER_STORY) {
    return { kind: "story_full" };
  }

  // ON CONFLICT covers two readers adding the same new link at once.
  const [row] = await prisma.$queryRaw<{ id: string; inserted: boolean }[]>`
    INSERT INTO "SourceLink" (id, "clusterId", "parentId", stance, url, host, title)
    VALUES (${randomUUID()}, ${clusterId}, ${parentId}, ${stance}::"LinkStance", ${url}, ${host}, ${title})
    ON CONFLICT ("clusterId", "parentId", stance, url)
      DO UPDATE SET title = COALESCE("SourceLink".title, EXCLUDED.title)
    RETURNING id, (xmax = 0) AS inserted`;

  await prisma.linkAdd.upsert({
    where: { linkId_raterHash: { linkId: row.id, raterHash } },
    create: { linkId: row.id, raterHash, countryCode },
    update: {},
  });
  await joinStory(clusterId, raterHash, countryCode);

  return { kind: "ok", link: (await getLink(row.id, raterHash))!, created: row.inserted };
}

/** 0 for a headline-level link, 1 for its child, ...; null if the link isn't in this story. */
async function depthOf(linkId: string, clusterId: string): Promise<number | null> {
  let depth = 0;
  let id: string | null = linkId;
  while (id) {
    const l: { clusterId: string; parentId: string | null } | null = await prisma.sourceLink.findUnique({
      where: { id },
      select: { clusterId: true, parentId: true },
    });
    if (!l || l.clusterId !== clusterId) return null;
    if (!l.parentId) return depth;
    id = l.parentId;
    if (++depth > MAX_LINK_DEPTH) return depth;
  }
  return depth;
}

/** The story a link belongs to, or null. */
export async function linkStory(linkId: string): Promise<string | null> {
  const l = await prisma.sourceLink.findUnique({ where: { id: linkId }, select: { clusterId: true } });
  return l?.clusterId ?? null;
}

/** One reader's single mark on a link; marking again replaces the earlier mark. */
export async function markLink(
  linkId: string,
  raterHash: string,
  mark: Mark,
  lieSourceUrl: string | null,
  story?: { clusterId: string; countryCode: string | null },
) {
  const data = { mark, lieSourceUrl: mark === "lie" ? lieSourceUrl : null, ...(story?.countryCode ? { countryCode: story.countryCode } : {}) };
  await prisma.linkMark.upsert({
    where: { linkId_raterHash: { linkId, raterHash } },
    create: { linkId, raterHash, ...data },
    update: data,
  });
  if (story) await joinStory(story.clusterId, raterHash, story.countryCode);
  return (await getLink(linkId, raterHash))!;
}

/** A reader reports a claim (`on`) or takes the report back. Nothing is ever deleted. */
export async function reportLink(linkId: string, clusterId: string, raterHash: string, on: boolean, countryCode: string | null) {
  if (on) {
    await prisma.linkReport.upsert({ where: { linkId_raterHash: { linkId, raterHash } }, create: { linkId, raterHash }, update: {} });
    await joinStory(clusterId, raterHash, countryCode);
  } else {
    await prisma.linkReport.deleteMany({ where: { linkId, raterHash } });
  }
  return (await getLink(linkId, raterHash))!;
}

/** Counts what a voice on a claim carried, in its hour. Kept after the clip is deleted. */
export async function tallyVoice(v: { linkId: string; emotion: string; status: string | null; countryCode: string; at: Date }) {
  const hour = new Date(Math.floor(v.at.getTime() / 3_600_000) * 3_600_000);
  await prisma.$executeRaw`
    INSERT INTO "VoiceTally" ("linkId", hour, emotion, status, "countryCode", count)
    VALUES (${v.linkId}, ${hour}, ${v.emotion}, ${v.status ?? ""}, ${v.countryCode}, 1)
    ON CONFLICT ("linkId", hour, emotion, status, "countryCode") DO UPDATE SET count = "VoiceTally".count + 1`;
}

/** Records that a reader joined a story, and where they're from (the latest country they sent). */
export async function joinStory(clusterId: string, raterHash: string, countryCode: string | null) {
  await prisma.$executeRaw`
    INSERT INTO "Participant" ("clusterId", "raterHash", "countryCode")
    VALUES (${clusterId}, ${raterHash}, ${countryCode})
    ON CONFLICT ("clusterId", "raterHash") DO UPDATE
      SET "countryCode" = COALESCE(EXCLUDED."countryCode", "Participant"."countryCode"), "lastAt" = now()`;
}

/** Removes a reader's mark from a link (no-op if they hadn't marked it). */
export async function unmarkLink(linkId: string, raterHash: string) {
  await prisma.linkMark.deleteMany({ where: { linkId, raterHash } });
  return (await getLink(linkId, raterHash))!;
}

export interface HistoryDay {
  /** UTC day, YYYY-MM-DD. */
  day: string;
  /** Stories that day that are this same issue (one per 12-hour cycle it recurred in). */
  stories: number;
  articles: number;
  /** Mood (sentiment, -1..1) like a stock candle: first, highest, lowest and last story that day. */
  open: number;
  high: number;
  low: number;
  close: number;
  /** Reader marks given to links on that day's stories. */
  marks: Record<Mark, number>;
}

/** Cosine similarity at which a story from another cycle counts as the same issue recurring. */
export const HISTORY_SIMILARITY = Number(process.env.HISTORY_SIMILARITY_THRESHOLD ?? 0.85);

/**
 * The issue's mood per day while it keeps recurring: stories from earlier cycles whose embedding
 * is close to this one's, in the same country, over the last `days` days.
 */
export async function getStoryHistory(clusterId: string, days: number): Promise<HistoryDay[] | null> {
  const exists = await prisma.clusterNode.findUnique({ where: { id: clusterId }, select: { id: true } });
  if (!exists) return null;

  const since = new Date(Date.now() - days * 86_400_000);
  const rows = await prisma.$queryRaw<
    { day: string; stories: number; articles: number; open: number; high: number; low: number; close: number; ids: string[] }[]
  >`
    WITH me AS (SELECT embedding, "countryCode" FROM "ClusterNode" WHERE id = ${clusterId}),
    same AS (
      SELECT c.id, c."createdAt", c."sentimentScore", c."articleCount"
      FROM "ClusterNode" c, me
      WHERE c."countryCode" = me."countryCode"
        AND c."createdAt" >= ${since}
        AND (c.id = ${clusterId} OR 1 - (c.embedding <=> me.embedding) >= ${HISTORY_SIMILARITY})
    )
    SELECT to_char(date_trunc('day', "createdAt" AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS day,
           COUNT(*)::int AS stories,
           SUM("articleCount")::int AS articles,
           (array_agg("sentimentScore" ORDER BY "createdAt"))[1] AS open,
           MAX("sentimentScore") AS high,
           MIN("sentimentScore") AS low,
           (array_agg("sentimentScore" ORDER BY "createdAt" DESC))[1] AS close,
           array_agg(id) AS ids
    FROM same
    GROUP BY 1
    ORDER BY 1`;

  const allIds = rows.flatMap((r) => r.ids);
  const markRows = allIds.length
    ? await prisma.$queryRaw<{ clusterId: string; mark: Mark; n: number }[]>`
        SELECT l."clusterId", m.mark::text AS mark, COUNT(*)::int AS n
        FROM "LinkMark" m JOIN "SourceLink" l ON l.id = m."linkId"
        WHERE l."clusterId" = ANY(${allIds})
        GROUP BY 1, 2`
    : [];
  const byStory = new Map<string, Record<Mark, number>>();
  for (const m of markRows) {
    const t = byStory.get(m.clusterId) ?? zeroMarks();
    t[m.mark] = m.n;
    byStory.set(m.clusterId, t);
  }

  return rows.map(({ ids, ...r }) => {
    const marks = zeroMarks();
    for (const id of ids) for (const k of MARKS) marks[k] += byStory.get(id)?.[k] ?? 0;
    return { ...r, marks };
  });
}
