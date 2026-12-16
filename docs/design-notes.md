# Design notes

Why the parts that are not obvious are built the way they are. Almost every entry here exists
because something behaved unexpectedly first, and the note is the reason not to undo the fix.

## The score is closeness weighted by lateness, plus an escape hatch

Each live game gets a 0-100 score. The dominant term is how close it is, scaled by how far into
the game it is, because a tie in the first quarter is not the same event as a tie with ninety
seconds left. Tension is multiplied by `0.2 + 0.8 * progress^1.3`.

That alone is not enough, and the reason is the 2026 Western Michigan at Michigan game. Down
five with the ball and thirty seconds left, Michigan had a **1% win probability**. The model
scored the most exciting drive of the week a **10 out of 100** while the game-winning touchdown
was in the air.

Win probability answers "who will win". That is a different question from "is something about
to happen". So there is a second term, `clutch`, for a one-score game inside the final five
minutes, weighted by whether the *trailing* team has the ball. The primary term is
`max(core, clutch)`, so a game qualifies on either. With `clutch` in place the same drive peaks
at 88, and the game sits above 55 for 43 of its 44 fourth-quarter plays.

Possession discounts rather than gates: the leader running out the clock still scores 0.6, not
zero, because the trailing team needing a stop is genuinely tense. Discounting also stops the
board lurching every time possession changes.

## Upset detection, and why it does not use live odds

ESPN removes the betting line from a game the moment it kicks off, so the obvious approach is
unavailable. The first version used the AP rank gap instead, treating unranked as rank 40.

That is too crude, and it produced a visible false positive on the first night it ran. SMU
(#19) at Florida State (unranked) was tagged `UPSET ALERT` at 24-24 in the fourth. But the
market had SMU as a **3-point favorite**, so a tie was the expected result. Rank gap cannot
tell a 3-point coin flip from a mismatch, and it rated Michigan, who were **27.5-point
favorites**, identically.

The fix is the **pregame closing line**, and no second data provider is needed. ESPN keeps it
in `pickcenter` on the summary endpoint, and it survives kickoff and the final whistle. Lines
are captured from the scoreboard while a game is still pregame; a game already live when the
process starts gets one `summary?event=<id>` lookup, cached permanently, since a closing line
never changes.

```
expectedDeficit = |spread| * progress
market = clamp((expectedDeficit - actualDeficit) / 21) * (0.4 + 0.6 * progress)
upset  = line ? max(market, 0.6 * rankUpset) : rankUpset
```

### The line decides when there is one, and rank only stands in when there is not

`combinedUpset` took the higher of the market reading and the rank reading, which let the cruder
signal override the better-informed one. Unranked Michigan leading eleventh-ranked Oklahoma 7-0 in
the second quarter rated **0.26** on the closing line, correctly unremarkable for a 5.5-point
underdog, and **0.61** on rank alone, which knows only "unranked versus eleventh". Even at the sixty
per cent ceiling that cleared the alert bar, so a game the market had called nearly even announced
itself as an upset.

Rank is already inside the line. A poll gap the market has priced at five and a half points is not a
surprise waiting to happen, it is a poll lagging, and consulting rank after the line has spoken
counts the same fact twice. So the line decides where it exists and rank stands in only where it
does not, which is what the market section above already claimed was the point of using it.

### The weight belongs on improbability, not on elapsed time

Even with the line deciding, alerts still fired in the first half of games that were merely going
the underdog's way. The lateness weight had a floor of 0.4, so a lead was worth nearly half its
eventual credit from the opening snap.

The floor is now 0.15 and `MAX_VS_LINE` tightened from 21 to 17. The two move together and the net
effect is to shift weight off *how long* a team has been ahead and onto *how improbable* it is that
they are. Measured on a live slate:

| | before | after |
| --- | --- | --- |
| 6.5-point dog up 10, second quarter | 0.37 alert | 0.34 quiet |
| 5.5-point dog up 7, second quarter | 0.36 alert | 0.23 quiet |
| 28.5-point dog up 6, second quarter | 0.54 alert | 0.49 alert |
| 24.5-point dog tied at half | 0.40 alert | 0.40 alert |

The 24.5-point one rising slightly while the 6.5-point one falls is the whole point: the surprise is
doing the work rather than the clock.

That reweighting only delayed the problem rather than fixing it. The 6.5-point game crossed the bar
again a few minutes later, because `vsLine` measures *points ahead of the line's pace*, and by that
measure a 6.5-point underdog leading by ten is twelve points ahead of expectation while a
twenty-point underdog **tied** is only eight. The coin flip reads as the bigger surprise, which is
backwards for a label meaning "something unlikely is happening".

So the tag needs a real underdog, at ten points or more, whatever the score is doing. A 6.5-point
dog leading is not unlikely, it happens every week, and you can only upset somebody who was actually
favored. The notification path has always had this floor, at six, in `upsetTensionScore`; the tag
had none, which is why the board and the alerts disagreed about what counted.

**Measured, after first claiming it could not be.** Closing lines do vanish from the scoreboard at
kickoff, which is true and is why `backfillLines` exists, but they survive in `pickcenter` on the
summary endpoint, which this project has relied on from the beginning and which the upset section
above already says. Asserting otherwise, in a paragraph that described the workaround, was simply
forgetting the project's own notes.

So: 315 finished college games, 68 carrying a closing line. Without a floor the tag fires on five,
and two of those are **1.5-point lines**, including a 1.5-point favorite losing 49-14 that the
scoring rated a maximal upset because the margin was large. A toss-up ending in a blowout is a
blowout, not a surprise. The floor sits on a plateau and not a cliff: no game that fires the tag has
a line between 1.5 and 13.5, so any floor from 3 to 12 is the same answer. What survives is a
13.5-point underdog, a 15.5 and a 20.5, all genuine.

The 247 games with no line at all are not a failure to fetch, which was checked with retries until
nothing failed. Most college games simply have no market, and those fall through to the rank
comparison, which is what it is there for. **Fitted to five live games, though**, which is a handful and
not a calibration set. The direction is principled and the constants are not yet earned; they want
checking against a season of in-game states the way the shootout thresholds were.

### The expectation has to be pro-rated, or every game opens as an upset

`expectedDeficit` started as the whole spread, compared against the score as it stood. That makes
a big underdog maximally surprising before anything has happened, because at 0-0 they are, by
construction, the full spread ahead of it. Norfolk State at Virginia, 46.5-point underdogs, scored
0.46 at 0-0 five minutes into the first quarter and carried an `UPSET ALERT` on the live board.
The same flaw ran the other way too: Norfolk State scored 0.50 while **losing 14-0**, which is the
single most expected thing that could have happened.

A spread is a full-game prediction, so the honest comparison is against how much of it should have
been delivered by now. Pro-rating by `progress` does that, and it matches what a viewer feels:
being level is remarkable in proportion to how long you have managed it.

The lateness factor stays on top of the pro-rating rather than replacing it, so the same gap earns
more as the game runs out of time to correct itself. Keeping both is also what preserves the
genuinely early upset, which a simple "not before the fourth quarter" gate would have destroyed:

| Situation, 46.5-point underdog | progress | upset | tagged |
| --- | --- | --- | --- |
| 0-0 at kickoff | 0.02 | 0.02 | no |
| 3-3 in the first | 0.12 | 0.13 | no |
| 3-3 at the end of the first | 0.25 | 0.30 | no |
| 3-3 at half | 0.50 | 0.70 | yes |
| **underdog up 14-0 in the first** | 0.15 | 0.49 | **yes** |
| underdog within 3 late | 0.92 | 0.95 | yes |

Rank survives at 60% strength deliberately. An unranked team beating a ranked one is a real
story even when the market called it even, it is just not the same event as a 27-point underdog
hanging around.

| Situation | Line | upset |
| --- | --- | --- |
| WMU tied with Michigan | MICH -27.5 | 0.95 |
| FSU tied with SMU | SMU -3 | 0.38 |
| #20 tied with #22 | -2 | 0.09 |

**The spread is home-relative**: negative means the home team was favored. Verified against
twelve games before relying on it, because getting the sign backwards silently inverts which
team is the underdog.

## ESPN withdrew date ranges without notice

On 2026-09-16 the board had been failing for thirty-six consecutive polls on both leagues, every one
of them `400 Bad Request`. It reads exactly like being rate limited and is not: a 429 has its own
path, and the container could still reach ESPN perfectly well.

The scoreboard endpoint had simply stopped accepting `dates=YYYYMMDD-YYYYMMDD`. Every range 400s and
every single date still answers:

```
20260912-20260913   HTTP 400
20260912             80 events, days 2026-09-12 and 2026-09-13
20260919-20260920   HTTP 400
20260919             71 events, days 2026-09-19 and 2026-09-20
```

Both callers used a range, the live poll for yesterday-through-today and the schedule for eight days
ahead, so the whole board went down at once.

`fetchScoreboard` now expands a range into single dates, fetches them together and merges by event
id, which leaves both callers untouched. Merging is required rather than tidy: a single date already
returns the games that run past midnight into the next one, so consecutive days overlap by design.

Two things worth keeping from the diagnosis. A missing `user-agent` gets 403, so the two failures are
distinguishable and neither is a 429. And the expansion is capped at sixteen days, because the
schedule caller builds its range from a day count and a bug there should not turn one poll into a
thousand requests.

## Never trust the ESPN "current week" pointer

The default scoreboard response returns whatever ESPN considers the current week, and **that
pointer rolls over at midnight ET while games are still being played**. A game kicking off at
10:30pm ET vanishes from the response partway through the fourth quarter. The board reported
nothing live while a game was being watched.

The live poller therefore asks for an explicit `dates=<yesterday>-<today>` range. Any change to
how games are fetched has to preserve that, or every late kickoff silently disappears again.

## ESPN drops the situation block mid-game

`situation.lastPlay.probability`, `possession` and `downDistanceText` all go null for stretches
during a live game, sometimes for minutes. This is normal, not an outage.

Closeness therefore falls back to a margin curve that tightens as the clock runs down. A
finished game uses a third, more forgiving curve, because the question for a final is "was that
a good one", not "can it still change". At 0:00 the live curve writes off any two-score game,
which rated a 27-34 finish a 10.

The **display** had no such fallback, so the probability bar, possession, down and distance and the
last play all vanished together and came back. The push feed is what made that obvious: a
thirty-second poll only sometimes landed inside a gap, while the stream shows every removal the
instant it happens. So the last situation is held and filled back in, with three rules that keep it
from inventing anything.

It only fills when the **whole** block is gone. Down and distance alone going absent is ordinary
football, between possessions or on a kickoff, and carrying "3rd & 6" across a punt would state
something false; a win probability or a last play still being there is what says the block is
present and the missing down is real. It expires after four minutes, because a probability from
that long ago is no longer about this game. And it is dropped the instant the score changes, since
a touchdown moves the probability, flips possession, resets the down and makes the last play the
scoring play, so everything held goes stale together.

### The test for "is the situation here" was asking about the wrong fields

The carry was gated on `homeWinProb !== null || lastPlay !== null`, on the reasoning that either of
those being present proved the situation block was real and therefore a missing `down` was real too.
That reasoning is false, and measurably so. Sampled every two seconds across fifteen live games, 600
samples: the field diagram was absent **27% of the time**, and in every one of those samples `down`
and `possession` were missing while `lastPlay` and the win probability were both still there. The
old test could never fire on the case it most needed to, so the diagram blinked out mid-drive,
between snaps, and through every timeout.

Asking the situation about itself fixes it, and the score guard turns out to be exactly the right
one. Everything that legitimately ends a possession on a dead ball also changes the score: a
touchdown, the extra point after it, a field goal. So the held situation is dropped precisely when it
stops being true, and the diagram still correctly shows nothing through the kick and the kickoff.
What survives is what should: a timeout, where the ball is spotted and it is still second and seven,
and the seconds between snaps of a live drive.

Measured against the deployed build on the same games at the same moments, 420 paired samples: 56%
drawn became 67%, with 80 recovered frames, all of them mid-drive plays. A punt is the one case that
slips through, changing possession without changing the score, and it costs a second or two of stale
down before the receiving team's situation arrives. That is a better trade than the flicker, because
a diagram that blinks out several times a drive teaches you to stop looking at it.

The carry window came down from four minutes to forty-five seconds at the same time. Its job changed:
it is bridging the gap between snaps now, not surviving an outage, and a down and distance from four
minutes ago belongs to a different drive.

## Tags must not promise more than the number supports

Three renames, all the same mistake:

- `WILD SWINGS` implied a property of the game. The number underneath is a rolling
  fifteen-minute window that decays, so the tag appeared and then vanished. It is now
  `RECENT SWINGS`. The window is right for this board: a game that was chaotic an hour ago but
  is now a blowout should not be advertised as wild.
- `COMEBACK LIVE` named a comeback the condition does not require. It fires on a tied game,
  where nobody is coming back, and on a leader defending a lead. It is now `GAME ON THE LINE`,
  and it suppresses `ONE SCORE, LATE` rather than stacking with it.
- `UPSET ALERT` fired while the underdog was **losing**, because the score gives credit for
  merely hanging around. The score still does, since that is right for ranking, but the tag now
  additionally requires the underdog to be level or ahead. `UPSET POTENTIAL` covers
  behind-but-within-one-score late.

The hero label used to follow the same discipline, saying `TURN THIS ON` above 75 and degrading
through `BEST GAME ON` to `BEST OF WHAT IS ON`. It no longer does; see the entry on the rating
being a continuum.

### `SHOOTOUT` was a fourth instance, and the bug has a shape

It fired on a 21-31 college game, which is neither close enough nor high-scoring enough, and it
was wrong on both halves for different reasons.

**Not close enough.** The gate was `margin <= 10`, while the same function uses 8 everywhere else
it asks whether a game is close: `ONE SCORE FINISH`, `ONE SCORE, LATE`, `UPSET POTENTIAL` and the
clutch term all say one score is a touchdown and two. Ten admits a two-score game. There was no
recorded reason for the difference; it now shares the `ONE_SCORE` constant with the rest.

**Not high-scoring enough.** The gate was `totalPoints >= 52` in college, against a median expected
total of 54.5 on a live board and a modeled typical of 55. The bar sat *below* average, so an
ordinary game earned the tag by finishing. Across 315 finished college games it fired on 14.3%,
one game in seven, on results like 31-21, 30-24 and 24-31.

**The shape is the thing to remember**, because it is the same bug as the 0-0 upset alert fixed the
same day: a raw accumulating quantity compared against a full-game constant. Points only ever go up,
so a fixed bar is guaranteed to be crossed given enough game, and "enough game" arrives in every
game. Auditing the rest of the tags for it found no others, and the reason is a useful test:
`margin` moves in both directions, ranks and periods are facts, and every other gate reads a
normalized term off the breakdown. `totalPoints` was the only raw accumulating value in a gate.

The fix compares against the **projected** total, which blends the pregame expectation with what has
actually happened, weighted by the square of how much game has been played.

The square is not decoration, and the first version without it was wrong in a new way. `total /
progress` is a linear extrapolation and it is violent early: Weber State at Colorado sat 14-7 seven
minutes into the first quarter, an unremarkable score, and twenty-one points at 13% of a game implies
a hundred and sixty. Weighted linearly that pulled the projection to 68.8 and called it a shootout,
so fixing "an ordinary total passes a fixed bar by finishing" had introduced "any fast start is a
shootout". Squaring the weight makes early evidence count for almost nothing and lets it take over as
the game actually happens.

It leaves finished games untouched, since the weight is one at full time either way. Re-run against
the same 315 finals afterwards: 7.3%, identical to the figure below. Only the live path moved, which
is the only place the fault was. A finished game is simply its own
final score, and a game that has put up 52 points by halftime projects past a hundred and is a
shootout on the spot, which is the case the old absolute rule and a naive "raise the number" fix
both get wrong.

Reusing the existing `pace` term was the obvious move and it does not work, for a reason worth
recording: `pace` clamps, and the clamp destroys exactly the information needed here. The NFL scale
saturates at a projected 54 points, and 15% of NFL games are one-score games above that, so *no*
threshold on the clamped value can be more selective than 15% in that league. College saturates at
70, where the floor is 6%. So the tag reads the unclamped projection and `paceScore` is now a thin
wrapper over it.

Both thresholds are percentiles rather than opinions, chosen so the tag means the same thing in each
league, roughly the top 7% of games counting only one-score ones. Against 315 finished college games
and a full NFL season of 256:

| | before | after |
| --- | --- | --- |
| college | 14.3% | 7.3% |
| NFL | 26.7% | 6.6% |

The leagues need different numbers for the obvious reason: 61 points is a shootout in one and a
Tuesday in the other. The first NFL pass used 60 games from five Sundays, which is 1.7% per game and
far too coarse to calibrate a percentage point on; the full season moved the answer enough to matter.

### A finished game can be un-finished by the feed that is supposed to be fresher

The rewind guard vets the poll against the held pushed document, on the reasoning that the push feed
is the fresher of the two. At the final whistle that stops being true. Captured in the history log,
one game, same score, same period, same clock, only the state moving, at poll-interval spacing:

```
02:53:40  in    13-16  wp 0.974
02:54:05  post  13-16  wp null    the poll gets it right
02:54:32  in    13-16  wp 1       the held pushed document takes it back
02:55:02  post  13-16  wp null
```

The win probability is the tell. A finished game has none, so `wp null` is the REST document and
`wp 1` is the pushed one still carrying its last value. On the board this is the hero card losing a
game to the recap and then reclaiming it, which is what kept being reported as "it disappeared and
jumped back".

Fixed without needing to know which patch does it, because there is a rule that is simply true: a
game that has ended cannot un-end. A one-way latch, in memory, holding every game this process has
watched finish.

**Two things bound it.** The latch only arms at period four or later, so a spurious `post` in the
second quarter cannot pin a live game as finished for the life of the process, which is the only way
this guard could cost more than the flap it prevents. And it is deliberately not persisted: a restart
correctly forgets, since the scoreboard it fetches on the way up will call those games finished
anyway.

Worth saying plainly: this one is reasoned rather than observed. By the time it was diagnosed the
affected games had settled, and 504 paired samples against the deployed build produced zero flaps in
either, so the fix is argued from the captured evidence rather than demonstrated against a live
recurrence.

### Most of what looked like oscillation was a deploy

Whole-snapshot events, not per-game corruption. At three timestamps every game on the board lost its
closing line at the same instant, and a few also showed the clock jumping backwards. The container
start time matches the third exactly. A Force Update recreates the container, which empties the line
store and `rawEvents` together, so the rating of every game with an upset term collapses until
`backfillLines` catches up, and the first REST poll has no held document to be checked against and is
free to be behind the push feed it no longer remembers.

So a deploy mid-slate is not free, and on a night of frequent deploys it produces exactly the
symptoms of a data bug. Persisting the line store would remove most of it.

## Polling is adaptive because the endpoint is undocumented

The ESPN scoreboard is public and undocumented with no published rate limit, so the poller is
conservative rather than trusting one. Thirty seconds while games are live, five minutes when
none are, which avoids roughly 3,000 requests a day for no benefit outside game windows. When
idle it schedules the next poll for just after the next kickoff, so nothing is missed by more
than one interval. Consecutive failures back off exponentially, and HTTP 429 is handled
explicitly, honoring `Retry-After`.

## Planning ahead is a different question

Games that have not kicked off get a separate `anticipation` rating, driven mostly by the
spread, because nothing we compute beats the market at predicting a close game.

Note the asymmetry with the live score. Pregame `quality` takes the **worse** of the two teams,
since planning an evening around a mismatch is a bad idea however good the favorite is.
`prominence` takes the **better**, since one blue blood is enough to put a game in the national
conversation. Broadcast slot feeds prominence too: networks allocate their best inventory to the
games they expect to draw, so ABC and NBC rate far above ESPN+.

The list is grouped by day, days in chronological order, ranked within each day. You plan Friday
before you plan Saturday, so a better Saturday game must never outrank an earlier day's.
Grouping happens on the client so day boundaries land in the viewer's timezone.

### The cap has to be per day, not per slate

A single cap over the whole window, filled by anticipation, quietly guts the near term, and the
failure is invisible because what is missing was never drawn. Over an eight-day college window
ESPN returns around 157 upcoming games. Ranking all of them together and keeping 60 let next
Saturday decide this Saturday's list: week 4 conference play outranks week 3's non-conference
schedule, so a live board showed 39 games for next Saturday and 17 of tomorrow's 80. Three games
kicked off that had never appeared in the planning list at all, and the symptom reported was "I
have seen two games for today all week".

Capping within each day fixes it, and the number is deliberately set above the biggest real
Saturday so that in a normal week it never binds and nothing is dropped: it bounds a pathological
response rather than making a ranking decision. Only the next few days are shipped at all, since
the client renders three and the old list spent most of its budget on days it discarded without
drawing.

The day boundary used for the cap is the server's, and the one used for grouping is the viewer's.
They agree whenever the two share a timezone; where they do not, a game near midnight counts
against the neighboring day's budget, which at this size trims nothing.

## What the expand animation actually costs

Animating height is a layout operation, so every frame repositions the card *and* everything under
it. On a full Saturday that is seventeen more live cards, a planning list of up to seventy rows and
the recap: roughly a hundred elements laid out twelve times in two hundred milliseconds. That, not
the animation itself, is where the stutter comes from.

**It is not a web limitation.** Native frameworks draw the same line: transform and opacity are
composited and cheap, size changes driven by layout are not. A native app pushing a long list down
by animating a height would stutter the same way. What the web lacks is a transition to
`height: auto`, which is why the height is set from script frame by frame.

`content-visibility: auto` was tried first, being cheap: it lets the browser skip layout for anything
off screen, with `contain-intrinsic-size: auto` so each element remembers its last rendered height
rather than collapsing to a placeholder and lurching the scrollbar. **It made no observable
difference**, which is itself informative. Off-screen work was not the cost, so the expense is in
the handful of cards actually visible, and at that size it is as likely to be repaint as layout:
each frame shifts cards carrying an SVG field, a probability bar and shadows, and all of it has to
be rasterized again. It stays in because skipping invisible work is right regardless, but it is not
the fix.

That leaves the FLIP rewrite: set the final height in one layout, then animate `transform:
translateY` on everything below from the offset back to zero. Transforms are composited, so it
avoids repaint as well as layout, which matters more now that repaint is the suspect. It is real
work here because the board re-renders from the push feed every few seconds, and a re-render landing
mid-animation would swap nodes carrying inline transforms.

Worth recording what was **not** the cause, since both were plausible and both were tested. The
per-second clock tick re-runs a label on every planning row, and the row calls `toLocaleTimeString`,
which is slow: measured at 0.037ms a call, 0.75ms a second as the board normally sits, 5.3ms with
the planning list fully expanded. Real waste, but a third of one frame once a second cannot make a
two-hundred-millisecond animation stutter. And a push landing mid-animation was ruled out from the
other end: the "updated" counter was seen ticking up in seconds throughout a stuttering expand, so
no snapshot arrived during it at all.

## The live list has to fold

Every live game renders, and nothing capped that. Measured on a 375-wide phone, a live card is
196px and an upcoming row is 57px, so the two lists scale very differently. Tomorrow's college
schedule has 80 games; assuming three and a half hours each, peak concurrency is 32 at around 9pm.
That is 6,272px of live cards, nearly eight phone screens, before the planning list even starts.

So the live cards fold. Folded is 80 to 100px depending on how many tags a game carries, and only
six show before an expander, the same number a day of the planning list shows and for the same
reason: the list is ranked, so the tail is the part nobody would switch to.

Six turned out to be short for the NFL (2026-10-11). Micah asked whether the cutoff was a game or two
under a normal Sunday, and it was: the history log peaked at 9 games live at once, and a game or two
sat behind the expander for two and a half hours of every one o'clock window. The biggest single
kickoff slot from 2024 to 2026 was 10 games, so the live list now shows the best game and nine more,
enough for a Sunday without byes. College Saturdays peak at 19 to 25, so there it is a few more
folded rows and the expander still does the work. Finished cards do not fold and stay at six.

The chips row is not gated at all. The conference note was held back for a while on the reasoning
that it would be wallpaper, and that reasoning is sound on its own terms, since conference games run
about 13% of a September slate and 90% of a November one. It was still wrong, because every other
chip in that row already shows when folded and the row already wraps for multiple tags, so it was an
exception with no rule behind it. The better argument for leaving it out was never the wallpaper one:
`stakesScore` already folds conference play into the rating, so the chip explains the number rather
than adding to it. That is an argument for *ordering* chips, not for hiding one of them.

It costs a wrapped chip row on some cards, and in conference season that will be most of them. A rule
with an arbitrary exception is worse than a slightly taller card.

What stays visible when folded is the part that decides whether to look closer: teams, records,
the closing line, possession, score, the tags, and the clock. **The clock is the argument.** Close
and late is the question this board answers and lateness is the dominant term in the rating, so a
folded card reading 24-21 with no quarter on it has hidden the thing that makes 24-21 interesting.
It rides in the rating column under the number, which is empty space next to a two-row team block,
so it costs width rather than height. "Not on your channels" survives folding too, since it decides
whether the game is a candidate at all.

Opening one adds the win probability bar, the down and distance, the last play, the network and
the conference note.

The hero starts open, but it folds like the rest. Starting open is a default, not a restriction, and
conflating the two produced a card that looked identical to every other card and ignored a tap.

Finished games do not fold at all. Everything folding hides is live-only: the win probability, the
clock line and the last play are all gated on a game being in progress, so a folded final toggled
the network chip and nothing else, which is a pointless interaction for about thirty pixels. They
keep the per-list cap instead, which is where their vertical space actually was, and the client used
to slice that list to five while the server sent twelve, leaving seven unreachable.

The network never folds either, on any card. Where to watch a game is not the bulky part, and hiding
it is exactly backwards on the card you are deciding whether to switch to. It costs a wrapped tag row
on a card carrying two long tags, which is the right trade.

## A game that has not started is not a close game

ESPN moves a game out of `pre` before a snap is played, for a weather delay or a long pregame, and
such a game reads 0-0 in period 0. Left in the live list it does not merely appear, it **leads**:
scoreless is maximally close, so it scores `tension` 1.00. Seen live on a Saturday, a delayed
Oregon game sat at the top of the board as the best thing on, recommending a game where the ball
had not been kicked.

So a period, not a state, is the evidence that football has been played. Games in `in` with period
0 are folded into the planning list instead, since "has not kicked off yet" is exactly what they
are, and dropping them would make a delayed game vanish from the board altogether. The row says
`Delayed` rather than a kickoff time that is no longer going to happen.

This is the third instance in two days of the same family, and the family is worth naming: **a
quantity that starts at its most extreme value and only becomes meaningful once play begins.** A
0-0 game is perfectly close. A 46.5-point underdog is perfectly ahead of the spread before kickoff.
Points scored start below any absolute bar and cross it simply by the game continuing. Each one
needed the same correction, which is to measure against how much game has actually happened.

## Kickoff alerts fire on the kick, not the clock

The alert used to fire when the scheduled time passed. A listed kickoff is when the television
window opens and the ball goes up five to ten minutes later, so the notification arrived while the
board still showed nothing live and every game in the window still read as upcoming. Reported from
both ends on the same afternoon: a kickoff alert for a game that had not started.

It now waits for the chosen game to actually be in progress, which is a transition like every other
alert in this file rather than a timestamp. Two details make that work. The window is grouped from
live and upcoming together, because a window empties as its games kick off, and grouping only what
is still pregame would shrink a twelve-game noon slate down until the last straggler looked like a
window with one game in it, which is the exact condition the primetime alert fires on. And
anticipation is remembered per game as snapshots go by, because a game drops its pregame rating the
moment it starts, and without the memo the game that just kicked off would rank last in its own
window.

The grace period grew from five minutes to two hours for the same reason: the trigger is the kick,
a delay can push that back a long way, and the bound now exists only so a game postponed to another
day does not announce itself when it eventually starts.

### Widening the window re-opened a hole the old one closed by accident

A restart mid-afternoon then announced a window whose games had kicked off before the process
started. Seen live: a kickoff alert nine minutes into the first quarter, reading "rated 13, not
expected to be much" about a marquee game. Two symptoms, one cause. The process had never seen those
games pregame, so the anticipation memo was empty and the rating collapsed to the favorite bonus
alone, which is 13 for two favored conferences; and kickoff windows were never seeded, so the
window looked unannounced.

The seeding block already existed and its own comment said a Force Update mid-Saturday must not
re-announce the afternoon. It seeded `hero`, `classic` and `upset`. Kickoff did not need it while
the trigger was a five-minute clock window, because a restart could not land inside one. Moving to a
two-hour state window silently removed that protection. Live games now seed their windows too, and a
game this process never saw pregame is never announced at all, so a rating nobody can vouch for
cannot be sent.

### Ranking and display are different jobs

The first attempt at the rating fixed it by clamping inside the ranking function, which is where the
board clamps. That made the two best games in a window tie at the ceiling, and a stable sort handed
the window to whichever came first, which was one that had not kicked off yet, so the window went
unannounced entirely. The clamp belongs only where a person reads the number.

The wording moved with it. Every other alert says "rated", meaning the live score. Before kickoff
the number is an expectation, and calling both "rated" is what made the notification and the board
look like they disagreed when the board had simply switched that game to its live rating the moment
it started.

## The poll was rewinding the push feed

Every thirty seconds the board went backwards. Measured on a live slate: six scores rolled back in
ninety seconds, 27-21, 23-17, 20-14, and one clock jumped from three seconds remaining to 723. The
regressions clustered exactly at the poll interval, which is what named the cause.

`poll()` replaced the held documents wholesale, and the REST scoreboard lags the push feed by a few
seconds. So each poll overwrote everything the stream had advanced since the fetch began, and the
next push put it back: a score appearing, vanishing, and returning, which is what a viewer sees.

A polled document is now taken unless it is demonstrably behind the one already held. Game state
only moves one way, so the test is direct: periods climb, the clock falls within a period, points
never drop. Anything failing that is stale and the pushed document stands. As soon as REST catches
up it is accepted again, which is what keeps polling able to heal a patch that went missing, and it
logs when it refuses so the frequency is visible rather than guessed at.

### ESPN can publish a win probability that is not possible

Caught by the history log the night it was added. Ohio State led Texas 20-3 with ten seconds of the
half remaining:

```
01:13:30   13-3   wp 0.2062   total 36.9
01:14:12   13-9   wp 0.1920   total 35.5     a score Texas never had
01:14:21   19-3   wp 0.4701   total 53.7     ESPN's number, during the scoring burst
01:17:04   20-3   wp 0.0961   total 38.1     what it should have been
```

The half then ended, so nothing refreshed for three minutes and the board showed that game at 53.8
the whole time. The first suspect was the win-probability carry, and it was wrong: 0.4701 appears
nowhere else in the game, so nothing cached could have produced it. ESPN simply published it.

**The obvious guard is a trap.** Letting the scoreboard override any optimistic win probability
fires on 31.3% of all frames and destroys the games this board exists to find: the 43-41 game that
ran to the wire sat at a seven-point margin with a probability saying coin flip and
`tensionFromMargin` saying 0.08, and the probability was right. The margin curve is deliberately
harsher than reality late, because ten points means something different with two minutes left.

So the guard is about impossibility, not optimism, and the bound comes from ESPN's own numbers
rather than from an opinion. Across 11,597 live frames:

```
scores behind    frames    max trailing win prob
1-8               2837                     0.984
9-16              2307                     0.662
17-24             1786                     0.194
25+               3415                     0.043
```

Trailing by seventeen or more, it never exceeded 0.194 in 5,201 frames. The threshold sits at 0.35,
most of the way to double the highest real value ever seen, and replayed across the whole corpus it
fires on exactly zero frames. The held value is dropped alongside it, since the reason it went wrong
is that the score moved underneath it, and the margin curve answers instead because it is the one
thing that is definitely current.

### Win probability needs its own carry

The situation carry fills a gap only when the *whole* block is absent, which is right for possession
and down and distance: those are either there or the play has not started. Win probability is not
like that. Measured across 690 live samples, it went missing on its own, with the last play still
present, in 62 of them, about one in eleven, and the all-or-nothing rule did not cover a single one.

The cost is not cosmetic, because `tensionScore` falls back to a margin curve without it and the two
disagree violently. A scoreless first quarter reads as perfectly close on margin and 0.99 on
probability, so one game sat at 19.6, fell to 7.6 and came back with nothing changed but whether
ESPN was sending the field; another moved 11.7 points with a probability step of exactly zero.

So it carries separately, for ninety seconds, and *not* abandoned when the score changes, which is
the opposite of the rule for the rest of the block. The two go stale differently: a carried "3rd & 6"
after a touchdown is precisely wrong, while a carried win probability is only approximately wrong,
and the alternative is a fallback that disagrees by nine tenths. Measured after: three losses in
ninety seconds became none.

## A faster feed changed what an old metric meant

`RECENT SWINGS` appeared on two 0-0 games at once. The tag reads `swing`, which was the **cumulative
sum** of absolute win-probability change across a fifteen-minute window, and a sum over samples
depends on how often you sample. That had been a constant at one poll every thirty seconds. The push
feed made it as often as once a second.

The evidence was two servers watching the same two games at the same moment: one running forty
minutes scored them 0.81 and 0.97 and tagged both, one running five minutes scored the same games
0.06 and 0.12. Neither had a point on the board.

It also measured the wrong thing even at a fixed rate. A close game's win probability wanders a
little every play and those wanders accumulate, while a blowout's sits pinned and still, so a 0-13
game scored zero while 0-0 games topped the list. That is `tension` wearing a different hat, and
`tension` is already a term.

So `swing` is now the **range**, high-water to low-water, inside the window. A range cannot be
inflated by looking more often, it ignores wandering that returns to where it started, and it still
catches a game that changes hands. Verified against a synthetic close game at both sampling rates:
0.158 at thirty samples and 0.160 at three hundred, where the sum gave answers an order of magnitude
apart. A genuine 40% to 80% move scores 0.80 and still tags.

**The general lesson is about what a faster feed silently changes.** Nothing about the swing code was
wrong when it was written; its meaning depended on a cadence that quietly stopped holding. Auditing
the rest of the server for the same shape found no other metric that accumulates across observations:
everything else either recomputes from current state or counts within a single pass. It did turn up
a different fault in the same commit, enrichment fired and forgotten on the push path, where it
resolved after the snapshot had already been published and so never landed at all. Normalizing builds
fresh objects each rebuild, so nothing carried over, and every push-driven NFL rebuild lost its
divisions, playoff seeds and standings win percentage until the next poll repaired it.

## The field diagram, and the coordinate system nobody documents

The rating cannot say what is happening. Fourth and one at the goal line and second and ten at
midfield can score identically, so an expanded card draws the field: ball, line of scrimmage, line
to gain, the drive so far, and which way the offense is going.

**`situation.yardLine` is yards from the *home* team's goal line, nought to a hundred**, whoever has
the ball. That is not self-evident and it was verified against nine live games rather than assumed,
by parsing ESPN's own prose and checking it predicted the number: "1st & 10 at PSU 42" with Temple
at home reports 58, "2nd & 10 at MICH 35" with Michigan at home reports 35. Nine of nine. Direction
follows from possession, home attacking a hundred and away attacking nought, and the line to gain is
the ball give or take the distance by that direction.

`situation.lastPlay.drive.start.yardLine` is in the same space, so the arrow spans the drive rather
than pointing vaguely downfield, and its length is the ground gained. That was checked the same way:
a drive starting at "OU 25" (75) with the ball at "MICH 29" (29) is 46 yards, and the description
reads "6 plays, 46 yards".

Four things it refuses to draw, all the same principle, that a picture which states something false
is worse than no picture:

- **Nothing without the whole situation.** `down`, `distance` and `yardLine` all go missing between
  plays, on kickoffs and through the gaps where ESPN drops the block entirely. No data, no field.
- **No line to gain on first and goal.** The distance overshoots the goal line, and a marker beyond
  the end zone is a line that does not exist.
- **No drive arrow when the drive contradicts the ball.** `lastPlay.drive` still describes the
  previous possession for a moment after a turnover, which would draw an arrow running backwards
  through the ball. Seen immediately: a team attacking nought reported a drive starting at nought.
  When the start is not behind the ball, it falls back to a stub showing direction only.
- **No field-goal range.** It is not derivable and would be invention.

### The diagram cannot match the television, and should not try

The field draws home defending the left end, always. On a broadcast the direction a team runs
depends on which end they took at the coin toss, so the diagram matches the screen about half the
time, and the mismatch is noticeable.

**It is not derivable from ESPN.** Every spatial field on a play, in both the summary endpoint and
the richer core play API, is one of `yardLine`, `yardsToEndzone`, `downDistanceText` and
`possessionText`. The first two sum to 100 and both are team-relative, so they say which end a team
attacks in the absolute coordinate space, which possession already told us. No field anywhere names
a physical end. (`side` looks promising in a key dump and is injury data: `"type": "Knee", "side":
"Not Specified"`.)

**The information exists, we just cannot reach it.** The first explanation written here was that CBS
gets it right because CBS produces the video, which is wrong: their apps have it right for games on
other networks too. What a rights holder has is the NFL's official feed, where the coin toss is a
recorded game event naming the goal each team defends. That is the missing piece, and ESPN's public
API does not carry it. Worth re-checking occasionally, and worth inspecting the network responses
behind any web scoreboard that does render it correctly.

**Recoverable from the viewer, and rejected anyway.** Teams change ends at the end of the first and
third quarters, so one tap to mirror the field would stay correct for the rest of that game if it
auto-flipped on even quarters. Turned down deliberately: a tap per game, lost on reload and
multiplied by however many games are being watched, is a worse deal than an orientation that is
stable and occasionally backwards. The arrow already carries the direction of the drive, which is
the part that means something.

### The arrow is drawn whole or not at all

Four faults, reported within minutes of it going live, and three shared a cause. The caret was
drawn *ahead* of the ball when there was no drive to show, which put it in the end zone near a goal
line and dropped it between the scrimmage and the line to gain whenever the distance was short. It
belongs behind the ball: it marks how far the drive has come, not where the next play is going.

Trying to keep it in bounds by clamping was the wrong instinct, and the sweep caught it doing the
same thing again from the other side, the back of the caret landing in a team's own end zone from
about its two-yard line. A clamped mark looks deliberate while sitting somewhere the ball has not
been, which is the stale-field fault wearing a different hat. So there is no clamping: **if the whole
arrow does not fit on the grass, there is no arrow**, and equally there is none without a real drive
long enough to show as a line, since a bare caret beside the ball tells a reader nothing.

Checked by sweeping every combination of ball position, direction, distance to gain and drive start:
11,400 arrows drawn, 1,200 refused, none in an end zone, past the line to gain or between the two
lines.

The last fault was cosmetic and had two causes: the caret carried a different opacity from its own
line, so it read as a lighter color and a separate mark, and the line ran underneath it, so it
showed through. One opacity now, and the line stops where the caret begins.

Yard numbers sit every ten, as a real field is painted, minus whichever ones the two lines are
standing on. Every twenty was tried first and read as a fault rather than a choice: with the forty
and the fifty both suppressed the row jumped from 40 to 20, where a 30 and a 10 would have fitted.

It updates from the push feed like everything else, which was measured rather than assumed: ball
movements arrive on push frames, never waiting for a poll.

## Verifying the model against real games

`scripts/replay.ts` replays a finished game play-by-play through the live model and prints what
the board would have shown at every snap. This is how the missing `clutch` term was found.

```bash
curl -s "https://site.api.espn.com/apis/site/v2/sports/football/college-football/summary?event=401858428" -o game.json
HOME_CONF=5 AWAY_CONF=15 HOME_RANK=16 npx tsx scripts/replay.ts game.json
```

**Pass the CONF and RANK variables.** The summary endpoint omits `conferenceId` and
`curatedRank`, which the scoreboard carries, and without them the replay silently scores both
teams as unranked FCS and understates everything. That produced a full round of wrong
conclusions before it was noticed.

### The town cannot be recovered from the lineups, only the market

The provider list holds both kinds of answer and only one of them is reliable. Satellite lineups are
scoped to the television market and name it correctly everywhere tried: Fitchburg to Boston,
Manhattan to New York, Beverly Hills to Los Angeles, State College to Johnstown, Bozeman and Bangor
and Honolulu to themselves.

The cable lineups looked like a way to recover the *town* when the network does not supply one, since
they are named after the headend. Measured across sixteen postal codes it is right thirteen times and
wrong in a way that matters: 60601 resolves to Marengo, sixty miles from downtown Chicago, and 75201
to Keller, a Fort Worth suburb. The first cable lineup in the response is not necessarily the one
serving that code.

So the town comes from a postal code lookup instead, in `places.ts`. Seventeen codes tried and
seventeen right, including 00501 and 99950, and the two the lineups got wrong. Cached for the life of
the process, misses included, since a town does not move and a code absent from the dataset will be
absent next time. It decorates a label and is never load-bearing: a failure is a missing word.

## The in-app explanation outranks the README

The `?` panel is kept current ahead of every other document here, and that ordering is deliberate.
It is the only explanation anybody reads while actually using the board, so a stale sentence in it
misleads a person mid-use. A stale sentence in the README misleads a maintainer, who can go and read
the code.

It is written for that reader and not for this one: no thresholds, no component names, no arithmetic.
A sentence that needs a number to make sense belongs in these notes instead.

So a change that alters what the board *appears* to do is not finished until `HelpPanel.svelte`
agrees with it, ahead of the README and ahead of this file.

## Three things the recap was saying that were not true

**The rolling swing window stopped rolling.** `SwingStore.record` trimmed the fifteen-minute window
on write, and `record` is only called for games in progress, so at the final whistle the samples
froze and `movement()` returned that value until the six-hour staleness sweep. A game that finished
five hours ago was still wearing `RECENT SWINGS`, and carrying its frozen swing into the recap
rating. The window is now applied when the value is read, which is the only place it can be applied
for something that has stopped being written.

**"Not on your channels" on a finished game.** The market annotation was applied to the recap as well
as the live board. It is advice about what to put on, and nothing is on: the label read as a reason a
game was listed low, and worse, it fed the board's watchable-first sort, so the recap was ordered by
television carriage. The recap is no longer annotated at all.

**The market was labeled with the viewer's town.** It came from the network's geolocation, so
somebody in Fitchburg saw "Fitchburg" when their market is Boston, and a name you do not recognize
invites you into a setting you never needed to open. The answer was already in hand: `pickLineup`
prefers satellite lineups precisely because they are named after the market rather than the
headend, so the chosen provider's `location` is the market. It is used when present, with the
geolocated city as the fallback.

## The field diagram asked for more than it needed

Two faults with one cause: every marker was gated on the whole situation block being present.

The card jumped, because the field is tall and the block lapses often, so everything below it moved
each time. And markers were hidden whose data was sitting right there: on the first play of a drive
ESPN publishes a yard line and a "1st & 10 at BUF 38" while `down` is still -1 and possession is
empty, so the card showed the text above a blank space.

The field is now always painted, and each marker asks only for what it uses. The ball and the line of
scrimmage need a yard line and nothing else. The line to gain and the drive arrow need a direction,
so they wait for real possession.

**Possession is recoverable and deliberately not recovered.** `situation.lastPlay.team.id` is
populated when `situation.possession` is null, but the moment possession goes missing is the moment
after it changed hands, when the team that ran the last play is the team that just gave the ball
away. On the kickoff that prompted this, the last play was Houston kicking off and Buffalo had the
ball on their own 38, so the arrow and the line to gain would both have pointed at the wrong end
zone, in the one moment somebody was looking at them.

## The board beats the television

FastCast lands a play about two seconds after it happens. A broadcast is ten to forty-five seconds
behind, worse on a streaming app. So the faster the feed got, the more reliably the board told Micah
what had happened before he saw it.

Polling slower is not the fix. That loses the intermediate states rather than delaying them: you
would get a thirty-second sample of the game instead of the game a little late. Granularity and
freshness are separate knobs and only one of them wants turning.

**The delay belongs on the client**, which was not the first design. A server-side hold at
`compose()` is tempting because both the poll and the push funnel through one assignment, and it
would cover a cold page load. But it is necessarily global, and the right number is a property of
the viewer's own feed: cable and a streaming app on the same sofa differ by half a minute. Buffering
snapshots in the browser delays the poll and the push alike, since both arrive the same way, and
costs one queue and no server change.

Two things it has to get right. The stream sends a *delta* against the previous snapshot, so `latest`
is kept separately from what is rendered: applying deltas to the delayed copy would build every
update on stale state. And only the newest eligible snapshot is promoted, never each in turn, or a
queue draining after a delay change replays the game in fast-forward.

**Notifications cannot be delayed this way at all**, which is the part that matters most. A push
arrives whether or not the page is open, so the browser buffer cannot reach it and the phone would
buzz "upset alert" thirty seconds before the play lands on screen: the most intrusive possible
version of the problem the feature exists to solve. The chosen delay therefore rides along on the
subscription record and the send is held server side by the same amount, recorded as sent when it is
decided rather than when it lands, so a held alert still counts against the cooldown and the daily
cap.

The one gap left is a cold page load, which gets the current state and spoils once. Closing it needs
a server-side ring buffer and a `?delay=` on both endpoints, which is most of the complexity for the
least of the benefit: opening the app cold is not the moment you are watching a play develop.

## Serving

The service worker is network-first for HTML and cache-first only for content-hashed `/assets/`.
An earlier version was cache-first on `index.html`, which meant a deploy did not reach a phone
until the *second* load, and quietly hid two fixes. `/api/*` is never cached, because a stale
scoreboard is worse than no board.

The static handler decodes the request path inside a try/catch. `decodeURIComponent` throws
`URIError` on input like `/%ZZ`, which was an uncaught exception in the request listener and
took the whole process down: one malformed URL, no auth required. The traversal check is
separator-aware, since a bare `startsWith` on the dist path would also accept a sibling
directory. Only GET and HEAD are accepted.

## Untested as of the first live run

The first night it ran there was exactly one live game, so **ranking was never exercised**.
Sorting, the hero pick, the "also live" list and the effect of the weight profiles on ordering
are all unvalidated against a real slate. Worth watching on a full Saturday: 41% of polls
cleared 55 with a single merely-decent game, which suggests the scale may be generous once
forty games are live.

## Why the score terms are shaped the way they are

`prominence` deliberately takes the **better** of the two programs. One blue blood is enough to
put a game in the national conversation, which is why a ranked team struggling against a MAC
opponent is a bigger story than an excellent Sun Belt game. Broadcast slot feeds into it because
networks allocate their best inventory to the games they expect to draw, so ABC and NBC rate far
above ESPN+.

Pregame `anticipation` is driven mostly by the spread, because nothing computed here beats the
market at predicting a close game. It inverts prominence and takes the **worse** of the two
teams, because planning an evening around a mismatch is a bad idea however good the favorite is.
A 45-38 college shootout and a 27-24 NFL game are not the same event, which is why the two
leagues are calibrated separately rather than sharing one scale.

`upset` uses the **pregame closing line**, not the ranking gap. Rank cannot tell a 27-point
mismatch from a coin flip and both can look like "ranked versus unranked". A live line is no good
either, because it moves with the game and prices the surprise away. The rank gap survives at 60%
strength as a fallback, so an unranked team beating a ranked one still registers.

The NFL has no AP rankings and no conference tiers worth speaking of, so prominence there is
rebuilt from the standings feed: record quality, playoff seeding, kickoff slot. Slot carries real
weight because every NFL network is a major one, so a Sunday night game is a deliberate statement
about the matchup in a way that "it is on ESPN" is not in college.

The conference-favorite bonus is graded rather than binary: both teams, then one, then neither.
It shipped binary, which tied the first two tiers together and made a cross-conference game rank
level with an all-AFC one.

### The pace calibration bug

`pace` was calibrated for college totals and applied to both leagues. NFL over/unders run around
46 against college's 53, so an NFL game could never exceed 0.38 on that term. It flattened the
whole NFL board, and the top game never crossed the `TURN THIS ON` threshold at 75. Fixing it
moved the NFL top from 69.6 to 75.2. Worth remembering that a shared scale is a per-league
assumption in disguise.

### Three weight profiles, removed

An earlier version shipped selectable profiles trading closeness against prominence. Measured
against a full Saturday of finished games, the top-ranked game was **identical under all three**,
nothing moved more than two positions, and what movement there was landed at positions nine
through twelve. It never applied to the upcoming list at all. A control that cannot change the
answer is not a control.

### What the distribution looks like

A typical week, which is why each tab has to be read against itself:

```
NFL  n=15   top 75.2   median 64.8   low 47.1
CFB  n=60   top 87.8   median 45.4   low 38.4
```

College is bimodal: two genuinely great games, a cliff, then 46 of 60 below 55. The NFL is flat,
with 12 of 15 between 55 and 75. A 30-team league with a salary cap produces a uniformly
competitive slate; a 130-team one produces a few marquee games and a lot of filler. The live
score runs higher than pregame `anticipation` on the same game, since closeness-and-lateness
dominates once the clock starts, so a 70 pregame can become a 90.

## Working out which games a viewer can actually watch

ESPN is a dead end here and it took four sources to establish it. The scoreboard labels every NFL
game `National`, including the eight that are plainly regional. The `core` API carries real
station call signs, but only for preseason games. 506sports' coverage maps sit behind a bot wall,
and Gracenote's own commercial API needs a paid key. TitanTV works but is keyed to an account
GUID, which means asking every viewer to register and dig one out of devtools.

What does work is the public tvlistings grid, keyed on nothing but a postal code. It reports what
each local affiliate is airing hour by hour, so a 1:00 slate that looks identical on the
scoreboard comes back as "WBZ is showing Bills at Texans" in Boston and "WFRV is showing Bears at
Panthers" in Green Bay. It refuses non-browser user agents with a flat 403, so the request sends a
browser one; results are cached six hours per market with a cooldown after failures, which puts a
market at a handful of requests a week.

**Without a postal code nothing is flagged.** Regionality can be inferred from the slate alone,
since a network airing several games in one kickoff window is by definition splitting them by
market. But that fires on four-fifths of a Sunday board, and a badge on four-fifths of the rows is
wallpaper rather than a signal. Marking the other fifth "national" is no better, because the chip
already says NBC or ESPN and those *are* the national windows. So the board says it once, as a dot
on the market control, and otherwise stays out of the way. College is excluded from the inference
entirely: fifteen concurrent games under "ESPN+" are fifteen separate streams, not a market split,
and the same count would lie.

**A postal code alone is not always one market.** The grid's default is the over-the-air list,
which near a boundary sweeps in every transmitter the area could receive: Fitchburg MA returns
Boston, Providence, Manchester and Springfield affiliates together, and a viewer receives one
market's worth of those. The first fix only narrowed when the lists visibly disagreed, three or
more matchups in one window. That was too weak, because whether neighboring markets happen to
show the same games in a given week is luck. It now always narrows through a satellite lineup,
which is scoped to the television market the postal code sits in and is the best available answer
to "which market is this really".

Nobody is asked to name their provider. The listings source has no streaming lineups at all, no
YouTube TV, Hulu Live or Fubo, only over-the-air, cable and satellite. That turns out not to
matter: every provider in a market carries the same local affiliates, and it is the affiliate that
decides which regional game you get.

**Call signs need care when normalizing.** Stripping transmission-class suffixes blindly turns
WFLD, FOX Chicago, into "WF", and WWLP into "WW". A trim only stands if what it leaves behind is
itself a valid call sign: K or W plus two or three letters.

## Notifications

### Knowing whether there is anywhere to put them

Everything else here is a cache of ESPN that rebuilds within a poll or two, which is why the
container is disposable and a Force Update is risk-free. Push notifications break that: a VAPID
keypair that changes silently invalidates every subscription anyone ever made, and the
subscriptions cannot be rebuilt from anywhere.

So the feature is offered only when there is somewhere real to keep them, and the server works
that out rather than trusting configuration. A container cannot be told it has a volume, but it
can look at `/proc/self/mountinfo`: a mounted volume is a separate mount from the container's own
layer.

The signal is the **mount point**, not the filesystem type. Checking the filesystem looks right
and is wrong: it assumes the container's layer is `overlay`, and this deployment's host uses the
btrfs storage driver, so `/tmp` inside the container reports `btrfs` and sails through as real
storage. Found by running the check inside the actual container instead of trusting it. A path
still covered by the root mount is on the container's own layer; a path with its own deeper mount
was handed in from outside. Memory filesystems are excluded separately, because Kubernetes mounts
the service account token as tmpfs on its own mount and it would otherwise pass.

Verified against the live deployment:

```
/app       not-writable                    (the image runs as non-root)
/tmp       container-layer   btrfs         <- the case that fstype alone gets wrong
/dev/shm   memory            tmpfs
/data      missing
```

The one case nothing inside a container can detect is a disk-backed Kubernetes `emptyDir`, which
is indistinguishable from a PVC from the inside and dies with the pod. That stays a documentation
problem.

### When a notification fires

The principle is that a notification's job is to tell you that you are watching the wrong game.
It follows that a notification you cannot act on is worse than none, since it only tells you what
you missed, and that everything fires on a **transition** rather than a state: a game sitting at
82 for twenty minutes is one event, not forty polls.

| | Fires | Gate |
| --- | --- | --- |
| Turn this on | Boosted live score crosses 85 | At least 60s of game clock left |
| Instant classic | The same game later crosses 87 | Second half onwards |
| Upset alert | The underdog's live win probability has come far enough from its pregame chance, and is still in doubt, to reach 85% of the most that line allows. Spread 6+ | First half: 0.55, so 12.5+ point underdogs only |
| Kickoff | Best game in a window of four or more games | At kickoff |
| Primetime | The only game in its window, NFL only | At kickoff |

The first three never fire for a game at halftime or in a delay: each one means "switch to this", and a
paused game is the one thing that cannot be switched to.

This table had drifted three rows out of date by 2026-09-23: it still said 75 and 85 after both
thresholds had moved to 85 and 87, and "fourth quarter only" for an upset alert that has had no
quarter gate since it moved into win-probability space. It surfaced when an upset alert arrived in
the second quarter. Every threshold change should come here in the same commit.

**Primetime is the exact inverse of kickoff**, so the two can never both fire. Kickoff says "this
is the pick of a crowded slate"; primetime says "there is nothing to choose between, but football
is on". No clock heuristic and no hardcoded slots are needed, because "the only game in its
window" finds Thursday, Sunday and Monday night on a normal week and, on a holiday week, also
finds the Thanksgiving afternoon games and Black Friday. An after-7pm rule would have missed
exactly those, and they are the ones most worth knowing about. Measured: three solo windows in a
normal week, eight in Thanksgiving week.

Both kickoff alerts carry how good the game is expected to be, in words and as the rating. That
matters most for primetime, whose premise is that the only game on might be a bad one; saying
"Not expected to be much" is the honest version of the alert rather than a failure of it.

Plus: seed state on the first poll after startup so a restart mid-slate announces nothing; one
notification per game per tier, ever; a global cooldown with simultaneous crossings coalesced into
a single message; a daily cap of three per league; and never notify about a game the market
lookup says is unavailable.

### Three rules that suppressed the games they existed to deliver

All found on one live Saturday, all the same shape: a guard written for a common case
silently killing the uncommon one it was supposed to protect.

**Overtime had no time left.** `secondsLeft` computes from the game clock, and college overtime is
untimed, so the clock reads zero: `(4 - min(period, 4)) * 900 + 0`. The `hero` alert requires sixty
seconds remaining, meant to drop alerts arriving twenty seconds too late to act on, so a double
overtime scored zero and was refused. Purdue and Wake Forest finished 38-36 in the second overtime,
rated 77.9, and sent nothing. An overtime possession takes minutes of real time; overtime now returns
infinity.

**The daily cap was a hard stop.** Three alerts and the league went quiet for the day, so an
afternoon of ordinary games could silence the best game of the evening, which is exactly the failure
the feature exists to prevent. It is now a soft cap: past three, an alert still goes if it beats the
best already sent by five, with a hard stop at six. Five because without a margin a slate drifting
upward trickles out an alert per point.

Making that work meant making kickoff-window selection pure. It used to mark a window announced
while choosing, and the cap is now judged on the chosen candidate's score, so a window could be
consumed by an alert the cap then refused and never be mentioned again.

**Kickoff never asked whether the games were any good.** It checked only that a window had four or
more, so four FCS visitors kicking off together qualified: Mercer at New Mexico, Northern Colorado at
Wyoming, Alabama State at Troy, UC Davis at SMU, best of them rated 26. The notification's own body
read "Not expected to be much", and the board ranked that game below the fold, so the alert was
pointing at something the board had already decided was not worth showing. The floor is 55, which is
exactly where `expectation()` stops being negative. Primetime stays exempt: its whole premise is that
the only game in its slot might not be good.

### How the thresholds were chosen

By replaying real games rather than by argument. ESPN's summary endpoint returns a
`winprobability` array joined to the play list, so a finished game can be pushed back through the
live scoring model play by play to reconstruct the score curve it would have had. For past
seasons the scoreboard drops the odds, but `pickcenter` still holds the closing line, so the
`upset` and `pace` terms can be fed properly.

A 71-game college Saturday:

```
T=70, 60s gate   -> 4 notifications
T=75, 60s gate   -> 2
T=75, 180s gate  -> 1
```

Four 2025 NFL Sundays, about 50 games:

```
T=70, 60s gate   -> 5, 4, 6, 3   (avg 4.5)
T=75, 60s gate   -> 3, 2, 6, 1   (avg 3.0)
T=80, 60s gate   -> 1, 1, 1, 0   (avg 0.8)
```

Two findings worth keeping. **The same threshold works for both leagues**, which the pregame
numbers suggest it should not: NFL `anticipation` tops out around 75 against college's 88, but
live peaks reach 87 against 92. Pregame is dominated by `prominence`, where college's blue bloods
run away with it; live is dominated by closeness and lateness, and NFL games are tight.

**The time gate is brutal because the model is built that way.** Lateness weighting means scores
only climb near the end, so most crossings happen inside the final two minutes and a three-minute
gate removes three quarters of them. Sixty seconds is the compromise: it keeps the genuinely
early crossings, which are the exceptional games worth interrupting someone for, and drops the
ones that crossed with twenty seconds left.

### The blowout upset the board could not see

UMass, 29.5-point underdogs, beat Rutgers 37-21. A 45.5-point swing against the line and the
story of that weekend. The model peaked it at **45.9** and would not have mentioned it, because it
stopped being competitive at halftime.

The cause is structural rather than a tuning error: `primary` carries 0.58 and measures closeness,
`upset` carries 0.07. On that game the `upset` term sat pinned at 1.00 for most of the second half
and moved the total by seven points. The board conflated "watchable" with "close", and a blowout
upset is neither close nor unwatchable.

What makes an upset compelling is not the margin, it is whether the improbable thing is going to
happen, which means it peaks while the result is still in doubt and drains once it is settled,
even as the winning margin grows. Reconstructed from that game:

```
Q1   7-7    underdog at 13%  ->  tension 0.06    still expected to lose
Q2  24-7    underdog at 67%  ->  tension 0.59    peak
Q3  27-7    underdog at 93%  ->  tension 0.25    decided
Q4  37-21   underdog at 100% ->  tension 0.00    over
```

Note the first quarter: level at 7-7 against a 29.5-point favorite scores almost nothing, and
that is correct. Being tied early does not mean much when there are three quarters for the gap to
reassert itself. The moment is the half.

So `upsetTension` became a third way to earn the dominant term, alongside `core` and `clutch`:
how far the underdog's live win probability has climbed from where the closing line put it,
multiplied by how much doubt remains. Magnitude survives the normalization, so a 29.5-point
underdog reaching 67% outscores a 7-point underdog reaching 60%.

The game now peaks at **60.8**, at Q2 with UMass 24-7, and decays to 40.1 by the fourth. Checked
for collateral damage across a full college Saturday and an NFL Sunday: alerts went from 2 to 3
and 6 to 6, and seven college games reached 0.5+ on the new term without crossing the alert
threshold. Upsets rank better on the board without adding notification noise, which is right,
because an upset is a different kind of event and has its own alert category.

**The lesson generalizes.** The same argument says the notification rule was wrong too: "underdog
ahead, within one score" measures the raw margin, and UMass were 16 ahead. The quantity that
matters is performance against the line, `underdog margin + spread`, which is +45.5 here against
+10 for a seven-point underdog leading by three.

### The board forgot what it had been saying all week

Ohio State at Texas was the game of the week, rated 100 on the planning list for days, and the
moment it kicked off it scored **32.8** and sat mid-board with nothing having happened. That is
structural: `core` is closeness times lateness and a 0-0 first quarter has neither, so the only
term left holding a marquee game up is `prominence`, at 0.18 of the weighting. The board threw
away its own best information at exactly the moment that information was all there was.

So the billing carries into the live score and fades out by halftime. It is computed rather than
remembered: `anticipationScore` needs only fields `ScoreInputs` already carries, so there is no
cache to go stale and nothing to lose across a restart, which is how the same idea in the alert
path gets caught out.

**The scoreboard gets a veto**, and it needs to be a fast one. A prediction the game has already
contradicted is worth nothing, and a 100-rated matchup sitting at 28-0 was simply wrong. The veto
reuses the live closeness curve rather than inventing a second one, squared so a contradicted
billing dies rather than deflates. For that game:

```
kickoff 0-0     billing 0.70   TOTAL 65.2
Q1 7:30 0-0     billing 0.53   TOTAL 54.9
Q1 7:30 7-0     billing 0.41   TOTAL 48.1     still a football game
Q1 7:30 21-0    billing 0.06   TOTAL 28.5     the billing was wrong
halftime        billing 0.00   TOTAL 46.2     judged on its own evidence
```

Margin rather than win probability, deliberately. Win probability carries the pregame prior, so at
0-0 it already reads 0.40 for an 80% favorite and would gut a marquee game's billing before a snap
had been played. The scoreboard is the only evidence here that is actually about this game.

The share is capped below one so a game still has to earn the top of the board: the best possible
billing loses to a genuine late thriller scoring 0.95 on closeness. It only has to beat the filler.
Checked against a live slate: two games moved, both of them freshly kicked off, and every blowout
on the board sat at exactly 0.00.

### The prior cancels itself out of the live upset term

`upsetTension` measures an upset in win-probability space: how far the underdog's live win
probability has climbed from where the closing line put it, times how much doubt is left. Both
halves of that subtraction carry the pregame prior, because ESPN's in-game win probability holds
the spread as a decaying prior, so the prior largely cancels and the term reads almost nothing on
exactly the games it was written for.

Oregon State, 25.5-point underdogs, trailing Texas Tech by **one point** in the third quarter:

```
upsetTension  0.032     ESPN still had them at 10.3%
upset         0.504     the scoreboard against the line, which is right
prominence    0.925  -> 16.7 pts
primary       0.095  ->  5.5 pts
```

Texas Tech's reputation was worth sixteen points of that game's rating and the upset itself was
worth three and a half. The board knew; it just had the knowledge wired to a term carrying 0.07
while the term carrying 0.58 was looking at a number the prior had flattened.

So the scoreboard-space measure becomes a dominant term too, at 0.75, **gated on the underdog being
within one score**. The gate is the whole thing. Without it this is a regression, not a fix: `upset`
saturates seventeen points past the line, which a 45.5-point underdog reaches by *losing by 28*, and
dropping the win-probability term in favor of the scoreboard one promoted exactly those games, one
of them from 9.7 to 44.7. `doubt` had been suppressing them all along. Being level, ahead, or one
score away is what separates an upset from a cover.

Both terms stay, because they guard different failures. Replayed across all 67 finished games with
a closing line: the 42 games where a real underdog was run off the field peak at 37.9 at worst and
under 30 for all but one, while the three genuine underdog wins peak at 53.7, 54.9 and 72.2.

### The result term could not rank results

`decisiveness` was `upset * 0.75`, and `upset` saturates. `MAX_VS_LINE` is seventeen, so
anything seventeen points better than the line's pace clamps to 1.00, which on a Saturday in
September meant:

```
ORE @ OKST   24.5-pt dogs, WON by 8    32.5 past the line   upset 1.000
USU @ WASH   28.5-pt dogs, LOST by 2   26.5 past the line   upset 1.000
GWEB @ LIB   28.5-pt dogs, LOST by 1   27.5 past the line   upset 1.000
```

Beating a top-ten team on the road and losing by two are the same number. A term whose job is to
rank results cannot rank anything when every real one is already at the ceiling, so the 0.75 share
was carrying the entire distinction, and it could not: a close final scores up to 0.952 on `core`,
so the ceiling for "this mattered" sat below the ceiling for "this was close". Oklahoma State
beating Oregon ranked fifth in its own recap, below a 14-16 game the favorite won.

Raising `MAX_VS_LINE` was the wrong fix. It is tuned for a game in progress and is what the upset
tag and the upset alert are calibrated against, so moving it moves both. A finished game is a
different question with a wider range, and it gets its own scale: the underdog's final margin on
top of the spread, over `DECISIVE_SCALE`, with a real-underdog floor at `UPSET_MIN_SPREAD` that the
old rule lacked entirely.

Swept against every finished game with a closing line. Thirty-four is where a 24.5-point underdog
winning outright lands near the ceiling without being pinned to it, which leaves room above for the
results that genuinely exceed it:

```
                      old   sc28   sc31   sc34   sc37   sc40
ORE @ OKST  won by 8  0.75   1.00   1.00   0.96   0.88   0.81
OKST @ TLSA won by 14 0.75   0.98   0.89   0.81   0.74   0.69
IDST @ USU  won by 12 0.75   0.98   0.89   0.81   0.74   0.69
CIT @ CLT   won by 2  0.75   0.80   0.73   0.66   0.61   0.56
```

Two games on that night's board moved at all. Oklahoma State went 68.2 to 80.1, and Michigan beating
Oklahoma went 54.8 to 54.5, losing a term it should never have had: a 5.5-point underdog winning is
a football game, and the new floor says so.

### A finished game is judged on whether it mattered, not whether it was tense

Those are different questions, and the recap answered the second by default because a final is
graded on closeness. UMass beating Rutgers as 29.5-point underdogs scored **23.1**: the biggest
result of the weekend, sorted to the bottom of the list people read to find out what they missed.

So an upset can carry a finished game the way closeness carries a live one, capped below what a
real classic scores so the best finish still leads. That single change reorders the recap into
something worth scanning:

```
80.6  WMU @ MICH    12-13   MICH -27.5   INSTANT CLASSIC, ONE SCORE FINISH
71.7  CIT @ CLT     43-41   CLT -20.5    OVERTIME, BIG UPSET
64.1  MASS @ RUTG   37-21   RUTG -29.5   BIG UPSET      (was 23.1)
60.9  OKST @ TLSA   10-24   OKST -13.5   BIG UPSET
```

Two supporting changes. Finished games get `UPSET` and `BIG UPSET` rather than `UPSET ALERT`,
because an alert tells you to go and watch something that is already over. And the closing line is
backfilled for finished games, not only live ones: a game that started and ended between two polls
was never seen live, so the recap had no line to judge the result against.

### Concurrency changes the wording, not the decision

How many other games are live is a good measure of how valuable a notification is: the Michigan
alert fired with 19 other games running, which is exactly the "you are watching the wrong game"
case. It was tempting to make it a gate, and that was wrong. Two of the NFL alerts fired with
nothing else live, one of them a game that peaked at 86, and suppressing that assumes the viewer
is already watching something. They might simply have forgotten it was on. So the count picks the
phrasing instead: "Switch to X" when there are alternatives, "X is worth putting on" when there
are not.

### Telling a dead subscription from a living one

Reinstalling the app orphans a subscription, and nothing in the obvious places notices. The
reinstall is a fresh service worker with a new endpoint, the old record survives because the
browser does not reliably unsubscribe on uninstall, and the push service keeps returning success
for the dead endpoint rather than the 410 that `send` watches for. Deduplicating at subscribe time
cannot help either, because the new install has no memory of the endpoint it replaced, so the
server cannot know which record the new one supersedes.

Nor can staleness be keyed on the viewer opening the board. Somebody can turn alerts on and then
never open it again, so "has not loaded lately" describes a satisfied user, not a dead
subscription.

The one thing that tracks the subscription rather than the person is the service worker, which
runs on push receipt whether or not the app is open. So it acknowledges: every push it shows, it
posts its endpoint back, anonymously and keyed on the endpoint, because the worker has no session
to present and the endpoint is already the subscription's secret. Two timestamps record the two
sides. `lastPushAt` moves when a push service accepts a message; `lastAckAt` moves when a worker
says it arrived. A living install keeps them level and a dead one lets the first pull ahead.

The gap, never the wall clock, is what the prune acts on, and that is what keeps a quiet stretch
safe: a subscription nobody had reason to push to accrues no gap however old its last
acknowledgement, and a phone that was merely asleep closes the gap as soon as it answers the queued
push. Thirty days is generous on purpose. Catching orphans is easy, since their gap grows without
bound; the number has to clear the other direction, the longest a real phone can go unacknowledged
across sleep, dead zones and iOS throttling.

### The board re-registers itself, which is what makes the rest safe

Registering only when a category is toggled left two silent failures, and the prune would have
made the first one worse.

A subscription could die and stay dead. Push services rotate endpoints, and the only cure was
toggling a category off and on, which nobody knows to do. And anything learned *after* subscribing
never arrived: the market resolves from a snapshot, so subscribing from the college tab registered
no market at all and the promise that alerts skip games you cannot watch was doing nothing; a
changed favorite conference moved the board's own ranking without reaching the alerts that use the
same boost.

Re-registering whenever any of those inputs change covers all of it, and repairs the endpoint on
the way past. It never prompts: permission already being granted is what makes it a repair rather
than a request. Two details matter. The explicit toggle stays authoritative and records what it
sent, so the background sync does not repeat it, and a burst of changes is debounced, so ticking
four conferences is one update. And a re-registration carrying no market must not erase a known
one, since the zip is null until a snapshot resolves one, which on the college tab may be never.

#### The billing was being spent too early

The fade from kickoff to halftime was linear, which sounds neutral and is not. Bills at Texans, an
80 on the planning list, was down to three quarters of its billing seven minutes into the first
quarter at 3-0, and 3-0 in the first is a game that has said nothing yet. The board was discounting
the only evidence it had, on a clock, before any other evidence existed.

A quarter-circle fade holds it while nothing is happening and then drops it quickly:

```
              kickoff  Q1 half  end Q1  Q2 half  halftime
linear          0.80     0.60     0.40    0.20       0
quarter circle  0.90     0.84     0.68    0.39       0
```

The scoreboard veto is unchanged and still squared, so this only slows the *clock* half of the
decay. A game that is 21-0 still loses its billing immediately, because that is evidence rather than
elapsed time.

Measured against the deployed build on a live Sunday slate: most one o'clock games moved up four to
nine points, which is the difference between a marquee kickoff sitting mid-board and sitting near the
top where the planning list had it an hour earlier.

### Anything that shapes the rating has to live in `combine`

The browser recombines the score components itself, so that picking a favorite conference reorders
the board without a round trip. That makes `combine` the real definition of the rating, and anything
applied outside it exists on one side only.

The billing floor was added in `scoreGame`, which is server-side. The feed said 47 and the board
drew 28, because the client recombined without it, and taking `billing` out of `primary` at the same
time meant the client was now *worse* than before the change: the term had been removed from the one
place the browser could see it and put somewhere the browser never looks.

Moving the floor into `combine` fixes both sides at once and makes the divergence impossible rather
than fixed. Checked card by card afterwards, every rating on screen matches the server to a tenth.

### Two surfaces, one game, two different numbers

The kickoff notification quotes the pregame rating. The board, from the first snap, quotes the live
one. So a viewer was told "expected 80", opened the app a minute later and found the same game at 54,
sitting in the hero slot looking ordinary.

No curve fixes that. Carrying the billing at some fraction narrows the gap and leaves one, because
the two numbers come from different formulas: `anticipationScore` weighs a spread, the worse of the
two teams and a broadcast slot, while the live score weighs closeness, lateness and what has
happened. Tuning one to land on the other would be distorting the live score to match a number
rather than to be right.

So the billing became a **floor on the total** rather than a term inside it, at full strength. Before
a game has said anything, its rating simply is what the planning list said it would be, because that
is the only evidence anybody has. `fade` and the scoreboard veto are both 1 at kickoff, so the floor
equals the anticipation exactly and the board cannot print a smaller number than the notification
quoted. By halftime the floor is zero and the live score has been on its own for some time.

`maxTotal` still outranks it: a four-score game in the fourth quarter is over however good it was
supposed to be.

### The billing floor started making claims the alerts could not support

One primetime notification got three things wrong at once and two of them were the same fault.

`combine` floors a rating at what the game was billed as, so the board does not under-rate a marquee
kickoff while nothing has happened. The live alert path read that same number, so Denver at Kansas
City cleared the classic threshold at **0-0 with fifteen minutes on the clock**, on an anticipation
of 74 and thirteen for two favored conferences, and went out titled "is turning into something".

Live alerts now judge what a game has earned, with `billing` taken back out. Every one of them claims
something about how the game is going, and the floor is explicitly not evidence of that. At kickoff
the same game scores 37.8 rather than 87, below both thresholds, and the favorite bonus is still in
that number: it is the billing that is removed, not the preference. Kickoff and primetime are
untouched and still rank on anticipation, because announcing that a good game is starting is what
they are for.

The second symptom followed from the first. The live and kickoff paths are independent and both
answered for that game, so the notification led with one and offered the other as "Also worth a look:
DEN at KC", recommending the game it was already about. Candidates are now unique by game, taken
after the sort so the better claim survives.

The third was separate and simpler: the body quoted "DEN 0, KC 0" as though a scoreline were a reason.
Nil-nil is the one score that says nothing about the game it describes, so it is omitted and the clock
speaks alone.

### No notification may assume a time of day

"Worth clearing the evening" arrived at one in the afternoon, for a Sunday window. The wording bands
are comparative judgments about a game, and the moment one of them names a part of the day it reads
as a template nobody checked. The NFL plays at one, four and eight; college starts at noon.

## Landing on the tab with the football

**Removed 2026-10-01.** Micah: "can you remove the feature where we focus the tab with live games
lol. just remembering what the user last selected is fine. maybe you can put a dot on the tab to
indicate live". The tab is now only ever moved by a tap and is remembered, and a red dot on a tab
says that league has games on, which answers the question the switch was trying to answer without
taking the choice away. What follows is the reasoning it was built on, kept because the two rules
it learned would apply to anything that tries to choose for the viewer again.

Opening the app on a Sunday and finding a college tab with nothing on it, because that is where the
tab was left in September, is a small thing that happens every week. So when exactly one league has
live games the board picks that one and persists it, which makes it a selection rather than a hint.

Two rules keep it from being irritating, and the second was got wrong first.

A tap always wins. The board must never argue with somebody who has just told it where they want to
be, so a manual choice suppresses the automatic one until the situation itself changes.

**And "nothing on anywhere" is not a change in the situation.** The first version treated any change
in the answer as grounds to re-decide, including the answer going empty. Caught in testing: the live
count dips through zero whenever an afternoon's last game ends, and every dip revoked the viewer's
own choice and re-picked for them, so a deliberate tap survived exactly one poll. Only a change in
*which* league has the football counts. That also makes it immune to the live count wobbling, which
this board has a history of.

The decision waits for both leagues to have loaded. Deciding from whichever answered first would
sometimes pick a league because the other had not replied yet rather than because it had nothing on,
which is only possible to get right now that both leagues stream at once.

### The status line was reporting the delay as a fault

`relativeTime(snapshot.updatedAt)` reads the board, and once the board is held back the board *is*
the delay: at thirty-five seconds it said "35s ago" while pushes were arriving every two, which is
indistinguishable from a stalled connection. Naming the delay outright, "35s behind", was the first
attempt and no better, because the line is where a viewer looks to find out whether the thing is
working.

They are two facts and they now get two labels:

```
● just now   the feed is talking to us     read from `latest`, never from the board
  −15s       we are behind on purpose      quieter, bordered, only shown when set
```

The freshness half had to move off the rendered snapshot and onto the received one, which is the
same distinction the delay buffer already keeps for applying stream deltas. "50s ago" with nothing
live is still correct and still shown: the poller backs off when there is no football, so the feed
genuinely has not spoken, and that is worth knowing.

## What the delay must not hold back

The board delay is a blunt instrument by design: it buffers whole snapshots, so anything carried on
one inherits it. The build id is carried on one, and `UpdatePrompt` was reading it from the delayed
copy, which meant a deploy went unannounced for as long as the delay was set. At two minutes the
control that exists to stop the board spoiling a broadcast was deciding when somebody hears about a
new version of the app.

So the build is tracked separately, from the feed rather than the board. The rule the delay follows
is that it holds back anything that describes the game and nothing that describes the service.
Notifications are the other side of the same rule, and go the opposite way: they *are* about the
game, cannot be reached by a browser-side buffer, and so are held server side by the same number.

## The settings row stopped fitting

Four controls, and on a phone picking a second conference pushed the last one onto a new line. Every
setting added makes that worse, and the labels grew without bound on their own: `Favorites` joined
the whole selection while `Alerts` had always used a count, so two conferences was enough to wrap.

Collapsing them behind a button costs the thing the row was quietly good at, which was saying what
the board is set to without opening anything. So the button carries a summary line instead:

```
Settings ▾   AFC, NFC · 01420 · 5 alerts
```

One line, `text-overflow: ellipsis`, never wrapping however much is added later. On a phone the
header went from 121px to 79px with the row closed.

A "something is non-default" dot was the first idea and is useless in practice, because on a board
somebody actually uses everything is non-default. Saying *what* is set costs barely more room.

Three details worth keeping. The favorites are listed up to three and counted after, since naming
six conferences pushes the market and the alert count off the end and lets the least important
setting crowd out the rest. The delay is deliberately absent from the summary, because the status
indicator already reads "35s behind" a few pixels away. And the row is hidden rather than removed
from the DOM, so the pickers keep their own state, a half-typed postal code included, which also
means `display: flex` has to be overridden explicitly or the `hidden` attribute does nothing at all.

## Telling an open board that it is out of date

The service worker cannot do it. `sw.js` is copied into the build untouched and names no hashed
bundles, so it is byte identical between deploys and `updatefound` never fires.

Three approaches, in the order they were tried:

1. **Re-fetch `index.html` on a timer** and compare the script tag. Works, but is exactly as slow
   as the interval, and five minutes is a long time to sit looking at a stale board.
2. **Check when a poll fails and then recovers**, on the theory that a restart means a deploy.
   This shipped and was wrong. It was lifted from an app with a persistent event stream, where a
   dropped connection genuinely is unambiguous evidence of a restart. Polling has no equivalent: a
   container that comes back between two twenty-second polls produces no error at all, so the
   check never runs. The symptom was precise and it is worth remembering as a diagnostic: the user
   never saw the "offline" indicator during the update, which is the same thing as saying the
   trigger never fired.
3. **The server reports the bundle it is serving** on every snapshot. The board already asks for
   one every twenty seconds, so a deploy is noticed on the next poll, with no extra request, no
   timer, and no dependence on anything having failed.

The general lesson is about porting: the mechanism moved across cleanly but its *precondition* did
not, and nothing complained. A trigger that relies on an outage is only reliable where an outage
is guaranteed.

## ESPN has a push feed, and it is reachable

There are no webhooks, but ESPN runs **FastCast**, the websocket service its own site uses for
live scores. It is undocumented, like every other endpoint this project uses, and it works:

```
1. GET  https://fastcast.semfs.engsvc.go.com/public/websockethost
        -> {"ip": "pe<uuid>-<ip>.fastcast.semfs.engsvc.go.com", "securePort": 9573, "token": "..."}
2. WS   wss://{ip}:{securePort}/FastcastService/pubsub/profiles/12000?TrafficManager-Token={token}
3. send {"op":"C"}                                     -> {"rc":200,"hbi":30,"sid":"..."}
4. send {"op":"S","sid":sid,"tc":"scoreboard-football-nfl"}  -> {"rc":200}
5. receive {"op":"P","tc":...,"pl":...} pushes; {"op":"B"} is the heartbeat
```

Two details cost time. Node's built-in `WebSocket` fails the upgrade; a manual handshake over
`https.request` succeeds, with or without an `Origin` header. And the path is right even when it
returns 404 to a plain GET: `{"rc":404,"op":"ERROR"}` with a `Server: Fastcast/4.1.26` header is
the service saying "that was not an upgrade request", whereas an unrecognized path returns an
empty 404. That distinction is what located the correct path.

Valid topic found: `scoreboard-football-nfl`. Per-event names of the shape `gp-football-nfl-<id>`
and `event-<id>` are all rejected, so the scoreboard topic appears to be the unit.

**The payload is RFC 6902 JSON Patch**, captured live against women's college volleyball:

```
{"op":"P","mid":1978179,"tc":"scoreboard-...","pl":"{\"ts\":...,\"~c\":1,\"pl\":\"eJyLrlbK...\"}"}
```

`pl` is a JSON string whose own `pl` field is base64 zlib. Inflated:

```json
[{"op":"replace",
  "path":"s:400~l:402~e:401897757/competitions/0/competitors/1/linescores/0/value",
  "value":23}]
```

Two layers of `pl` is the trap: base64-decoding the outer one yields noise, which looks like an
unknown compression format and sent the first attempt down the wrong path entirely.

Deltas, roughly 230 bytes each, keyed by ESPN's `s:<sport>~l:<league>~e:<event>` uid, with paths
that land directly on the scoreboard document the REST client already parses. Measured 13 pushes
in 35 seconds across a dozen live matches.

That makes the shape obvious, and it is what ESPN's own site does: fetch the scoreboard once for
initial state, subscribe, apply patches, re-score. It would take the live board from roughly fifty
seconds stale to a couple of seconds.

Now built, together with SSE, because either both or neither. The chain is: a patch arrives, it is
applied to ESPN's own document, that document is re-normalized and re-scored, and the new board is
pushed to every open client.

**The raw document had to be kept.** `fetchScoreboard` normalized and threw ESPN's structure away,
and patch paths address fields inside exactly that structure, so there was nothing to apply a delta
to. The poller now holds the events by uid and re-normalizes after each burst, which also means a
pushed update is scored by the same code as a polled one rather than by a parallel path that could
drift.

**Bursts are coalesced.** A single play produces a dozen patches as the clock, score, drive and
situation update in turn, and rebuilding on each would re-score the slate a dozen times to reach the
same answer. One second of gathering collapses that, and is still an order of magnitude fresher than
the poll it sits on top of.

**Polling stays, and is the floor.** REST still owns odds, standings and the schedule, none of which
come down this feed, and it repairs anything a dropped stream missed. Every reconnection forces a
resync for that reason: a patch carries only the field that changed, so a gap leaves the held
document wrong in ways no later patch corrects. That resync is skipped while a poll is already in
flight, since at startup the socket connects mid-poll and both would fetch the same slate.

Measured on a quiet night: `push(5)` and `push(1)` rebuilds arriving between polls, and a client
holding a stream open received four boards in a hundred seconds, two of them seven seconds apart.

### A push must not carry the whole board

The first version sent the entire snapshot on every push, which measured 223KB, of which 215KB was
the planning list. Seventy-five seconds of watching a board with nothing live cost 900KB, and the
ceiling with a full slate and a one-second window was around 13MB per client per minute. That is a
lot of bytes to move eight kilobytes of scores.

So a push leaves the planning list out when it has not changed, and the client keeps the one it
already has. It is compared rather than assumed, which matters: when a game kicks off it leaves the
list, the comparison fails, and the new list goes out. Omitting it blindly would have shown that game
as live and upcoming at once until the next poll. The field is omitted rather than emptied, since an
empty array would read as "every upcoming game is gone".

Measured after: 120KB on connect, 8KB per push, and a frame in between that correctly resent the list
at 223KB when the schedule poll grew it from 80 games to 155.

The coalescing window stayed at one second. The bandwidth problem was caused by sending the wrong
data, not by sending it too often, and making every viewer's board staler would have been treating
the symptom. If volume is still a problem on a full slate, the next lever is sending only the games
that changed, not slowing down the ones that did.

### What the numbers actually are

The client polled every 20 seconds and the server every 30, so worst case a score was 50 seconds old.
FastCast alone would have made the server fresh within a second while leaving the client's 20-second
poll as the new ceiling, which is why it was never worth building on its own. With both, a play
reaches an open board in about a second.

The stream carries the build id exactly as a poll does, so the update prompt keeps working off a
direct comparison rather than off a reconnection. Who's Home does the same thing in the other
direction: it treats a reconnect purely as a cue to re-run its bundle check, never as the answer.
A reconnect is evidence of a restart, not proof of a deploy, and a sleeping phone produces one
without anything having shipped.

### What a second capture, against live football, added

Three things the first pass had wrong or had not seen.

**`op:"R"` carries patches too, not just `op:"P"`.** Decoding only `P` made the feed look like it
had gone silent after an opening burst while updates were in fact still arriving.

**The inner `~c` field says how the payload is encoded.** `1` is the base64 zlib described above;
`0` means `pl` is already the patch array as plain JSON. Assuming compression throws on every
uncompressed message.

**Unanswered websocket pings are what actually kills the session.** These are protocol-level ping
frames, not the application `op:"B"` heartbeat, and they are easy to miss because a JSON parser
skips them silently as unparseable. Without pongs the feed stopped after about two minutes and
looked like a quiet topic; with them it ran continuously, roughly 130 patches a minute across
three or four live games, answering about six pings a minute.

The payload is what the board needs: `status/clock`, `status/period`, `competitors/N/score`,
`linescores`, and the whole `situation` block including possession and down and distance. So the
feed is confirmed usable for college as well as the NFL. Volume against a full Saturday slate is
still unmeasured, and that is the open question before building on it.

This also settles the SSE question, which was previously "no". That answer assumed the server
stays 30 seconds behind ESPN, which makes pushing to the client pointless. The two go together:
FastCast without SSE mostly wastes the freshness, and SSE without FastCast is a 20-second
improvement on a 50-second problem. Either both, or neither.

### The odds vanish with the game

Reusing a past day's matchups needs the lines that day was played on, and ESPN drops the odds the
moment a game kicks off: 20260912 returns eighty college games and not one spread. The cards print a
line and the pool uses it to keep FCS visitors and their forty-five point mismatches out of the
picture, so without it there is nothing to photograph.

Two heuristics were tried and both were worse than the problem. Giving every game a tight invented
line disabled the mismatch guard and walked Howard at Indiana into a screenshot as a one-score fourth
quarter. Sizing the line by the rank gap collapses in college, where almost everybody is unranked, so
every game came out a pick 'em.

So `KNOWN_LINES` is a table, keyed `AWAY@HOME`, holding the lines those matchups were actually played
on. Being a table is the point rather than a shortcut: on a day with no odds only the listed games are
eligible, so the slate is the one already known to make a good picture. Add to it when a better
Saturday comes along.

## Regenerating the screenshots

```bash
npm run screenshots
```

That builds, starts a mock board, photographs both leagues live and upcoming, and stops it. Nothing
else needs to be running and nothing is fetched.

The README shows four panels: live and upcoming, for each league. A live board only exists while
games are being played, and waiting for a Sunday to document a UI change is not a workflow; the
alternative, shipping stale images, is what actually happened, twice. So the pictures come from a
recorded slate, `scripts/screenshot-slate.json`: the week of 2026-09-17, as it stood the afternoon
before, which is the week the pictures have shown since they were first taken and the one Micah
wanted kept. It holds teams, pregame records, ranks, closing lines, networks, nfelo strength, the
listings for the postal code, and which six games go on each live board in what order. The mock
reads only that file, and the page's clock is pinned to the recorded afternoon so rows show
kickoff times and day headings rather than "Now".

It was recorded rather than fetched each time because every capture used to rediscover the same
things: which week to borrow, lines that ESPN drops from a played game's scoreboard, records that
already include the game's result. Micah: "there should be practically nothing to re-build/
re-discover when we do these screenshots. it should just be as simple as: run the app and take
them". `node scripts/mock-board.mjs --record` rebuilds the file, and is only for changing which
games the pictures show; the choices it makes are in `RECORD` at the top of that step.

What is fabricated, and the details learned the hard way about doing it well:

- **Only the live scores, clocks and situations are invented**, fixed in `SITUATIONS`. Every
  rating is produced by importing the real scoring model, so the pictures follow tuning and can
  never show a number the board would not produce. A scoring change moves the numbers and needs
  no new pictures unless the look changes.
- **The fabricated game has to fit its real line.** A 24-23 fourth quarter for a 45-point FCS
  underdog makes the model correctly scream `UPSET ALERT` at every card. The live pool is limited
  to lines inside 25 points, best matchups first.
- **Live records are invented, plausibly.** Five games in, NFL records scale a published set of
  full-season predictions and college derives them from the AP rank, because a reader does not
  know the records are props and a 4-1 Titans makes the app look like it cannot judge football.
- **The drama lands on a game that deserves it.** Situations are dealt in order and the first is
  a one-score game inside two minutes, so the live list is ordered by matchup quality.
- **Listings cannot be asked of a past week**, so the recording states them: New York affiliates
  for the broadcast networks, and the two games the first pictures showed as out of market. The
  postal code is `10001`, deliberately generic, since a README is a public page.

Headless Chromium comes from Playwright, a dev dependency, rather than a browser already on the
machine. Edge here writes no file at all and reports no error, headless or not. Firefox does work
but shares process space with whatever the user has open, and filtering its processes by start
time to clean up kills content processes belonging to their real session.

**Retake whenever the board's layout or chrome changes**: the header and controls, the card or row
structure, the tag set, colors, or anything that changes what a glance at the board looks like.

## The scale could not reach its own top, and the labels were calibrated to a range it never hit

Measured across 58 live games and 10,529 live snapshots from the history log. The complaint that
started it was that live ratings felt low, in both leagues.

The ranking was not the problem. Every one of the twelve highest-rated moments on record was a
one-score game inside the last six minutes, and a suspicion that big underdogs were being rewarded
for merely covering turned out to be an artifact of measuring by final margin instead of the margin
at the moment being rated. Cal Poly at San Jose State peaked while **tied in the fourth with 5:15
left** as a 21.5-point underdog, and lost by ten afterwards. Rating that moment highly is correct.

Three things compressed the numbers.

**The ceiling was unreachable.** The weights summed to one, so a hundred required every component
maxed at the same instant, and two of them are close to mutually exclusive: a marquee game is not an
upset, so `upset` and its seven points were forfeit for exactly the games that should score highest.
`stakes` averaged 0.13 at the moment games peaked, for five more points that were never collected.
The best thing ever recorded earned **86.1**.

**The lateness ramp is steep**, by design. For one-score games only, the median rating is 27.8 in
the first half, 29.0 in the third quarter, 40.4 in the early fourth and 63.6 inside the final two
minutes.

**So the labels described almost nothing.** `BEST GAME ON` needed 55 and `TURN THIS ON` needed 75.
Across every minute of live football on record the board said `BEST OF WHAT IS ON` for **81% of
college minutes and 84% of NFL minutes**. Four times in five it apologized for what was on.

Two of the three are fixed here. `stakes` loses its weight to `primary`, and `prominence` and
`upset` share one budget of 0.25 through `max`, so a game earns it for being big *or* for going
wrong and is not docked for failing to be both. The ceiling moves to 91.5 and the number of games
peaking above 85 goes from one to four. This is a rescale and not a reranking: across every minute
with more than one live game, the top game is unchanged **92.4%** of the time.

The labels move to 55 and 35, which splits the three roughly evenly rather than leaving the
apologetic one up four minutes in five.

The alert bars had to move with the scale rather than stay put, or the reweighting would have
silently doubled the notifications. The old `HERO` bar of 75 was cleared by five of the 58 games and
would now be cleared by nine; 85 lets the same five through. `CLASSIC` moves 85 to 90 for the same
reason, and later to 87: the 90 was calibrated before the contest scaling and the clutch gate
pulled the top of the scale down, after which the best rating in the whole corpus was 88.0 and the
alert could not fire at all. Recalibrating a threshold before making further changes to the thing
it measures is how that happened. `KICKOFF_MIN_SCORE` is deliberately untouched, because it is compared against anticipation,
which has its own weighting and never passes through `combine`.

**The lateness ramp then moved too**, once it was clear the complaint was specifically that a close
third quarter reads too low. The exponent goes from 2 to 1.3.

The first attempt raised the floor instead, from 0.2 to 0.35, and was wrong: that inflates kickoff,
where nothing has happened. `tensionFromMargin` returns 1.0 at 0-0 with a full hour left, so every
game would have opened about nine points higher for no reason at all. Softening the exponent lifts
only the middle. Kickoff moves 23.5 to 23.9 and the last six minutes 57.5 to 57.7, while the third
quarter goes 31.3 to 35.6. The top game in a contested minute is unchanged 93.9% of the time, and
alert volume does not move at all, because alerts fire on late peaks and those are exactly the part
the curve preserves: the same five games cross `HERO` and the same one crosses `CLASSIC`.

**Prominence then had to stop being flat**, because raising its weight is only half the fix. It
contributed the same from 0-0 to 20-3, so it was at once too stingy to a live marquee game and too
generous to a dead one, and moving `draw` to 0.25 made the second half worse: a 33-20 Miami at Wake
Forest, tension 0.04, was still rated 28 on its badge alone. It is now multiplied by
`0.3 + 0.7 * exp(-(margin / 12)²)`.

That is deliberately not `tensionFromMargin`, which is what the note in the backlog proposed. Being
time-aware, that curve collapses for a close game in its dying seconds, which is precisely when
prominence should count for most: tried, it cost the best game on record a point and barely touched
the blowout. Asking "is this a contest" rather than "can this still change" leaves the classic at
90.5 against 91.5 and drops the corpse from 28.3 to 17.0, with the five games peaking above 85
unchanged and the median tension of whatever the board puts top unmoved at 0.73.

**A two-score game stopped scoring more as it died.** `clutchScore` gave a nine-to-sixteen point
game a flat 0.45, multiplied by an urgency that only rises as the clock runs out, so a thirteen-point
lead was worth *more* with two minutes left than with six. Miami at Wake Forest sat at 28 on a
13-point lead with 2:00 to play, above Houston at Texas Tech on eight points with 6:43 left, which
was obviously the better watch. The band now needs three minutes on the clock for two possessions to
still be possible. Overtime is exempt, since there is no clock to run out of.

Widening the clutch window was tried first and does not fix it. Urgency scales with how deep into
the window the game is, so Houston at 6:43 inside an eight-minute window scores 0.128, still below
Miami's 0.216; and both margin bands lift together, so the gap between them does not move. The gate
fires on 1.9% of live rows, leaves the ceiling at 90.6, and leaves alert volume untouched at five
games over `HERO` and one over `CLASSIC`.

## A win probability is invalidated by the scoreboard, not by the clock

The rating jumped when ESPN stopped sending `homeWinPercentage` and jumped back when it resumed,
with nothing about the game having changed. Houston at Texas Tech went from 71.0 to 78.6 at an
identical 26-28 with 0:49 left, purely because the field went missing: `tension` falls back to a
margin curve that reads 0.79 where the probability curve read 0.53.

There was already a carry for this, of ninety seconds. It was not doing much. Measured over 233
gaps, the **median gap is 121 seconds**, so the window was missing more gaps than it caught, and 245
transitions still moved the rating, by a median of 2.1 points and as much as 20.8.

The reason the timeout was the wrong shape: **the score changed during 8 of those 233 gaps.** The
other 225 were the feed going quiet with nothing happening, where a carried value stayed perfectly
good however long it lasted. A timeout is a proxy for staleness, and a poor one; a win probability
goes stale because events happen, not because seconds pass.

So the value is now held until the score changes, with ten minutes as a backstop for the one case
the score cannot see, a long quiet stretch in which the clock alone has moved the real number. The
implausibility guard is unchanged and independent, for ESPN publishing a bad frame rather than none.

Falling back to the margin curve goes from 141 occasions to 23. A plain 300-second timeout scores 19,
which looks better and is worse: it carries a stale value through the eight gaps where the score
moved, rather than dropping it. Fewer fallbacks is not the goal.

**What is still not done.** The limiter on a close mid-game is `tension`, not lateness: a tied game
between unequal teams genuinely has a lopsided win probability, and `upsetDrama` exists to catch the
case where that feels wrong. Making the number mean "how good is this game" rather than "how urgent
is it right now" is a redesign of `coreScore`, and 58 games is too thin a corpus to attempt it on.


## The rating is a continuum, so it stopped being drawn as four categories

Micah, on why the ratings had been bothering him: "it seems like the only barn burners are the red
games. but yellow games can be very very good too... I won't necessarily be mentally waiting for a
game to go red before turning it on." And: "since the rating will never be perfect then we shouldn't
be so definitive."

He is right, and the code had the evidence sitting in it. The colors banded at 78, 58 and 35 while
the hero label banded at 75 and 55, so a game could be called worth turning on while its number was
still blue. Two different stories about the same number, both looking authoritative. The label
thresholds then moved twice in one afternoon on nothing but a fresh look at the distribution, which
is the argument against having them at all: a boundary that moves when you squint differently was
never a boundary in the world.

It is also dishonest about the error bars. `tension` leans on win probability and undersells close
games, close NFL finals outrun their live peak by thirteen points, and the corpus is 58 games. A 54
and a 56 are indistinguishable given all that, and drawing a hard line between them claims a
precision the model does not have.

So `scoreColor` interpolates instead of banding, over the same four palette colors and with the same
values at the ends. One wrinkle: blue to orange is nearly opposite on the hue wheel, so a direct
blend crosses the low-chroma axis and the forties came out gray, which is where most games live.
That one leg takes `oklch longer hue` and rotates through teal, green and yellow at full chroma.
Only that leg: the neighboring pairs are close in hue already, and sending those the long way would
take them right around the wheel.

An explicit green anchor at 48 was tried instead and rejected. It keeps green to a narrower band,
but blending green to orange in a straight line crosses olive, and the mid-fifties looked wrong.

The hero label collapses to one. `BEST GAME ON` is true whatever the number, the pill already took
its color from the rating, and that color is now a continuum, so it shouts at 87 and sits quietly at
31 with nothing deciding which. `THE ONLY GAME ON` and `NO SPOILERS` stay, because they are facts
about the slate and about this viewer's settings rather than opinions about the football. Three
thresholds are gone: 55, 35, and the `hot` class at 75 that washed the pill red.


## Who decides whether a rating is right

The board can be checked against itself: ordering stability, alert volume, whether
the scale reaches its own top, whether a change moves the games it was meant to.
None of that answers whether a 61 deserved to be a 61. That is a question about
watching football, and the answer only exists in Micah's head.

So the arrangement is that he supplies the judgments and everything downstream of
them is this project's problem. A report is "that felt like an 80 and the board
said 61", not a request for a specific change; working out whether the model is
wrong, which term is responsible, and whether it is worth touching is the work.

Those judgments go in `docs/calibration-log.md` as they arrive. The point of
writing them down is that a proposed change can then be tested against every past
judgment rather than against the one that prompted it, which is the difference
between calibrating and chasing the most recent complaint.

Three failure modes to design against, all of them observed here already:

**Every report is n=1.** On 2026-09-18 six changes shipped in a day off a handful
of observations, and twice an alarm was raised that turned out to be a bad metric
rather than a real defect: judging a live rating by the game's *final* margin, and
then judging it by margin while ignoring time remaining. Both times the board was
right. A report is a hypothesis to check against the corpus first.

**The feedback is biased upward.** He notices the game he had on. A game rated too
high is invisible to this process, because nobody reports a dull 72 they never
watched. Acting only on "too low" inflates the scale over a season, so a report in
that direction should prompt a look for the inverse.

**It will asymptote rather than converge.** Some error is irreducible. The model
cannot know a quarterback limped off or that a game matters for reasons no feed
carries. The target is "rarely wrong in a way that annoys him", not zero error.


## Feedback on a rating has to carry the situation that produced it

Micah supplies the judgments; the point of collecting them in the app rather than in
conversation is that a verdict given in the moment is worth more than one reconstructed from
memory a day later, and there are more of them.

**A verdict alone is nearly useless.** "Clemson should have been higher" cannot be checked
against anything, because what has to be checked is which term was wrong, and that is gone the
moment the game moves on. So a report stores every component, the score, clock, spread and win
probability, and both numbers: what the browser was showing and what the server had. Those differ,
routinely. The board runs a broadcast delay and adds the favorite bonus in the browser, so the
verdict is about `shown` and the diagnosis is about `total`.

**It also stores the rest of the board.** Most of these judgments are really orderings: "this
should be above that". Without what else was live and how it was rated, that is unrecoverable, and
it is the more useful half.

**No field for what the rating should have been.** Proposed and rejected by the person who would
have filled it in: "it's not a calculator so i can't determine what I think it should be, just that
it should be higher or lower". A number invented to satisfy a form is worse than no number.

**The reasons are optional and so is the note.** "What if I can't put my finger on it? What if it's
just exciting?" A form that insists on a category gets a wrong one or gets nothing, so a bare
verdict is a complete report. `exciting` is in the list in its own right, because it is a real
reason even though it maps to no single term.

**Each report is stamped with the tuning constants in force.** A verdict is about the numbers a
particular model produced, so moving any of them leaves it unanswered rather than wrong: the change
may already have addressed it. `TUNING` in `scoring.ts` gathers every constant that shapes a rating
and `tuningStamp()` hashes them. **Anything new that shapes the number has to be added there**, or
the stamp will quietly claim two different models were the same.

**Reviewed is not the same as actioned.** Most reports should end up reviewed with an outcome saying
the board was right, or that it was real but too rare to chase. On 2026-09-18 two alarms turned out
to be bad metrics rather than defects, and a store that only recorded changes would have lost both
of those conclusions.

**The verdict is picked, and a separate button sends.** The first version made the three verdict
buttons the submit, so the first control a thumb reached recorded the report and closed the sheet,
and the optional reason chips and note below were unreachable unless you already knew they were
there. The first real report came in bare for exactly that reason. Reordering so the optional
fields came first was the wrong fix: the point is not what order things are read in, it is that a
verdict is a draft until it is sent, and the whole thing should be reviewable before it goes.

**Reports are attributed, and a replacement is scoped to the person.** A game that has not
kicked off, or has finished, keeps one verdict rather than a stream, because it is a fixed thing
and a later verdict is a correction. With a single anonymous key that rule had a hole: a second
person reporting on the same game would silently overwrite the first, taking their reasons, note
and timestamp with it. So `REPORT_KEY` accepts `name:key` pairs, every report stores the name, and
the replace matches on game *and* reporter. The storage fix is the smaller half. The real reason is
that a verdict is a statement of taste: one person's rows read as "the model was wrong here", while
two people's read that way only if it is known which are whose, since a disagreement between
viewers is a different fact from one viewer changing their mind.

**A fixed game re-opens showing what was already said.** Not a courtesy: a blank form over a
report you have forgotten writing invites you to overwrite considered feedback with a snap
judgment, and the old row leaves no trace when it goes. So the sheet fetches the standing verdict,
fills the buttons, chips and note back in, says when it was given and at what rating, and labels
the button Replace. Live games get none of this, and should not: each of their reports is a
different moment, nothing is replaced, so there is nothing to show back.

**Nothing closes the sheet except a button.** The scrim is easy to hit by accident on a phone:
tapping a chip dismisses the keyboard, the sheet changes height under the thumb, and the next tap
lands outside it. Micah lost typed feedback to that more than once. A confirm prompt was tried
first and was worse: two buttons quietly replacing the send button is not the popup anyone expects,
and a dialog on top of a dialog would have been worse still. So the scrim has no handler at all and
both ways out are permanent fixtures, Cancel beside Send, with a Cancel on the key prompt too so
that cannot trap anyone either. The sheet is also centred rather than sat on the bottom edge, since
a keyboard shrinks the viewport from below and drags a bottom-anchored sheet up and down with it.

**The row records what the browser was looking at, for live games.** Everything else is read from
the snapshot when Send is pressed, and on a live game that is not when the verdict was formed: a
minute spent typing is a minute of football, and the report gets filed against a game that has
moved on. So the browser sends the score, clock, period and the time the sheet opened, kept in its
own block because nothing from a browser is trusted for scoring. Fixed games do not get one, having
nothing to drift from.

**The delay does not apply to opening the app.** It was applying, and the result was unusable: a
backgrounded tab keeps the last board it showed, and every snapshot arriving after resume is stamped
with its arrival time, so it has to serve the full delay before it is eligible. You opened the app to
football from whenever you last looked at it, then waited out your own delay setting staring at it.
Micah, having lived with it for an evening: "i keep opening it and seeing stale data, and then i just
sit there like a dumbass for my configured delay time until it updates." The rule that resolves it is
his: the delay is for when you are watching the board against a broadcast. Opening the app carries
the assumption that you will see the latest data. So resume drops the queue, puts the newest snapshot
straight on screen, and lets the first one after reconnecting through undelayed as well, since the
one in memory may have gone stale while the stream slept. This does mean an open can show you
something the broadcast has not reached yet, which was the objection when the same fix was reverted
earlier; it is accepted deliberately, because the alternative is what he described.

**A stopped game is reported, not removed.** On 2026-09-20 a finished college game sat in the live
list for eleven hours, frozen at 7:51 of the fourth, and took the league tabs with it: the board
follows whichever side has football on, so Sunday morning opened on college. ESPN had it final
throughout and the poll should have healed it, so the fault is upstream of the final latch and was
never established, because the container logs died with the Force Update that cleared it. The guard
that suggests itself, dropping a game whose clock has not moved, is the wrong first step: a
halftime, a weather delay and a long injury stoppage are indistinguishable from the outside, and
none of them should take a game off the board. So it only logs, and it logs both halves, the stall
and the recovery, since a game that resumes was a stoppage and one that never resumes is the defect.
Thirty minutes clears every halftime, college being twenty and the NFL thirteen. What trips it in
practice is the thing to learn before anything acts on it.

**A standing verdict belongs to one state of the game, not to the game.** A game passes through
three, and what you expected beforehand, what you thought while it ran and what you made of it
afterwards are three different judgments about three different things. The first cut keyed the
standing verdict on the game alone, which had two consequences: long-pressing a finished game
offered back the verdict given while it was still playing, and accepting that replacement deleted
every observation made during the game, which are precisely the rows the live-appends rule exists to
keep. Now the replace matches game, reporter and state together. Micah put the principle better than
the code comment does: replacing is fine "because nothing about the game has changed, only my
opinion". A live game changes under you, so those are observations; a fixed one does not, so there
is one verdict per state.

**Five fixes from the first weekly review (2026-09-23).** All five came out of reading 32 reports
against the history log, and none is a tuning change.

*Marker entries carry fake win probabilities.* ESPN's two-minute warning and end-of-period entries
arrive with a win probability like a real play, and it is not one: Cincinnati up 20-6 on Houston
with two minutes left read 0.001 on every play either side of the warning and 0.4775 on the
warning itself, which rated a decided game 92. ESPN's own play-by-play series has the same values,
so it is the source model. Those entries are now treated as having no probability, and the
existing carry holds the last real one, which is right because no one's chances change at a
two-minute warning.

*A game you cannot watch does not lead.* Tampa Bay sat first for two hours in a lightning delay
with its card saying "Delayed", and games at halftime kept taking the top slot. The headline now
goes to the best game actually being played; a game at halftime or with ESPN's delayed status keeps
its place in the list by rating, so a headliner that pauses drops one slot and returns when play
resumes, and it triggers no live alert. Sinking paused games to the bottom shipped first and was
wrong: on a busy Saturday it folds a game you were following behind "Show all" for twenty minutes,
where it reads as over, and the Tampa game was two minutes from the end. The headline search stays
inside the leading market group, so "My channels first" never hands it to a game your channels are
not carrying, and if nothing there is being played the best paused game keeps it. Breaks between
quarters are excluded as two minutes of advertising.

*INSTANT CLASSIC needed something to have happened.* `pace` is a projection that is mostly the
betting total early on, so LSU at Ole Miss read 0.67 at 0-0 and took the tag before a point. Pace
now only counts from the second half, and the classic alert waits for the second half too, when
the pregame billing has left the rating.

*UPSET ALERT needed evidence.* In the first half the underdog now has to lead, not merely be level:
0-0 and 7-7 are ordinary early scores whatever the line. Micah: "not a good enough sample size to
see if they're really gonna be doing an upset." From halftime, level counts again.

*The win probability bar stopped vanishing after scores.* Scoring still refuses to carry a number
across a score, but the display holds the last one, dimmed, until a fresh one lands, with no limit.
A five-minute cap came first and then a one-score cap, and both were wrong for the same reason
Micah gave: the dimming already says the number is stale, and a bar that disappears is exactly the
problem being fixed. "remember we said the bar should stay." The only time there is no bar is when
there was never a number to hold.

**The scoreboard sets a floor under win probability, from the third quarter.** The long-standing
complaint that close games read low turned out to be one specific failure: ESPN's win probability
going lopsided on a one-score game. North Carolina down one to Clemson with 1:54 left, Clemson with
the ball, 92%: rated 45. Houston at Texas Tech down one with 8:47 left, 89%: rated 38. A tie in the
fourth rated 20 because the line had made one side a heavy favorite. Measured over 26,787 live rows:

- A *blend* of win-probability tension and margin tension lifted games that were already right.
  Indianapolis tied with Kansas City at 5:37 was called right at 76; halfway to the margin put it at
  82, three quarters at 85. It also moved almost half the corpus by more than two points.
- A *floor*, tension at least 0.8 of what the margin alone says, only acts where ESPN is far below
  the scoreboard. North Carolina goes 45 to 68 (the verdict was about 73), the tied Indianapolis
  game stays at 77, Houston at Texas Tech goes 38 to 69.
- From kickoff the floor is wrong: the margin cannot tell a mismatch from a close game, so a
  34.5-point favorite up 10-7 in the second went 19 to 43, and 44% of first-half rows moved more
  than five. From the second half it is clean: first half untouched, the same eight games cross the
  hero bar and the same seven the classic bar, and the headline changes hands 76 times in 4,370
  board-minutes against 77.

It fades in over the first five minutes of the third quarter, because switched on at halftime a
close game could jump twenty points with nobody on the field, which is the complaint about ratings
moving during an ad break in another form.

Not fixed by this, and deliberately left for more reports: Indianapolis down seven at 6:23 while
driving read 56 and was called too low. There the margin curve says *less* than ESPN, because a
seven-point game with six minutes left scores 0.25 on it, and the clutch term only starts at five
minutes. One report; the mechanism is known if more arrive.

**An upset alert names the better game, and every alert logs why it fired.** Florida State up
21-6 at Alabama sent an upset alert while it sat sixth of twenty on the board, and it read as
though it were the pick. The category is right, an underdog doing that is worth knowing about, but
the text should say what it is. So when a different game is the best one on, the body adds "Worth
keeping an eye on. Best game on now:" and names it, chosen exactly as that viewer's headline is:
being played, no spoiler teams, within their channels if they asked, ranked with their favorites
bonus. When the upset game is itself the best one, or nothing else is being played, the line is
left out rather than saying something false. The same alert could not be explained afterwards
either: every recorded value of its trigger was below the bar, because the history log samples
once a minute. Each send now logs one line with the trigger value against its threshold, the
game's place on that viewer's board and what led it, any delay hold, and the exact title and body.

**NFL planning quality comes from nfelo, not records.** The planning score's `quality` term was
the weaker team's record, and two games into a season a record has three possible values. Every
1-1 against 1-1 game scored identically, so the top of the week-3 list was eight games within seven
points, ordered by the television slot and the over/under. The closing line cannot separate them:
it measures how far apart two teams are, not whether both are good or both are bad. That needs a
level, which is what a power rating is.

Micah's read of that slate was the test: Bengals-Steelers and Raiders-Saints too high; Ravens-Cowboys,
Rams-Broncos and Patriots-Jaguars better; Texans-Colts and Bills-Chargers interesting despite 0-2
records; Titans-Giants, Seahawks-Commanders and Chiefs-Dolphins rightly low. nfelo's `pts_vs_avg`,
as a league percentile in place of the record, moved every one of those ten his way. A market
rating fitted by least squares from our own 47 closing lines agreed with nfelo at 0.90 and moved
eight of the ten, so it is the fallback design if nfelo ever stops publishing.

What could not be shown: that the list predicts which games turn out well. On the fifteen week-2
games with a pregame rating and a finish in the history log, rank agreement between the planning
score and the game's second-half peak, second-half average or recap rating sat between -0.12 and
+0.11 with or without nfelo, and the ten best-played games held identical positions under both.
Fifteen games of football excitement is mostly luck. So the case rests on what the list is for,
rating the matchup, and on the evidence that it does no harm.

Kept deliberately narrow. The weight stays at 0.22 against 0.36 for how close the line is, because
Micah's other point was that two evenly matched middling teams can be the pick of a week; strength
refines the level and must not overrule the matchup. Live scoring and prominence are untouched, and
records still stand in when nfelo is unreachable or a season behind. `pts_vs_avg` includes nfelo's
quarterback adjustment. nfelo is used with its maintainer's permission
(https://github.com/greerreNFL/nfelo/issues/9); if they ever ask us to stop, we stop.

**One report is not a reason to change anything.** His instruction, and the right one: wait until
there are several before deciding a pattern exists.

**The key is checked before it is stored, not at submit time.** The first cut took whatever was
typed and only found out it was wrong when a verdict was sent, which left a browser holding a key
that could never work and no way to clear it. `GET /api/reports?check=1` exists for that one
question, a 401 during a submit drops the stored key rather than keeping it, and the sheet always
carries a way to enter a different one.

**Every refusal reads the same to the browser.** An early version answered 503 when `REPORT_KEY`
was unset, on the grounds that "not accepted" is misleading for a key nothing could accept. That is
true and it does not matter: the board is a public URL, and telling a stranger that reporting is
unconfigured tells them something about the deployment they have no business knowing. The key check
happens before the storage check for the same reason.

## A finished game's rating is a fact

It was not. Micah noticed finished games changing rating on the recap, and the history log for
2026-09-25 to 2026-09-29 bore him out: 36 of 72 finished games changed rating after their final
whistle, with nothing about the game changing. There were four separate causes, and the fix for all
of them is `GameLedger`, a small per-game record kept in `/config`.

**Swing drained after the final.** `swing` is win-probability range over a rolling fifteen minutes
of wall-clock time, so once a game ended the window emptied and took the term with it. Wake Forest
at Louisville fell from 88.3 to 83.2 in twelve minutes; GWEB at Marshall from 99.2 to 91.2. A
finished game now keeps the value it had at the final whistle. Zero was the other candidate, since it
is what every finished game used to settle at, but it would take credit away from exactly the finishes
that earned it. `RECENT SWINGS` is kept off finished games, since a held value never fades.

**The line was the first one seen, not the closing one.** The cache kept whatever line it met first,
which after a restart early in the week was days old. Wake Forest closed at -11.5 and was scored all
game at -13.5; all five games checked were off by a point or two, and this was the line the *live*
rating used too, not just the recap. Now every pregame sighting overwrites it and kickoff freezes it.

**A restart blanked the line and then fetched a different one.** After the 04:39 restart on
2026-09-27, finished games had no spread for two to five minutes, which zeroed the upset term (GWEB
at Marshall read 73.4 for that stretch), and the backfill then returned the true closing line, which
was not the one the game had been scored on. The ledger survives restarts, so the backfill is only
for games first seen after kickoff.

**NFL standings include the game itself.** Atlanta at Green Bay lost a tenth of its prominence 25
minutes after its own final, when the standings caught up with the result, and seeds move again as
the rest of the slate finishes. College ranks move with Sunday's poll. Rank, win percentage and
seed are frozen at kickoff and used for scoring and for the rank shown on the card; the record
string on the card is left as ESPN has it.

This also freezes those inputs for live games, which is right for the same reason: a live NFL game's
prominence used to shift when an earlier game in the window finished and moved the seeds.

## Every report is kept

The earlier rule, that a game not live keeps one verdict per person and a later one replaces it,
rested on such a game being fixed. Half of that was wrong. An upcoming game's rating moves with the
line and with nfelo's weekly update, and a finished game's *place* in the recap moves as the rest of
the slate finishes, even now that its number does not. So a second verdict is usually a second
observation, and replacing it threw one away. Micah's suggestion: "maybe we should allow multiple
feedback/reports rather than replace? same for upcoming".

The sheet still fills in your last verdict when you reopen a game you have reported, since seeing
what you said is the useful half of that feature, but Send always adds a row. A review that wants
one verdict per game takes the latest.

`alongside` changed with it. It recorded the live board whatever the game was, which for a verdict
on an upcoming or finished game is the wrong list to compare against. It now records the list the
game was in: the planning list by anticipation, or the recap.

## Six bugs from the second weekly review (2026-09-30)

None of these is a tuning change. All six came out of reading 87 reports against the history log
and the container log, which now keeps the reasoning behind every alert.

**The rewind guard made wrong documents permanent.** It judged a poll stale whenever it looked
earlier than the pushed document, however far apart they were. Three ways in, all on one slate:
a Rice touchdown taken off the board, so the poll had fewer points and was refused for twelve hours,
final included; USF at Bowling Green pushed to "Q4 0:00" at the end of the third, frozen for fifty
minutes while the fourth quarter was played; and Oregon at USC's clock blips. Staleness can only put
REST behind by seconds of game time, so the guard now refuses a poll only within two minutes of game
clock, always takes a polled final, and takes a poll further on in the game even with fewer points,
since that is a correction and not a rewind. This is very probably what froze the game on
2026-09-20 as well, though those logs were lost.

**A clock cannot run faster than time.** Oregon at USC went 12:41, 1:27, 12:41 in two minutes, and
the 1:27 was scored as the end of a tie game and sent a "getting good" alert with thirteen minutes to
play. A clock that falls more than five minutes faster than real time is held for up to ninety
seconds. The slack is wide because ESPN's clock often sits stale and then catches up by a minute or
two; at five minutes it caught every one of the twelve blips in two weekends of history and would
have delayed 35 real catch-ups by ninety seconds each.

**The kicking team is not the team with the ball.** After a score ESPN keeps the scorer in
possession, first and ten at its own 35, until the kickoff is returned, so the clutch term treated a
leader lining up to kick off as a leader running out the clock. Rams at Broncos fell from 69 to 58 at
26-30 with 0:47 left. An extra point, two-point try or made field goal now hands possession to the
other side for scoring.

**An alert day ended at 8 pm Eastern.** It was the UTC date. It is now local, rolling over at 5 am so
a late kickoff counts against the evening it started in.

**Kickoffs were held to the live alerts' bar.** Past three alerts a new one must beat the best sent
so far by five, and a kickoff's score is an expectation while a live alert's is a rating at the end
of a close game. Gardner-Webb at Marshall's 93.3 set the bar at 98.3, so Oregon at USC, the
evening's biggest kickoff, went out 25 minutes late, when the UTC day rolled over. Kickoffs and
primetime now pass the soft cap and do not set its bar; the hard cap still counts them.

**"Getting good" arrived with seconds left, and after "worth putting on".** The classic alert had no
clock gate, so it fired at 0:30, 0:26 and 0:03, and once on the phantom 1:27. It now needs the same
minute as the hero alert, and a game gets one of the two, never both, which is what Micah asked of
Rams at Broncos: "got a notification at 3 seconds left lmao and had already gotten one earlier".

## Tuning from the second weekly review (2026-09-30)

87 reports, and for the first time two patterns with enough behind them to act on. Every live
report sorted by phase, closeness and prominence:

- 34 of the 38 "should be higher" were one-score games with prominence of 0.6 or more, 23 of them
  in the first three quarters.
- Every live "should be lower" but one was a game with prominence under 0.6; the exception was a
  0-0 first quarter.

Both say the board weighs who is playing too lightly against how close it is. Three changes, each
measured the same way before shipping: every game on the board at the moment of every report was
re-scored from the history log, which reproduces the logged rating exactly for 99.7% of rows once
each game's live expectation is recovered from the rows where the billing floor binds. A candidate
was judged on whether "higher" rose (or climbed past a neighbor), "lower" fell, and "right" stayed
within three points and in place, and separately on how often a first-half game led the board
while a one-score game elsewhere was in its last five minutes, which is the complaint that pulls
the other way.

| candidate | higher moved | lower moved | right disturbed | first-half game leads |
| --- | --- | --- | --- | --- |
| today | 0 / 38 | 0 / 12 | 0 / 36 | 8% |
| upset scaled by prominence | 2 | 8 | 0 | 10% |
| + billing never fades on the clock | 24 | 9 | 6 | 18% |
| + billing fades to the final whistle | 17 | 9 | 2 | 13% |
| + that, and a one-score floor in the fourth | 23 | 9 | 3 | 9% |

The last row shipped. The "right" verdicts it disturbs are mostly four simultaneous early NFL games
rising together and trading places. It also moves one earlier verdict the wrong way: New Orleans at
Baltimore, a final Micah called low at 59, goes to 54, because its upset is now discounted for a
matchup of middling prominence. That is the case the first review deferred the pattern over, and it
is now outvoted twelve to one, but it is the one to watch.

The individual changes, with the reasoning, are at their constants: `BILLING_UNTIL` and
`ONE_SCORE_FLOOR` in `server/scoring.ts`, `UPSET_PROMINENCE_BASE` in `shared/weights.ts`. The
fourth-quarter floor does nothing for a two-score game, deliberately: Seattle down nine with 3:57
left was reported low and stays where it was.

## Two ideas from the second review's comments (2026-09-30)

**Games abroad say where they are.** From Ravens against Cowboys in Rio: "is there a way to
identify international games?" ESPN gives every venue a country, "USA" for the rest, so anything
else gets a chip with the city on both the planning row and the card. The city rather than the
country because "in London" and "in Rio de Janeiro" are how people talk about these games, and
ESPN's title-casing ("Rio De Janeiro") is corrected for the small joining words. A game played
abroad is also the one whose kickoff lands outside every domestic time slot, which is the other
reason it is worth marking.

**A kickoff window with no clear pick names the close ones.** Micah, on Bengals at Steelers: "if
there a bunch of games starting at the same time and a lot of similar scores... we shouldn't
highlight just one". Up to three games whose expectations are within three points of the pick are
named together, one line each, under "Two good games kicking off". Micah picked that title over
"Take your pick" and "Too close to call" as the simplest. Three points, because
inside that the order is noise against a line that moves by more during the week. It fires rarely:
none of the eleven busy college windows on record had a second game that close, and the case that
prompted it had a clear pick by eight. The 1 pm NFL window of 2026-09-27 would have named Bengals at
Steelers and Patriots at Jaguars, 75 and 72, for a viewer without the Patriots on their no-spoilers
list. Co-picks go through the same filters as the pick, so a spoiler team or an unavailable game
is never named.

## Third weekly review (2026-10-07)

24 reports, 18 of them "right", against 37 of 87 the week before. All were made on the tuning from
the second review, so this is the first read of it, though a thin one for college: only two of
the 24 were college games, and the first-half change was mostly about college. Three "higher"
verdicts repeated last week's mid-game pattern, all on standalone games where the board's order
could not be wrong, so the billing was left alone: keeping more of it past halftime is the change
that put first-half games above close finishes elsewhere.

What the review did change was all about notifications.

**College overtime has no clock.** The body said "0:00 in OT", which reads as a finished game.
Overtime now says "in overtime" or "in 2OT", and NFL overtime, which is timed, keeps its clock.

**"Football is on" means the only game on.** The primetime alert fired for any slot with one game
in it, and Dolphins at Vikings was alone at 4:05 while the one o'clock games were still being
played and the 4:25 window was twenty minutes off. It now needs nothing else live and no other
kickoff within 45 minutes. Thursday, Sunday and Monday nights, London mornings and Thanksgiving's
staggered slots all still qualify.

**Live alerts need a prominent game.** Every live alert Micah questioned was for a game nobody
much follows: Southern Miss at Tulane at 0.24 prominence, Gardner-Webb at Marshall at 0.28, North
Texas at Tulsa at 0.49 at one in the morning. Every other live alert ever sent sat at 0.59 or
above. The bar is 0.55. The board still rates and shows these games; the rating is right that a
45-44 overtime is exciting, and only the decision to interrupt somebody about it changed.

**The new guards earned their keep.** No game froze. The poll overruled a pushed state 124 times,
and 13 of those were touchdowns the push feed had counted and a flag then took off, which ESPN
records as "TOUCHDOWN nullified by penalty" and the push never corrects. Under the old guard every
one of those would have frozen its game, as a reversed Rice touchdown froze Rice at Fresno State
for twelve hours.

## Week headings and byes (2026-10-08)

Micah: "for nfl with clearly defined weeks can you add a heading like week 4", and a section for
teams on bye. The planning list became seven calendar days the day before, so on a Monday it shows
the end of one week and the start of the next, which a list of days did not say.

**Every name is ESPN's.** Each event carries its season type and week number, and every scoreboard
document carries the season's calendar with a label per week, so the preseason reads "Hall of
Fame Weekend" and "Preseason Week 1" and the playoffs "Wild Card", "Divisional Round",
"Conference Championship" and "Super Bowl" without a rule of ours. College has two exceptions.
Conference championship weekend is just a number to ESPN, and which number moves (15 in 2025, 14 in
2026), so the week is recognized from its games, whose notes read "SEC Championship"; the FCS
playoff, which the FBS feed also carries as "FCS Championship - Second Round", is excluded. And the
postseason is one heading, "Bowl season": ESPN's calendar has overlapping "Bowls" and "CFP" entries
spanning six weeks, and playoff quarterfinals share New Year's Day with ordinary bowls, so a split
by round could not keep the list in day order. The round goes on the game instead, from its note
("College Football Playoff Quarterfinal at the Rose Bowl"), checked against the 2025 playoff.

**A conference title game is a conference game.** ESPN marks every one of them otherwise: all ten on
2026-12-04 and 12-05 carried `conferenceCompetition: false`, so the conference term dropped out of
both the planning rating and live stakes on exactly the games that decide a conference. The same
note that names the week now sets the flag and goes on the game as a chip, the conference's name
without the sponsor ESPN gives the Big 12 ("Edward Jones Big 12 Championship"). The chip replaces
"conference game" on the card, which would say the same thing less well.

**Bowls are named too, and a playoff game names its bowl.** The round chip kept only the round, so
a quarterfinal ESPN calls "College Football Playoff Quarterfinal at the Rose Bowl Presented by
Prudential" read "CFP Quarterfinal", and ordinary bowls had nothing. A playoff game now reads "CFP
Quarterfinal · Rose Bowl", and any other bowl its name. Names drop the sponsor where the bowl has a
name of its own ("Cheez-It Citrus Bowl" is the Citrus Bowl) and keep it where the sponsor is the
name ("Duke's Mayo Bowl"); checked against all 46 games of the 2025 postseason and all 47 of 2026's.
A named game that is not called a bowl, the "Frisco Football Classic", is one in all but name and
shows its name as ESPN writes it, less any "Presented by". Only postseason games are read for
bowls, so a regular-season note cannot become a chip.

**A playoff game takes full prominence.** Nothing in scoring knew a game was postseason. Every
College Football Playoff round and every NFL playoff game now scores 1 on `prominence`, before
kickoff and live; ordinary bowls, conference title games and the Pro Bowl do not. The formula
already rates most of them near the top: the eleven 2025 playoff games scored 0.83 to 0.94 on the
formula alone, and the biggest games of 2026-11-28 to 12-05 0.88 to 0.99. So this adds about two to
six points to a live playoff game and less before kickoff, and matters most where the formula cannot
see the occasion: a Group of Five playoff team, or a Saturday afternoon wild card slot. It was
parked in October until the postseason and built before the first round on reasoning alone; the
first playoff reports are its first test.

Both this and the round chip rest on ESPN's wording, "College Football Playoff Quarterfinal", and
nothing would fail if it changed: playoff games would quietly score as ordinary bowls. So a college
postseason note that mentions the playoff but names no round the board can read is logged once per
game. The FCS playoff, which the FBS feed carries too, is skipped. Notes that are not about the
playoff are not logged: any of them now names its game, so an unread one cannot hide a mistake.

**Byes are ESPN's too.** A scoreboard fetched by date leaves `teamsOnBye` out, so each week's list
is fetched once by week number and kept. This season's longest is six, in week 11. College has no
list at all. Wild card weekend is the exception: ESPN lists nobody, in 2024 or 2025. The first
version took the number one seeds, and Micah turned that down: "i don't want us to have our own
logic for this especially as the rules can change". The standings mark clinches, each with its own
description, and one reads "Clinched Division and Bye", which in 2025 was exactly Denver and
Seattle. That description is what is matched, not the "*" it is drawn as. Before 2020 the number one
seeds were marked "Clinched Division and Home Field" instead, so under that format only the second
seeds would show; the board shows what ESPN calls a bye and does not infer one from home field.

**The heading is a box the width of the cards**, its text inset like the cards' rows, after mockups of a ruled divider, a title, a pill, a bare label and the week on the day heading.
The pill set the text a few pixels off the column every other line starts on, and a box like the
cards' was what fixed it. It sits above the week's first day still to come, so after Thursday
night the byes move down to Sunday, where they matter.

**The current week moved to the top (2026-10-18).** Micah: "should we move the week and bye info
above the live games?" On a Sunday the byes matter most while the games are on, and they sat below
every live card. Only the week the board is in moved: the planning list's bands are what mark where
one week ends and the next begins, so a later week still gets its band there, and the first planning
day gets one only if it starts a new week. Only while games are live, though: with nothing on, a top
band above "Nothing is live right now" headed nothing, and Micah called it "kind of disconnected
from the important content", so then it stays on the planning list's first day as before.

## Clinch marks (2026-10-08)

Asked while the bye line was being built: "other symbols for other clinchings? should we add these
to the ui as well for regular game displays". ESPN's standings give every team a clinch mark with
its own description, "z" with "Clinched Division", and the board draws ESPN's mark and offers ESPN's
wording on hover, so a new mark or a change of format needs nothing here. The help panel carries
the key, marked as NFL only.

**Spoilers took the most thought.** A record changes only when the team's own game ends, so hiding
it on that game's card is enough. A clinch mark is the one thing on a card another game can
change: a team clinches its division when a rival loses, so a "z" turning up beside the Patriots
says the Bills lost, on a card with nothing to do with the Bills. So while any game the viewer is
avoiding is live or finished on the board, no mark is drawn anywhere, which on a Sunday costs a
small decoration and nothing else. Nothing is marked until around week 12, so this was built
early, ahead of being needed.

## Fourth weekly review (2026-10-14)

60 reports, 41 of them "right": 30 of 37 for the NFL, 11 of 23 for college, where nine "higher"
verdicts fell on one game, Georgia at Alabama.

**The mid-game sag.** That game was 81 at the end of the first quarter and called right, 56 at
halftime while still a one-score game, and 82 in the fourth quarter, "finally!". Every time it lost
the top spot the game above it was later and at least as close, so the ordering stood; what drew the
verdicts was the number sagging through the middle, the third review running with that complaint on
prominent close games. It was the pregame billing spending itself. Its fade became cubic: 0.88 of it
is left at halftime rather than 0.75. Re-scored from the history log, the game holds 8 to 9 more
points through the second quarter and halftime and stays top at halftime, and nothing changes from
the middle of the third quarter on, where the live score has taken over. No "lower" verdict on record
moves. The second review's guard, how often a first-half game is top while a one-score game is in
its last five minutes, goes from 2.4% of those minutes to 2.5%.

**Overtime finals.** The recap scored a final's closeness on its final margin, and Ravens at Falcons,
level at the end of regulation and won by an overtime touchdown, came out 69 against 87 to 94 for
every other overtime game that week. The margin after regulation only says how overtime ended, so an
overtime final is scored as level.

**The win-probability flicker.** Bills at Rams went 97, 91, 97 in the last five seconds of
regulation. The board carries ESPN's win probability through its gaps but lets go when the score
changes, and ESPN drops it for a few minutes after most scores (median 192 seconds) and at halftime.
The margin curve that answers meanwhile reads games much closer than ESPN does, 0.39 closer at the
median in the first quarter and 0.24 in the second, so a rating rose through every gap and fell when
ESPN came back: 225 drops of 5 points or more in October. Micah asked to fix it the same day. The
stand-in is now the margin scaled to what it may say with ESPN present (the 0.8 floor from the third
quarter) or 0.6 of it in the first half, the share that fits ESPN best there. Re-scored, the drops
fall to 41, the mean jump on ESPN's return halves in the first half, and in the second what is left
mostly rises to meet ESPN rather than falling. Only 8 of the 314 large jumps were ESPN re-sending a
stale pre-score value, as it did at Bills at Rams, so that case is left alone.

## Alert wording, re-banded (2026-10-15)

Micah: "is 'should be decent' the right wording for a game in mid 70s?" It was not. The band only
appears on the primetime alert, which is NFL-only, and through 2026-10-14 the NFL's median pregame
rating was 68 with the top quarter starting at 72, so the 70s were being called decent while being
the best quarter of the schedule. Each label moved up a band: 80 and up "Should be a great one",
the 70s "Should be a good one", 55 to 69 "Should be decent", which also brings it in line with the
README's own table of what a number means.

The memorable alert's title went from "is getting good" to "is an instant classic". It fires at 87,
above the 80 at which a card already wears INSTANT CLASSIC, so by the time it arrives the game has
been good a while, as Micah put it: "usually this alert sends once it's already good or been good a
bit". The new title says what the board is already showing, in the setting's own name.

## Team schedules (2026-10-15)

Micah: "can you add the ability to tap on a team/logo anywhere (live, upcoming, completed) and it
shows their schedule and past results". ESPN's team schedule has every game with its score, result
and channel, plus the record and standing, so the server only fetches it and keeps it five minutes.

**One list, in order.** The first mockup put the next game in a card above the results, and it was
dropped: "especially confusing since it doesn't slot chronologically". A "Next" rule marks where the
season has got to instead. The board's own rating shows on any game it is currently carrying.

**Byes come from the weekly bye lists, not the team schedule.** The schedule feed has a `byeWeek`
field, and it is wrong for some teams: on 2026-10-15 it gave the Falcons, Bills and Bears weeks they
played in, among them Bills at Rams and Ravens at Falcons, both games this board covered. The weekly
bye lists, which the planning list's week headings already use, matched all 32 schedules. Working
the bye out from the gap in a schedule was the first fix, and Micah turned it down: "i don't like
the idea of us calculating that kind of thing ourself". So it is ESPN's answer from ESPN's other
source, 18 small requests a day.

**Spoilers.** Micah set the shape: a schedule is safe from the planning list, and from a live or
finished card it asks first. The prompt is tied to the team having a game hidden on the board rather
than to where it was tapped, because the planning list is not always safe: a team playing Sunday
and Thursday has the Thursday game listed while Sunday's is still hidden. Saying yes reveals that
game on the board as well, since the sheet shows its score. The opponent's schedule does not ask; it
shows that one game without a result, and leaves out the record and the standing, which the result
changes, until the game is no longer hidden.

## Fifth weekly review (2026-10-21)

65 reports on one model: 33 of 38 right for the NFL, 5 of 27 for college. College carried the
week's complaint from both sides at once, which is what made it actionable: close finishes between
teams almost nobody follows led the board and drew "lower" (Ball State at Bowling Green, 0.23
prominence, top at 76 three times; UMass at Buffalo the same), while one-score games between the
biggest programs sat far down and drew "higher" (Ohio State at Indiana eighth at 45 starting the
fourth; Auburn at Georgia 41 at 14-14; Notre Dame at BYU, Florida State at Miami, Alabama at
Tennessee early).

**College moved ten points of weight from closeness to prominence**, 0.53 and 0.35 against the
NFL's 0.63 and 0.25; the reasons and the measurements are on `CFB_WEIGHTS`. Scaling closeness by
prominence was tried first and was worse: it cut NFL games called right by 3 to 7 points, and the
NFL, where every team is a big one and prominence hardly varies, had nothing to fix. The second
review's guard was re-measured against finishes between prominent teams, and there it did not move
at all; the only minutes it gained were big first-half games over obscure finishes, which is the
point of the change.

**A dropped line is now carried.** ESPN's scoreboard lost the 49ers at Falcons odds for three and
a half hours, and the game's pregame rating went 70, 55, 70. The ledger already held the last line,
so an upcoming game without one uses it until ESPN publishes another.

**Left for later, with the evidence so far.** NFL pregame ratings ignore records: Texans at Jaguars
topped the week at 84 with the Texans 1-4, and Cowboys at Packers and Chargers at Chiefs, with the
Chargers 0-5, drew "lower", four reports over two weeks counting the Chargers the week before. The
kickoff alert went to Missouri at Ole Miss rather than Alabama at Tennessee, one report, and the
same question for college pregame: brand against a close line.

## Sixth weekly review (2026-10-28)

Nine reports, all NFL, five right. No college verdicts came in, so Saturday's new college weights
had none.

**The one-score floor now builds through the third quarter.** A one-score game late in the third had
nothing under it, because the floor only switched on in the fourth: Cowboys at Eagles, 28-21 with
1:23 left in the third, was 40, "its still one score late-ish". Ramped in from halftime to full
strength at the start of the fourth, it lifts that and Ohio State at Indiana starting the fourth,
moves no "right" or "lower" verdict on record, and leaves the top game unchanged in 99.9% of the
week's minutes; the reasons and numbers are on `ONE_SCORE_FLOOR`. Raising the floor itself to 0.75,
for Patriots at Bears at 64 with 6:22 left, lifted 9 "higher" verdicts but also 6 "right" ones, the
same result the second review had at 0.8, and was left.

**Pregame records were measured and not shipped.** Blending each team's record into the NFL quality
term, more as the season goes on, moves the right way for 6 of the 7 pregame verdicts that disagreed
with the board, but by 2 to 5 points: it reorders only Chiefs at Seahawks below Patriots at Bears,
leaves Cowboys at Packers third, and moves 16 of 26 "right" verdicts, taking Bills at Rams off the
top. The complaints are about level more than order, two middling teams on a close line in a big
slot rating high, and no change measured so far fits them without moving the verdicts that agree
with the board. So nothing changes until there is more data. Micah's rule for these reviews: "i am
just ranking based on vibes. if there's no clear pattern or nothing you can change to fit what i
rated, then there's no fix until there's more data."

## Seventh weekly review (2026-11-04)

Ten reports, nine right. The first college verdicts on the new college weights were four right out of
five.

**The upset alert could not fire for most underdogs.** It needed `upsetTension` to reach 0.55, but
that term is surprise times doubt, and doubt falls as the underdog becomes the likely winner, so the
product has a ceiling that depends on the line: 0.49 for a six-point underdog, 0.53 at ten, 0.56 at
13.5, 0.59 for four touchdowns. Anything under 12.5 points could never reach the bar, although the
table above has always said "spread 6+", and a 13.5-point underdog could reach it only at its peak.
Tennessee at Cincinnati, Titans +13.5, led from 11:29 of the fourth until 1:17, topped out at 0.541
while ahead, and alerted at 36-36 with their ball: "you don't send me the upset alert until
Cincinnati comes back and ties it?" The bar is now 85% of the game's own ceiling
(`upsetTensionCeiling`), which sends that game at 28-23 with 8:42 left. Over every live row from
2026-10-15 on it sends 24 games instead of 4. That is more, but the daily cap meters it: after three
alerts a day, another has to beat the best live one already sent by five. 90% was the next choice
up, and still sent Tennessee's alert at 1:17.

**Arizona at Texas Tech, 23-17 with 5:33 left in the third, at 56 under a scoreless first quarter**
("top. game?") was not changed. It was top at 65 ten minutes later and called right at 71. It is the
same stance as Ohio State at Indiana starting the fourth: a six-point game with a quarter and a half
left is not yet a finish, and the floor ramp shipped last week is what lifts it. One report.

## Eighth weekly review (2026-11-11)

Nineteen reports, seven right, sixteen with notes. Nearly all college, and most of them about order
rather than level: which game should be on top.

**A college game within one score keeps its billing.** BYU at Utah, 20-14 in the second quarter, sat
eleven points below Texas at Missouri, 7-10, with the same prominence, at the same point in the same
window, and billed higher before kickoff. The whole gap was the scoreboard veto on billing, which
treated a 6-point margin as far stronger evidence against the billing than a 3-point one. Five reports
in four minutes said so, and reading every college report back to September, the same complaint had
come seventeen times across twelve games. Inside one score the veto is now flat for college; past it
the old curve resumes, scaled to meet it, so two scores still take the billing apart. The numbers,
the alternatives tried and what it costs are on `BILLING_GRACE`. NFL is unchanged: no NFL report asks
for it, and the NFL verdicts it would have touched are all "right".

**The upset alert keeps the fixed bar in the first half.** Last week's change measured each game
against its own ceiling, which for a 6-point underdog is reached at about a coin flip, and Alabama at
LSU sent one at 3-3 in the second quarter ("for a tied game? in the 2nd quarter? what??"). Before
halftime only a 12.5-point underdog near its peak can now send one; from the third quarter the
per-line bar stands. Replayed since 2026-10-23 the same 21 games alert, the five first-half ones
moved to the second half.

**Watching, not changed:**
- Packers at Patriots, pregame, "only matchup of two teams with winning records": third behind Bills at
  Vikings and Commanders at Giants (2-5-1 against 5-2-1, Thursday night, a 2.5-point division line, 77).
  The record blend measured last week moves this one 0.6. It is the same complaint as before, a close
  line in a big slot outranking better teams, and the next measurement is the slot and line weight
  against quality in the planning rating, not records.
- Maryland at Purdue at 70.6 tagged `GAME ON THE LINE` with Purdue at 0.1% and 44 seconds left, above
  Oregon at Ohio State's kickoff ("higher", no note). The one-score floor ignores a game ESPN has
  settled. One report, no note.
- BYU at Utah, "shouldn't this be tagged one score late?": it carried `GAME ON THE LINE`, which replaces
  `ONE SCORE, LATE` once the trailing side is in the clutch window. Working as designed.


## Ninth review (2026-11-26)

Eleven reports from 2026-11-12 to 11-15, five right, then none for ten days. Reviews no longer wait
for a Wednesday; one runs once enough reports have built up to say something.

**An NFL team is no better than its record, once it has played four games.** Six of the nine NFL
reports were on Sunday's planning list, and five of those six disagreed with it. Read back to
October, the pregame verdicts that disagree mostly name a losing team that nfelo rates well: Texans
at Jaguars topped its week with the Texans 2-4, Cowboys at Packers drew "aren't these both kinda bad
teams?" with Dallas 2-4, Chargers games stayed in the top half at 0-5 and 1-8 ("0-4 chargers?"), and
this week 49ers at Cowboys sat second with Dallas 4-6. Planning quality now takes the worse of each
team's nfelo rating and its record, with the record phased in over the first four games because a
week-two record is what nfelo replaced. It only ever lowers a team: a good record nfelo doubts stays
nfelo's call. Closeness gives 0.06 of its NFL weight to quality at the same time. Replayed over all 59
NFL pregame reports since nfelo arrived, the two together move 8 of 11 "lower" verdicts down and 5 of
6 "higher" ones up, against none before, and move 2 of 42 "right" verdicts by two places or more.
Either half alone does much less; the numbers are on `nflTeamQuality` and `ANTICIPATION_WEIGHTS`.
College is unchanged.

**The moves are mostly one or two places, smaller than the wording asked for.** Dolphins at Colts,
"worst game of the day?", goes from tenth to twelfth of fourteen, not last. Panthers at Saints,
"pretty bad", stays fifth, though within a point of second through fourth. Packers at Patriots stays
third behind Commanders at Giants. What is left is the other half of the long-running complaint: two
middling teams on a close division line, often in a big slot, rating high. Nothing measured so far
moves those without moving games called right: less closeness weight, less slot weight, closeness
scaled by quality, and crediting the better team in a mismatch were all tried. Watching.

**The upset alert's 3-0 send was a minute early, not wrong.** Clemson at Duke sent one at 3-0 with
7:06 left in the third. Requiring the underdog to lead by more than a field goal before the fourth
quarter, replayed over all 36 games that cleared the bar since 2026-11-06, changes three of them and
silences none: Clemson at Duke would have sent at 9-0 a minute later, Texas A&M at South Carolina at
the start of the fourth, North Dakota State at Hawaii four minutes later. Not changed. Actual sends
stayed at about two per Saturday after the daily cap.

**College billing's first verdicts were right.** Utah at Arizona (10-14) and Texas Tech at Oklahoma
State (28-20), both late in the second quarter and both carried by billing inside one score, were
first and second and drew "right".

## Tenth review (2026-12-05)

Ten reports from 2026-11-26 to 12-04, six right. The first seven NFL verdicts on the record-aware
planning rating were four right and three "higher". No change.

**NFL: a winning record nfelo doubts.** San Francisco at the Giants (10-1 against 7-3-1, a 7-point
line) drew "second best game of the non Prime Time window?" from sixth, behind Carolina at
Minnesota, Buffalo at New England and two primetime games, and Carolina at Minnesota drew "higher",
"better than pats bills". The Giants' record says more than nfelo does, the reverse of last review's
losing teams nfelo overrated, and `nflTeamQuality` deliberately never raises a team. Letting a
record lift a team a quarter of the way toward it by eight games lifts the Giants game one place
and drops Carolina at Minnesota one, against the same verdicts it is meant to fix; half the way
gets the Giants game to second but moves seven "right" verdicts. The gaps are a point or two
(62.5, 62.1 and 61.0 for the three games in question). Watching.

**College: two rivalry games rated "higher".** The Iron Bowl, Auburn up 21-20 midway through the
third with Alabama a 12.5-point favorite, was third behind Kansas at Oklahoma State (34-34 with 28
seconds left, rightly top) and Baylor at Houston (0-7 in the first quarter, carried by its billing):
"iron bowl!". ESPN's win probability had Alabama at 85% while behind, which is most of why the
board read it as less tense than a one-point game sounds; later, Auburn up 30-23 in the fourth, it
was top and "better!". Auburn won 30-23, so the 85% was the wrong read and the note the right one. USC at UCLA, 14-3 after a quarter, was fourth behind first-quarter games
on their billing ("higher", no note). ESPN marks no rivalry games, so lifting them would take a
table of our own; one note so far. Watching, and on the backlog.

**Upset alerts and the record-aware rating otherwise held.** All three Thanksgiving-week planning
verdicts (Chiefs at Bills on top, 49ers at Seahawks third, Broncos at Steelers) and Jaguars at
Bears on top a week later were right.

