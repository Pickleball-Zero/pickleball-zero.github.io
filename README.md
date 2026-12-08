# Pickleball Zero

Social mixed-doubles and round-robin organizer: fair sit-outs, rotating partners, fixed teams, standings, bonus rounds, medal matches and a podium. No accounts.

## Two versions

- **One-device** (this site’s home page): everything stays in this browser. Open [offline.html](offline.html) to save a single-file copy and use it without a network.
- **Multi-phone**: [pickleball-zero.github.io/live/](https://pickleball-zero.github.io/live/) — players open a link (or scan a QR code) to see their next game and enter scores. The organizer link stays private.

Create a session on the multi-phone page, bookmark the organizer URL (`#/s/<id>/admin?key=…`), and share the player URL (`#/s/<id>`).

## Formats

Pick a format on the board before round 1 (or in Settings). You can switch mid-session; only rounds that haven't started change.

- **Rotate** (default): fair sit-outs, mixed partners, fewest repeat partners and opponents.
- **Up & down ladder**: winners move up one court, losers move down one, and partners split each round. Top-court winners and bottom-court losers stay. Fixed teams move as a unit. Set the top court under Courts → Court order. Round 1 is a random draw.
- **Discovery ladder** (doubles): winning teams stay together and move up one court; losing teams split and move down. On a middle court (3+ courts), the winners coming up split too and each partners a player coming down from the court above. Top-court winners stay together on top; with 2 courts winners never split. Fixed teams stay together. Round 1 is a random draw. Singles sessions use the Up & down ladder instead.

- **Match by record**: after each round, players or fixed teams with similar records (per Rank by) share a court, best records on the top court. Nobody is eliminated; repeat partners and opponents are avoided. Round 1 is a random draw.

**Draw teams** (Players tab, doubles, organizer only): a blind draw that pairs everyone checked in who has no partner yet and leaves existing teams alone. **Keep it mixed** (on by default when the unpaired players include both M and F) makes as many M + F teams as possible and pairs the rest together; players with no gender set fill in where they fit. A preview shows the teams with **Redraw** and **Confirm**; nothing is saved until Confirm, and one Undo removes the whole draw. With an odd number, one player stays unpaired (the preview says who). Press it again later to pair late arrivals.

**Start on the top court** (Players tab, doubles ladder formats, organizer only): pick two players who start round 1 together as partners on the top court, for example returning champions defending their title. They don't need to be a fixed team, and everyone else is drawn at random. Clear removes it. It only affects round 1, and the card locks once round 1 has been played.

**Championship Court** (Settings, doubles ladder formats, off by default): the top court becomes the Championship Court. The same two partners winning a set number of games in a row there (3 by default, 2 to 5) are crowned champions, once per session. Bonus and medal games don't count; a loss or the pair splitting resets the streak. Champions get a banner on the board, player, spectator and TV views, a badge in the standings, and a log entry. In a Discovery ladder session all pairs then split: the format switches to the Up & down ladder from the next round (fixed-team champions stay together). Champions are worked out from the scores, so a score fix can un-crown them; if no round has been played since, the switch is undone too. The CSV keeps the settings, and champions are worked out again on import.

**Bottom-court sit-outs** (Settings, doubles ladder formats): when the players don't fill the courts, the losers of the lowest court sit out first (fewest sits first, then the usual fair rotation), and waiting players come back in on the lowest court. Fixed teams sit out together. On by default for the Discovery ladder, off by default for the Up & down ladder. Round 1 uses the usual random sit-outs.

**Check in from phones** (live version; Players tab → "Check in from phones", on by default): on their own player page a player who has picked their name sees **Your status**. They can check themselves in ("I'm here"), and if they have to go early they tap **Leaving after this round**. They finish the game they are in, are left out of rounds that haven't started, and are checked out when the next round starts. If they are not in a game it is **Leave now** and takes effect at once. Results stay in the standings. They can undo until the next round starts, and the organizer can check them back in on the Players tab. The organizer sees a note on the board, a tag on the Players tab and a log line. The database only changes the name that phone claimed (it checks the player link and the phone's claim token; there is no way to name another player). Needs migration 020_player_self_service.sql.

**Weak signal** (live version): a single-game score entered with no connection is kept on the phone and sent by itself when the signal returns ("1 score waiting to send", plus a note on the court card). It is sent with the same checks as any save (the organizer link, or the player link and the phone's claim token, read again at send time; the waiting score itself holds no keys). If someone entered a different score meanwhile, nothing is overwritten: the page shows both with **Use mine** and **Keep theirs**. The page keeps the last session it loaded and its app files (live/sw.js: one cache per app version, older ones removed, only this site's own files, network first so updates still arrive), so it opens with no signal and reconnects by itself. Limit: best-of series games are not queued; with no signal they show the usual connection error.

Messages (toasts) appear just under the page header on pages without the phone bar (so they never cover the logo or the session name), inside the bar when it is there, and at the top of a dialog when one is open, so they don't cover cards or buttons.

**I'm playing as… (organizer)** (live version): if the organizer also plays, the organizer board has a small "🙋 I'm playing as… (pick my name)" button. It uses the same one-phone-per-name claim as the player page (names already picked on another phone show as Taken and are refused). Once picked, the board shows "Playing as X" with "Not you? Switch" (which frees the name), the organizer's Now / Up next card at the top, their court highlighted, and the you're-up banner. Organizer powers are unchanged.

**You're up**: when a round puts a player on a court, their open player page shows a banner with the court, partner and opponents, and the phone vibrates where it can. Once per round on each phone; it works only while the page is open (no notifications, no accounts).

**Court-side phone board**: on phones the court cards are compact, and while a round is on court a bar stays at the bottom of the screen with "x of N scored · Next round ▶" (if games are still unscored it asks before skipping them). Messages pop up above the bar. While a round is on court, the End session card sits at the bottom of the board (it is also on the Data tab). The per-court Match length picker only shows once best-of is in use; single-game sessions set it in Settings. Wider screens are unchanged.

**Copy results** (organizer board once a score is in, and the final standings for the organizer, players and spectators): copies plain text with the session name and date, the top 3 (the podium once the gold match is final, otherwise the standings), each checked-in player's wins-losses, and the spectator link (not in one-device mode).

**Score entry**: tap the team that won, then pick the losing score from one large list that only offers valid scores (game-to, win-by and time caps are respected). The winning score defaults to the game-to and can be raised for overtime (for example 13–11, where the only valid losing score is 11). A line above Save confirms the result ("Team A win 11–8"), and Save stays off until the pick is valid. **Type both scores** switches to plain number boxes; the server still checks every score. Cutthroat games keep their three score boxes.

**Medals in the standings** appear once 3 regular rounds are complete (every game scored, or the round closed) or the session has ended, so early standings aren't over-read.

**Ratings**: when nobody in the session is rated, the NR badges are hidden on the board, standings, TV and spectator views. The Players tab still shows the rating button for each player.

**CSV times**: `entered_at` stays in UTC (import uses it); a last column, `entered_local`, shows the same time in the device's local time. Older files still import.

**Rank by** (Settings → Ranking, or on the board before round 1): wins (win %, default), total points scored, or point differential. Each falls back through the other measures. The label under the standings names the choice, and bonus rounds, medal seeding and the ladder's first round follow it. Tip: points are fairest when every game is the same length.

**Match length** (board before round 1, or Settings): single game, best of 3 or best of 5. Medal/finale games can have their own length, and each court's match can be changed before it is scored. A series is entered one game at a time with the same quick picker. Standings count match wins; every game's score feeds points scored and point differential. Next round and End session wait for undecided series. Changing the length applies to rounds that haven't started. CSV export adds `bestof` and `games` columns; older files still import. /live/ needs migration `005_best_of_series.sql`.

The multi-phone home page keeps a private list of sessions opened on that device. A missing session is marked “no longer available.” You can remove any entry from the list (it is not deleted for anyone else).

**Play History** (live version, players): while a phone has picked a name in a session (the player link, or the organizer's "I'm playing as..."), each of that player's games is saved on that phone as it becomes final: date, session name, round, court, partner, opponents, score and win/loss, plus the session's W-L and place. Edited scores update it, a cleared score removes it, and it stays even if the organizer deletes the session. **Play History** (a slim card on the home page, or #/history) lists sessions newest first with games, wins, win % and most frequent partners; a session shows its games with a note box on each game and one for the session (saved as you type), and **Delete from my history**. **Export** saves a file and **Import** merges one (no duplicates; the newest note wins). After 3 new sessions since the last export a gentle reminder suggests a backup (some phone browsers clear site data after about a week without a visit unless the site is on the Home Screen); **Not now** hides it until 3 more. It is stored only on that device and nothing is uploaded. The one-device version has no name claims, so it has no Play History.

**Pickup games:** on the Play History page, **＋ Add a game** logs a game you played outside a session: date and time (now by default, editable), doubles or singles, partner and opponents (pick from names already in this device's history, most frequent first, or type a new name; names are cleaned and capped at 30 characters like everywhere else), a game-to value (default 11, win by 2), the score (tap who won, then a list of valid losing scores, or **Type both scores**) and optional notes. It is saved only on this device, tagged **Pickup game**, counts in your games, wins, win % and most-frequent partners (the session count stays sessions only), and can be edited or deleted from its page. It is stored in the same history file as sessions (an entry marked `pickup`), so Export/Import and the encrypted online backup carry it with the usual merge: the newest edit wins and a deleted game stays deleted. Nothing new is sent to the server, there is no new database table or migration, and older history files and online copies without pickup games work unchanged. Asking other players to add the same game to their history is not built.

**Late name picks and backfill:** a player can pick their name even after the session has ended (the ended player link shows **Played in this session? Pick my name**, and the organizer's ended board still shows **🙋 I'm playing as…**). The first time a phone holds a name in a session, Play History saves every game of that player that is already final, not only games that finish later. Entries are keyed by match, so nothing is duplicated.

**Play History online backup** (optional, Play History page → Online backup): turning it on makes a random 24-character backup code on the phone (shown once with Copy, and later under Show my backup code). The history is encrypted on the device with AES-GCM under a key derived (HKDF-SHA256) from the code; a separate value derived from the code is the lookup id, and the server stores only the ciphertext under its SHA-256 (migration 023). The code never reaches the server, so nobody, including the site owner, can read a backup. On another device, enter the code under **Have a backup code? Restore it here**: the copy is merged with that device's history (no duplicates, newest notes win, removed sessions stay removed) and from then on both devices sync both ways (after changes, when the page opens, and on **Sync now**). Wrong codes count toward a lockout of 10 per 10 minutes per network. A copy is capped at about 256 KB (350,000 characters of ciphertext). **Housekeeping:** online copies nobody has opened or updated for 1 year are removed automatically (history on each device is not affected); the owner can list copies (size and dates only) and delete one with a 48-hour restorable backup. **Turn off on this device** forgets the code there; **Delete online copy** removes it for every device.

**Join session and Paste a device link** (multi-phone home): a Home Screen app has its own storage, separate from the browser, and no address bar, so links opened from a tap or a QR code land in the browser. **🔗 Join session** (next to Try a demo session) opens a box to paste a player, spectator or organizer link; it opens that session here and saves it to this device's list, the same as opening the link normally (a player link shows the usual "Who are you?" picker). **Paste a device link** (in the Your devices card) takes the one-time link from "Link another device" and shows the same "Link this device?" confirmation. Both accept the full link or just its `#/...` part, and only links to this app itself: any other address is refused with a message, and nothing else is ever opened. The pasted text is not logged or stored, and the input is cleared after use. There is no short session code, so links only. Only what you organize syncs across linked devices; sessions you joined as a player or spectator are saved on each device separately.

An organizer can delete a session from the database (Data tab, or the home list when this device has the organizer link). That is separate from removing an entry on this device. Player links cannot delete.

## Leagues (multi-phone)

Link weekly sessions into one league (home page → Leagues). The league has its own private organizer link (`#/l/<id>/admin?key=…`) and a public link (`#/l/<id>`) with an Overall tab and a tab per week. Each week is a normal session in any format; add a new one from the league, or an existing one you organize (its organizer link is required).

- **Week order:** PD % (points won ÷ points played), then point differential per game, then win %.
- **Points view** (official by default): place points `round(10 × (N − place + 1) ÷ N, 1)` for N players that week, plus 2 per week played. Most points wins.
- **Tiers view:** All weeks (crowns the champion), then Best N−1 … Best 1, combining each player's best weeks by adding up points won and played. Players only appear in tiers they qualify for.
- Names match ignoring capitals and extra spaces; the organizer can merge two names into one player and undo it. The organizer picks which view is official.

/live/ needs migration `012_leagues.sql`.

## Find a time (multi-phone)

Ask a group which hours they are usually free (Sunday–Saturday, 8 AM–10 PM), see the best time on a heatmap, then create sessions from the poll (home page → Find a time). A poll needs a title. There is no public list of polls: it opens only from its link. The site never collects phone numbers or sends texts; the organizer copies the invite text and sends it.

On the home page each poll card shows its title on its own line, the links below it, and how many people have answered ("5 responses"). The count comes from `pl_poll_counts` (migration 022), which returns only the number for the polls saved on that device, never names or hours.

- **Game limit:** responders answer “How many games will you play?” (Any, 1, 2, 3 or 4). The organizer sees **max N** next to the name. Joining a session from the poll copies the limit onto that player, and the scheduler then sits them out once they have played that many games (regular and bonus matches; a best-of series counts as one game) in singles and doubles, in every format. The organizer can set, change or clear any player's limit on the Players tab (tap **max N**, or use the rating dialog). Players who join another way have no limit.
- **Who's free (organizer only):** tap an hour on the heatmap, **Who's free then?** under Create a session, or **Who's free** on a session from the poll. A panel lists who is **free the whole time** and who is **free part of the time** (with their hours), each with their game limit and singles or doubles rating (NR if not rated). Length defaults to the best block (up to 4 hours) or 2 hours, and you can change it. **Copy list** copies a plain-text list.
- **Your fit for a session:** each responder's session cards (home screen and the poll page) compare the session time with that device's own answer: **You're free then** (highlighted and listed first in Upcoming), **Partly in your hours** (with the overlapping hours), or a note that it is outside their hours (Join still works). No badge when they gave no hours or the time is outside 8 AM–10 PM. Sessions have no stored length, so a 2-hour block is used. This is worked out on the device, from its own saved hours only.

/live/ needs migrations `014_polls.sql`, `016_poll_title_required.sql` and `019_poll_game_limit.sql`.

## Releasing

Run `node tools/bump-version.js` before every push. It stamps a new build version into `version.json`, the pages and every script/style link, syncs the shared files into `live/`, and rebuilds `offline.html`. Open pages check `version.json` and show a tap-to-refresh bar when a newer build exists; it never reloads by itself. To show a short maintenance notice, run `node tools/bump-version.js --message "text"` (and `--clear-message` to remove it); you can also edit `version.json` directly and push, no code change needed.

## License and terms

This project is released under the [MIT License](LICENSE). Copyright 2026 Pickleball Zero. By using the app you agree to the [Terms of Use](terms.html).
