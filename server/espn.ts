import type { Game, GameState, League, ScheduleGame, TeamSchedule, TeamSide } from "../shared/types.js";
import { broadcastTier, conferenceName } from "./prominence.js";

const SITE_API = "https://site.api.espn.com/apis/site/v2/sports/football";

/** ESPN's path segment per league. */
const SPORT_PATH: Record<League, string> = {
  cfb: "college-football",
  nfl: "nfl",
};

/** Thrown on HTTP 429 so the poller can back off harder than for a generic failure. */
export class RateLimitError extends Error {
  readonly retryAfterSeconds: number | null;
  constructor(retryAfter: string | null) {
    super("ESPN rate limited the request (HTTP 429)");
    this.name = "RateLimitError";
    const parsed = retryAfter === null ? NaN : Number(retryAfter);
    this.retryAfterSeconds = Number.isFinite(parsed) ? parsed : null;
  }
}

export interface FetchOptions {
  league: League;
  /** College only. ESPN group 80 is FBS, 81 is FCS. The NFL feed takes no groups. */
  groups?: string;
  limit?: number;
  /** YYYYMMDD, or a YYYYMMDD-YYYYMMDD range. Omit for the current week. */
  dates?: string;
}

export interface ScoreboardResult {
  season: number | null;
  week: number | null;
  /** The name of every week the fetched games fall in, keyed like `Game.week`. */
  weekLabels: Map<string, string>;
  games: RawGame[];
  /** ESPN's untouched event documents, which the push feed patches. */
  events: any[];
}

/** A game as ESPN describes it, before any scoring is applied. */
export type RawGame = Omit<
  Game,
  "score" | "tags" | "anticipation" | "pregameSpread" | "pregameOdds"
>;

function toRank(curated: unknown): number | null {
  const n = typeof curated === "number" ? curated : Number(curated);
  if (!Number.isFinite(n) || n <= 0 || n > 25) return null;
  return n;
}

/** "9-3" or "9-3-1" to a win percentage, counting a tie as half a win. */
function winPctFrom(summary: unknown): number | null {
  if (typeof summary !== "string") return null;
  const parts = summary.split("-").map(Number);
  if (parts.length < 2 || parts.some((n) => !Number.isFinite(n))) return null;
  const [wins, losses, ties = 0] = parts;
  const played = wins + losses + ties;
  if (played === 0) return null;
  return (wins + ties / 2) / played;
}

function toSide(competitor: any): TeamSide {
  const team = competitor?.team ?? {};
  const overall = (competitor?.records ?? []).find(
    (r: any) => r?.type === "total" || r?.name === "overall",
  );
  return {
    id: String(team.id ?? competitor?.id ?? ""),
    abbrev: team.abbreviation ?? team.shortDisplayName ?? "???",
    name: team.shortDisplayName ?? team.name ?? team.displayName ?? "Unknown",
    displayName: team.displayName ?? team.name ?? "Unknown",
    logo: team.logo ?? null,
    color: team.color ?? "888888",
    altColor: team.alternateColor ?? "444444",
    score: Number(competitor?.score ?? 0) || 0,
    rank: toRank(competitor?.curatedRank?.current),
    record: overall?.summary ?? "",
    winPct: winPctFrom(overall?.summary),
    conferenceName: conferenceName(team.conferenceId != null ? String(team.conferenceId) : null),
    divisionId: null,
    playoffSeed: null,
    homeAway: competitor?.homeAway === "home" ? "home" : "away",
    conferenceId: team.conferenceId != null ? String(team.conferenceId) : null,
  };
}

/** A situation number, or null when ESPN is reporting one of its sentinels. */
function fieldNumber(raw: unknown, min: number, max: number): number | null {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= min && raw <= max ? raw : null;
}

/**
 * Whether ESPN's latest entry marks a moment in the game rather than a play.
 *
 * These entries carry a win probability like any other, and it is not a real
 * one. Cincinnati led Houston 20-6 with two minutes left, every play either side
 * of the warning had Houston near 0.001, and the two-minute warning itself said
 * 0.4775: the board read a decided game as a coin flip and rated it 92 for three
 * minutes. Tampa's warning said 0.5001 and then sat there through a two-hour
 * lightning delay. The end of regulation in Indianapolis at Kansas City flipped
 * between 0.5 and 0.9024 on the same entry. ESPN's own play-by-play series shows
 * the same values, so this is the source model, not the push feed.
 *
 * Nothing about anyone's chances changes at a two-minute warning or the end of a
 * quarter, so the probability is treated as absent. The poller already carries
 * the last real value until the score changes, and the score never changes on
 * one of these, so the right number simply stays put.
 *
 * Keyed on ESPN's play type, with the text as a fallback because the push feed's
 * copy of the play is not guaranteed to carry the type.
 */
const MARKER_PLAY_TYPES = new Set(["75", "2", "65"]); // two-minute warning, end period, end of half
const MARKER_PLAY_TEXT = /^\s*(two-minute warning|end (of )?(quarter|half|period|regulation)\b)/i;

/**
 * The city of a game played abroad, for the location chip.
 *
 * Asked on 2026-09-27, from Ravens against Cowboys in Rio de Janeiro: "is there a
 * way to identify international games?" ESPN marks the venue's country on every
 * game, "USA" for the rest, so anything else is abroad. Its city names come
 * title-cased word by word ("Rio De Janeiro"), so the small joining words are put
 * back in lower case.
 */
function abroadOf(address: any): string | null {
  const country: string = typeof address?.country === "string" ? address.country.trim() : "";
  if (country === "" || /^(usa|us|united states)$/i.test(country)) return null;
  const city: string = typeof address?.city === "string" ? address.city.trim() : "";
  if (city === "") return country;
  return city.replace(/ (De|Da|Do|Del|La|Le)(?= )/g, (m) => m.toLowerCase());
}

/**
 * The season type and week number, "2:6".
 *
 * College's postseason is one key whatever ESPN numbers it. Bowls and playoff
 * rounds share dates, quarterfinals on New Year's Day among ordinary bowls, so
 * the list cannot be split by round and still run in day order; the round goes on
 * the game instead (`playoffRound`).
 */
function weekKey(event: any, league: League): string | null {
  const type = Number(event?.season?.type);
  if (!Number.isInteger(type) || type <= 0) return null;
  if (league === "cfb" && type === 3) return "3:bowls";
  const week = Number(event?.week?.number);
  if (!Number.isInteger(week) || week <= 0) return null;
  return `${type}:${week}`;
}

/*
 * ESPN's note on every playoff game names its round, checked against the 2025
 * playoff: "College Football Playoff First Round Game", "College Football Playoff
 * Quarterfinal at the Rose Bowl Presented by Prudential", "College Football
 * Playoff National Championship Presented by AT&T".
 */
const CFP_ROUND = /College Football Playoff (First Round|Quarterfinal|Semifinal|National Championship)/i;

function playoffRound(comp: any): string | null {
  for (const note of comp?.notes ?? []) {
    const match = typeof note?.headline === "string" ? CFP_ROUND.exec(note.headline) : null;
    if (!match) continue;
    const round = match[1].toLowerCase();
    if (round === "national championship") return "National Championship";
    if (round === "first round") return "CFP First Round";
    return round === "quarterfinal" ? "CFP Quarterfinal" : "CFP Semifinal";
  }
  return null;
}

/*
 * Bowls by the name people use, which is rarely the one on ESPN's note: the 2025
 * postseason had "Cheez-It Citrus Bowl", "Go Bowling Military Bowl" and "Tony the
 * Tiger Sun Bowl". A bowl whose sponsor is its name ("Duke's Mayo Bowl", "Pop-Tarts
 * Bowl") is not listed and keeps the whole note.
 */
const BOWL_NAMES = [
  "Rose", "Sugar", "Orange", "Cotton", "Fiesta", "Peach", "Citrus", "Gator", "Alamo",
  "Sun", "Holiday", "Liberty", "Music City", "Las Vegas", "Texas", "Pinstripe",
  "Military", "Independence", "Birmingham", "Armed Forces", "New Mexico", "Arizona",
  "First Responder", "Fenway", "Frisco", "Boca Raton", "Hawaiʻi", "Hawaii", "Gasparilla",
  "Myrtle Beach", "Cure", "LA", "Salute to Veterans", "New Orleans", "Camellia", "Bahamas",
  "San Juan", "Puerto Rico", "Poinsettia",
];

function bowlName(text: string): string | null {
  const cleaned = text.replace(/\s+Presented by .*$/i, "").trim();
  if (!/ Bowl( Classic)?$/.test(cleaned)) return null;
  for (const name of BOWL_NAMES) {
    const bare = cleaned.replace(/ Classic$/, "");
    if (bare === `${name} Bowl` || bare.endsWith(` ${name} Bowl`)) return `${name} Bowl`;
  }
  return cleaned;
}

/** Notes that name the FCS or lower-division playoff, which the FBS feed also carries. */
const OTHER_DIVISION = /FCS|NCAA|Division/i;

/**
 * What a postseason game is, for its chip: the playoff round, with the bowl that
 * hosts it ("CFP Quarterfinal · Rose Bowl"), or an ordinary bowl's name. ESPN's
 * note carries both: "College Football Playoff Quarterfinal at the Rose Bowl
 * Presented by Prudential". A named game that is not called a bowl, like the
 * "Frisco Football Classic", is a bowl in all but name and shows its name as is.
 */
function postseasonLabel(comp: any): string | null {
  const round = playoffRound(comp);
  let named: string | null = null;
  for (const note of comp?.notes ?? []) {
    const headline = typeof note?.headline === "string" ? note.headline.trim() : "";
    if (!headline) continue;
    if (round !== null) {
      const host = / at the (.+)$/.exec(headline);
      const bowl = host ? bowlName(host[1]) : null;
      if (CFP_ROUND.test(headline)) return bowl ? `${round} · ${bowl}` : round;
      continue;
    }
    const bowl = bowlName(headline);
    if (bowl) return bowl;
    if (named === null && !OTHER_DIVISION.test(headline) && !/Playoff/i.test(headline)) {
      named = headline.replace(/\s+Presented by .*$/i, "").trim() || null;
    }
  }
  return round ?? named;
}

/** Games already warned about, so a poll every few seconds logs each once. */
const unreadNotes = new Set<string>();

/*
 * The playoff chip and playoff prominence both rest on ESPN's wording, "College
 * Football Playoff Quarterfinal", and nothing fails if that wording changes: the
 * games just quietly become ordinary bowls. So a college postseason note that
 * mentions the playoff but names no round this can read is logged. The FCS
 * playoff, which the FBS feed also carries, is expected and skipped.
 */
function warnUnreadNote(event: any, comp: any): void {
  const id = String(event?.id ?? "");
  if (!id || unreadNotes.has(id) || playoffRound(comp) !== null) return;
  for (const note of comp?.notes ?? []) {
    const headline = typeof note?.headline === "string" ? note.headline.trim() : "";
    if (!headline || OTHER_DIVISION.test(headline) || !/Playoff/i.test(headline)) continue;
    unreadNotes.add(id);
    console.warn(
      `[espn] ${event?.shortName ?? id}: playoff note not recognized, so it gets no round chip or playoff prominence: "${headline}"`,
    );
    return;
  }
}

/*
 * A conference title game: "SEC Championship", "Big Ten Championship". Not the
 * FCS playoff, which the FBS feed also carries as "FCS Championship - Second
 * Round", nor the national one.
 */
function conferenceTitleNote(comp: any): string | null {
  for (const note of comp?.notes ?? []) {
    const headline = typeof note?.headline === "string" ? note.headline.trim() : "";
    if (/^[\w .&-]+ Championship( Game)?$/.test(headline) && !/FCS|NCAA|Playoff|National/i.test(headline)) {
      return headline;
    }
  }
  return null;
}

/**
 * The title game's name for its chip, without a sponsor: ESPN calls the Big 12's
 * "Edward Jones Big 12 Championship". An unknown conference keeps the whole note.
 */
const CONFERENCE_TITLE =
  /\b(SEC|Big Ten|Big 12|ACC|American|Sun Belt|MAC|Mountain West|Conference USA|Pac-12) Championship\b/;

function conferenceTitle(comp: any): string | null {
  const note = conferenceTitleNote(comp);
  if (note === null) return null;
  return CONFERENCE_TITLE.exec(note)?.[0] ?? note.replace(/ Game$/, "");
}

function conferenceTitleGame(event: any): boolean {
  return conferenceTitleNote(event?.competitions?.[0]) !== null;
}

/** ESPN's season calendar, "2:6" to "Week 6", as every scoreboard document carries it. */
function calendarOf(body: any): Map<string, string> {
  const out = new Map<string, string>();
  for (const section of body?.leagues?.[0]?.calendar ?? []) {
    for (const entry of section?.entries ?? []) {
      if (typeof entry?.label === "string" && entry?.value != null) {
        out.set(`${section.value}:${entry.value}`, entry.label);
      }
    }
  }
  return out;
}

/**
 * What to call each week the events fall in.
 *
 * ESPN's own names, which already say "Wild Card" and "Divisional Round" for the
 * NFL playoffs and "Hall of Fame Weekend" for the preseason. College gets two of
 * its own. Conference championship weekend is a numbered week to ESPN, and which
 * number moves with the calendar (15 in 2025, 14 in 2026), so it is recognized
 * from the games in it. And the postseason is "Bowl season", one heading over the
 * month, for the reason under `weekKey`.
 */
function weekLabelsOf(league: League, calendar: Map<string, string>, events: any[]): Map<string, string> {
  const labels = new Map<string, string>();
  for (const event of events) {
    const key = weekKey(event, league);
    if (key === null) continue;
    if (league === "cfb" && key.startsWith("2:") && conferenceTitleGame(event)) {
      labels.set(key, "Championship week");
    }
    if (labels.has(key)) continue;
    const label = key === "3:bowls" ? "Bowl season" : calendar.get(key);
    if (label) labels.set(key, label);
  }
  return labels;
}

/**
 * ESPN's down-and-distance text, unless it names a spot that is not on the field.
 *
 * For a minute after a punt on 2026-10-13, Delaware at Middle Tennessee, ESPN had
 * Delaware in possession but still on the punting team's fourth and ten, at a
 * yard line of 91 it wrote as "4th & 10 at DEL -9". The next update was right.
 * The text is ESPN's and is otherwise shown as it comes; a negative yard line is
 * only ever this, so the card says nothing rather than something impossible.
 */
function possibleDownDistance(text: unknown): string | null {
  if (typeof text !== "string" || text.trim() === "") return null;
  return /\s-\d/.test(text) ? null : text;
}

function markerPlay(play: any): boolean {
  const type = play?.type?.id;
  if (type !== undefined && type !== null && MARKER_PLAY_TYPES.has(String(type))) return true;
  return typeof play?.text === "string" && MARKER_PLAY_TEXT.test(play.text);
}

function normalize(event: any, league: League): RawGame | null {
  const comp = event?.competitions?.[0];
  if (!comp) return null;
  const title = conferenceTitle(comp);
  const postseason = league === "cfb" && Number(event?.season?.type) === 3 ? postseasonLabel(comp) : null;
  if (league === "cfb" && Number(event?.season?.type) === 3) warnUnreadNote(event, comp);

  const competitors = comp.competitors ?? [];
  const homeRaw = competitors.find((c: any) => c?.homeAway === "home");
  const awayRaw = competitors.find((c: any) => c?.homeAway === "away");
  if (!homeRaw || !awayRaw) return null;

  const home = toSide(homeRaw);
  const away = toSide(awayRaw);

  const status = event.status ?? comp.status ?? {};
  const rawState = status?.type?.state;
  const state: GameState = rawState === "in" ? "in" : rawState === "post" ? "post" : "pre";

  const lastPlay = comp?.situation?.lastPlay;
  const probability = markerPlay(lastPlay) ? undefined : lastPlay?.probability;
  const homeWinProbRaw = probability?.homeWinPercentage;
  const homeWinProb =
    typeof homeWinProbRaw === "number" && Number.isFinite(homeWinProbRaw)
      ? Math.min(1, Math.max(0, homeWinProbRaw))
      : null;

  const broadcast =
    comp?.broadcasts?.[0]?.names?.[0] ??
    comp?.geoBroadcasts?.[0]?.media?.shortName ??
    comp?.broadcast ??
    null;

  const odds = comp?.odds?.[0] ?? null;
  const spreadRaw = odds?.spread;

  // Almost every college game is carried nationally, so a home/away market feed
  // is worth calling out precisely because it is the rare case.
  const geo = comp?.geoBroadcasts ?? [];
  const nationalBroadcast =
    geo.length === 0 || geo.some((g: any) => g?.market?.type === "National");

  return {
    id: String(event.id),
    league,
    // Slate-level, so it cannot be known from a single event. Stamped below.
    regionalPeers: null,
    // Depends on who is asking, so it is resolved per request, not per poll.
    marketStations: null,
    state,
    name: event.name ?? `${away.displayName} at ${home.displayName}`,
    shortName: event.shortName ?? `${away.abbrev} @ ${home.abbrev}`,
    startDate: event.date ?? comp.date ?? "",
    period: Number(status.period ?? 0) || 0,
    clock: status.displayClock ?? "",
    clockSeconds: Number(status.clock ?? 0) || 0,
    statusDetail: status?.type?.shortDetail ?? status?.type?.description ?? "",
    statusName: status?.type?.name ?? "",
    home,
    away,
    homeWinProb,
    margin: Math.abs(home.score - away.score),
    totalPoints: home.score + away.score,
    broadcast: broadcast || null,
    broadcastTier: broadcastTier(broadcast || null),
    nationalBroadcast,
    possessionTeamId: comp?.situation?.possession != null ? String(comp.situation.possession) : null,
    downDistance: possibleDownDistance(comp?.situation?.downDistanceText),
    isRedZone: redZone(comp, home.id),
    // ESPN uses -1 for "no play in progress", which is a value, not a position.
    yardLine: fieldNumber(comp?.situation?.yardLine, 0, 100),
    down: fieldNumber(comp?.situation?.down, 1, 4),
    distance: fieldNumber(comp?.situation?.distance, 0, 99),
    driveStart: fieldNumber(comp?.situation?.lastPlay?.drive?.start?.yardLine, 0, 100),
    // ESPN does not mark a title game as a conference game, though nothing is
    // more of one, so it lost the conference term in planning and stakes.
    conferenceGame: Boolean(comp.conferenceCompetition) || (league === "cfb" && title !== null),
    // Filled in later from the standings feed; the scoreboard does not carry it.
    divisionGame: false,
    // ESPN's postseason is season type 3. College's also holds every ordinary bowl,
    // so only a game whose note names a playoff round counts; the NFL's holds the
    // Pro Bowl, played between "AFC" and "NFC".
    playoff:
      Number(event?.season?.type) === 3 &&
      (league === "cfb"
        ? playoffRound(comp) !== null
        : ![home.abbrev, away.abbrev].some((a) => a === "AFC" || a === "NFC")),
    neutralSite: Boolean(comp.neutralSite),
    venue: comp?.venue?.fullName ?? null,
    abroad: abroadOf(comp?.venue?.address),
    week: weekKey(event, league),
    round: league === "cfb" ? (Number(event?.season?.type) === 3 ? postseason : title) : null,
    odds: odds?.details ?? null,
    spread: typeof spreadRaw === "number" && Number.isFinite(spreadRaw) ? Math.abs(spreadRaw) : null,
    homeSpread: typeof spreadRaw === "number" && Number.isFinite(spreadRaw) ? spreadRaw : null,
    overUnder: typeof odds?.overUnder === "number" ? odds.overUnder : null,
    lastPlay: comp?.situation?.lastPlay?.text ?? null,
  };
}

/** Kickoff hour in Eastern time, which is the calendar the NFL windows are set on. */
function easternSlot(startDate: string): string | null {
  const at = Date.parse(startDate);
  if (!Number.isFinite(at)) return null;
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hour12: false,
  }).formatToParts(new Date(at));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}`;
}

/**
 * Flags the Sunday afternoon games that only reach part of the country.
 *
 * ESPN is no help directly: it labels every NFL game "National", including the
 * 1:00 CBS and FOX games that are plainly regional, and the published coverage
 * maps are behind a bot wall. But the split is visible in the slate itself. A
 * network can only air one game per window in any one market, so whenever CBS or
 * FOX carries several games in the same window, those games are by definition
 * being divided up by market.
 *
 * College is left alone on purpose: fifteen concurrent games under "ESPN+" are
 * fifteen separate streams, not a market split, so the same count would lie.
 */
function markRegionalBroadcasts(games: RawGame[], league: League): void {
  if (league !== "nfl") return;
  const counts = new Map<string, number>();
  const keyOf = (g: RawGame): string | null => {
    const slot = easternSlot(g.startDate);
    if (slot === null || !g.broadcast) return null;
    return `${g.broadcast}|${slot}`;
  };
  for (const game of games) {
    const key = keyOf(game);
    if (key !== null) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const game of games) {
    const key = keyOf(game);
    game.regionalPeers = key === null ? null : (counts.get(key) ?? 1);
  }
}

/**
 * Every day a `YYYYMMDD-YYYYMMDD` range covers, as single dates.
 *
 * ESPN accepted ranges for years and stopped, without notice and without a
 * deprecation: on 2026-09-16 every range began returning 400 while the same days
 * asked for singly returned 200. It took the board down for thirty-six polls
 * across both leagues, and looked exactly like being rate limited.
 *
 * Capped, because the caller builds these from a day count and a bug there should
 * not turn one poll into a thousand requests.
 */
const MAX_DATES = 16;

function expandDates(dates: string): string[] {
  const parts = dates.split("-");
  if (parts.length !== 2) return [dates];
  const [from, to] = parts;
  if (!/^\d{8}$/.test(from) || !/^\d{8}$/.test(to)) return [dates];

  const out: string[] = [];
  const day = new Date(
    Number(from.slice(0, 4)),
    Number(from.slice(4, 6)) - 1,
    Number(from.slice(6, 8)),
  );
  const end = new Date(Number(to.slice(0, 4)), Number(to.slice(4, 6)) - 1, Number(to.slice(6, 8)));
  while (day <= end && out.length < MAX_DATES) {
    const y = day.getFullYear();
    const m = String(day.getMonth() + 1).padStart(2, "0");
    const d = String(day.getDate()).padStart(2, "0");
    out.push(`${y}${m}${d}`);
    day.setDate(day.getDate() + 1);
  }
  return out.length > 0 ? out : [dates];
}

async function fetchOneDay(opts: FetchOptions, date: string | null): Promise<any> {
  const params = new URLSearchParams({ limit: String(opts.limit ?? 200) });
  // Sending groups to the NFL endpoint returns an empty slate.
  if (opts.league === "cfb") params.set("groups", opts.groups ?? "80");
  if (date) params.set("dates", date);
  return fetchBody(opts.league, params);
}

/**
 * The teams on bye in one week, by abbreviation. Week is a key as in `Game.week`.
 *
 * Asked for by week, because a scoreboard fetched by date leaves the list out:
 * only the current-week document and a `week=` query carry `teamsOnBye`.
 */
export async function fetchByes(league: League, week: string): Promise<string[]> {
  const [type, number] = week.split(":");
  const params = new URLSearchParams({ seasontype: type, week: number, limit: "1" });
  const body = await fetchBody(league, params);
  return (body?.week?.teamsOnBye ?? [])
    .map((team: any) => team?.abbreviation)
    .filter((abbrev: unknown): abbrev is string => typeof abbrev === "string");
}

/** ESPN's `score`, which is an object on a schedule and a string on a scoreboard. */
function pointsOf(raw: unknown): number | null {
  const value = typeof raw === "object" && raw !== null ? (raw as any).value ?? (raw as any).displayValue : raw;
  const n = Number(value);
  return value === undefined || value === null || value === "" || !Number.isFinite(n) ? null : n;
}

/**
 * Every NFL team's regular-season bye week, by team id, from ESPN's weekly bye
 * lists, the same ones the planning list's week headings use.
 *
 * Not the team schedule's own `byeWeek` field, which is wrong for some teams: on
 * 2026-10-15 it gave the Falcons week 5, the Bills week 5 and the Bears week 7,
 * all weeks they played, where the weekly lists matched every one of the 32
 * schedules.
 */
export async function fetchSeasonByes(): Promise<Map<string, number>> {
  const byes = new Map<string, number>();
  const weeks = await Promise.all(
    Array.from({ length: 18 }, (_, i) =>
      fetchBody("nfl", new URLSearchParams({ seasontype: "2", week: String(i + 1), limit: "1" })),
    ),
  );
  weeks.forEach((body, i) => {
    for (const team of body?.week?.teamsOnBye ?? []) {
      if (team?.id != null) byes.set(String(team.id), i + 1);
    }
  });
  return byes;
}

/**
 * One team's season. ESPN's team schedule carries every game with its result,
 * the record and standing, and the NFL bye week, so the sheet needs nothing else.
 */
export async function fetchTeamSchedule(league: League, teamId: string): Promise<TeamSchedule> {
  const res = await fetch(`${SITE_API}/${SPORT_PATH[league]}/teams/${encodeURIComponent(teamId)}/schedule`, {
    headers: { accept: "application/json", "user-agent": "football-watchability/0.1 (personal dashboard)" },
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 429) throw new RateLimitError(res.headers.get("retry-after"));
  if (!res.ok) throw new Error(`ESPN team schedule returned ${res.status} ${res.statusText}`);
  const body: any = await res.json();
  const team = body?.team ?? {};

  let rank: number | null = null;
  let rankSettled = false;
  const games: ScheduleGame[] = [];
  for (const event of body?.events ?? []) {
    const comp = event?.competitions?.[0];
    const competitors: any[] = comp?.competitors ?? [];
    const self = competitors.find((c) => String(c?.team?.id ?? c?.id) === teamId);
    const other = competitors.find((c) => c !== self);
    if (!self || !other) continue;
    const rawState = comp?.status?.type?.state ?? event?.status?.type?.state;
    const state: GameState = rawState === "in" ? "in" : rawState === "post" ? "post" : "pre";
    const score = pointsOf(self.score);
    const opponentScore = pointsOf(other.score);
    // The poll as it stands now: the rank beside the next game still to be played,
    // or the last one there was once the season is over.
    if (!rankSettled) {
      rank = toRank(self?.curatedRank?.current);
      rankSettled = state !== "post";
    }
    games.push({
      id: String(event.id),
      week: Number.isInteger(Number(event?.week?.number)) ? Number(event.week.number) : null,
      startDate: event?.date ?? comp?.date ?? "",
      state,
      home: self.homeAway === "home",
      opponent: {
        id: String(other?.team?.id ?? other?.id ?? ""),
        name: other?.team?.shortDisplayName ?? other?.team?.displayName ?? "TBD",
        logo: other?.team?.logos?.[0]?.href ?? other?.team?.logo ?? null,
        rank: toRank(other?.curatedRank?.current),
        record:
          (other?.record ?? []).find((r: any) => r?.type === "total")?.displayValue ?? null,
      },
      timeValid: event?.timeValid !== false && comp?.timeValid !== false,
      score: state === "pre" ? null : score,
      opponentScore: state === "pre" ? null : opponentScore,
      result:
        state !== "post" || score === null || opponentScore === null
          ? null
          : score > opponentScore
            ? "W"
            : score < opponentScore
              ? "L"
              : "T",
      broadcast: comp?.broadcasts?.[0]?.media?.shortName ?? null,
    });
  }

  return {
    league,
    id: teamId,
    name: team.displayName ?? team.name ?? "Unknown",
    logo: team.logo ?? team.logos?.[0]?.href ?? null,
    rank,
    record: team.recordSummary || null,
    standing: team.standingSummary || null,
    // Filled in by the caller from `fetchSeasonByes`; see there for why not here.
    byeWeek: null,
    games,
  };
}

async function fetchBody(league: League, params: URLSearchParams): Promise<any> {
  const res = await fetch(`${SITE_API}/${SPORT_PATH[league]}/scoreboard?${params}`, {
    headers: {
      accept: "application/json",
      // Identify ourselves rather than showing up as an anonymous bot. Not
      // optional: ESPN answers a missing user-agent with 403.
      "user-agent": "football-watchability/0.1 (personal dashboard)",
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 429) {
    throw new RateLimitError(res.headers.get("retry-after"));
  }
  if (!res.ok) throw new Error(`ESPN scoreboard returned ${res.status} ${res.statusText}`);
  return res.json();
}

export async function fetchScoreboard(opts: FetchOptions): Promise<ScoreboardResult> {
  const days = opts.dates ? expandDates(opts.dates) : [null];
  const bodies = await Promise.all(days.map((d) => fetchOneDay(opts, d)));

  /*
   * Merged by event id, because a single date already returns the games that run
   * past midnight into the next one, so consecutive days overlap by design.
   * Later days win, on the same reasoning the poller uses: the fresher document
   * for a game is the one from the day it is still being played on.
   */
  const byId = new Map<string, any>();
  for (const body of bodies) {
    for (const event of body?.events ?? []) {
      if (typeof event?.id === "string") byId.set(event.id, event);
    }
  }
  const body: any = bodies[bodies.length - 1] ?? {};
  const events: any[] = [...byId.values()];

  return {
    season: body?.season?.year ?? null,
    week: body?.week?.number ?? null,
    weekLabels: weekLabelsOf(opts.league, calendarOf(body), events),
    games: normalizeEvents(events, opts.league),
    // Kept so the push feed has something to patch. Patch paths address fields
    // inside ESPN's own document, which normalizing throws away, so the raw
    // events are the only thing a delta can be applied to.
    events,
  };
}

/**
 * Turns ESPN scoreboard events into the shape the rest of the server uses.
 *
 * Exported because the push feed re-runs it after every patch: a delta changes
 * one field of the raw document, and the derived view has to be rebuilt from it
 * rather than patched in parallel.
 */
/**
 * Whether the team with the ball is inside the opponent's twenty.
 *
 * Derived from the ball rather than read from `situation.isRedZone`, which ESPN
 * does not keep in step with it. Sampled across one live slate, the flag
 * disagreed with the ball on two of twenty games at the same instant, and in both
 * directions: Ohio State had it set while sitting on their own 19, left over from
 * the previous possession, and Iowa had it clear with the ball on their 8. The
 * board draws the ball, so a shaded end zone that contradicts it is visibly wrong
 * in a way a missing one is not.
 *
 * Falls back to the flag when there is no ball position to reason from, which is
 * every moment between plays.
 */
function redZone(comp: any, homeId: string): boolean {
  const yardLine = fieldNumber(comp?.situation?.yardLine, 0, 100);
  const possession = comp?.situation?.possession;
  if (yardLine === null || possession == null) return Boolean(comp?.situation?.isRedZone);
  // `yardLine` counts from the home goal line, so home attacks 100 and away zero.
  return String(possession) === homeId ? yardLine >= 80 : yardLine <= 20;
}

export function normalizeEvents(events: any[], league: League): RawGame[] {
  const games = events
    .map((e: unknown) => normalize(e, league))
    .filter((g: RawGame | null): g is RawGame => g !== null);
  markRegionalBroadcasts(games, league);
  return games;
}




/**
 * Fetches one game's pregame closing line from ESPN's summary endpoint.
 *
 * The scoreboard drops `odds` the moment a game kicks off, but `pickcenter` on the
 * summary keeps the closing line through the game and after it is final. Verified
 * against 12 games: the spread is home-relative, negative meaning home favored.
 */
export async function fetchPregameLine(
  league: League,
  eventId: string,
): Promise<{ homeSpread: number; overUnder: number | null; details: string | null } | null> {
  const url = `${SITE_API}/${SPORT_PATH[league]}/summary?event=${encodeURIComponent(eventId)}`;
  const res = await fetch(url, {
    headers: {
      accept: "application/json",
      "user-agent": "football-watchability/0.1 (personal dashboard)",
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 429) throw new RateLimitError(res.headers.get("retry-after"));
  if (!res.ok) throw new Error(`ESPN summary returned ${res.status} for ${eventId}`);

  const body: any = await res.json();
  const pick = body?.pickcenter?.[0] ?? body?.odds?.[0] ?? null;
  const spread = pick?.spread;
  if (typeof spread !== "number" || !Number.isFinite(spread)) return null;

  return {
    homeSpread: spread,
    overUnder: typeof pick?.overUnder === "number" ? pick.overUnder : null,
    details: pick?.details ?? null,
  };
}
