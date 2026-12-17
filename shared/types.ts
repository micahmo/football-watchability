export type League = "cfb" | "nfl";

export type GameState = "pre" | "in" | "post";

export interface TeamSide {
  id: string;
  abbrev: string;
  name: string;
  displayName: string;
  logo: string | null;
  color: string;
  altColor: string;
  score: number;
  rank: number | null;
  record: string;
  homeAway: "home" | "away";
  conferenceId: string | null;
  /** Win percentage from the overall record, 0..1. Null before any games. */
  winPct: number | null;
  /** Human conference name: "SEC", "Big Ten", "AFC". Null when unknown. */
  conferenceName: string | null;
  /** NFL only, from the standings feed. */
  divisionId: string | null;
  playoffSeed: number | null;
  /**
   * NFL only: ESPN's playoff clinch mark as it draws it, "z", with its own wording,
   * "Clinched Division". Null while nothing is decided. From the standings as they
   * stand now, which is why the board withholds it around a hidden game.
   */
  clinch?: { mark: string; label: string } | null;
  /**
   * NFL only: nfelo power rating as a league percentile, 1 the strongest team.
   * Null when unavailable, and then the record stands in.
   */
  strength?: number | null;
}

/** Every component is 0..1. These are combined into a 0..100 total by `shared/weights`. */
export interface ScoreComponents {
  tension: number;
  lateness: number;
  core: number;
  /** Endgame drama: one score, clock running out, trailing team with the ball. */
  clutch: number;
  /** 0..1 for an upset in progress, peaking while the result is still in doubt. */
  upsetTension: number;
  /** What the game was billed as, fading out over the game and at once in a blowout. */
  billing: number;
  /** The largest of the ways a game can earn the dominant term. */
  primary: number;
  /** How much of the country cares, independent of whether it is close. */
  prominence: number;
  swing: number;
  upset: number;
  stakes: number;
  pace: number;
}

export interface ScoreBreakdown extends ScoreComponents {
  total: number;
  /** Hard ceiling applied to decided games, or null when uncapped. */
  maxTotal: number | null;
  /** True when win probability came from ESPN rather than our margin fallback. */
  hasWinProb: boolean;
}

export interface Game {
  id: string;
  league: League;
  state: GameState;
  name: string;
  shortName: string;
  startDate: string;
  period: number;
  clock: string;
  clockSeconds: number;
  statusDetail: string;
  /** Raw ESPN status, e.g. STATUS_IN_PROGRESS, STATUS_HALFTIME, STATUS_END_PERIOD. */
  statusName: string;
  home: TeamSide;
  away: TeamSide;
  /** Live win probability for the home team, 0..1. Null when ESPN has not published one. */
  homeWinProb: number | null;
  margin: number;
  totalPoints: number;
  broadcast: string | null;
  /** 0..1 estimate of how widely available the broadcast is. */
  broadcastTier: number;
  /** False for home/away market feeds, which are not carried nationally. */
  nationalBroadcast: boolean;
  /**
   * NFL only: how many games share this network and kickoff window. Above one,
   * the network is splitting the slate by market and only one of those games
   * reaches any given city, so a high score here is not a promise you can watch
   * it. Null for college, where concurrent games under one "network" are usually
   * separate streams rather than a market split.
   */
  regionalPeers: number | null;
  /**
   * Call signs in the viewer's own market carrying this game, once a postal code
   * is set. An empty array is a real answer and the important one: the market is
   * showing something else in this window, so however good the game is, it is not
   * on. Null means no postal code, so availability is simply unknown.
   */
  marketStations: string[] | null;
  /** Team id currently with the ball, when ESPN publishes it. */
  possessionTeamId: string | null;
  /** e.g. "3rd & 6 at FSU 21". Null outside live play. */
  downDistance: string | null;
  isRedZone: boolean;
  /**
   * Where the ball is, as yards from the **home** team's goal line, 0 to 100.
   *
   * Verified against nine live games rather than assumed, because the convention
   * is not self-evident: "1st & 10 at PSU 42" with Temple at home reports 58, and
   * "2nd & 10 at MICH 35" with Michigan at home reports 35. So home's goal line is
   * zero and the away team's is a hundred, whoever has the ball. The side driving
   * follows from possession: home attacks 100, away attacks 0.
   */
  yardLine: number | null;
  /** Null between plays and on kickoffs, where ESPN sends -1. */
  down: number | null;
  distance: number | null;
  /**
   * Where the current drive began, in the same coordinate space as `yardLine`.
   *
   * Checked against ESPN's own prose rather than trusted: a drive starting at
   * "OU 25" reports 75 and the ball at "MICH 29" reports 29, and the difference of
   * 46 is exactly the "6 plays, 46 yards" in the drive description.
   */
  driveStart: number | null;
  conferenceGame: boolean;
  /**
   * A playoff game: any College Football Playoff round, or an NFL wild card,
   * divisional, conference championship or Super Bowl. Not an ordinary bowl, a
   * conference title game or the Pro Bowl.
   */
  playoff: boolean;
  /** NFL: both teams in the same division. Meaningless for college. */
  divisionGame: boolean;
  neutralSite: boolean;
  venue: string | null;
  /**
   * Where a game played outside the United States is being played, "Rio de
   * Janeiro", or null for every game at home. The city when ESPN gives one,
   * otherwise the country.
   */
  abroad: string | null;
  /**
   * The week of the season the game belongs to, as ESPN's season type and week
   * number: "2:6" is week 6 of the regular season. Keys `Snapshot.weeks`. College's
   * whole postseason is the one key "3:bowls".
   */
  week: string | null;
  /**
   * What kind of game this is, for its chip: a College Football Playoff round with
   * its host bowl, "CFP Quarterfinal · Rose Bowl"; an ordinary bowl, "Citrus Bowl";
   * or a conference title game, "SEC Championship". Null for every other game.
   */
  round: string | null;
  odds: string | null;
  /** Absolute point spread. Sign is meaningless here; `odds` carries the favorite. */
  spread: number | null;
  /** Signed spread relative to the home team. Negative means home was favored. */
  homeSpread: number | null;
  overUnder: number | null;
  lastPlay: string | null;
  score: ScoreBreakdown | null;
  /** Pregame 0..100 rating. Set for games that have not kicked off. */
  anticipation: number | null;
  /** Pregame closing spread (home-relative), retained after kickoff. */
  pregameSpread: number | null;
  /** Human form of that line, e.g. "SMU -3". */
  pregameOdds: string | null;
  tags: string[];
}

/** One game of a team's season, from ESPN's team schedule. */
export interface ScheduleGame {
  id: string;
  /** ESPN's week, 6 for "Week 6"; null where it gives none. */
  week: number | null;
  startDate: string;
  state: GameState;
  /** Whether this team is the home side. A neutral site still has one. */
  home: boolean;
  opponent: {
    id: string;
    name: string;
    logo: string | null;
    rank: number | null;
    /**
     * A played game: the opponent's record as ESPN had it after that game. One
     * still to come: their record now, where it is known, which is the NFL.
     */
    record: string | null;
  };
  /** False while ESPN has no kickoff time yet, as for college games weeks out. */
  timeValid: boolean;
  /** This team's points and the opponent's, once the game has any. */
  score: number | null;
  opponentScore: number | null;
  result: "W" | "L" | "T" | null;
  broadcast: string | null;
}

/** A team's season, for the sheet a tap on a team opens. */
export interface TeamSchedule {
  league: League;
  id: string;
  name: string;
  logo: string | null;
  /** College poll rank as it stands now. */
  rank: number | null;
  record: string | null;
  /** "2nd in AFC East". */
  standing: string | null;
  /** NFL week number of the bye. */
  byeWeek: number | null;
  /** NFL only: ESPN's clinch mark and its wording, as on the board's `clinch`. */
  clinch?: { mark: string; label: string } | null;
  /** NFL only: the team's division as it stands now, in ESPN's order. */
  division?: { name: string; teams: DivisionTeam[] } | null;
  games: ScheduleGame[];
}

/** One row of a division's standings. */
export interface DivisionTeam {
  id: string;
  /** "49ers". */
  name: string;
  /** "SF". */
  abbrev: string;
  logo: string | null;
  record: string | null;
  clinch: { mark: string; label: string } | null;
}

/** A week of the season, for the planning list's week headings. */
export interface WeekInfo {
  /** ESPN's name for it, "Week 6" or "Wild Card", or the board's own "Bowl season". */
  label: string;
  /** Abbreviations of the teams not playing that week. NFL only; ESPN has none for college. */
  byes: string[];
  /** "bye", or "first-round bye" for the top seeds on wild card weekend. */
  byeLabel: string;
}

/** A television lineup the viewer might be on, from the listings provider. */
export interface Provider {
  lineupId: string;
  name: string;
  location: string;
  type: string;
  device: string;
}

export interface Snapshot {
  league: League;
  updatedAt: string;
  season: number | null;
  week: number | null;
  /** Names and byes for the weeks the planning list reaches, keyed by `Game.week`. */
  weeks: Record<string, WeekInfo>;
  live: Game[];
  upcoming: Game[];
  recent: Game[];
  error: string | null;
  /**
   * The frontend bundle this server is serving, so an open board notices a deploy
   * on its next poll rather than asking a separate question on a timer.
   */
  build: string | null;
  /**
   * The viewer's resolved market. `detected` means it came from the network
   * rather than from them typing it, which is worth saying out loud so a wrong
   * guess is obviously theirs to correct.
   */
  market: {
    zip: string;
    stations: string[];
    detected: boolean;
    /** The town the network placed the viewer in, which is not the market. */
  city: string | null;
  /**
   * The television market that postal code belongs to.
   *
   * A different thing from `city` and the one worth showing: somebody in
   * Fitchburg is served by Boston, and labeling the board with their own town
   * names a place whose channels they are not watching.
   */
  marketName: string | null;
  } | null;
}
