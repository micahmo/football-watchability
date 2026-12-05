import type { Game, League, ScoreBreakdown, ScoreComponents, TeamSide } from "../shared/types.js";
import { CFB_WEIGHTS, UPSET_PROMINENCE_BASE, WEIGHTS, combine, weightsFor } from "../shared/weights.js";
import { prominenceScore } from "./prominence.js";

const PERIOD_SECONDS = 900;
const REGULATION_SECONDS = 3600;
/** Rank we assign to unranked teams so rank math stays continuous. */
const UNRANKED = 40;

const clamp = (n: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, n));

/** 0 at kickoff, 1 at the end of regulation. Overtime pins to 1. */
export function gameProgress(period: number, clockSeconds: number): number {
  if (period <= 0) return 0;
  if (period > 4) return 1;
  const elapsed = (period - 1) * PERIOD_SECONDS + (PERIOD_SECONDS - clockSeconds);
  return clamp(elapsed / REGULATION_SECONDS);
}

export function secondsRemaining(period: number, clockSeconds: number): number {
  if (period > 4) return 0;
  return clamp(REGULATION_SECONDS * (1 - gameProgress(period, clockSeconds)), 0, REGULATION_SECONDS);
}

/** 1.0 at a coin flip, 0 when the result is decided. */
export function tensionFromWinProb(winProb: number): number {
  return clamp(1 - 2 * Math.abs(winProb - 0.5));
}

/**
 * Fallback for games ESPN has no win probability on (no play-by-play, halftime).
 * The margin that matters shrinks as the clock runs out: 10 points is nothing in
 * the first quarter and nearly over with two minutes left.
 */
export function tensionFromMargin(margin: number, secsLeft: number): number {
  const scale = 4 + 0.005 * secsLeft;
  return clamp(Math.exp(-Math.pow(Math.abs(margin) / scale, 2)));
}

/**
 * How far the scoreboard is allowed to overrule ESPN's win probability.
 *
 * Win probability answers "who will win", and when it is lopsided it writes off a
 * game a viewer would not: North Carolina trailed Clemson by one with 1:54 left,
 * Clemson had the ball, ESPN said 92%, and the board rated it 45. Texas Tech
 * trailed Houston by one with 8:47 left at 89% and rated 38. A tie in the fourth
 * rated 20 because the line had made one side a heavy favorite. So the margin
 * sets a floor under tension, at this share of what the margin alone would say.
 *
 * A floor rather than a blend, and less than the full margin reading. A blend
 * lifted games that were already right: Indianapolis tied with Kansas City at
 * 5:37 was called right at 76 and a blend put it at 82 to 85. A floor only acts
 * where ESPN is far below the scoreboard, and 0.8 of the margin lands close to
 * every verdict on record, including that one.
 *
 * Second half only. Early on the margin cannot tell a mismatch from a close game,
 * which is exactly what ESPN's number knows: from kickoff, a 34.5-point favorite
 * leading 10-7 in the second quarter went from 19 to 43. It fades in over the
 * first five minutes of the third quarter rather than switching on at halftime,
 * so a close game does not jump twenty points with nobody on the field.
 */
const MARGIN_FLOOR = 0.8;
/**
 * How much of the margin curve stands in for ESPN's win probability while ESPN has
 * none, in the first half; from the third quarter the margin floor above is used.
 *
 * ESPN drops the probability for a few minutes after most scores (median gap 192
 * seconds in October) and at halftime, and the margin curve on its own reads games
 * as much closer than ESPN does: 0.39 closer at the median in the first quarter,
 * 0.24 in the second, about even after halftime. So a rating rose through every gap
 * and fell back when ESPN returned, by 5 points or more 225 times in October, and
 * Bills at Rams went 97, 91, 97 with five seconds left (2026-10-12: "why'd it go
 * down?"). Scaled to what the margin is allowed to say with ESPN present, plus
 * this share in the first half, those drops fall to 41 and the mean jump on ESPN's
 * return from 3.3 points to 1.6 in the first half and from 3.0 to 2.1 in the
 * second, where what is left mostly moves up to meet ESPN rather than down. 0.6 is
 * the share that fits ESPN's own number best in the first half; 0.5 and 0.7 were
 * tried and did no better between them.
 */
const MISSING_WIN_PROB_SHARE = 0.6;
const MARGIN_FLOOR_RAMP_SECONDS = 300;

function marginFloorShare(progress: number): number {
  const half = REGULATION_SECONDS / 2;
  return MARGIN_FLOOR * clamp(((progress * REGULATION_SECONDS) - half) / MARGIN_FLOOR_RAMP_SECONDS);
}

/**
 * Closeness of a finished game. This asks "was that a good one" rather than
 * "can it still change", so it is far more forgiving than the live curve: at
 * 0:00 the live curve writes off any two-score game, but a seven-point final
 * is usually a game worth having watched.
 */
export function tensionFromFinalMargin(margin: number): number {
  return clamp(Math.exp(-Math.pow(Math.abs(margin) / 9, 2)));
}

/**
 * How much of a contest this still is, for scaling prominence by.
 *
 * Prominence says how much of the country cares about the fixture, and on its own
 * it is flat: Ohio State at Texas contributed the same from 0-0 to 20-3, which is
 * at once too generous to a corpse and too stingy to a live marquee game. Raising
 * the weight alone fixes the second and worsens the first, which is exactly what
 * happened when `draw` went to 0.25: a 33-20 Miami game with a tension of 0.04
 * was still rated 28 on its badge alone.
 *
 * Deliberately time-independent, and this is the whole reason it is not
 * `tensionFromMargin`. That curve asks "can this still change" and so collapses
 * for a close game in its final seconds, which is the one moment prominence
 * should be worth most: reusing it cost the best game on record a point of its
 * rating while barely touching the blowout. This asks only "is this a contest",
 * and a three-point game is a contest whether there is a quarter left or a snap.
 *
 * The floor is not zero because a blowout between two famous teams is still on in
 * a lot of rooms. At a margin of 13 this returns 0.38, at 20 it is 0.31, and by 28
 * it has bottomed out at the floor.
 */
function stillAContest(input: ScoreInputs): number {
  if (input.isFinal === true) return 1;
  const margin = Math.abs(input.home.score - input.away.score);
  return CONTEST_FLOOR + (1 - CONTEST_FLOOR) * Math.exp(-Math.pow(margin / CONTEST_SCALE, 2));
}

/**
 * Being tied in the first quarter is not exciting. Being tied with two minutes
 * left is the whole point, so tension is weighted heavily toward the end.
 *
 * The exponent was squared and is now 1.3, which lifts the middle of a game and
 * leaves both ends where they were. Squaring multiplied the third quarter by
 * 0.51, so a genuinely close one read about 31 out of 100 and the board called it
 * "best of what is on". At 1.3 the same quarter is multiplied by 0.63 and the
 * median one-score game there reads 35.6.
 *
 * Deliberately the exponent and not the floor. Raising the floor was tried first
 * and inflates kickoff, which is where nothing has happened yet and the rating
 * should be low: `tensionFromMargin` returns 1.0 at 0-0 with a full hour left, so
 * every game would have opened nine points higher for no reason. The floor keeps
 * kickoff at 23.9 against 23.5, and the last six minutes at 57.7 against 57.5,
 * while the third quarter gains four points. Alert volume is untouched, since
 * alerts fire on late peaks and those are unchanged: on the measured corpus the
 * same five games cross `HERO` and the same one crosses `CLASSIC`.
 */
function latenessWeight(progress: number): number {
  return 0.2 + 0.8 * Math.pow(progress, 1.3);
}

/**
 * How far win probability ranged in the last quarter of an hour, normalized.
 *
 * Half the probability space is a full swing: a game that has gone from 30% to 80%
 * has changed hands in a way worth switching for, and the `RECENT SWINGS` tag sits
 * at 0.6 of that, so thirty points of travel. A close game whose probability
 * wanders a few points a play no longer reaches it, which is the point: wandering
 * is what close games do, and `tension` already says a game is close.
 */
export function swingScore(range: number): number {
  return clamp(range / 0.5);
}

/** Endgame drama lives inside the final five minutes of regulation. */
const CLUTCH_WINDOW_SECONDS = 300;
/** Below this, a two-score game has run out of possessions rather than clock. */
const CLUTCH_TWO_SCORE_SECONDS = 180;

export interface ClutchInputs {
  period: number;
  clockSeconds: number;
  margin: number;
  possessionTeamId: string | null;
  /** Team id currently ahead, or null if tied. */
  leaderTeamId: string | null;
}

/**
 * Win probability answers "who will win", which is not the same question as
 * "is something about to happen". A team down five with the ball and thirty
 * seconds left has a terrible win probability and is the most watchable thing
 * on television. This term exists to catch exactly that case.
 */
export function clutchScore(i: ClutchInputs): number {
  const inOvertime = i.period > 4;
  const secsLeft = secondsRemaining(i.period, i.clockSeconds);
  if (!inOvertime && (i.period < 4 || secsLeft > CLUTCH_WINDOW_SECONDS)) return 0;

  /*
   * A two-score game counts, but only while two scores are still possible.
   *
   * The band was flat, so a thirteen-point game scored *more* as the clock ran
   * out, which is backwards: it is alive with eight minutes left and over with
   * two. Miami at Wake Forest sat at 28 on a 13-point lead with 2:00 to play,
   * above Houston at Texas Tech on eight points with 6:43 left, which was plainly
   * the better watch.
   *
   * Overtime is exempt. There is no clock to run out of and every snap decides
   * something, which is what the block below already says about urgency.
   */
  const twoScoresPossible = inOvertime || secsLeft >= CLUTCH_TWO_SCORE_SECONDS;
  const marginFactor = i.margin <= 8 ? 1 : i.margin <= 16 && twoScoresPossible ? 0.45 : 0;
  if (marginFactor === 0) return 0;

  // Every overtime snap is decisive, so urgency is already maxed.
  if (inOvertime) return marginFactor;

  const urgency = clamp(1 - secsLeft / CLUTCH_WINDOW_SECONDS);

  // Who has the ball is the difference between a comeback attempt and a team
  // kneeling out the clock. The leader holding it is still tense (the trailing
  // side needs a stop), so this discounts rather than erases, which also keeps
  // the board from lurching every time possession changes.
  let possessionFactor = 0.8;
  if (i.possessionTeamId !== null) {
    if (i.leaderTeamId === null) possessionFactor = 1;
    else possessionFactor = i.possessionTeamId === i.leaderTeamId ? 0.6 : 1;
  }

  return clamp(marginFactor * urgency * possessionFactor);
}

function rankOf(team: TeamSide): number {
  return team.rank ?? UNRANKED;
}

/** A full .500 gap in win percentage is treated as a maximal mismatch. */
const MAX_RECORD_GAP = 0.5;

/**
 * The NFL has no poll, so record stands in for the rank gap.
 *
 * The closing line already prices records in, so this is not a second prediction.
 * It is the same narrative allowance the college model makes for rank: a winless
 * team beating an unbeaten one is a story even when the spread was close.
 */
export function recordUpsetScore(home: TeamSide, away: TeamSide, progress: number): number {
  if (home.winPct === null || away.winPct === null) return 0;
  const [underdog, favorite] =
    home.winPct < away.winPct ? [home, away] : [away, home];
  const gap = Math.abs(home.winPct - away.winPct);
  if (gap === 0) return 0;

  const lead = underdog.score - favorite.score;
  let position: number;
  if (lead > 0) position = 1;
  else if (lead === 0) position = 0.8;
  else if (lead >= -8) position = 0.55;
  else if (lead >= -16) position = 0.2;
  else return 0;

  return clamp((gap / MAX_RECORD_GAP) * (0.4 + 0.6 * progress) * position);
}

/** Rewards the lower-ranked team hanging with or beating the higher-ranked one. */
export function upsetScore(home: TeamSide, away: TeamSide, progress: number): number {
  const hr = rankOf(home);
  const ar = rankOf(away);
  if (hr === UNRANKED && ar === UNRANKED) return 0;

  const [underdog, favorite] = hr > ar ? [home, away] : [away, home];
  const gap = Math.abs(hr - ar);
  const lead = underdog.score - favorite.score;

  // Hanging around counts. An unranked team within a score of a top-15 team in
  // the fourth quarter is an upset in progress whether or not they lead yet,
  // and the game is worth watching either way.
  let position: number;
  if (lead > 0) position = 1;
  else if (lead === 0) position = 0.8;
  else if (lead >= -8) position = 0.55;
  else if (lead >= -16) position = 0.2;
  else return 0;

  const gapWeight = clamp(gap / 25);
  return clamp(gapWeight * (0.4 + 0.6 * progress) * position);
}

/** In the playoff field, as a seed. */
function inPlayoffField(seed: number | null): boolean {
  return seed !== null && seed > 0 && seed <= 7;
}

/**
 * What the game means beyond itself. College has polls and conference play; the
 * NFL has divisions and playoff seeding, which are the closer analogue of stakes
 * than any record comparison would be.
 */
export function stakesScore(
  league: League,
  home: TeamSide,
  away: TeamSide,
  conferenceGame: boolean,
  divisionGame: boolean,
): number {
  if (league === "nfl") {
    let s = 0;
    // Division games swing the tiebreakers that decide the division.
    if (divisionGame) s += 0.45;
    const contenders = [home, away].filter((t) => inPlayoffField(t.playoffSeed)).length;
    if (contenders === 2) s += 0.4;
    else if (contenders === 1) s += 0.15;
    const winning = [home, away].filter((t) => (t.winPct ?? 0) > 0.5).length;
    if (winning === 2) s += 0.15;
    return clamp(s);
  }

  const hr = rankOf(home);
  const ar = rankOf(away);
  let s = 0;
  if (hr <= 25 && ar <= 25) s += 0.5;
  else if (hr <= 25 || ar <= 25) s += 0.2;
  if (hr <= 10 && ar <= 10) s += 0.3;
  if (conferenceGame) s += 0.2;
  return clamp(s);
}

/** A 45-38 track meet is worth watching even when it is not especially close. */
/**
 * Expected final points, as a 0..1 rating.
 *
 * Dividing points so far by elapsed fraction alone is wildly unstable early: two
 * touchdowns in the first seven minutes projects a 113-point game. So the observed
 * rate is shrunk toward a prior, which is the pregame over/under when we have one,
 * weighted by how much of the game has actually been played.
 */
/**
 * Scoring expectations differ by league, so the pace term has to be normalized
 * against each one. College totals run roughly 43 to 67; NFL totals run roughly
 * 38 to 52. Scoring both on the college scale means no NFL game can ever clear
 * 0.38 on pace, which is a penalty for being the NFL rather than a judgment
 * about the game.
 */
const PACE_SCALE: Record<League, { floor: number; span: number; typical: number }> = {
  cfb: { floor: 35, span: 35, typical: 55 },
  nfl: { floor: 28, span: 26, typical: 45 },
};

/**
 * Where this game's scoring is heading, in points.
 *
 * Blends the pregame expectation with what has actually happened, weighted by how
 * much game has been played, so an early flurry does not read as a shootout and a
 * finished game is simply its own final total. Exposed separately from `paceScore`
 * because that one clamps, and the clamp destroys exactly the information the
 * shootout tag needs: the NFL scale saturates at 54 points, which 15% of NFL games
 * clear, so no threshold on the clamped value can be selective there.
 */
export function projectedTotal(
  league: League,
  totalPoints: number,
  progress: number,
  overUnder: number | null = null,
): number {
  const { typical } = PACE_SCALE[league];
  const prior = overUnder ?? typical;
  if (progress < 0.08) return prior;
  const observed = totalPoints / progress;
  /*
   * Weighted by progress *squared*, not progress.
   *
   * `total / progress` is a linear extrapolation and it is violent early: Weber
   * State at Colorado sat 14-7 seven minutes into the first quarter, an ordinary
   * score, and twenty-one points at 13% of the game implies a hundred and sixty.
   * Weighted linearly that dragged the projection to 68.8 and called it a shootout.
   * Squaring makes early evidence count for almost nothing and lets it take over as
   * the game actually happens.
   *
   * It leaves finished games exactly where they were, since the weight is one at
   * full time either way, so the thresholds calibrated against 315 finals still
   * hold. Only the live path changes, which is the only place the fault was.
   */
  const trust = progress * progress;
  return prior * (1 - trust) + observed * trust;
}

export function paceScore(
  league: League,
  totalPoints: number,
  progress: number,
  overUnder: number | null = null,
): number {
  const { floor, span } = PACE_SCALE[league];
  return clamp((projectedTotal(league, totalPoints, progress, overUnder) - floor) / span);
}

/**
 * How far ahead of the closing line's *pace* the underdog is running.
 *
 * This is the honest measure of surprise. Rank gap cannot distinguish a 27.5-point
 * mismatch from a 3-point coin flip, and both can read as "ranked versus unranked".
 *
 * The comparison is against the spread pro-rated by how much game has been played,
 * not against the whole number. A spread is a full-game prediction, so measuring a
 * kickoff against it made every big underdog maximally surprising before a snap:
 * Norfolk State, 46.5-point underdogs at Virginia, scored 0.46 at 0-0 in the first
 * quarter and carried an UPSET ALERT tag into a game where nothing had happened.
 * Being level is only remarkable relative to how long you have managed it, which is
 * what the pro-rating says and what a viewer actually feels.
 *
 * The lateness factor stays on top of that, so the same gap earns more as the game
 * runs out of time to correct itself. It is what keeps a genuinely early upset,
 * a big underdog two touchdowns *up* in the first quarter, scoring well without
 * letting a merely scoreless opening do the same.
 */
export function marketUpsetScore(
  homeSpread: number,
  home: TeamSide,
  away: TeamSide,
  progress: number,
): number {
  const fullGameSpread = Math.abs(homeSpread);
  if (fullGameSpread === 0) return 0;

  const homeIsUnderdog = homeSpread > 0;
  const underdog = homeIsUnderdog ? home : away;
  const favorite = homeIsUnderdog ? away : home;

  const expectedDeficit = fullGameSpread * progress;
  const vsLine = expectedDeficit - (favorite.score - underdog.score);
  if (vsLine <= 0) return 0;
  return clamp(vsLine / MAX_VS_LINE) * (LATENESS_FLOOR + (1 - LATENESS_FLOOR) * progress);
}

export interface ScoreInputs {
  league: League;
  period: number;
  clockSeconds: number;
  home: TeamSide;
  away: TeamSide;
  homeWinProb: number | null;
  conferenceGame: boolean;
  divisionGame: boolean;
  startDate: string;
  swingMovement: number;
  possessionTeamId: string | null;
  network: string | null;
  /** Pregame closing spread, home-relative. Null when we have no line. */
  homeSpread: number | null;
  /** Pregame closing over/under, used only to steady the early pace estimate. */
  overUnder: number | null;
  /** Scores a completed game retrospectively instead of as a live situation. */
  isFinal?: boolean;
  /** A playoff game, which takes the most prominence there is. */
  playoff?: boolean;
}

/**
 * Surprise, from the closing line where there is one and from rank or record where
 * there is not.
 *
 * The two are alternatives, not a maximum of each other. Taking the higher let the
 * cruder signal override the better-informed one: unranked Michigan leading #11
 * Oklahoma 7-0 in the second quarter rated 0.26 on the line, which is correctly
 * unremarkable for a 5.5-point underdog, and 0.61 on rank alone, which only knows
 * "unranked versus eleventh". Even at sixty per cent that cleared the alert bar, so
 * a game the market had called nearly even was announced as an upset.
 *
 * Rank is already inside the line. A poll gap the market has priced at five and a
 * half points is not a surprise waiting to happen, it is a poll lagging, and
 * consulting rank again after the line has spoken counts the same fact twice. So
 * the line decides when it exists, and rank stands in only when it does not.
 */
function combinedUpset(input: ScoreInputs, progress: number): number {
  if (input.homeSpread !== null) {
    return marketUpsetScore(input.homeSpread, input.home, input.away, progress);
  }
  // College ranks by poll, the NFL by record.
  return input.league === "nfl"
    ? recordUpsetScore(input.home, input.away, progress)
    : upsetScore(input.home, input.away, progress);
}

/**
 * How compelling an upset-in-progress is, independent of how close the game is.
 *
 * The board otherwise conflates "watchable" with "close", and a blowout upset is
 * invisible to it. UMass, 29.5-point underdogs, led Rutgers 24-7 at the half and
 * won by 16: the biggest story of that weekend, and the model peaked it at 45.9
 * and would not have mentioned it, because it stopped being competitive early.
 *
 * The tension in an upset is not about the margin, it is about whether the
 * improbable thing is going to happen. So it rises as the underdog's win
 * probability climbs away from where the line put it, and falls again once the
 * result is no longer in doubt, which is exactly the arc a viewer feels. On that
 * game it peaks at the half, at 24-7 with the underdog at 67%, and decays to zero
 * by the fourth quarter even as the winning margin grows.
 */
export function upsetTensionScore(
  homeSpread: number | null,
  homeWinProb: number | null,
  isFinal: boolean,
): number {
  if (isFinal || homeSpread === null || homeWinProb === null) return 0;
  const spread = Math.abs(homeSpread);
  // Below a touchdown there is no upset to speak of, just a close game, which the
  // main term already handles.
  if (spread < 6) return 0;

  const homeFavoured = homeSpread < 0;
  const dogLive = homeFavoured ? 1 - homeWinProb : homeWinProb;
  const dogPre = underdogPregameChance(spread);

  // How far the improbable has come, and how much doubt is left in it.
  const surprise = clamp((dogLive - dogPre) / (1 - dogPre));
  const doubt = 4 * dogLive * (1 - dogLive);
  return clamp(surprise * doubt);
}

/**
 * Implied pregame win probability for the underdog. A logistic on the spread: a
 * field goal is a coin flip nudged, four touchdowns is a formality.
 */
function underdogPregameChance(spread: number): number {
  return 1 - 1 / (1 + Math.exp(-Math.abs(spread) / 6.5));
}

/**
 * The most `upsetTensionScore` can ever read for a game on this line.
 *
 * Surprise rises as the underdog's live chance climbs and doubt falls, so the
 * product peaks part way, and where it peaks depends on the spread: 0.49 for a
 * six-point underdog, 0.56 at 13.5, 0.59 for four touchdowns. Anything measured
 * against a fixed bar is really measured against this. Setting the derivative of
 * (p - a) p (1 - p) to zero gives the peak in closed form.
 */
export function upsetTensionCeiling(homeSpread: number | null): number {
  if (homeSpread === null || Math.abs(homeSpread) < 6) return 0;
  const a = underdogPregameChance(homeSpread);
  const p = (1 + a + Math.sqrt((1 + a) * (1 + a) - 3 * a)) / 3;
  return clamp(((p - a) / (1 - a)) * 4 * p * (1 - p));
}

/** Whether the side the closing line made the underdog finished level or ahead. */
function underdogWon(input: ScoreInputs): boolean {
  if (input.homeSpread === null || input.homeSpread === 0) return false;
  const homeFavoured = input.homeSpread < 0;
  const dog = homeFavoured ? input.away : input.home;
  const fav = homeFavoured ? input.home : input.away;
  return dog.score >= fav.score;
}

/**
 * How big a result a finished game was, on its own scale rather than on closeness.
 *
 * Measured as the underdog's final margin on top of the spread, so it keeps
 * separating after the point where `upset` has saturated, and floored at a real
 * underdog so that a field-goal favorite winning is not a story. Unlike the
 * closeness term this has no ceiling below 1: a recap is asking what mattered,
 * and the biggest result of the day should be able to say so.
 */
/**
 * What the game was billed as, fading as it starts producing evidence of its own.
 *
 * Computed rather than remembered. `anticipationScore` needs only fields
 * `ScoreInputs` already carries, so there is no cache to go stale and nothing to
 * lose across a restart, which is how the same idea in the alert path gets caught
 * out.
 */
function billingCarry(input: ScoreInputs, progress: number): number {
  if (input.isFinal === true || progress >= BILLING_UNTIL) return 0;
  /*
   * The scoreboard gets a veto.
   *
   * Billing is a prediction, and a prediction the game has already contradicted
   * is worth nothing: a 100-rated matchup that is 28-0 in the second quarter was
   * simply wrong, and the board should not keep insisting on it until halftime
   * out of respect for last Tuesday.
   *
   * Reusing the live closeness curve rather than inventing a second one, and
   * squared, because a billing that has been contradicted should die quickly
   * rather than deflate. For a 100-rated game in the first quarter: 7-0 still
   * carries 0.47, which is right because 7-0 early is a football game, 14-0 falls
   * to 0.22, and 21-0 to 0.06, which is gone.
   *
   * Margin rather than win probability, deliberately. Win probability carries the
   * pregame prior, so at 0-0 it already reads 0.40 for an 80% favorite and would
   * gut a marquee game's billing before a snap had been played. The scoreboard is
   * the only evidence here that is actually about this game.
   */
  const margin = Math.abs(input.home.score - input.away.score);
  const secsLeft = secondsRemaining(input.period, input.clockSeconds);
  const veto = (m: number) => Math.pow(tensionFromMargin(m, secsLeft), 2);
  const grace = BILLING_GRACE[input.league];
  const contradiction = grace > 0 ? Math.min(1, veto(margin) / veto(grace)) : veto(margin);
  const expected = anticipationScore({
    league: input.league,
    spread: input.homeSpread,
    overUnder: input.overUnder,
    home: input.home,
    away: input.away,
    network: input.network,
    conferenceGame: input.conferenceGame,
    divisionGame: input.divisionGame,
    startDate: input.startDate,
    playoff: input.playoff,
  });
  const fade = 1 - Math.pow(progress / BILLING_UNTIL, BILLING_FADE_POWER);
  return clamp((expected / 100) * BILLING_CARRY * fade * contradiction);
}

/**
 * A live upset, measured against the scoreboard rather than against ESPN's model.
 *
 * Gated on the underdog being within one score, which is what separates an upset
 * from a cover and is the only reason this can be trusted as a dominant term. A
 * 45-point dog losing by 28 is maximal on `upset` and is not a game anybody wants
 * sent to them; being level, ahead, or one score away is what makes the surprise
 * something that can still become a result.
 */
function upsetDramaScore(input: ScoreInputs, upset: number): number {
  if (input.isFinal === true || input.homeSpread === null) return 0;
  if (Math.abs(input.homeSpread) < UPSET_MIN_SPREAD) return 0;
  const homeFavoured = input.homeSpread < 0;
  const dog = homeFavoured ? input.away : input.home;
  const fav = homeFavoured ? input.home : input.away;
  if (fav.score - dog.score > ONE_SCORE) return 0;
  return clamp(upset * UPSET_DRAMA_SHARE);
}

function decisivenessScore(input: ScoreInputs): number {
  if (input.isFinal !== true || input.homeSpread === null) return 0;
  const spread = Math.abs(input.homeSpread);
  if (spread < UPSET_MIN_SPREAD || !underdogWon(input)) return 0;
  const homeFavoured = input.homeSpread < 0;
  const dog = homeFavoured ? input.away : input.home;
  const fav = homeFavoured ? input.home : input.away;
  return clamp((spread + (dog.score - fav.score)) / DECISIVE_SCALE);
}

export function scoreGame(input: ScoreInputs): ScoreBreakdown {
  const progress = gameProgress(input.period, input.clockSeconds);
  const margin = Math.abs(input.home.score - input.away.score);
  const totalPoints = input.home.score + input.away.score;

  const hasWinProb = input.homeWinProb !== null;
  let tension: number;
  if (input.isFinal) {
    /*
     * An overtime game was level when regulation ended, and the margin after that
     * only says whether overtime ended on a touchdown or a field goal. Ravens at
     * Falcons (2026-10-11) was 23-23 at the end of regulation and won 30-23 with a
     * touchdown, and the recap had it at 69 against 87 to 94 for the other
     * overtime finals that week. Micah: "overtime?"
     */
    tension = tensionFromFinalMargin(input.period > 4 ? 0 : margin);
  } else if (hasWinProb) {
    tension = Math.max(
      tensionFromWinProb(input.homeWinProb as number),
      marginFloorShare(progress) * tensionFromMargin(margin, secondsRemaining(input.period, input.clockSeconds)),
    );
  } else {
    tension =
      Math.max(MISSING_WIN_PROB_SHARE, marginFloorShare(progress)) *
      tensionFromMargin(margin, secondsRemaining(input.period, input.clockSeconds));
  }
  if (!input.isFinal && margin <= ONE_SCORE && progress >= ONE_SCORE_FLOOR_FROM) {
    const ramp = clamp((progress - ONE_SCORE_FLOOR_FROM) / ONE_SCORE_FLOOR_RAMP);
    tension = Math.max(tension, ONE_SCORE_FLOOR * ramp);
  }

  const lateness = latenessWeight(progress);
  const core = tension * lateness;

  const leaderTeamId =
    input.home.score === input.away.score
      ? null
      : input.home.score > input.away.score
        ? input.home.id
        : input.away.id;

  // A finished game has no endgame left to be dramatic about.
  const clutch = input.isFinal
    ? 0
    : clutchScore({
        period: input.period,
        clockSeconds: input.clockSeconds,
        margin,
        possessionTeamId: input.possessionTeamId,
        leaderTeamId,
      });

  const upsetTension = upsetTensionScore(input.homeSpread, input.homeWinProb, input.isFinal === true);
  const upset = combinedUpset(input, progress);

  /**
   * A finished game is judged on whether it mattered, not on whether it was tense.
   *
   * Those are different questions and the recap answers the second one by
   * default, because a final is scored on closeness. UMass beating Rutgers as
   * 29.5-point underdogs graded 23.1: the biggest result of the weekend, sorted
   * to the bottom of the list somebody reads to find out what they missed. A win
   * nobody expected is worth knowing about however comfortable it looked by the
   * end, so an upset can carry a finished game the way closeness carries a live
   * one. Deliberately below what a genuine classic scores, since the best finish
   * of the day should still lead the recap.
   */
  const decisiveness = decisivenessScore(input);
  const billing = billingCarry(input, progress);
  const upsetDrama = upsetDramaScore(input, upset);

  const components: ScoreComponents = {
    tension,
    lateness,
    core,
    clutch,
    upsetTension,
    // Several ways to earn the dominant term, and a game qualifies on any of
    // them: it is close and late, it has a decisive snap coming, something is
    // happening that was not supposed to, or a real underdog finished the job.
    // Billing is not among them; it floors the total instead, below.
    billing,
    primary: Math.max(core, clutch, upsetTension, upsetDrama, decisiveness),
    prominence:
      prominenceScore({
        league: input.league,
        homeConferenceId: input.home.conferenceId,
        awayConferenceId: input.away.conferenceId,
        homeRank: input.home.rank,
        awayRank: input.away.rank,
        homeWinPct: input.home.winPct,
        awayWinPct: input.away.winPct,
        homeSeed: input.home.playoffSeed,
        awaySeed: input.away.playoffSeed,
        network: input.network,
        startDate: input.startDate,
        playoff: input.playoff,
      }) * stillAContest(input),
    swing: swingScore(input.swingMovement),
    upset,
    stakes: stakesScore(input.league, input.home, input.away, input.conferenceGame, input.divisionGame),
    pace: paceScore(input.league, totalPoints, progress, input.overUnder),
  };

  // A four-score game in the fourth quarter is over regardless of what the
  // prominence and pace terms think of it.
  const maxTotal = progress > 0.8 && margin >= 25 ? 8 : null;

  /*
   * `combine` applies the billing floor, so the rating never falls below what the
   * game was billed as until it has earned the fall, and the browser gets the same
   * number by calling the same function. `maxTotal` still outranks it: a four-score
   * game in the fourth quarter is over however good it was supposed to be.
   */
  return {
    ...components,
    maxTotal,
    hasWinProb,
    total: combine(components, weightsFor(input.league), maxTotal),
  };
}

/**
 * One score, the number this model means every time it asks whether a game is
 * close. A touchdown and a two-point conversion.
 */
const ONE_SCORE = 8;
/**
 * How big an underdog a team has to have been for beating the line to be an upset.
 *
 * `upset` measures points ahead of the line's pace, which ranks games well and
 * makes a poor label on its own: a 6.5-point underdog leading by ten is twelve
 * points ahead of expectation, while a twenty-point underdog *tied* is only eight,
 * so the coin flip reads as the bigger surprise. It is not one. A 6.5-point dog
 * leading happens every week, and you can only upset somebody who was actually
 * favored.
 *
 * So the label needs a real underdog, whatever the score is doing. The
 * notification path has always had this floor, at six, in `upsetTensionScore`; the
 * tag had none, which is why the board and the alerts disagreed about what counted.
 * Ten rather than six because six still admits near coin flips.
 *
 * Measured, on a summary fetch per game: 315 finished college games, 68 of which
 * carry a closing line at all. Without a floor the tag fires on five of them and
 * two are 1.5-point lines, one of them a 1.5-point favorite losing 49-14, which
 * the old scoring rated a *maximal* upset because the margin was large. A toss-up
 * ending in a blowout is a blowout. The floor sits on a plateau rather than a
 * cliff: no game that fires the tag has a line between 1.5 and 13.5, so anything
 * from 3 to 12 gives the identical answer, and what survives is a 13.5-point dog,
 * a 15.5 and a 20.5, all of them real.
 */
const UPSET_MIN_SPREAD = 10;
/**
 * Where a game's scoring has to be heading to count as a shootout, per league.
 *
 * Compared against the *projected* total rather than points already scored, which
 * is the whole fix: a raw running total only ever goes up, so a fixed bar is
 * guaranteed to be crossed given enough game. The old college bar of 52 sat below
 * the median expected total of 54.5, so an ordinary game earned the tag simply by
 * finishing, and it fired on 14.3% of games, on results like 31-21 and 30-24.
 *
 * Both numbers are percentiles rather than opinions, picked so the tag means the
 * same thing in each league: roughly the top 7% of games, counting only one-score
 * ones. Against 315 finished college games and a full NFL season of 256, college
 * lands at 7.3% and the NFL at 6.6%. The leagues need different numbers for the
 * obvious reason, that 61 points is a shootout in one and a Tuesday in the other.
 */
const SHOOTOUT_TOTAL: Record<League, number> = { cfb: 65, nfl: 61 };

/**
 * How far ahead of the line's pace counts as a maximal surprise.
 *
 * Seventeen rather than twenty-one, paired with the lateness floor below. The two
 * move together and shift weight off *how long* a team has been ahead and onto
 * *how improbable* it is that they are: a 28.5-point underdog leading is worth
 * saying in the second quarter, and a 6.5-point underdog leading by ten is a
 * football game whenever it happens.
 */
const MAX_VS_LINE = 17;
/**
 * What the lateness weight is worth at kickoff.
 *
 * Was 0.4, which gave an early lead nearly half its eventual credit and produced
 * upset alerts in the first half of games that were merely going the underdog's
 * way: a 6.5-point dog up ten in the second quarter rated 0.37 and announced
 * itself. At 0.15 the same game rates 0.34 and stays quiet, while a 24.5-point dog
 * tied at half rises slightly, to 0.40, because the surprise is doing the work
 * rather than the clock.
 */
const LATENESS_FLOOR = 0.15;
/** What a prominent game keeps once it has stopped being a contest. */
const CONTEST_FLOOR = 0.3;
/** Points of margin at which a game is half as much of a contest. */
const CONTEST_SCALE = 12;
/**
 * How far past the closing line an underdog has to finish for the result itself
 * to be a maximal surprise.
 *
 * A separate scale from `MAX_VS_LINE` on purpose. That one is tuned for a game in
 * progress, where seventeen points ahead of the line's pace is already as
 * surprising as the live board needs to say, and it is what the upset tag and the
 * upset alert are calibrated against; moving it would move both. A finished game
 * is a different question with a wider range, and at seventeen it saturates
 * immediately: Oklahoma State beating Oregon outright as 24.5-point dogs finished
 * 32.5 past the line, Utah State *losing by two* as 28.5-point dogs finished 26.5
 * past it, and both scored exactly 1.000. A term meant to rank results cannot rank
 * anything if every real upset is already at the ceiling.
 *
 * Thirty-four puts a 24.5-point underdog winning outright near the top without
 * pinning it there, and leaves room above for the results that genuinely exceed
 * it.
 */
const DECISIVE_SCALE = 34;
/**
 * What a live upset measured against the scoreboard is worth as a dominant term.
 *
 * `upsetTension` reads the same event in win-probability space, and the pregame
 * prior sits on both sides of its subtraction and largely cancels: Oregon State,
 * 25.5-point underdogs, trailing Texas Tech by *one* in the third quarter, scored
 * 0.032 on it, because ESPN still had them at 10%. The scoreboard term had the
 * game right at 0.504 and carried 0.07 of the weighting, so Texas Tech's
 * reputation was worth 16.7 points of that game's rating and the upset itself was
 * worth 3.5.
 *
 * Both terms stay. They guard different failures, which is the whole lesson here:
 * drop the win-probability one and a 45.5-point underdog *losing by 28* is
 * promoted to a rating of 44.7, because being seventeen points better than the
 * line is a cover, not an upset. `doubt` was suppressing that all along.
 */
const UPSET_DRAMA_SHARE = 0.75;
/**
 * What a game's pregame billing is still worth once it has kicked off.
 *
 * One, and the reason is consistency rather than generosity. The board knew Ohio
 * State at Texas was the game of the week all week and threw that away the moment
 * it kicked off: a 0-0 first quarter has no closeness and no lateness, so `core`
 * is near zero and only `prominence` holds it up, at 0.18 of the weighting.
 *
 * Carrying it at some fraction was the first attempt and it produced a worse
 * problem than the one it solved. The kickoff notification quotes the pregame
 * rating, so a viewer was told "expected 80", opened the board a minute later and
 * found the same game at 54. Two surfaces of one app printing different numbers
 * for the same game is not something a curve can be tuned out of: they were
 * different formulas, and any fraction below one leaves a gap.
 *
 * At one, and applied as a floor on the total rather than as a term inside it, the
 * board simply *is* the planning list until the game says otherwise.
 */
const BILLING_CARRY = 1;
/**
 * The margin a college game can carry without its billing being contradicted.
 *
 * One score. The veto above treated every point as evidence against the billing,
 * so a 6-point game in the second quarter kept 70% of it and a 3-point game 91%,
 * and that difference alone decided which of two big games led the board. BYU at
 * Utah, 20-14, was billed above Texas at Missouri, 7-10, at the same point in the
 * same window and with the same prominence, and sat eleven points below it
 * (2026-11-07: "I don't understand why the other game is so much higher"). It is
 * the most repeated college verdict on record: seventeen reports across twelve
 * games since September, among them Texas at Tennessee ("still a one score game"),
 * Texas A&M at LSU ("dropped off too soon, still getting going"), Georgia at Alabama
 * ("huh? best game on right now"), and Alabama at Tennessee, Notre Dame at BYU and
 * Alabama at LSU, all some form of "should be the top game".
 *
 * Inside one score the veto is now flat, and past it the same curve takes over,
 * scaled so that nothing jumps at nine points: two scores still take the billing
 * apart. Re-scoring every college report, nine of the ten games he said should be
 * top become top, no "right" verdict changes rank, and Texas at Missouri ("why so
 * much higher") drops below BYU at Utah. Shifting every margin down by a score
 * instead made 21-7 read like 13-7 and put Texas State at Oregon State on top at
 * midnight. The cost is a first-half game leading while a one-score game finishes
 * elsewhere, up from 12% to 16% of those college minutes, which is the direction
 * his college verdicts have pushed since the second review.
 *
 * College only. Every report behind it is college, and the NFL verdicts on billed
 * one-score games early on are all "right", which this would have reordered.
 */
const BILLING_GRACE: Record<League, number> = { nfl: 0, cfb: 8 };
/**
 * When the billing has fully given way to what the game is actually doing.
 *
 * The final whistle. It was halftime, on the reasoning that by then there is real
 * evidence either way, and the second weekly review (2026-09-30) found that wrong
 * in the direction Micah kept reporting: 23 of his 38 "should be higher" verdicts
 * were one-score games between prominent teams in the first three quarters, and
 * the billing had faded to nothing under them while they were still close. Texas
 * at Tennessee went 85 at kickoff to 43 at 10-3 early in the second quarter, and
 * his note was "still a one score game - it can go lower if it starts to be a
 * blowout". That is the rule the billing already had for the scoreboard, squared
 * margin against time left; only the clock was retiring it too soon. The
 * scoreboard's veto is unchanged, so a blowout still loses it at once.
 *
 * Not no fade at all. That moved 24 of the 38 but doubled how often a first-half
 * game led the board while a one-score game was in its last five minutes, from 8%
 * to 18% of those minutes, which is his other complaint ("better than all the
 * close games at the end?"). Fading to the end, with the one-score floor below,
 * moved 23 and left that at 9%. That was squared; `BILLING_FADE_POWER` has the shape now.
 *
 *   kickoff  end Q1  halftime  end Q3  final
 *    1.00     0.94     0.75     0.44    0
 *
 * The history of the halftime version, kept because the shape still applies:
 * The fade is a quarter circle rather than a straight line, so the billing keeps
 * nearly all of itself while the game has said almost nothing and then falls away
 * quickly. Linear was the first attempt and spent the billing too early: Bills at
 * Texans, an 80 on the planning list, was down to three quarters of its billing
 * seven minutes into the first quarter, at 3-0, which is not a game telling you
 * anything yet.
 *
 *   kickoff  Q1 half  end Q1  Q2 half  halftime
 *    0.90     0.84     0.68    0.39      0
 */
const BILLING_UNTIL = 1;
/**
 * The shape of that fade: the share of the game played, raised to this, is the
 * share of the billing spent.
 *
 * Cubed since the fourth weekly review (2026-10-14). Squared, a close game between
 * prominent teams sagged through the middle: Georgia at Alabama, two top-ten teams
 * and a one-score game all night, read 81 at the end of the first quarter, 56 at
 * halftime and 82 again in the fourth, and drew seven "should be higher" verdicts
 * in between ("two top 10 teams is as good as it gets so as long as this is a
 * relatively competitive game it should be scored pretty highly"). This is the
 * third review running with that complaint on mid-game prominent games.
 *
 * Cubed lifts that game 8 to 9 points through the second quarter and halftime,
 * enough to keep it top at halftime, and changes nothing from the middle of the
 * third quarter on, where the live score has taken over from the billing anyway.
 * Against every live verdict on the current model it moves no "lower" verdict;
 * "right" ones rise 1 to 3 points, except Denver at San Francisco at halftime,
 * 3-3, from 60 to 71. And it leaves the measure the second review guarded alone:
 * a first-half game was top while a one-score game was in its last five minutes
 * in 2.4% of those minutes in October, and would have been in 2.5%. Raised to the
 * fourth it is 2.9%.
 *
 *   kickoff  end Q1  halftime  end Q3  final
 *    1.00     0.98     0.88     0.58    0
 */
const BILLING_FADE_POWER = 3;

/**
 * The least a one-score game in the second half counts as close.
 *
 * Win probability writes off a one-score game with minutes left far faster than
 * a viewer does, and the margin floor, which exists for exactly that, follows a
 * curve that is harsh late: a seven-point game with seven minutes left reads 0.27
 * of a coin flip on margin alone. Micah's verdicts disagreed every time: Oregon
 * leading USC 34-27 with 7:10 left rated 39, "still a one score game - giving win
 * prob too much weight?"; the Rams down four at Denver with 4:49 left rated 60;
 * the Chargers down four at Buffalo with 7:35 left, 55.
 *
 * 0.7 lands the fourth-quarter one-score games he called right, the ties and
 * three-point games at 65 to 78, where they were, and lifts the ones he called
 * low. At 0.8 it began lifting games he had called right.
 *
 * It builds through the third quarter and is at full strength when the fourth
 * starts. It used to switch on over the fourth's first three minutes, which left
 * a one-score game at the end of the third with nothing under it: Cowboys at
 * Eagles, 28-21 with 1:23 left in the third, rated 40 ("bad teams yes, but it's
 * been back and forth and its still one score late-ish"), and Ohio State at
 * Indiana, 13-7 as the fourth began, rated 45 eighth on the board ("still one of
 * the best games on"). Built over the third, those read 49 and 55. Across every
 * live verdict on record it lifts those three and no "right" or "lower" one, and
 * re-scored over the week of 2026-10-20 the top game is unchanged in 99.9% of NFL
 * minutes and every college one, so it lifts a close third quarter when nothing
 * better is on and does not let one push past a game that is finishing.
 */
const ONE_SCORE_FLOOR = 0.7;
const ONE_SCORE_FLOOR_FROM = 0.5;
const ONE_SCORE_FLOOR_RAMP = 0.25;

/**
 * Games a record covers before it is trusted fully against nfelo. Week one has
 * no record at all and week two only three possible ones, which is why nfelo
 * replaced records in the first place, so the record phases in over four games.
 */
const NFL_RECORD_TRUST_GAMES = 4;

/**
 * Planning weights. College's are unchanged since nfelo's arrival. The NFL moves
 * 0.06 from closeness to quality alongside `nflTeamQuality`. Over the same 59
 * reports the record check alone moves 5 of 11 "lower" verdicts and 3 "right"
 * ones, the weights alone 1 and none, and the two together 8 and 2. Taking
 * more from closeness, or any from the television slot, moved more "right"
 * verdicts than it fixed.
 */
const ANTICIPATION_WEIGHTS: Record<
  League,
  { closeness: number; prominence: number; quality: number; pace: number; conference: number }
> = {
  nfl: { closeness: 0.3, prominence: 0.26, quality: 0.28, pace: 0.11, conference: 0.05 },
  cfb: { closeness: 0.36, prominence: 0.26, quality: 0.22, pace: 0.11, conference: 0.05 },
};

/**
 * Every number that decides what a rating comes out as, in one place.
 *
 * Not used by the scoring itself. It exists so a rating can be stamped with the
 * model that produced it, because feedback is about a particular model and stops
 * being directly actionable the moment one of these moves: a "should be higher"
 * from before a reweighting may already have been answered by it.
 *
 * Add to this whenever a new constant starts shaping the number, or the stamp
 * will quietly claim two different models were the same.
 */
export const TUNING: Record<string, number> = {
  ...WEIGHTS,
  cfbPrimary: CFB_WEIGHTS.primary,
  cfbDraw: CFB_WEIGHTS.draw,
  latenessFloor: 0.2,
  latenessExponent: 1.3,
  clutchWindowSeconds: CLUTCH_WINDOW_SECONDS,
  clutchTwoScoreSeconds: CLUTCH_TWO_SCORE_SECONDS,
  oneScore: ONE_SCORE,
  upsetMinSpread: UPSET_MIN_SPREAD,
  upsetDramaShare: UPSET_DRAMA_SHARE,
  maxVsLine: MAX_VS_LINE,
  latenessFloorUpset: LATENESS_FLOOR,
  contestFloor: CONTEST_FLOOR,
  contestScale: CONTEST_SCALE,
  billingCarry: BILLING_CARRY,
  billingUntil: BILLING_UNTIL,
  billingFadePower: BILLING_FADE_POWER,
  cfbBillingGrace: BILLING_GRACE.cfb,
  missingWinProbShare: MISSING_WIN_PROB_SHARE,
  oneScoreFloor: ONE_SCORE_FLOOR,
  oneScoreFloorFrom: ONE_SCORE_FLOOR_FROM,
  oneScoreFloorRamp: ONE_SCORE_FLOOR_RAMP,
  upsetProminenceBase: UPSET_PROMINENCE_BASE,
  marginFloor: MARGIN_FLOOR,
  marginFloorRampSeconds: MARGIN_FLOOR_RAMP_SECONDS,
  // Not a tunable: marks that NFL planning quality comes from nfelo, so reports
  // made before and after that change carry different stamps.
  nflPlanningStrength: 1,
  nflRecordTrustGames: NFL_RECORD_TRUST_GAMES,
  nflPlanningCloseness: ANTICIPATION_WEIGHTS.nfl.closeness,
  nflPlanningQuality: ANTICIPATION_WEIGHTS.nfl.quality,
  // Not a tunable: marks that playoff games take full prominence.
  playoffProminence: 1,
};

/** A short, stable stamp for `TUNING`, so two reports can be compared. */
export function tuningStamp(): string {
  const text = Object.keys(TUNING)
    .sort()
    .map((k) => `${k}=${TUNING[k]}`)
    .join(";");
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h.toString(36);
}
/** Roughly the start of the fourth quarter. */
const LATE_GAME_PROGRESS = 0.75;

interface UnderdogView {
  gap: number;
  /** Positive when the underdog is behind. */
  deficit: number;
  levelOrAhead: boolean;
}

function underdogView(game: Game): UnderdogView | null {
  // The market knows who the underdog is better than the polls do.
  if (game.pregameSpread !== null && game.pregameSpread !== 0) {
    const homeIsUnderdog = game.pregameSpread > 0;
    const underdog = homeIsUnderdog ? game.home : game.away;
    const favorite = homeIsUnderdog ? game.away : game.home;
    const deficit = favorite.score - underdog.score;
    return { gap: Math.abs(game.pregameSpread), deficit, levelOrAhead: deficit <= 0 };
  }

  const hr = game.home.rank ?? UNRANKED;
  const ar = game.away.rank ?? UNRANKED;
  if (hr === UNRANKED && ar === UNRANKED) return null;
  const [underdog, favorite] = hr > ar ? [game.home, game.away] : [game.away, game.home];
  const deficit = favorite.score - underdog.score;
  return { gap: Math.abs(hr - ar), deficit, levelOrAhead: deficit <= 0 };
}

export function buildTags(game: Game, breakdown: ScoreBreakdown): string[] {
  const tags: string[] = [];
  const isFinal = game.state === "post";
  const progress = gameProgress(game.period, game.clockSeconds);
  const hr = game.home.rank ?? UNRANKED;
  const ar = game.away.rank ?? UNRANKED;

  // The endgame label, named for the situation rather than for a comeback: it is
  // equally true of a tied game and of a lead being defended, and "comeback"
  // claimed a specific story the condition does not actually require.
  const onTheLine = !isFinal && breakdown.clutch >= 0.6;

  const underdog = underdogView(game);
  /* A game with no line falls back to the rank gap, which carries its own notion
     of a mismatch, so the floor only applies where a line exists to measure. */
  const realUnderdog =
    game.pregameSpread === null || Math.abs(game.pregameSpread) >= UPSET_MIN_SPREAD;

  /**
   * Something happened, beyond the game being close between teams people know.
   *
   * A total on its own is not evidence of a classic. Closeness and prominence
   * carry 0.76 of the weighting between them, so two known teams and a small
   * final margin clear 80 with nothing else present at all. Utah State losing
   * 14-16 to Washington scored 82.5 and took the label: 55 of those points were
   * the final margin being two, and `pace` correctly read the thirty total
   * points as 0.000 but carries 0.04 and could not argue.
   *
   * `tensionFromFinalMargin` sees a margin and nothing else, so four field goals
   * and a 45-43 shootout are indistinguishable to it. These four conditions are
   * the ones that are not: extra time, a game that actually produced points, an
   * endgame still on the line, and a real underdog who won. Deliberately not
   * `swing`, which measures win-probability movement and is therefore largest in
   * exactly the low-scoring close games this is meant to screen out.
   */
  const dramatic =
    game.period > 4 ||
    // `pace` is a projection, and before much football it is mostly the betting
    // total: LSU at Ole Miss read 0.67 at 0-0 in the first quarter, on a 58.5
    // over/under, and took INSTANT CLASSIC before either side had scored. From the
    // second half the projection is carried by points actually scored.
    (progress >= 0.5 && breakdown.pace >= 0.5) ||
    onTheLine ||
    (isFinal && underdog !== null && realUnderdog && underdog.levelOrAhead && breakdown.upset >= 0.35);

  /* How many overtimes, not merely that there were some. A double overtime is a
     different event from a single one, and the recap is read afterwards, when
     "2OT" is most of what anybody wants to know about the game. */
  if (game.period > 4) tags.push(game.period === 5 ? "OVERTIME" : `${game.period - 4}OT`);
  if (breakdown.total >= 80 && dramatic) tags.push("INSTANT CLASSIC");
  if (onTheLine) tags.push("GAME ON THE LINE");

  if (isFinal) {
    if (game.margin <= ONE_SCORE) tags.push("ONE SCORE FINISH");
  } else if (!onTheLine && progress > 0.85 && game.margin <= ONE_SCORE && game.period <= 4) {
    // Suppressed once the stronger label applies, so the two do not stack and
    // say nearly the same thing twice.
    tags.push("ONE SCORE, LATE");
  }
  // Magnitude is carried by `breakdown.upset` itself, which already blends the
  // closing line with the rank gap, so no separate gap gate is needed here.
  if (underdog !== null && realUnderdog) {
    if (isFinal && underdog.levelOrAhead && breakdown.upset >= 0.35) {
      // Past tense for a finished game: "ALERT" tells you to go and watch
      // something that is already over. Sized so a glance at the recap separates
      // a mild surprise from the one people will still be talking about.
      tags.push(breakdown.upset >= 0.7 ? "BIG UPSET" : "UPSET");
    } else if (
      breakdown.upset >= 0.35 &&
      // Level is not enough in the first half. 0-0 and 7-7 are ordinary scores
      // early in any game, however big the line, and too little football to say
      // an upset is on: Kentucky took the tag at 0-0 at Texas A&M on a one-frame
      // win-probability blip, Duquesne at 7-7 in the second. Leading is evidence,
      // as Florida State up 21-6 at Alabama was. From halftime, level counts.
      (progress >= 0.5 ? underdog.levelOrAhead : underdog.deficit < 0)
    ) {
      tags.push("UPSET ALERT");
    } else if (
      // Behind but one score away with the clock running out. The upset has not
      // happened, but it is live, and that is worth switching over for.
      !isFinal &&
      !underdog.levelOrAhead &&
      underdog.deficit <= ONE_SCORE &&
      progress >= LATE_GAME_PROGRESS &&
      breakdown.upset >= 0.2
    ) {
      tags.push("UPSET POTENTIAL");
    }
  }
  // Named "recent" on purpose: `swing` is a rolling 15-minute window, so this tag
  // is expected to appear and fade as a game settles. A permanent "wild game"
  // badge would point you at games that have since stopped being close. Never on
  // a finished game, whose swing is held at the final whistle and so never fades.
  if (!isFinal && breakdown.swing >= 0.6) tags.push("RECENT SWINGS");
  // Closeness held to the same bar as every other tag. Ten admitted two-score
  // games that this same function would refuse to call a one-score finish.
  const projected = projectedTotal(game.league, game.totalPoints, progress, game.overUnder);
  if (projected >= SHOOTOUT_TOTAL[game.league] && game.margin <= ONE_SCORE) {
    tags.push("SHOOTOUT");
  }
  if (hr <= 10 && ar <= 10) tags.push("TOP-10 CLASH");
  return tags;
}

// --- Pregame ---------------------------------------------------------------

/** The NFL analogue of rank quality, before the season has separated anyone. */
function recordQuality(winPct: number | null): number {
  if (winPct === null) return 0.55; // neutral in week one
  return clamp(0.15 + 0.85 * winPct);
}

/** Same range as `recordQuality`, so swapping the source does not rescale the term. */
function strengthQuality(percentile: number): number {
  return clamp(0.15 + 0.85 * percentile);
}

/** Rank prominence reused for pregame quality, where both teams must be good. */
function rankQuality(rank: number | null): number {
  if (rank === null) return 0.12;
  if (rank <= 5) return 1.0;
  if (rank <= 15) return 0.78;
  return 0.55;
}

/**
 * Closeness expected before kickoff. The betting market prices in injuries,
 * weather, travel and motivation, so nothing we compute ourselves beats it.
 */
export function spreadCloseness(spread: number | null): number {
  if (spread === null) return 0.4;
  return clamp(Math.exp(-Math.pow(Math.abs(spread) / 10, 2)));
}

function gamesPlayed(record: string): number {
  const parts = record.split("-").map(Number);
  if (parts.length < 2 || parts.some((n) => !Number.isFinite(n))) return 0;
  return parts.reduce((a, b) => a + b, 0);
}

/**
 * An NFL team's planning quality: the worse of nfelo's rating and its record.
 *
 * nfelo can rate a losing team well, and the board then plans around a matchup
 * Micah reads as bad: Texans at Jaguars topped its week with the Texans 2-4,
 * Cowboys at Packers drew "aren't these both kinda bad teams?" with Dallas 2-4,
 * and an 0-5 or 1-8 Chargers kept three games in the top half ("0-4 chargers?").
 * Replayed over all 59 NFL pregame reports since nfelo arrived, it moves 8 of 11
 * "lower" verdicts down and 5 of 6 "higher" ones up, against none of either
 * before, and moves 2 of 42 "right" verdicts by two places or more.
 *
 * Only ever lowers a team. A good record nfelo distrusts ("the Vikings are kind
 * of a fake 4-0") is left to nfelo. Blending the record in both directions, or
 * replacing nfelo with it, was measured on 2026-10-28 and here, and moved far
 * more "right" verdicts than it fixed.
 */
function nflTeamQuality(team: TeamSide, strength: number): number {
  const rated = strengthQuality(strength);
  if (team.winPct == null) return rated;
  const trust = Math.min(1, gamesPlayed(team.record) / NFL_RECORD_TRUST_GAMES);
  return Math.min(rated, trust * recordQuality(team.winPct) + (1 - trust) * rated);
}

export interface AnticipationInputs {
  league: League;
  spread: number | null;
  overUnder: number | null;
  home: TeamSide;
  away: TeamSide;
  network: string | null;
  conferenceGame: boolean;
  divisionGame: boolean;
  startDate: string;
  playoff?: boolean;
}

/**
 * How much a game is worth planning around, before it kicks off.
 *
 * Unlike the live score, `quality` here takes the *worse* of the two teams:
 * planning your evening around a mismatch is a bad idea no matter how good the
 * favorite is. Prominence still takes the better of the two, since that is what
 * drives the conversation.
 */
export function anticipationScore(i: AnticipationInputs): number {
  const closeness = spreadCloseness(i.spread);
  // The worse of the two teams, so a mismatch is never worth planning around.
  // For the NFL, nfelo's rating where both teams have one: see `StrengthStore`.
  // Records are the fallback, and early in a season they barely distinguish
  // anyone. Deliberately the same weight as before, so how close the line is
  // still leads: two evenly matched middling teams can be the pick of a week.
  const nflStrength =
    i.home.strength != null && i.away.strength != null
      ? Math.min(nflTeamQuality(i.home, i.home.strength), nflTeamQuality(i.away, i.away.strength))
      : null;
  const quality =
    i.league === "nfl"
      ? (nflStrength ??
        Math.min(recordQuality(i.home.winPct), recordQuality(i.away.winPct)))
      : Math.min(rankQuality(i.home.rank), rankQuality(i.away.rank));
  const prominence = prominenceScore({
    league: i.league,
    homeConferenceId: i.home.conferenceId,
    awayConferenceId: i.away.conferenceId,
    homeRank: i.home.rank,
    awayRank: i.away.rank,
    homeWinPct: i.home.winPct,
    awayWinPct: i.away.winPct,
    homeSeed: i.home.playoffSeed,
    awaySeed: i.away.playoffSeed,
    network: i.network,
    startDate: i.startDate,
    playoff: i.playoff,
  });
  const pace = paceScore(i.league, 0, 0, i.overUnder);
  const conference = i.league === "nfl" ? (i.divisionGame ? 1 : 0) : i.conferenceGame ? 1 : 0;

  const w = ANTICIPATION_WEIGHTS[i.league];
  const total =
    100 *
    clamp(
      w.closeness * closeness +
        w.prominence * prominence +
        w.quality * quality +
        w.pace * pace +
        w.conference * conference,
    );
  return Math.round(total * 10) / 10;
}
