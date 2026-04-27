# SafeBet IQ Live - Multi-Sport Category Version

Educational sports prediction dashboard for a college project.

It fetches upcoming/live odds from Odds-API.io, adds API Cricket data for cricket, converts bookmaker odds into margin-normalised implied probability, and only flags markets that pass the 70% safe-threshold rule.

This updated version adds **separate category tabs for All Sports, Cricket, Tennis, and Football**, a tennis prediction layer, a Cricket Live Model Lab, plus Light, Dark, and System theme modes.

## What it does

- Shows upcoming/live matches across all active sports by default, while still supporting cricket, tennis, and football/soccer filters.
- Restricts the API fetch to a near-term window, default **next 7 days**, so far-future matches do not flood the scanner.
- Pulls markets like h2h/match winner, spreads/handicap, and totals/over-under.
- Converts decimal odds into market-implied probability.
- Removes bookmaker margin by normalising probabilities within each market.
- Marks a market safe only if probability is 70% or higher.
- Shows demo data if the API key is missing or the API fails.

## Sports categories added

The Scanner Controls now include category tabs:

- **All Sports**: shows all fetched categories together.
- **Cricket**: uses API Cricket for fixtures/livescore and Odds-API.io/API Cricket odds where available.
- **Tennis**: uses Odds-API.io tennis events and odds, then applies tennis-specific reasoning for match winner, total games, and handicap markets.
- **Football**: uses Odds-API.io football/soccer odds and football-specific reasoning for 1X2, totals, and handicap markets.

Changing the category also changes the backend API request, for example:

```text
/api/matches?daysAhead=7&sports=tennis
/api/matches?daysAhead=7&sports=football
/api/matches?daysAhead=7&sports=cricket
```

This avoids wasting API calls on sports you are not currently viewing.

## Tennis prediction layer added

Tennis predictions now have sport-specific reasoning:

- **Match Winner** is preferred when market consensus crosses 70%.
- **Total Games** is treated as higher variance because one tiebreak or three-set match can flip the line.
- **Spread / Handicap** is treated carefully because one break of serve can change the result.
- The app reminds you to check surface fit, current form, ranking gap, H2H, fatigue, and injury/news context before locking any tennis pick.

## Theme modes added

The app now includes a theme switcher in the hero section with three options:

- **Light**: always use the light interface.
- **Dark**: always use the dark interface.
- **System**: automatically sync with the browser or device theme.

The selected option is saved in `localStorage`, so the app remembers the user preference after refresh or redeployment. A small theme script in `app/layout.jsx` applies the correct theme before the page loads to reduce flashing.

## New cricket features added

For cricket matches, open the match and use the **Cricket Live Model Lab**.

It lets you enter:

- Current score
- Overs
- Wickets
- Total line
- Under or Over
- Match format: T20 or ODI
- Recent RPO, optional
- Venue

It calculates:

- Current run rate
- Overs left
- Required run rate to beat the line
- Modelled remaining run rate
- Projected final score
- Estimated over where the line gets crossed
- Dynamic milestones, such as 10/20/30/40/45/50 overs or 5/10/15/18/20 overs
- Still Safe / Borderline / Getting Dangerous / Likely Loss status
- Live probability for the selected total line
- Venue/pitch profile notes for known venues
- Danger signals such as death-over acceleration, wickets lost, and under-pressure state

You can click **Apply this live cricket projection to probability table** to add the cricket live model result into the main probability table.

## Match window filter

The dashboard now fetches only near-term events. By default it requests matches from the past 12 hours through the next 7 days.

Inside the app, use the **Next 24h / Next 3 days / Next 7 days / Next 14 days** selector in Scanner Controls. This selector calls `/api/matches?daysAhead=7` or the selected range, and the backend also sends `commenceTimeFrom` and `commenceTimeTo` to The Odds API.

The Odds API supports `commenceTimeFrom` and `commenceTimeTo` query parameters on the odds endpoint, so this is the correct way to stop September or far-future fixtures from appearing in a near-term scanner.

## Important live-data note

The Odds API is used for odds and markets. It does not always provide cricket ball-by-ball data like overs and wickets. That is why the app includes manual live cricket inputs.

For a production-grade cricket model, connect a dedicated cricket data provider for ball-by-ball score, innings state, venue, weather, and player stats. Examples include Sportmonks Cricket, API Cricket, Roanuz CricketAPI, EntitySport, or other paid cricket data feeds.

## How to run locally

1. Install Node.js LTS from https://nodejs.org/
2. Extract this folder.
3. Open the folder in Terminal / Command Prompt.
4. Run:

```bash
npm install
```

5. Rename `.env.example` to `.env.local`
6. Paste your Odds-API.io and API Cricket keys inside `.env.local`
7. Run:

```bash
npm run dev
```

8. Open:

```bash
http://localhost:3000
```

## Environment variables

```bash
ODDS_PROVIDER=oddsapiio
ODDS_API_IO_KEY=your_odds_api_io_key
API_CRICKET_KEY=your_api_cricket_key
API_CRICKET_BASE_URL=https://apiv2.api-cricket.com/cricket/
API_CRICKET_MAX_EVENTS=12
API_CRICKET_FETCH_ODDS=true
ODDS_API_IO_SPORTS=football,tennis,cricket
ODDS_API_IO_BOOKMAKERS=
ODDS_API_IO_EVENTS_LIMIT=8
ODDS_API_IO_MAX_EVENTS=12
ODDS_DAYS_AHEAD=7
ODDS_HOURS_BACK=12
```

`ODDS_SPORTS=all` is now recommended for discovery because some weeks may have no cricket/tennis/soccer odds in the selected window. You can narrow it later to `cricket,tennis,soccer`. `football` means soccer in this app. Use `americanfootball` separately if you want NFL/NCAAF. Keep `MAX_SPORTS` around 12-18 on the free/demo API plan. Very high values can trigger `EXCEEDED_FREQ_LIMIT` because each sport league requires a separate odds request. The backend also formats `commenceTimeFrom` and `commenceTimeTo` as `YYYY-MM-DDTHH:MM:SSZ`, without milliseconds, because The Odds API rejects timestamps with milliseconds.


## Debugging live data

After deployment, test the API directly in your browser:

```bash
https://your-vercel-domain.vercel.app/api/matches?daysAhead=7
```

If `matches` is empty but `diagnostics.keyStatus` says `accepted`, your key is working. It means The Odds API did not return bookmaker odds inside that time window. Try:

```bash
https://your-vercel-domain.vercel.app/api/matches?daysAhead=14
```

or set these Vercel variables and redeploy:

```bash
ODDS_SPORTS=all
ODDS_REGIONS=us,uk,eu,au
MAX_SPORTS=18
MAX_SPORTS_HARD_LIMIT=24
ODDS_REQUEST_CONCURRENCY=2
ODDS_REQUEST_DELAY_MS=450
```

The API response now includes `diagnostics.eventStats`, which shows which sports were scanned and how many raw/usable events were found.

## Deployment on Vercel

1. Push this folder to GitHub.
2. Import the GitHub repo into Vercel.
3. Add the environment variables from `.env.example` in Vercel. Turn Sensitive ON for `ODDS_API_IO_KEY` and `API_CRICKET_KEY`.

4. Deploy.

Your public browser link will be available after deployment.

## Important note

This is not a betting platform and does not place bets. It is an educational prediction dashboard. The cricket model is a transparent heuristic model for a college project, not a guarantee of any outcome.


## API Cricket + Odds-API.io version

This package supports two data layers:

1. **Odds-API.io** for bookmaker odds, moneyline/match winner, spreads/handicap, and totals/over-under.
2. **API Cricket** for cricket fixtures, livescore, score/status text, and optional cricket odds.

Recommended Vercel environment variables:

```env
ODDS_PROVIDER=oddsapiio
ODDS_API_IO_KEY=your_odds_api_io_key
API_CRICKET_KEY=your_api_cricket_key
API_CRICKET_BASE_URL=https://apiv2.api-cricket.com/cricket/
API_CRICKET_MAX_EVENTS=12
API_CRICKET_FETCH_ODDS=true
ODDS_API_IO_SPORTS=football,tennis,cricket
ODDS_API_IO_BOOKMAKERS=
ODDS_API_IO_EVENTS_LIMIT=8
ODDS_API_IO_MAX_EVENTS=12
ODDS_DAYS_AHEAD=7
ODDS_HOURS_BACK=12
```

Set **Sensitive ON** for `ODDS_API_IO_KEY` and `API_CRICKET_KEY` in Vercel.

After deployment, test:

```text
https://your-vercel-domain.vercel.app/api/matches?daysAhead=7
```

A working response should include `diagnostics.providerDiagnostics.apiCricket` and either `providerDiagnostics.oddsApiIo` or `providerDiagnostics.theOddsApi`.

## Build fix note

This package intentionally does **not** include `package-lock.json`. The earlier lockfile was generated in a private build environment and could cause Vercel install issues. Vercel will now install pinned public npm versions from `package.json` using the public npm registry.

If Vercel still fails during dependency install:
1. Redeploy with **Use existing Build Cache** unchecked.
2. In Project Settings → General, keep Framework Preset as **Next.js**.
3. Do not upload an old `package-lock.json` from a previous ZIP.
