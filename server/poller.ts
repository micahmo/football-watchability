import {
  RateLimitError,
  fetchPregameLine,
  fetchByes,
  fetchScoreboard,
  normalizeEvents,
  type RawGame,
} from "./espn.js";
import { FastcastClient, TOPICS, applyPatch, splitPath, type Patch } from "./fastcast.js";
import { GameLedger } from "./ledger.js";
import { anticipationScore, buildTags, scoreGame } from "./scoring.js";
import { SwingStore } from "./store.js";
import type { Game, League, Snapshot, WeekInfo } from "../shared/types.js";

const POLL_MS = Number(process.env.POLL_MS ?? 30_000);
/** With nothing live there is nothing to refresh, so back right off. */
const IDLE_POLL_MS = Number(process.env.IDLE_POLL_MS ?? 5 * 60_000);
const MAX_BACKOFF_MS = 15 * 60_000;
const GROUPS = process.env.ESPN_GROUPS ?? "80";
/** YYYYMMDD, or a YYYYMMDD-YYYYMMDD range. Unset means the live date range. */
const DATES = process.env.ESPN_DATES || undefined;
/**
 * How far back the "just finished" recap reaches, measured from kickoff. Widen it
 * to replay an old slate.
 *
 * Eighteen hours rather than ten so a Sunday night game is still there on Monday
 * morning. Ten put an afternoon game out of reach by late the same evening, which
 * is no use to anyone catching up the next day.
 */
const RECENT_WINDOW_MS = Number(process.env.RECENT_WINDOW_HOURS ?? 18) * 60 * 60 * 1000;
/** The schedule barely moves, so it is fetched far less often than the scores. */
const SCHEDULE_POLL_MS = Number(process.env.SCHEDULE_POLL_MS ?? 10 * 60 * 1000);
/** Retry gap after a failed schedule fetch, while the list is still empty. */
const SCHEDULE_RETRY_MS = 30_000;
/** How many days ahead the planning list looks. */
const SCHEDULE_DAYS = Number(process.env.SCHEDULE_DAYS ?? 8);
/**
 * Per day, not per slate.
 *
 * A single global cap sorted by anticipation quietly guts the near term. Over an
 * eight-day college window ESPN returns around 157 upcoming games, and a cap of 60
 * across all of them is decided by next Saturday's conference play, which outranks
 * this Saturday's non-conference schedule. Measured on a live board: tomorrow got 17
 * of its 71 games while next Saturday got 39, so three games kicked off today that
 * had never appeared in the planning list at all.
 *
 * Capping within each day keeps every day's own best games. Sized above the biggest
 * real Saturday on purpose, so in normal weeks it never binds and nothing is lost:
 * it is a bound on a pathological response, not a ranking decision. The day boundary
 * is the server's local one, which matches the viewer's grouping whenever they share
 * a timezone; where they do not, a game near midnight lands in the neighboring day's
 * budget, which at this size trims nothing.
 */
const MAX_UPCOMING_PER_DAY = 100;
/**
 * How many calendar days ahead to send, counting today. The client draws seven;
 * one more is slack for a viewer a timezone ahead of the server.
 *
 * Calendar days, not days with games. "The next four days with games" stopped
 * short of Saturday in a week when college also played Wednesday, Thursday and
 * Friday, and the client's own three-day cut lost it outright.
 */
const UPCOMING_DAYS = 8;
/** Cap the one-off line lookups per poll so a full Saturday cannot burst. */
const MAX_LINE_LOOKUPS_PER_POLL = 4;
/* Longer than any halftime, which is 20 minutes in college and 13 in the NFL, so
   the ordinary stoppages stay out of the log and a weather delay or a genuinely
   stuck game does not. Only ever logged, never acted on. */
const STALLED_AFTER_MS = 30 * 60 * 1000;
/**
 * How long to gather pushes before rebuilding the board.
 *
 * Patches arrive in bursts, a dozen or more for a single play as ESPN updates the
 * clock, the score, the drive and the situation in turn, and rebuilding on each
 * one would re-score the whole slate a dozen times to land on the same answer.
 * Waiting a second collapses a burst into one rebuild and still leaves the board
 * an order of magnitude fresher than the thirty-second poll it replaces.
 */
const PATCH_COALESCE_MS = 1000;
/**
 * How long a missing situation may be filled in from the last one seen.
 *
 * Forty-five seconds rather than four minutes. The carry now fires on the common
 * case rather than the rare one, so its job changed: it is bridging the seconds
 * between snaps and through a timeout, not surviving a long outage, and a down
 * and distance from four minutes ago describes a different drive.
 */
const SITUATION_CARRY_MS = 45 * 1000;
/**
 * How long a missing win probability may be filled in from the last one seen.
 *
 * Shorter than the situation carry and, unlike it, not abandoned when the score
 * changes. The two fields go stale differently. A carried "3rd & 6" after a
 * touchdown is precisely wrong, so it is dropped; a carried win probability is
 * only approximately wrong, and the alternative is very much worse. Without it
 * `tensionScore` falls back to a margin curve which disagrees with the real number
 * violently: 0-0 in a mismatch reads as perfectly close on margin and 0.99 on
 * probability, so a game sat at 19.6, dropped to 7.6 and came back with nothing
 * about it having changed but whether ESPN was sending the field.
 *
 * This is only a backstop now. The score changing is what actually invalidates a
 * win probability, and that is checked separately, so this bounds the one case
 * that check cannot see: a long quiet stretch in which the clock alone has moved
 * the real number away from the held one. Ten minutes rather than ninety seconds
 * because the median gap is 121 seconds, so the old window missed more gaps than
 * it caught.
 */
const WIN_PROB_CARRY_MS = 10 * 60 * 1000;
/**
 * How far behind a side has to be before its win probability stops being credible.
 *
 * Not a judgment about football, a bound measured from ESPN's own numbers. Across
 * 11,597 live frames of finished games: with a side trailing by 17 to 24 its win
 * probability never once exceeded 0.194 in 1,786 frames, and trailing by 25 or more
 * it never exceeded 0.043 in 3,415. Below 17 it can be anything, and rightly so, a
 * one-score game late is a coin flip however it looks on the scoreboard.
 *
 * Which is what makes the guard safe and why it is written this narrowly. The
 * obvious version, letting the scoreboard override any optimistic probability,
 * would fire on 31% of all frames and gut the games this board exists to find: the
 * 43-41 game that ran to the wire sat at a 7-point margin with a probability
 * saying coin flip and a margin curve saying 0.08, and the probability was right.
 */
const IMPLAUSIBLE_DEFICIT = 17;
const IMPLAUSIBLE_WIN_PROB = 0.35;

function yyyymmdd(d: Date): string {
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * Yesterday through today, rather than ESPN's "current week".
 *
 * ESPN rolls the current week over at midnight ET, which drops a still-running
 * late game out of the default scoreboard entirely: the board reported nothing
 * live while a game was actually being played. Asking by date keeps a game that
 * runs past midnight visible, and keeps it in the recap afterwards.
 */
function liveDateRange(): string {
  const now = new Date();
  const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  return `${yyyymmdd(yesterday)}-${yyyymmdd(now)}`;
}

/**
 * An extra point, a two-point try or a made field goal: the scoring team kicks off next.
 *
 * ESPN keeps the scoring team as the side in possession, first and ten at its own
 * 35, until the kickoff has been returned. Taken at face value that is the leader
 * holding the ball, and the clutch term marks it down for exactly that. Rams at
 * Broncos fell from 69 to 58 at 26-30 with 0:47 left, on 2026-09-28, while Denver
 * was only lining up to kick it to the Rams, and recovered to 81 on the first snap.
 */
const SCORE_THEN_KICK = /^\s*\([^()]*\b(kick|two-point conversion[^()]*)\)\s*$|field goal (is )?good/i;

/** The side about to have the ball, which after a score is the one that did not score. */
function receivingNext(game: RawGame): string | null {
  const holder = game.possessionTeamId;
  if (holder === null || !SCORE_THEN_KICK.test(game.lastPlay ?? "")) return holder;
  if (holder === game.home.id) return game.away.id;
  if (holder === game.away.id) return game.home.id;
  return holder;
}

/** Where a scoreboard document has got to, for comparing two of them. */
function progressOf(event: any): { period: number; clock: number; points: number } {
  const comp = event?.competitions?.[0];
  const status = event?.status ?? comp?.status ?? {};
  const scores = (comp?.competitors ?? []).map((c: any) => Number(c?.score));
  return {
    period: Number(status?.period) || 0,
    clock: Number(status?.clock) || 0,
    points: scores.reduce((a: number, b: number) => a + (Number.isFinite(b) ? b : 0), 0),
  };
}

/**
 * Takes the market fields from `polled` and leaves everything else as `held`.
 *
 * The staleness test below is about progress: period, clock, score. Win
 * probability and the betting line are not progress and must not be decided by
 * it, but a document-level choice decided them anyway. Measured on UNC at Clemson,
 * 2026-09-19, during a stoppage at 17-15: the board flipped between win
 * probability 0.376 and 0.458 on alternating updates with no play in between,
 * worth eight rating points, and lost `upset` and `swing` entirely on every frame
 * it landed on the push, which carried no odds.
 *
 * So the polled document wins on these two fields whether or not it is behind. It
 * is internally consistent, since its odds, score and win probability all describe
 * one moment, and win probability is a slow model output that loses nothing by
 * moving at the poll's cadence instead of the push feed's.
 */
function withPolledMarket(held: any, polled: any): any {
  const heldComp = held?.competitions?.[0];
  const polledComp = polled?.competitions?.[0];
  if (heldComp === undefined || polledComp === undefined) return held;

  const comp = { ...heldComp };
  if (Array.isArray(polledComp.odds)) comp.odds = polledComp.odds;
  const probability = polledComp?.situation?.lastPlay?.probability;
  if (probability !== undefined) {
    comp.situation = {
      ...(comp.situation ?? {}),
      lastPlay: { ...(comp.situation?.lastPlay ?? {}), probability },
    };
  }
  return { ...held, competitions: [comp, ...held.competitions.slice(1)] };
}

/** Seconds of game played, for measuring how far apart two documents are. */
function elapsedOf(p: { period: number; clock: number }): number {
  return (Math.max(p.period, 1) - 1) * 900 + (900 - Math.min(Math.max(p.clock, 0), 900));
}

/**
 * The most game time REST can plausibly trail the push feed by.
 *
 * The scoreboard is cached upstream for a matter of seconds, and a game clock
 * cannot run faster than real time, so staleness can put the poll behind by
 * seconds of game time and never by minutes. A bigger gap is not the poll being
 * late; it is the two sources disagreeing, and the poll is the one to believe.
 */
const MAX_STALE_GAME_SECONDS = 120;

/**
 * How much faster than time a clock may fall before it is doubted.
 *
 * Generous, because ESPN's clock is not continuous: it often sits stale through a
 * stretch of play and then catches up by a minute or two at once. At thirty
 * seconds the history log from 2026-09-12 to 2026-09-29 tripped 659 times; at five
 * minutes it catches all twelve blips that came back within a couple of minutes
 * and holds 35 real catch-ups, each for the ninety seconds below.
 */
const CLOCK_SLACK_SECONDS = 300;
/** How long a doubted clock is held before it is believed. */
const CLOCK_DOUBT_MS = 90 * 1000;

/**
 * Whether `candidate` describes an earlier moment of the game than `held`.
 *
 * The two-second tolerance on the clock is for rounding between sources, not for
 * doubt: a real clock never climbs inside a period.
 *
 * It used to answer that question for any gap at all, and a wrong pushed document
 * then became permanent, since every poll after it looked behind. The first weekly
 * review found three ways in:
 *
 * - Rice at Fresno State froze at 30-38 for twelve hours. A Rice touchdown was
 *   taken off the board, and a poll with fewer points reads as a rewind, final
 *   whistle included.
 * - USF at Bowling Green was pushed to "Q4 0:00" at the end of the third, and
 *   stayed there for fifty minutes while the whole fourth quarter was played.
 * - Oregon at USC was pushed from 12:41 to 1:27 and back, three times in one
 *   game, and the blip outlived each poll.
 *
 * So a final from the poll is always taken, a poll further on in the game is
 * taken even with fewer points (that is a correction, not a rewind), and a poll
 * can only be "behind" by the few seconds staleness can explain.
 */
function isBehind(candidate: any, held: any): boolean {
  const state = candidate?.status?.type?.state ?? candidate?.competitions?.[0]?.status?.type?.state;
  if (state === "post") return false;
  const a = progressOf(candidate);
  const b = progressOf(held);
  if (elapsedOf(b) - elapsedOf(a) > MAX_STALE_GAME_SECONDS) return false;
  if (a.period !== b.period) return a.period < b.period;
  if (a.clock < b.clock - 2) return false;
  return a.clock > b.clock + 2 || a.points < b.points;
}

/** Local calendar day, matching how the client groups the planning list. */
function localDay(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "unknown";
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * Keeps the best games of each of the next few days, rather than the best games
 * overall. Input must already be sorted by anticipation; output stays in that
 * order, since the client re-groups and re-sorts it anyway.
 */
function capPerDay(games: Game[]): Game[] {
  const days = [...new Set(games.map((g) => localDay(g.startDate)))]
    .sort()
    .filter((day) => day <= localDay(new Date(Date.now() + (UPCOMING_DAYS - 1) * 86_400_000).toISOString()));
  const budget = new Map(days.map((d) => [d, MAX_UPCOMING_PER_DAY]));
  const kept: Game[] = [];
  for (const game of games) {
    const day = localDay(game.startDate);
    const left = budget.get(day);
    if (left === undefined || left === 0) continue;
    budget.set(day, left - 1);
    kept.push(game);
  }
  return kept;
}

/** Hook for league-specific data the scoreboard does not carry, such as NFL divisions. */
export type Enricher = (games: RawGame[]) => void | Promise<void>;

/**
 * Owns everything for one league: its snapshot, its caches and its own adaptive
 * poll cadence. Two leagues run side by side without sharing state, so a quiet
 * NFL week cannot slow down a busy college Saturday or vice versa.
 */
export class LeaguePoller {
  readonly league: League;
  private readonly enrich: Enricher | null;
  private readonly swings = new SwingStore();
  private readonly ledger: GameLedger;
  private scheduled: RawGame[] = [];
  /**
   * ESPN's own event documents, keyed by uid, which is what the push feed patches.
   *
   * The normalized `RawGame` view cannot be patched: a delta addresses a path
   * inside ESPN's document, and normalizing throws that structure away. So the
   * raw document is kept and re-normalized after every burst, which also means a
   * pushed update goes through exactly the same scoring as a polled one.
   */
  private rawEvents = new Map<string, any>();
  /**
   * The last live situation seen for a game, so a gap in it does not blank the card.
   *
   * ESPN drops `situation` for stretches of a live game, taking win probability,
   * possession, down and distance and the last play with it. That has always been
   * true; the push feed made it conspicuous, because a thirty-second poll only
   * sometimes landed inside a gap, while this sees every removal the moment it
   * happens and the card visibly flickers.
   */
  /** The last win probability seen per game, carried on its own terms. */
  private lastWinProb = new Map<string, { at: number; value: number; score: string }>();
  private lastSituation = new Map<
    string,
    {
      at: number;
      score: string;
      homeWinProb: number | null;
      possessionTeamId: string | null;
      downDistance: string | null;
      isRedZone: boolean;
      lastPlay: string | null;
      yardLine: number | null;
      down: number | null;
      distance: number | null;
      driveStart: number | null;
    }
  >();
  private season: number | null = null;
  private week: number | null = null;
  /** From the schedule fetch, which reaches every week the planning list does. */
  private weekLabels = new Map<string, string>();
  /** Teams on bye per week. Kept for good, since a week's byes never change. */
  private readonly byes = new Map<string, string[]>();
  /** NFL: the teams ESPN's standings mark as having clinched a first-round bye. */
  private readonly firstRoundByes: (() => Promise<string[]>) | null;
  private fastcast: FastcastClient | null = null;
  private patchTimer: NodeJS.Timeout | null = null;
  /** Patches applied since the last rebuild, for the log line. */
  private patchesApplied = 0;
  private consecutiveFailures = 0;
  private polling = false;
  private lastPollAt = 0;
  /** Non-zero only while honoring an actual HTTP 429 from ESPN. */
  private rateLimitedUntil = 0;

  snapshot: Snapshot;

  /** Notified after every successful poll, so alerts see each new snapshot once. */
  private readonly onSnapshot: ((snapshot: Snapshot) => void) | null;
  /**
   * Games this process has seen finish, which may never be un-finished.
   *
   * The poll and the push disagree about the end of a game, and the guard that
   * already exists only vets the poll: the push feed is meant to be the fresher
   * of the two, so it is trusted. At the final whistle it stops being fresher.
   * Captured on the college board, same score, same period, same clock, only the
   * state moving, at poll-interval spacing:
   *
   *   02:53:40  in    13-16  wp 0.974
   *   02:54:05  post  13-16  wp null    the poll gets it right
   *   02:54:32  in    13-16  wp 1       the held pushed document wins
   *   02:55:02  post  13-16  wp null
   *
   * The win probability is the tell, since a finished game has none and the
   * pushed document is still carrying its last one. On the board this reads as
   * the hero card losing a game to the recap and then taking it back.
   *
   * Deliberately a one-way latch and deliberately in memory. A game ending is the
   * one transition in football that cannot be undone, so no evidence is needed
   * for the reverse and none should be accepted; and a restart correctly forgets,
   * since the scoreboard it fetches will call those games finished anyway.
   */
  private readonly finished = new Set<string>();

  /**
   * When each live game last looked different, for reporting games that stop.
   *
   * On 2026-09-20 a finished college game sat in the live list for eleven hours,
   * frozen at 7:51 of the fourth, and the board followed it: the league tabs
   * switch to whichever side has football on, so Sunday morning opened on
   * college. ESPN had it final the whole time and the poll should have healed it,
   * so what went wrong is upstream of the latch above and was never established,
   * because the container logs died with the Force Update that cleared it.
   *
   * Deliberately reports and does nothing else. A halftime, a weather delay or a
   * long injury stoppage all look identical to this from the outside, and none of
   * them should take a game off the board. Whether those trip it, and how often,
   * is the thing to learn before anything is allowed to act on it.
   */
  private readonly lastMoved = new Map<string, { at: number; signature: string; warnedAt: number }>();

  /** Each live game's clock, and since when it has read that, for `holdImpossibleClocks`. */
  private readonly clocks = new Map<
    string,
    { period: number; seconds: number; clock: string; since: number; doubtedSince: number }
  >();

  constructor(
    league: League,
    enrich: Enricher | null = null,
    onSnapshot: ((snapshot: Snapshot) => void) | null = null,
    dataDir?: string,
    firstRoundByes: (() => Promise<string[]>) | null = null,
  ) {
    this.league = league;
    this.firstRoundByes = firstRoundByes;
    this.ledger = new GameLedger(dataDir, league);
    this.enrich = enrich;
    this.onSnapshot = onSnapshot;
    this.snapshot = {
      league,
      updatedAt: new Date(0).toISOString(),
      season: null,
      week: null,
      weeks: {},
      live: [],
      upcoming: [],
      recent: [],
      market: null,
      build: null,
      error: null,
    };
  }

  start(): void {
    void this.pollSchedule().then(() => this.pollLoop());
    setInterval(() => void this.pollSchedule(), SCHEDULE_POLL_MS);

    // Polling continues unchanged underneath this. The push feed only closes the
    // gap between polls, so losing it costs freshness and nothing else.
    this.fastcast = new FastcastClient(
      TOPICS[this.league],
      {
        onPatches: (patches) => this.onPatches(patches),
        // A gap in the stream leaves the held document wrong in ways no later
        // patch corrects, because a patch carries only the field that changed.
        // Skipped when a poll is running or has just run. Measured against the
        // attempt rather than the resulting snapshot, because at startup the
        // websocket connects while the first poll is still in flight and both
        // would otherwise fetch the same slate.
        onResync: () => {
          if (this.polling || Date.now() - this.lastPollAt < POLL_MS) return;
          void this.poll();
        },
      },
      (message) => console.log(`[${this.tag()}] fastcast ${message}`),
    );
    this.fastcast.start();
  }

  /**
   * Applies a burst of pushes to the held documents.
   *
   * Patches for games outside the current window are dropped on the floor: the
   * topic carries every game in the league, and `rawEvents` holds only the ones
   * this board is tracking, so an unknown uid is the normal filter rather than an
   * error worth logging.
   */
  private onPatches(patches: Patch[]): void {
    let applied = 0;
    for (const patch of patches) {
      const target = splitPath(patch.path);
      if (target === null) continue;
      const event = this.rawEvents.get(target.uid);
      if (event === undefined) continue;
      if (applyPatch(event, target.segments, patch.op, patch.value)) applied += 1;
    }
    if (applied === 0) return;

    this.patchesApplied += applied;
    if (this.patchTimer !== null) return;
    this.patchTimer = setTimeout(() => {
      this.patchTimer = null;
      void this.rebuildFromPatches();
    }, PATCH_COALESCE_MS);
    this.patchTimer.unref?.();
  }

  /** Re-normalizes the patched documents and rescores, with no network at all. */
  private async rebuildFromPatches(): Promise<void> {
    const count = this.patchesApplied;
    this.patchesApplied = 0;
    try {
      const games = normalizeEvents([...this.rawEvents.values()], this.league);
      /*
       * Awaited, not fired and forgotten.
       *
       * Normalizing builds fresh objects every rebuild, so nothing carries over,
       * and enrichment resolving a microtask after `compose` publishes means it
       * never lands at all on this path. That costs the NFL its divisions, playoff
       * seeds and standings win percentage, which prominence and stakes are scored
       * from, on every push-driven rebuild until the next poll quietly repaired it.
       * The lookup is cached behind a TTL, so awaiting it is nearly always free.
       */
      await this.enrich?.(games);
      this.compose(games, Date.now(), ` push(${count})`);
    } catch (err) {
      // The next poll rebuilds from scratch regardless, so a bad burst costs one
      // rebuild rather than the board.
      console.error(
        `[${this.tag()}] rebuild from pushes failed: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  health() {
    return {
      ok: this.snapshot.error === null,
      updatedAt: this.snapshot.updatedAt,
      liveGames: this.snapshot.live.length,
      consecutiveFailures: this.consecutiveFailures,
      rateLimited: Date.now() < this.rateLimitedUntil,
      nextPollSeconds: Math.round(this.nextPollDelay() / 1000),
      error: this.snapshot.error,
    };
  }

  private tag(): string {
    return this.league.toUpperCase();
  }

  private async pollSchedule(): Promise<void> {
    if (DATES) return; // A pinned date is a replay; do not fetch a live schedule over it.
    try {
      const from = new Date();
      const to = new Date(Date.now() + SCHEDULE_DAYS * 24 * 60 * 60 * 1000);
      const { games, weekLabels } = await fetchScoreboard({
        league: this.league,
        groups: GROUPS,
        dates: `${yyyymmdd(from)}-${yyyymmdd(to)}`,
      });
      this.scheduled = games.filter((g) => g.state === "pre");
      this.weekLabels = weekLabels;
      await this.fetchByes();
      await this.enrich?.(this.scheduled);
      console.log(
        `[${this.tag()}] schedule: ${this.scheduled.length} upcoming over the next ${SCHEDULE_DAYS} days`,
      );
    } catch (err) {
      console.error(
        `[${this.tag()}] schedule failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      // Try again soon rather than waiting out the full interval. A failure on
      // startup otherwise leaves the planning list empty for ten minutes, which
      // looks exactly like a slate with no games in it.
      if (this.scheduled.length === 0) {
        setTimeout(() => void this.pollSchedule(), SCHEDULE_RETRY_MS);
      }
    }
  }

  /**
   * Byes for the NFL weeks the planning list reaches, the ones not already known.
   *
   * The regular season, and wild card weekend for the top seeds. The preseason
   * has none, and the later playoff rounds have nobody resting, only teams
   * knocked out. Best effort: a week without its byes still gets its heading.
   */
  private async fetchByes(): Promise<void> {
    if (this.league !== "nfl") return;
    for (const week of this.weekLabels.keys()) {
      /*
       * ESPN's scoreboard lists nobody on bye for wild card weekend (checked for
       * 2024 and 2025), but its standings mark the teams that clinched one, which
       * in 2025 was exactly Denver and Seattle. ESPN's mark rather than a rule of
       * our own about seeds, so a change to the playoff format needs nothing from
       * here. Asked again each time rather than kept, since a bye can be clinched
       * during the week before.
       */
      if (week === "3:1") {
        if (this.firstRoundByes) {
          try {
            this.byes.set(week, await this.firstRoundByes());
          } catch (err) {
            console.error(`[${this.tag()}] first-round byes failed: ${err instanceof Error ? err.message : err}`);
          }
        }
        continue;
      }
      if (this.byes.has(week) || !week.startsWith("2:")) continue;
      try {
        this.byes.set(week, await fetchByes(this.league, week));
      } catch (err) {
        console.error(`[${this.tag()}] byes for ${week} failed: ${err instanceof Error ? err.message : err}`);
      }
    }
  }

  /** Names and byes for the weeks in the planning list. */
  private weeksFor(upcoming: Game[]): Record<string, WeekInfo> {
    const out: Record<string, WeekInfo> = {};
    for (const game of upcoming) {
      const key = game.week;
      if (key === null || key in out) continue;
      const label = this.weekLabels.get(key);
      if (!label) continue;
      out[key] = {
        label,
        byes: this.byes.get(key) ?? [],
        byeLabel: key === "3:1" ? "first-round bye" : "bye",
      };
    }
    return out;
  }

  private async backfillLines(live: RawGame[]): Promise<void> {
    // Games that kicked off before this process started have no cached line, since
    // the scoreboard drops odds at kickoff. One summary call each, then never again.
    const missing = live
      .filter((g) => !this.ledger.isResolved(g.id))
      .slice(0, MAX_LINE_LOOKUPS_PER_POLL);
    for (const game of missing) {
      try {
        const line = await fetchPregameLine(this.league, game.id);
        if (line === null) {
          this.ledger.markUnavailable(game.id);
          continue;
        }
        this.ledger.recordLine(game.id, line);
        console.log(`[${this.tag()}] line ${game.shortName}: ${line.details ?? line.homeSpread}`);
      } catch (err) {
        this.ledger.markUnavailable(game.id);
        console.error(
          `[${this.tag()}] line ${game.shortName} failed: ${err instanceof Error ? err.message : err}`,
        );
      }
    }
  }

  private withScore(polled: RawGame, swingMovement: number): Game {
    // Scored, and shown, with the teams as they came into the game. See `GameLedger`.
    const raw = this.ledger.asAtKickoff(polled);
    // Finished games are scored as if the clock hit zero, which gives a fair
    // retrospective "how good was that one" number for the recap list.
    const period = raw.state === "post" ? Math.max(raw.period, 4) : raw.period;
    const clockSeconds = raw.state === "post" ? 0 : raw.clockSeconds;

    const line = this.ledger.line(raw.id);
    const breakdown = scoreGame({
      league: this.league,
      homeSpread: line?.homeSpread ?? raw.homeSpread,
      overUnder: line?.overUnder ?? raw.overUnder,
      period,
      clockSeconds,
      home: raw.home,
      away: raw.away,
      homeWinProb: raw.state === "post" ? null : raw.homeWinProb,
      conferenceGame: raw.conferenceGame,
      divisionGame: raw.divisionGame,
      startDate: raw.startDate,
      swingMovement,
      possessionTeamId: receivingNext(raw),
      network: raw.broadcast,
      isFinal: raw.state === "post",
      playoff: raw.playoff,
    });

    const game: Game = {
      ...raw,
      score: breakdown,
      anticipation: null,
      pregameSpread: line?.homeSpread ?? raw.homeSpread,
      pregameOdds: line?.details ?? raw.odds,
      tags: [],
    };
    game.tags = buildTags(game, breakdown);
    return game;
  }

  /**
   * The last line ESPN published, for an upcoming game it has briefly dropped.
   *
   * ESPN's scoreboard loses a game's odds for hours at a time: 49ers at Falcons
   * had none from 00:31 to 04:02 UTC on 2026-10-20, and its rating went from 70 to
   * 55 and back, because a game without a line is rated as one nobody can
   * price (Micah: "no line?"). The ledger already keeps the last one seen, so
   * that stands until ESPN publishes another.
   */
  private withLastLine(raw: RawGame): RawGame {
    if (raw.spread !== null) return raw;
    const line = this.ledger.line(raw.id);
    if (line === null) return raw;
    return {
      ...raw,
      homeSpread: line.homeSpread,
      spread: Math.abs(line.homeSpread),
      overUnder: raw.overUnder ?? line.overUnder,
      odds: raw.odds ?? line.details,
    };
  }

  private withAnticipation(pregame: RawGame): Game {
    const raw = this.withLastLine(pregame);
    return {
      ...raw,
      score: null,
      tags: [],
      pregameSpread: raw.homeSpread,
      pregameOdds: raw.odds,
      anticipation: anticipationScore({
        league: this.league,
        spread: raw.spread,
        overUnder: raw.overUnder,
        home: raw.home,
        away: raw.away,
        network: raw.broadcast,
        conferenceGame: raw.conferenceGame,
        divisionGame: raw.divisionGame,
        startDate: raw.startDate,
        playoff: raw.playoff,
      }),
    };
  }

  private async poll(): Promise<void> {
    if (Date.now() < this.rateLimitedUntil) {
      console.log(`[${this.tag()}] poll skipped, still inside the rate-limit hold`);
      return;
    }
    this.polling = true;
    this.lastPollAt = Date.now();
    try {
      const { season, week, events } = await fetchScoreboard({
        league: this.league,
        groups: GROUPS,
        dates: DATES ?? liveDateRange(),
      });
      const now = Date.now();

      /*
       * Replaced, but never rewound.
       *
       * The scoreboard lags the push feed, so replacing wholesale meant every poll
       * rolled the board back to whatever REST happened to know. Measured on a live
       * slate: six scores went backwards in ninety seconds, 27-21, 23-17, 20-14,
       * and one clock jumped from three seconds remaining to 723, all of it at
       * thirty-second intervals, which is the poll.
       *
       * So a polled document is taken unless it is demonstrably behind the one
       * already held. Game state only moves one way: periods climb, the clock falls
       * within a period, points never drop. Anything failing that is stale and the
       * patched document stands, and as soon as REST catches up it is accepted
       * again, which is what keeps the poll able to heal a missed patch. Points do
       * drop, when a score is taken off the board, and pushes can be wrong by
       * minutes; `isBehind` has the limits on this rule.
       */
      const fresh = new Map<string, any>();
      let rewound = 0;
      for (const event of events) {
        if (typeof event?.uid !== "string") continue;
        const held = this.rawEvents.get(event.uid);
        if (held !== undefined && isBehind(event, held)) {
          // Held for progress, but the poll still decides the market fields.
          fresh.set(event.uid, withPolledMarket(held, event));
          rewound += 1;
        } else {
          // Logged when the poll overrules a pushed document that looked further on,
          // which the guard used to refuse. How often it happens is worth knowing.
          if (held !== undefined) {
            const was = progressOf(held);
            const now = progressOf(event);
            if (elapsedOf(was) > elapsedOf(now) + 2 || was.points > now.points) {
              console.log(
                `[${this.tag()}] ${event.shortName ?? event.uid}: took the poll ` +
                  `(Q${now.period} ${now.clock}s, ${now.points} pts) over the push ` +
                  `(Q${was.period} ${was.clock}s, ${was.points} pts)`,
              );
            }
          }
          fresh.set(event.uid, event);
        }
      }
      this.rawEvents = fresh;
      if (rewound > 0) {
        console.log(`[${this.tag()}] kept ${rewound} pushed game(s) the poll would have rewound`);
      }
      this.season = season;
      this.week = week;

      /*
       * Normalized back out of the merged map, not out of the fetch.
       *
       * Composing from `events` undid the guard for a frame. The held document
       * was kept as the base the next push would build on, so the rewind no
       * longer stuck, but the board still published the stale REST view until
       * that push landed a second or two later. Reading back through the map
       * means the poll scores exactly the documents it decided to keep, and the
       * two paths into `compose` start from the same place.
       */
      const games = normalizeEvents([...this.rawEvents.values()], this.league);
      await this.enrich?.(games);

      // Every line seen while a game is still pregame, the last one winning; the
      // scoreboard stops carrying odds the moment it kicks off. The schedule goes
      // first because its fetch is the older of the two.
      for (const raw of this.scheduled) this.ledger.observe(raw);
      for (const raw of games) this.ledger.observe(raw);
      // Finished games need the line too, so the recap can answer "did that go as
      // expected". A game that started and ended between two polls was never seen
      // live, so it would otherwise have no line at all.
      await this.backfillLines(
        games.filter(
          (g) =>
            g.state === "in" ||
            (g.state === "post" && now - Date.parse(g.startDate) < RECENT_WINDOW_MS),
        ),
      );

      this.compose(games, now);
      this.consecutiveFailures = 0;
    } catch (err) {
      this.consecutiveFailures += 1;
      if (err instanceof RateLimitError) {
        const wait = (err.retryAfterSeconds ?? 300) * 1000;
        this.rateLimitedUntil = Date.now() + Math.min(wait, MAX_BACKOFF_MS);
        console.error(`[${this.tag()}] rate limited, holding off ${Math.round(wait / 1000)}s`);
      }
      const message = err instanceof Error ? err.message : String(err);
      this.snapshot = { ...this.snapshot, error: message };
      console.error(
        `[${this.tag()}] poll failed (${this.consecutiveFailures} in a row): ${message}`,
      );
    } finally {
      this.polling = false;
    }
  }

  /**
   * Builds a snapshot from normalized games and publishes it.
   *
   * Shared by the REST poll and the push feed, so a pushed update is scored by
   * exactly the same code as a polled one rather than by a parallel path that
   * could drift. Deliberately does no network: the push path runs this on every
   * burst, and a line lookup or standings refresh in here would turn a websocket
   * message into an outbound request.
   */
  /**
   * Fills a missing situation from the last one seen, within limits.
   *
   * The score is what guards it, and it turns out to guard it precisely.
   *
   * Everything that legitimately ends a possession on a dead ball also changes the
   * score: a touchdown, the extra point after it, a field goal. So the held
   * situation is dropped exactly when it stops being true, and the diagram
   * correctly shows nothing through the kick and the kickoff that follow. What
   * survives the guard is the case the diagram should survive: a timeout, where
   * the ball is spotted and it is still second and seven, and the seconds between
   * snaps of a drive that is still going.
   *
   * A punt is the one thing that slips through, since it changes possession
   * without changing the score. It costs a second or two of a stale down before
   * the receiving team's situation arrives, which is a better trade than the
   * flicker: a board that blinks its field diagram out several times a drive
   * trains you to stop looking at it.
   */
  private carrySituation(games: RawGame[], now: number): void {
    for (const game of games) {
      if (game.state !== "in") continue;

      /*
       * A win probability the scoreboard says cannot be true is thrown away, along
       * with anything held for this game, because the reason it is wrong is that
       * the score moved underneath it.
       *
       * Seen live: Ohio State led Texas 20-3 with ten seconds of the half left and
       * ESPN published 0.4701 for Texas, having published 0.2062 a play earlier at
       * 13-3 and 0.0961 a moment later. The half then ended, nothing refreshed, and
       * the board showed that game at 53.8 for three minutes on the strength of one
       * bad frame. Dropping it rather than carrying anything lets the margin curve
       * answer, which is the one thing that is definitely current.
       */
      if (game.homeWinProb !== null) {
        const deficit = Math.abs(game.home.score - game.away.score);
        const trailing =
          game.home.score < game.away.score ? game.homeWinProb : 1 - game.homeWinProb;
        if (deficit >= IMPLAUSIBLE_DEFICIT && trailing > IMPLAUSIBLE_WIN_PROB) {
          console.log(
            `[${this.tag()}] dropped an impossible win probability for ${game.shortName}: ` +
              `trailing by ${deficit} at ${(trailing * 100).toFixed(1)}%`,
          );
          game.homeWinProb = null;
          this.lastWinProb.delete(game.id);
        }
      }

      /* Win probability first and separately: ESPN drops it on its own, with the
         rest of the situation still present, in about one live sample in eleven. */
      const atScore = `${game.away.score}-${game.home.score}`;
      if (game.homeWinProb !== null) {
        this.lastWinProb.set(game.id, { at: now, value: game.homeWinProb, score: atScore });
      } else {
        const held = this.lastWinProb.get(game.id);
        /*
         * Held until something makes it wrong, and what makes it wrong is the
         * scoreboard rather than the clock.
         *
         * Measured over 233 gaps: the score changed during 8 of them. The other
         * 225 were the feed going quiet with nothing happening, and a carried
         * value stayed perfectly good throughout. A ninety-second timeout was
         * therefore firing on most gaps, whose median length is 121 seconds, to
         * guard against a risk present in 3% of them, and every time it fired the
         * rating jumped: `tension` falls back to a margin curve that disagrees
         * with the probability one violently, by a median of 2.1 points and as
         * much as 20.8.
         */
        if (held && held.score !== atScore) {
          this.lastWinProb.delete(game.id);
        } else if (held && now - held.at <= WIN_PROB_CARRY_MS) {
          game.homeWinProb = held.value;
        }
      }

      const score = `${game.away.score}-${game.home.score}`;
      /*
       * Whether the situation is here, asked of the situation itself.
       *
       * This used to ask whether a win probability or a last play had arrived, on
       * the reasoning that their presence proved the block was real and so a
       * missing down was real too. Measured against a live slate, that is simply
       * false: across 600 samples of fifteen games the field diagram was absent
       * 27% of the time, and in *every* one of those samples `down` and
       * `possession` were missing while `lastPlay` and the win probability were
       * both still there. The old test could therefore never fire on the case it
       * most needed to, and the diagram flickered out mid-drive, between snaps,
       * and through every timeout.
       */
      const present =
        game.down !== null && game.distance !== null && game.possessionTeamId !== null;

      if (present) {
        this.lastSituation.set(game.id, {
          at: now,
          score,
          homeWinProb: game.homeWinProb,
          possessionTeamId: game.possessionTeamId,
          downDistance: game.downDistance,
          isRedZone: game.isRedZone,
          lastPlay: game.lastPlay,
          yardLine: game.yardLine,
          down: game.down,
          distance: game.distance,
          driveStart: game.driveStart,
        });
        continue;
      }

      const held = this.lastSituation.get(game.id);
      if (!held || held.score !== score || now - held.at > SITUATION_CARRY_MS) continue;
      game.homeWinProb = held.homeWinProb;
      game.possessionTeamId = held.possessionTeamId;
      game.downDistance = held.downDistance;
      game.isRedZone = held.isRedZone;
      game.lastPlay = held.lastPlay;
      game.yardLine = held.yardLine;
      game.down = held.down;
      game.distance = held.distance;
      game.driveStart = held.driveStart;
    }
  }

  /**
   * Says so when a live game stops changing, and says so again when it restarts.
   *
   * The pair matters more than the warning: a game that resumes was a stoppage and
   * this is a false positive, while one that never resumes is the fault worth
   * chasing. Without both halves the log cannot tell them apart.
   */
  /**
   * Keeps a clock that has run faster than time can make it.
   *
   * A game clock cannot fall by more than the time that has passed. Oregon at USC
   * read 12:41, then 1:27 twenty seconds later, then 12:41 again, and the 1:27 was
   * scored as the last two minutes of a tie game: it put the rating up eleven
   * points and sent a "getting good" alert about a game with thirteen minutes to
   * play. Twelve of these between 2026-09-12 and 2026-09-29, every one gone within
   * a couple of minutes.
   *
   * Held rather than dropped, and only for a while: a clock that stays where it
   * jumped to for ninety seconds is taken, since being wrong about a real jump for
   * longer than that would be worse than the blip.
   */
  private holdImpossibleClocks(games: RawGame[], now: number): void {
    const live = new Set<string>();
    for (const game of games) {
      if (game.state !== "in") continue;
      live.add(game.id);
      const seen = this.clocks.get(game.id);
      // 0:00 is taken straight away: the end of a period is real, and a board that
      // lags it misses halftime.
      if (
        seen !== undefined &&
        seen.period === game.period &&
        game.clockSeconds < seen.seconds &&
        game.clockSeconds > 0
      ) {
        const ran = (now - seen.since) / 1000;
        if (seen.seconds - game.clockSeconds > ran + CLOCK_SLACK_SECONDS) {
          if (seen.doubtedSince === 0) {
            seen.doubtedSince = now;
            console.log(
              `[${this.tag()}] ${game.shortName}: clock ${seen.clock} -> ${game.clock} ` +
                `in ${Math.round(ran)}s, holding ${seen.clock}`,
            );
          }
          if (now - seen.doubtedSince < CLOCK_DOUBT_MS) {
            game.clock = seen.clock;
            game.clockSeconds = seen.seconds;
            continue;
          }
        }
      }
      if (seen === undefined || seen.period !== game.period || seen.seconds !== game.clockSeconds) {
        this.clocks.set(game.id, {
          period: game.period,
          seconds: game.clockSeconds,
          clock: game.clock,
          since: now,
          doubtedSince: 0,
        });
      } else {
        seen.doubtedSince = 0;
      }
    }
    for (const id of [...this.clocks.keys()]) {
      if (!live.has(id)) this.clocks.delete(id);
    }
  }

  private reportStalledGames(games: RawGame[], now: number): void {
    const live = new Set<string>();
    for (const raw of games) {
      if (raw.state !== "in") continue;
      live.add(raw.id);
      const signature = `${raw.period}|${raw.clockSeconds}|${raw.away.score}-${raw.home.score}`;
      const held = this.lastMoved.get(raw.id);
      if (held === undefined || held.signature !== signature) {
        if (held !== undefined && held.warnedAt > 0) {
          const stalled = Math.round((now - held.at) / 60000);
          console.log(`[${this.tag()}] ${raw.shortName} moved again after ${stalled}m stopped`);
        }
        this.lastMoved.set(raw.id, { at: now, signature, warnedAt: 0 });
        continue;
      }
      const stopped = now - held.at;
      if (stopped < STALLED_AFTER_MS) continue;
      // Repeated on an interval rather than once, so the log says how long it went
      // on even if the run that started it has scrolled away.
      if (held.warnedAt > 0 && now - held.warnedAt < STALLED_AFTER_MS) continue;
      held.warnedAt = now;
      console.log(
        `[${this.tag()}] ${raw.shortName} has not moved for ${Math.round(stopped / 60000)}m: ` +
          `${raw.away.score}-${raw.home.score} Q${raw.period} ${raw.clock}, state ${raw.state}`,
      );
    }
    for (const id of [...this.lastMoved.keys()]) {
      if (!live.has(id)) this.lastMoved.delete(id);
    }
  }

  private compose(games: RawGame[], now: number, note = ""): void {
    for (const raw of games) this.ledger.observe(raw);
    this.holdImpossibleClocks(games, now);
    this.carrySituation(games, now);
    for (const raw of games) {
      if (raw.state === "in") this.swings.record(raw.id, raw.homeWinProb, now);
    }
    this.swings.prune(now);

    this.reportStalledGames(games, now);

    /* Once final, final. See `finished`: the push feed keeps a finished game alive
       for a poll interval at a time, and the board flaps it between the hero slot
       and the recap. */
    for (const raw of games) {
      // The period check bounds the latch. A real final has played four quarters,
      // so requiring that means a spurious `post` in the second cannot pin a live
      // game as finished for the life of the process, which is the one way this
      // guard could do more damage than the flap it prevents.
      if (raw.state === "post" && raw.period >= 4) this.finished.add(raw.id);
      else if (this.finished.has(raw.id)) {
        raw.state = "post";
        raw.homeWinProb = null;
      }
    }

    /*
     * ESPN moves a game out of `pre` before a snap is played, for a weather delay
     * or a long pregame, and such a game reads as 0-0 in period 0. That is not
     * live, and left in the live list it does not merely appear, it *leads*: a
     * scoreless game is maximally close, so it scores tension 1.00 and takes the
     * hero slot. Observed doing exactly that, recommending a delayed game as the
     * best thing on. A period is the evidence that football has been played.
     */
    const started = (g: RawGame) => g.state === "in" && g.period >= 1;
    const live = games
      .filter(started)
      .map((g) => this.withScore(g, this.swings.movement(g.id, now)))
      .sort((a, b) => (b.score?.total ?? 0) - (a.score?.total ?? 0));

    // Prefer the forward-looking fetch, falling back to whatever the current
    // week's board happens to carry. Games that have left `pre` without starting
    // are folded in here, since "has not kicked off yet" is exactly what they are
    // and dropping them would make a delayed game vanish from the board entirely.
    const notStarted = games.filter((g) => g.state === "in" && g.period < 1);
    const upcomingSource = [
      ...(this.scheduled.length > 0 ? this.scheduled : games.filter((g) => g.state === "pre")),
      ...notStarted,
    ];
    const seen = new Set([...live, ...games.filter((g) => g.state === "post")].map((g) => g.id));
    const upcoming = capPerDay(
      upcomingSource
        .filter((g) => !seen.has(g.id))
        .map((g) => this.withAnticipation(g))
        .sort((a, b) => (b.anticipation ?? 0) - (a.anticipation ?? 0)),
    );

    const recent = games
      .filter((g) => g.state === "post" && now - Date.parse(g.startDate) < RECENT_WINDOW_MS)
      // Swing as it stood at the final whistle. Read live, the window drains over
      // the next fifteen minutes and the recap rating falls with it.
      .map((g) => this.withScore(g, this.ledger.finalSwing(g.id, this.swings.movement(g.id, now))))
      /*
       * Every game in the window, not the best twelve. The cap is from before the
       * recap had an expander; since then the board shows six and the expander
       * the rest, so the cap only made games vanish. On 2026-10-17 the twelfth
       * college game rated 57.5, and Alabama at Tennessee, a 16-point game rated
       * 18 at the end, was nowhere on the board half an hour after it finished
       * (Micah: "am i stupid or is the tennessee gaem not on the board").
       */
      .sort((a, b) => (b.score?.total ?? 0) - (a.score?.total ?? 0));

    this.snapshot = {
    league: this.league,
    updatedAt: new Date(now).toISOString(),
    season: this.season,
    week: this.week,
    // Live games too, since the week the board is in heads the live games.
    weeks: this.weeksFor([...live, ...upcoming]),
    live,
    upcoming,
    recent,
    market: null,
    build: null,
    error: null,
    };
    // After the snapshot is in place, so anything reading it sees the new one.
    try {
    this.onSnapshot?.(this.snapshot);
    } catch (err) {
    console.error(`[${this.tag()}] snapshot hook failed: ${err instanceof Error ? err.message : err}`);
    }
    console.log(
    `[${this.tag()}] ${new Date(now).toLocaleTimeString()}${note} live=${live.length} upcoming=${upcoming.length} recent=${recent.length}` +
      (live[0] ? ` top="${live[0].shortName}" ${live[0].score?.total}` : ""),
    );
  }

  /**
   * Adaptive cadence. Polling every 30 seconds around the clock is ~3k requests a
   * day against an undocumented endpoint for no benefit, since outside game windows
   * nothing changes. Fast while games are live, slow when they are not, and it wakes
   * up just after the next kickoff so a game is never missed by more than a poll.
   */
  private nextPollDelay(): number {
    const now = Date.now();
    if (now < this.rateLimitedUntil) return this.rateLimitedUntil - now;
    if (this.consecutiveFailures > 0) {
      return Math.min(POLL_MS * 2 ** this.consecutiveFailures, MAX_BACKOFF_MS);
    }
    if (this.snapshot.live.length > 0) return POLL_MS;

    const nextKickoff = this.scheduled
      .map((g) => Date.parse(g.startDate))
      .filter((t) => Number.isFinite(t) && t > now)
      .sort((a, b) => a - b)[0];
    if (nextKickoff !== undefined) {
      // Land just after kickoff rather than up to a full idle period late.
      const untilKickoff = nextKickoff - now + 15_000;
      return Math.max(POLL_MS, Math.min(IDLE_POLL_MS, untilKickoff));
    }
    return IDLE_POLL_MS;
  }

  private async pollLoop(): Promise<void> {
    await this.poll();
    const delay = this.nextPollDelay();
    console.log(`[${this.tag()}] next poll in ${Math.round(delay / 1000)}s`);
    setTimeout(() => void this.pollLoop(), delay);
  }
}
