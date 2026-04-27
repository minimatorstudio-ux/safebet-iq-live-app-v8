import { NextResponse } from 'next/server';
import { buildDefaultCricketContext, calculateCricketProjection, getVenueProfile } from '../../lib/cricketModel';

export const dynamic = 'force-dynamic';

const BASE_URL = 'https://api.the-odds-api.com/v4';
const SAFE_THRESHOLD = 70;

function clampNumber(value, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return min;
  return Math.max(min, Math.min(max, number));
}

function buildTimeWindow(searchParams) {
  const daysAhead = clampNumber(searchParams.get('daysAhead') || process.env.ODDS_DAYS_AHEAD || 7, 1, 30);
  const hoursBack = clampNumber(searchParams.get('hoursBack') || process.env.ODDS_HOURS_BACK || 12, 0, 48);
  const now = new Date();
  const from = new Date(now.getTime() - hoursBack * 60 * 60 * 1000);
  const to = new Date(now.getTime() + daysAhead * 24 * 60 * 60 * 1000);
  return { daysAhead, hoursBack, now, from, to };
}

function formatOddsApiDate(date) {
  // The Odds API requires YYYY-MM-DDTHH:MM:SSZ. Native toISOString() includes milliseconds,
  // which can trigger INVALID_COMMENCE_TIME_FROM / INVALID_COMMENCE_TIME_TO.
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isEventInsideWindow(event, from, to) {
  const commence = new Date(event?.commence_time);
  if (Number.isNaN(commence.getTime())) return false;
  return commence >= from && commence <= to;
}

function detectSport(sportObject) {
  const text = `${sportObject.key} ${sportObject.group} ${sportObject.title}`.toLowerCase();
  if (text.includes('cricket')) return 'Cricket';
  if (text.includes('tennis')) return 'Tennis';
  if (text.includes('soccer')) return 'Football';
  if (text.includes('americanfootball') || text.includes('american football')) return 'American Football';
  if (text.includes('basketball')) return 'Basketball';
  if (text.includes('baseball')) return 'Baseball';
  if (text.includes('icehockey') || text.includes('ice hockey')) return 'Ice Hockey';
  if (text.includes('rugby')) return 'Rugby';
  return sportObject.group || 'Sport';
}

function marketLabel(key, sport) {
  if (key === 'h2h') return sport === 'Football' ? 'Match Winner / 1X2' : 'Match Winner';
  if (key === 'totals') {
    if (sport === 'Cricket') return 'Total Runs';
    if (sport === 'Football') return 'Total Goals';
    if (sport === 'Tennis') return 'Total Games';
    return 'Total';
  }
  if (key === 'spreads') return sport === 'Football' ? 'Handicap' : 'Spread / Handicap';
  return key;
}

function statusForProbability(probability) {
  if (probability >= SAFE_THRESHOLD) return 'Still Safe';
  if (probability >= 65) return 'Borderline';
  return 'No Safe Bet';
}

function explainMarket(marketKey, probability, bookmakerCount, sport) {
  const base = `Market-implied probability after normalising bookmaker margin across ${bookmakerCount} bookmaker${bookmakerCount === 1 ? '' : 's'}.`;
  if (sport === 'Cricket' && marketKey === 'totals') {
    if (probability >= SAFE_THRESHOLD) return `${base} It clears the 70% threshold from odds consensus. Use the cricket live lab to re-check score, overs, wickets, venue, required rate, and projected total before treating it as locked.`;
    return `${base} Cricket totals need live context. This is below 70%, so the model skips unless live score inputs later improve the projection.`;
  }
  if (probability >= SAFE_THRESHOLD) return `${base} It clears the 70% discipline threshold, but should still be checked against team/player news, venue, and live context.`;
  if (probability >= 65) return `${base} It is close, but the model skips it because it is below 70%.`;
  if (marketKey === 'totals') return `${base} Totals are useful markets, but this line does not show enough consensus strength.`;
  return `${base} This outcome is not strong enough for a safe recommendation.`;
}

function average(values) {
  if (!values.length) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function normaliseMarkets(event, sport) {
  const groups = new Map();

  for (const bookmaker of event.bookmakers || []) {
    for (const market of bookmaker.markets || []) {
      for (const outcome of market.outcomes || []) {
        if (!outcome.price || Number(outcome.price) <= 1) continue;
        const pointText = outcome.point !== undefined ? ` ${outcome.point > 0 ? '+' : ''}${outcome.point}` : '';
        const groupKey = market.key === 'h2h' ? 'h2h' : `${market.key}:${outcome.point ?? 'main'}`;
        const outcomeName = `${outcome.name}${pointText}`;

        if (!groups.has(groupKey)) {
          groups.set(groupKey, {
            key: market.key,
            point: outcome.point,
            outcomes: new Map(),
            bookmakers: new Set()
          });
        }

        const group = groups.get(groupKey);
        group.bookmakers.add(bookmaker.title || bookmaker.key);

        if (!group.outcomes.has(outcomeName)) {
          group.outcomes.set(outcomeName, {
            name: outcomeName,
            prices: [],
            bestPrice: Number(outcome.price)
          });
        }

        const item = group.outcomes.get(outcomeName);
        item.prices.push(Number(outcome.price));
        item.bestPrice = Math.max(item.bestPrice, Number(outcome.price));
      }
    }
  }

  const results = [];

  for (const group of groups.values()) {
    const outcomes = [...group.outcomes.values()].map((outcome) => {
      const avgPrice = average(outcome.prices);
      return {
        ...outcome,
        avgPrice,
        rawImplied: avgPrice ? 1 / avgPrice : 0
      };
    });

    if (outcomes.length < 2) continue;

    const totalRaw = outcomes.reduce((sum, outcome) => sum + outcome.rawImplied, 0);
    if (!totalRaw) continue;

    for (const outcome of outcomes) {
      const probability = Math.round((outcome.rawImplied / totalRaw) * 100);
      results.push({
        market: marketLabel(group.key, sport),
        outcome: outcome.name,
        point: group.point,
        probability,
        bestOdds: outcome.bestPrice?.toFixed(2),
        safe: probability >= SAFE_THRESHOLD,
        status: statusForProbability(probability),
        reasoning: explainMarket(group.key, probability, group.bookmakers.size, sport)
      });
    }
  }

  return results
    .sort((a, b) => b.probability - a.probability)
    .slice(0, 12);
}

async function fetchJson(url) {
  const response = await fetch(url, { cache: 'no-store' });
  const text = await response.text();

  if (!response.ok) {
    throw new Error(`The Odds API error ${response.status}: ${text.slice(0, 240)}`);
  }

  return JSON.parse(text);
}

function sportMatchesRequested(sportObject, requestedSports) {
  if (requestedSports.includes('all')) return true;

  const key = String(sportObject.key || '').toLowerCase();
  const group = String(sportObject.group || '').toLowerCase();
  const title = String(sportObject.title || '').toLowerCase();
  const text = `${key} ${group} ${title}`;

  return requestedSports.some((requested) => {
    if (requested === 'football' || requested === 'soccer') return key.startsWith('soccer_') || group === 'soccer' || title.includes('soccer');
    if (requested === 'americanfootball' || requested === 'nfl' || requested === 'ncaaf') return key.startsWith('americanfootball_') || group === 'american football';
    if (requested === 'basketball' || requested === 'nba' || requested === 'ncaab') return key.startsWith('basketball_') || group === 'basketball';
    if (requested === 'baseball' || requested === 'mlb') return key.startsWith('baseball_') || group === 'baseball';
    if (requested === 'icehockey' || requested === 'nhl') return key.startsWith('icehockey_') || group === 'ice hockey';
    if (requested === 'cricket') return key.startsWith('cricket_') || group === 'cricket' || title.includes('cricket');
    if (requested === 'tennis') return key.startsWith('tennis_') || group === 'tennis' || title.includes('tennis');
    return text.includes(requested);
  });
}

function sportPriority(sportObject) {
  const key = String(sportObject.key || '').toLowerCase();
  const title = String(sportObject.title || '').toLowerCase();
  const group = String(sportObject.group || '').toLowerCase();

  if (key.startsWith('cricket_') || group === 'cricket') return 1;
  if (key.startsWith('tennis_') || group === 'tennis') return 2;

  const soccerPriority = [
    'soccer_epl',
    'soccer_uefa_champs_league',
    'soccer_uefa_europa_league',
    'soccer_spain_la_liga',
    'soccer_italy_serie_a',
    'soccer_germany_bundesliga',
    'soccer_france_ligue_one',
    'soccer_usa_mls',
    'soccer_england_championship',
    'soccer_brazil_campeonato',
    'soccer_argentina_primera_division',
    'soccer_mexico_ligamx',
    'soccer_turkey_super_league',
    'soccer_netherlands_eredivisie',
    'soccer_portugal_primeira_liga'
  ];
  const soccerIndex = soccerPriority.indexOf(key);
  if (soccerIndex !== -1) return 10 + soccerIndex;
  if (key.startsWith('soccer_') || group === 'soccer' || title.includes('soccer')) return 40;

  if (key.startsWith('basketball_') || group === 'basketball') return 50;
  if (key.startsWith('baseball_') || group === 'baseball') return 55;
  if (key.startsWith('icehockey_') || group === 'ice hockey') return 60;
  if (key.startsWith('americanfootball_') || group === 'american football') return 70;
  return 99;
}

function selectSports(sports, requestedSports, maxSports) {
  return sports
    .filter((sport) => sport.active)
    .filter((sport) => !String(sport.key).includes('winner'))
    .filter((sport) => sportMatchesRequested(sport, requestedSports))
    .sort((a, b) => sportPriority(a) - sportPriority(b))
    .slice(0, maxSports);
}

function buildMatchPayload({ event, sport, sportName, timeWindow }) {
  const marketsList = normaliseMarkets(event, sportName);
  if (!marketsList.length) return null;

  const commence = new Date(event.commence_time);
  const now = new Date();
  const isLive = commence <= now;

  const matchPayload = {
    id: event.id,
    sport: sportName,
    league: sport.title || sport.group || sport.key,
    match: `${event.away_team || 'Away'} vs ${event.home_team || 'Home'}`,
    status: isLive ? 'Live' : 'Upcoming',
    startTime: commence.toLocaleString('en-PK', {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone: 'Asia/Karachi'
    }),
    commenceTimeUtc: event.commence_time,
    venue: 'Venue not included in odds feed',
    source: `The Odds API live odds feed • next ${timeWindow.daysAhead} day${timeWindow.daysAhead === 1 ? '' : 's'}`,
    research: [
      'Live odds have been fetched from the API and converted into margin-normalised market probability.',
      sportName === 'Cricket'
        ? 'Cricket mode is enabled: open the match and enter score, overs, wickets, line, format, and venue to run live totals projection.'
        : 'This is a market-consensus layer. Add sport-specific stats APIs for deeper calibration.',
      'The model still skips every market below 70% calibrated probability.'
    ],
    markets: marketsList
  };

  if (sportName === 'Cricket') {
    const cricketContext = buildDefaultCricketContext(matchPayload);
    const cricketProjection = calculateCricketProjection(cricketContext);
    matchPayload.cricketContext = cricketContext;
    matchPayload.cricketProjection = cricketProjection;
    matchPayload.venueProfile = getVenueProfile(matchPayload.venue);
  }

  return matchPayload;
}

async function fetchOddsForSelectedSports({ selectedSports, apiKey, regions, markets, timeWindow }) {
  const commenceTimeFrom = formatOddsApiDate(timeWindow.from);
  const commenceTimeTo = formatOddsApiDate(timeWindow.to);
  const requestConcurrency = clampNumber(process.env.ODDS_REQUEST_CONCURRENCY || 2, 1, 4);
  const requestDelayMs = clampNumber(process.env.ODDS_REQUEST_DELAY_MS || 450, 0, 1500);

  const oddsResponses = [];

  for (let index = 0; index < selectedSports.length; index += requestConcurrency) {
    const batch = selectedSports.slice(index, index + requestConcurrency);
    const batchResults = await Promise.allSettled(
      batch.map(async (sport) => {
        const oddsUrl = `${BASE_URL}/sports/${sport.key}/odds?apiKey=${apiKey}&regions=${encodeURIComponent(regions)}&markets=${encodeURIComponent(markets)}&oddsFormat=decimal&dateFormat=iso&commenceTimeFrom=${encodeURIComponent(commenceTimeFrom)}&commenceTimeTo=${encodeURIComponent(commenceTimeTo)}`;
        const events = await fetchJson(oddsUrl);
        return { sport, events };
      })
    );

    oddsResponses.push(...batchResults);

    // The Odds API can reject bursts with EXCEEDED_FREQ_LIMIT. Small batches + pause are safer on Vercel.
    if (index + requestConcurrency < selectedSports.length) {
      await delay(requestDelayMs);
    }
  }

  const matches = [];
  const eventStats = [];

  for (const result of oddsResponses) {
    if (result.status !== 'fulfilled') continue;
    const { sport, events } = result.value;
    const sportName = detectSport(sport);
    const insideWindowEvents = (events || []).filter((event) => isEventInsideWindow(event, timeWindow.from, timeWindow.to));
    let usableEvents = 0;

    for (const event of insideWindowEvents) {
      const matchPayload = buildMatchPayload({ event, sport, sportName, timeWindow });
      if (!matchPayload) continue;
      usableEvents += 1;
      matches.push(matchPayload);
    }

    eventStats.push({
      key: sport.key,
      title: sport.title,
      group: sport.group,
      rawEvents: Array.isArray(events) ? events.length : 0,
      insideWindowEvents: insideWindowEvents.length,
      usableEvents
    });
  }

  matches.sort((a, b) => {
    const aTime = new Date(a.commenceTimeUtc || 0).getTime();
    const bTime = new Date(b.commenceTimeUtc || 0).getTime();
    if (aTime !== bTime) return aTime - bTime;
    const bBest = b.markets?.[0]?.probability || 0;
    const aBest = a.markets?.[0]?.probability || 0;
    return bBest - aBest;
  });

  const settledErrors = oddsResponses
    .filter((result) => result.status === 'rejected')
    .map((result) => result.reason?.message || String(result.reason))
    .slice(0, 12);

  return {
    matches,
    eventStats,
    settledErrors,
    requestMeta: {
      commenceTimeFrom,
      commenceTimeTo,
      requestConcurrency,
      requestDelayMs,
      selectedSportsRequested: selectedSports.length
    }
  };
}


const API_CRICKET_DEFAULT_BASE_URL = 'https://apiv2.api-cricket.com/cricket/';
const ODDS_API_IO_BASE_URL = 'https://api.odds-api.io/v3';

function formatApiCricketDate(date) {
  return date.toISOString().slice(0, 10);
}

function getValidApiCricketKey() {
  const key = process.env.API_CRICKET_KEY || process.env.APICRICKET_KEY || '';
  if (!key || key.includes('PASTE_YOUR') || key === 'mock') return null;
  return key;
}

function getValidTheOddsApiKey() {
  const key = process.env.THE_ODDS_API_KEY || process.env.ODDS_API_KEY || '';
  if (!key || key.includes('PASTE_YOUR') || key === 'mock') return null;
  return key;
}

function getValidOddsApiIoKey() {
  const key = process.env.ODDS_API_IO_KEY || (String(process.env.ODDS_PROVIDER || '').toLowerCase() === 'oddsapiio' ? process.env.ODDS_API_KEY : '') || '';
  if (!key || key.includes('PASTE_YOUR') || key === 'mock') return null;
  return key;
}

async function fetchProviderJson(url, providerName) {
  const response = await fetch(url, { cache: 'no-store' });
  const text = await response.text();
  let data = null;

  try {
    data = text ? JSON.parse(text) : null;
  } catch (error) {
    data = { raw: text };
  }

  if (!response.ok) {
    const message = typeof text === 'string' ? text.slice(0, 260) : JSON.stringify(data).slice(0, 260);
    throw new Error(`${providerName} error ${response.status}: ${message}`);
  }

  return data;
}

async function fetchApiCricketJson(method, params = {}) {
  const apiKey = getValidApiCricketKey();
  if (!apiKey) throw new Error('Missing API_CRICKET_KEY');

  const baseUrl = process.env.API_CRICKET_BASE_URL || API_CRICKET_DEFAULT_BASE_URL;
  const url = new URL(baseUrl);
  url.searchParams.set('method', method);
  url.searchParams.set('APIkey', apiKey);

  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
  }

  const data = await fetchProviderJson(url.toString(), 'API Cricket');

  if (data && data.success === 0) {
    throw new Error(`API Cricket error: ${data.error || data.message || JSON.stringify(data).slice(0, 220)}`);
  }

  return data;
}

function parseApiCricketDateTime(event) {
  const dateText = event?.event_date_start || event?.event_date || event?.date;
  const timeText = event?.event_time || '00:00';
  if (!dateText) return null;
  const iso = `${dateText}T${String(timeText).length === 5 ? `${timeText}:00` : timeText}Z`;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date;
}

function getApiCricketScoreText(event) {
  const parts = [
    event?.event_service_home,
    event?.event_service_away,
    event?.event_home_final_result,
    event?.event_away_final_result,
    event?.event_status_info
  ].filter(Boolean);
  return parts.length ? parts.join(' • ') : 'Score not available yet';
}

function parseScoreAndWickets(text) {
  const scoreMatch = String(text || '').match(/(\d+)\s*\/\s*(\d+)/);
  if (!scoreMatch) return null;
  return { score: Number(scoreMatch[1]), wickets: Number(scoreMatch[2]) };
}

function parseOversFromText(text) {
  const str = String(text || '');
  const parenMatch = str.match(/\(\s*(\d+(?:\.\d+)?)\s*\)/);
  if (parenMatch) return parenMatch[1];
  const ovMatch = str.match(/(\d+(?:\.\d+)?)\s*ov/i);
  if (ovMatch) return ovMatch[1];
  return '';
}

function extractApiCricketContext(event, matchPayload) {
  const scoreText = getApiCricketScoreText(event);
  const parsedScore = parseScoreAndWickets(scoreText) || { score: 0, wickets: 0 };
  const overs = parseOversFromText(scoreText);
  const leagueText = `${event?.league_name || ''} ${event?.league_round || ''}`.toLowerCase();
  const isT20 = leagueText.includes('t20') || leagueText.includes('twenty20') || leagueText.includes('ipl') || leagueText.includes('psl');

  return {
    ...buildDefaultCricketContext(matchPayload),
    score: parsedScore.score,
    wickets: parsedScore.wickets,
    overs: overs || '0.0',
    line: isT20 ? 164.5 : 277.5,
    outcomeType: 'Under',
    format: isT20 ? 'T20' : 'ODI',
    maxOvers: isT20 ? 20 : 50,
    venue: matchPayload.venue || ''
  };
}

function apiCricketMarketLabel(marketName) {
  const lower = String(marketName || '').toLowerCase();
  if (lower.includes('home/away') || lower.includes('winner') || lower.includes('result')) return 'Match Winner';
  if (lower.includes('over') || lower.includes('under') || lower.includes('total')) return 'Total Runs';
  if (lower.includes('handicap') || lower.includes('spread')) return 'Handicap';
  return marketName || 'Market';
}

function mapApiCricketOutcomeName(outcomeName, event) {
  const lower = String(outcomeName || '').toLowerCase();
  if (lower === 'home') return event?.event_home_team || 'Home';
  if (lower === 'away') return event?.event_away_team || 'Away';
  if (lower === 'draw') return 'Draw';
  return outcomeName;
}

function normaliseApiCricketOdds(rawOdds, event) {
  const root = rawOdds?.result;
  if (!root || typeof root !== 'object') return [];

  const eventOdds = root[event?.event_key] || root[String(event?.event_key)] || root;
  if (!eventOdds || typeof eventOdds !== 'object' || Array.isArray(eventOdds)) return [];

  const markets = [];

  for (const [marketName, outcomesObject] of Object.entries(eventOdds)) {
    if (!outcomesObject || typeof outcomesObject !== 'object' || Array.isArray(outcomesObject)) continue;

    const outcomes = [];
    for (const [outcomeName, bookmakerPrices] of Object.entries(outcomesObject)) {
      if (!bookmakerPrices || typeof bookmakerPrices !== 'object') continue;

      const numericPrices = Object.values(bookmakerPrices)
        .map((value) => Number(value))
        .filter((value) => Number.isFinite(value) && value > 1);

      if (!numericPrices.length) continue;

      outcomes.push({
        name: mapApiCricketOutcomeName(outcomeName, event),
        avgPrice: average(numericPrices),
        bestPrice: Math.max(...numericPrices),
        rawImplied: 1 / average(numericPrices),
        bookmakerCount: numericPrices.length
      });
    }

    if (outcomes.length < 2) continue;

    const totalRaw = outcomes.reduce((sum, outcome) => sum + outcome.rawImplied, 0);
    if (!totalRaw) continue;

    for (const outcome of outcomes) {
      const probability = Math.round((outcome.rawImplied / totalRaw) * 100);
      markets.push({
        market: apiCricketMarketLabel(marketName),
        outcome: outcome.name,
        probability,
        bestOdds: outcome.bestPrice.toFixed(2),
        safe: probability >= SAFE_THRESHOLD,
        status: statusForProbability(probability),
        reasoning: `API Cricket bookmaker odds normalised across available prices for ${marketName}. Cricket markets still require live score, overs, wickets, venue, and line checks before locking.`
      });
    }
  }

  return markets.sort((a, b) => b.probability - a.probability).slice(0, 12);
}

function buildApiCricketMatchPayload(event, markets, timeWindow) {
  const commence = parseApiCricketDateTime(event);
  const now = new Date();
  const liveFlag = String(event?.event_live || '').toLowerCase() === '1' || String(event?.event_status || '').toLowerCase().includes('live');
  const upcoming = commence && commence > now;

  const matchPayload = {
    id: `api-cricket-${event?.event_key || `${event?.event_home_team}-${event?.event_away_team}`}`,
    category: 'cricket',
    sport: 'Cricket',
    league: event?.league_name || event?.league_round || 'API Cricket',
    match: `${event?.event_home_team || 'Home'} vs ${event?.event_away_team || 'Away'}`,
    status: liveFlag ? 'Live' : upcoming ? 'Upcoming' : (event?.event_status || 'Cricket'),
    startTime: commence ? commence.toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }) : `${event?.event_date_start || ''} ${event?.event_time || ''}`.trim(),
    commenceTimeUtc: commence ? commence.toISOString() : null,
    venue: event?.event_stadium || event?.event_venue || 'Venue not listed',
    score: getApiCricketScoreText(event),
    source: `API Cricket live score/fixtures${markets?.length ? ' + cricket odds' : ''}`,
    research: [
      `API Cricket match state: ${getApiCricketScoreText(event)}.`,
      event?.event_status_info ? `Status info: ${event.event_status_info}.` : 'Use the Cricket Live Model Lab to enter/verify score, overs, wickets, and totals line.',
      'This cricket layer improves live totals analysis. Markets below 70% remain skipped.'
    ],
    markets: markets && markets.length ? markets : [
      {
        market: 'Cricket Live Total Model',
        outcome: 'Manual score input required',
        probability: 50,
        bestOdds: 'N/A',
        safe: false,
        status: 'No Safe Bet',
        reasoning: 'API Cricket returned fixture/live score data, but no usable bookmaker odds for this match. Enter score, overs, wickets, and total line in the Cricket Live Model Lab for educational live projection.'
      }
    ]
  };

  const cricketContext = extractApiCricketContext(event, matchPayload);
  const cricketProjection = calculateCricketProjection(cricketContext);
  matchPayload.cricketContext = cricketContext;
  matchPayload.cricketProjection = cricketProjection;
  matchPayload.venueProfile = getVenueProfile(matchPayload.venue);

  return matchPayload;
}

async function fetchApiCricketMatches(timeWindow, requestedSports = []) {
  const apiCricketKey = getValidApiCricketKey();
  const diagnostics = {
    enabled: Boolean(apiCricketKey),
    provider: 'API Cricket',
    eventsReturned: 0,
    livescoreReturned: 0,
    oddsFetched: 0,
    oddsErrors: [],
    error: null
  };

  const wantsCricket = !requestedSports.length || requestedSports.includes('all') || requestedSports.includes('cricket');
  if (!apiCricketKey) return { matches: [], diagnostics };
  if (!wantsCricket) return { matches: [], diagnostics: { ...diagnostics, skipped: true, reason: 'Category is not cricket.' } };

  try {
    const date_start = formatApiCricketDate(timeWindow.from);
    const date_stop = formatApiCricketDate(timeWindow.to);

    const [eventsResponse, livescoreResponse] = await Promise.allSettled([
      fetchApiCricketJson('get_events', { date_start, date_stop }),
      fetchApiCricketJson('get_livescore')
    ]);

    const eventMap = new Map();

    if (eventsResponse.status === 'fulfilled') {
      const events = Array.isArray(eventsResponse.value?.result) ? eventsResponse.value.result : [];
      diagnostics.eventsReturned = events.length;
      for (const event of events) {
        if (event?.event_key) eventMap.set(String(event.event_key), event);
      }
    } else {
      diagnostics.error = eventsResponse.reason?.message || String(eventsResponse.reason);
    }

    if (livescoreResponse.status === 'fulfilled') {
      const liveEvents = Array.isArray(livescoreResponse.value?.result) ? livescoreResponse.value.result : [];
      diagnostics.livescoreReturned = liveEvents.length;
      for (const event of liveEvents) {
        if (event?.event_key) eventMap.set(String(event.event_key), { ...(eventMap.get(String(event.event_key)) || {}), ...event });
      }
    } else if (!diagnostics.error) {
      diagnostics.error = livescoreResponse.reason?.message || String(livescoreResponse.reason);
    }

    const maxEvents = clampNumber(process.env.API_CRICKET_MAX_EVENTS || 12, 1, 30);
    const fetchOdds = String(process.env.API_CRICKET_FETCH_ODDS || 'true').toLowerCase() !== 'false';
    const allEvents = [...eventMap.values()].filter((event) => {
      const commence = parseApiCricketDateTime(event);
      if (!commence) return true;
      return commence >= timeWindow.from && commence <= timeWindow.to;
    }).slice(0, maxEvents);

    const matches = [];

    for (const event of allEvents) {
      let markets = [];
      if (fetchOdds && event?.event_key) {
        try {
          const rawOdds = await fetchApiCricketJson('get_odds', { event_key: event.event_key });
          diagnostics.oddsFetched += 1;
          markets = normaliseApiCricketOdds(rawOdds, event);
          await delay(200);
        } catch (error) {
          diagnostics.oddsErrors.push(error.message);
        }
      }
      matches.push(buildApiCricketMatchPayload(event, markets, timeWindow));
    }

    return { matches, diagnostics: { ...diagnostics, matchesReturned: matches.length, maxEvents, fetchOdds } };
  } catch (error) {
    return { matches: [], diagnostics: { ...diagnostics, error: error.message } };
  }
}

function normaliseOddsApiIoMarketName(name, sport) {
  const lower = String(name || '').toLowerCase();
  if (lower === 'ml' || lower.includes('moneyline') || lower.includes('winner')) return sport === 'Football' ? 'Match Winner / 1X2' : 'Match Winner';
  if (lower.includes('over') || lower.includes('total')) return sport === 'Football' ? 'Total Goals' : sport === 'Tennis' ? 'Total Games' : 'Total';
  if (lower.includes('handicap') || lower.includes('spread')) return sport === 'Football' ? 'Handicap' : 'Spread / Handicap';
  return name || 'Market';
}

function detectOddsApiIoSport(event) {
  const text = `${event?.sport || ''} ${event?.league || ''}`.toLowerCase();
  if (text.includes('cricket')) return 'Cricket';
  if (text.includes('tennis')) return 'Tennis';
  if (text.includes('football') || text.includes('soccer')) return 'Football';
  return event?.sport || 'Sport';
}

function normaliseRequestedSportsForOddsApiIo(requestedSports = []) {
  const envSports = (process.env.ODDS_API_IO_SPORTS || process.env.ODDS_SPORTS || 'football,tennis,cricket')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);

  const source = requestedSports.includes('all') || !requestedSports.length ? envSports : requestedSports;

  const mapped = source
    .map((item) => item === 'soccer' ? 'football' : item)
    .map((item) => item === 'football' || item === 'tennis' || item === 'cricket' ? item : item)
    .filter(Boolean);

  return Array.from(new Set(mapped)).slice(0, clampNumber(process.env.ODDS_API_IO_MAX_SPORTS || 3, 1, 8));
}

function explainOddsApiIoMarket({ marketName, probability, bookmakerCount, sport }) {
  const label = String(marketName || '').toLowerCase();
  const base = `Odds-API.io bookmaker odds normalised across ${bookmakerCount} bookmaker${bookmakerCount === 1 ? '' : 's'}.`;

  if (sport === 'Tennis') {
    if (label.includes('moneyline') || label === 'ml' || label.includes('winner')) {
      if (probability >= SAFE_THRESHOLD) return `${base} Tennis match-winner is the preferred tennis market when it clears 70%, but still verify surface, ranking gap, recent form, H2H, fatigue, and injury/news before locking.`;
      if (probability >= 65) return `${base} Tennis favourite is close, but the model skips because it is below 70%. One bad service game, tiebreak, or physical dip can flip the match.`;
      return `${base} Tennis win line is not strong enough for a safe recommendation.`;
    }
    if (label.includes('total') || label.includes('over') || label.includes('under')) {
      return `${base} Tennis total-games markets are useful but volatile because a tiebreak, three-set match, or one-sided set can change the line quickly. The model only flags it if it reaches 70%.`;
    }
    if (label.includes('handicap') || label.includes('spread')) {
      return `${base} Tennis handicap markets are sensitive to one break of serve or one tiebreak, so the model is stricter and skips anything below 70%.`;
    }
    return `${base} Tennis market requires extra checks: surface fit, current form, H2H, ranking, and injury/fatigue context.`;
  }

  if (sport === 'Football') {
    if (probability >= SAFE_THRESHOLD) return `${base} It clears 70%, but football has draw and game-state variance, so double-check lineups, injuries, venue, and motivation.`;
    return `${base} Football market stays below the 70% rule, so the model skips it.`;
  }

  if (sport === 'Cricket') {
    if (probability >= SAFE_THRESHOLD) return `${base} It clears 70% from odds consensus. Use API Cricket score data and the Cricket Live Model Lab to re-check score, overs, wickets, venue, required rate, and projected total.`;
    return `${base} Cricket market stays below 70%. Live score, overs, wickets, venue, and batting phase can still move the model later.`;
  }

  if (probability >= SAFE_THRESHOLD) return `${base} It clears the 70% discipline threshold.`;
  return `${base} This outcome is below the 70% threshold and is skipped.`;
}

function researchForSport(sport) {
  if (sport === 'Tennis') {
    return [
      'Tennis predictions are built from match-winner, total-games, and handicap markets where odds are available.',
      'The tennis model prefers match-winner markets above 70%; totals and handicaps are treated as higher variance.',
      'For deeper calibration, verify ranking, surface fit, recent form, H2H, fatigue, and injury/news before locking any tennis market.'
    ];
  }
  if (sport === 'Football') {
    return [
      'Football odds are converted into margin-normalised probabilities for 1X2, totals, and handicap markets where available.',
      'Football has draw and game-state variance, so pure win lines often need stronger consensus before crossing 70%.',
      'For deeper calibration, check lineups, injuries, venue, motivation, xG/shot trends, and schedule congestion.'
    ];
  }
  if (sport === 'Cricket') {
    return [
      'Cricket odds are combined with API Cricket match state when available.',
      'Totals should be re-checked with score, overs, wickets, venue profile, required rate, and projected final score.',
      'The model still skips every market below 70% calibrated probability.'
    ];
  }
  return [
    'Odds are converted into margin-normalised market probabilities.',
    'Only markets at or above 70% are flagged as safe.',
    'Markets below 70% are skipped by design.'
  ];
}

function normalizeOddsApiIoOdds(oddsData, event) {
  const sport = detectOddsApiIoSport(event || oddsData);
  const bookmakersObject = oddsData?.bookmakers || oddsData?.data?.bookmakers || {};
  const groups = new Map();

  for (const [bookmakerName, markets] of Object.entries(bookmakersObject)) {
    if (!Array.isArray(markets)) continue;
    for (const market of markets) {
      const marketName = market?.name || market?.market || 'Market';
      for (const odds of market?.odds || []) {
        const entries = [];
        if (odds.home) entries.push(['Home', odds.home, odds.hdp ?? odds.max]);
        if (odds.draw) entries.push(['Draw', odds.draw, odds.hdp ?? odds.max]);
        if (odds.away) entries.push(['Away', odds.away, odds.hdp ?? odds.max]);
        if (odds.over) entries.push([`Over ${odds.max ?? odds.hdp ?? ''}`.trim(), odds.over, odds.max ?? odds.hdp]);
        if (odds.under) entries.push([`Under ${odds.max ?? odds.hdp ?? ''}`.trim(), odds.under, odds.max ?? odds.hdp]);

        for (const [rawOutcomeName, priceValue, point] of entries) {
          const price = Number(priceValue);
          if (!Number.isFinite(price) || price <= 1) continue;
          const groupKey = `${marketName}:${point ?? 'main'}`;
          const outcomeName = rawOutcomeName === 'Home' ? (event?.home || event?.homeTeam || 'Home') : rawOutcomeName === 'Away' ? (event?.away || event?.awayTeam || 'Away') : rawOutcomeName;

          if (!groups.has(groupKey)) groups.set(groupKey, { marketName, point, outcomes: new Map(), bookmakers: new Set() });
          const group = groups.get(groupKey);
          group.bookmakers.add(bookmakerName);
          if (!group.outcomes.has(outcomeName)) group.outcomes.set(outcomeName, { name: outcomeName, prices: [], bestPrice: price });
          const item = group.outcomes.get(outcomeName);
          item.prices.push(price);
          item.bestPrice = Math.max(item.bestPrice, price);
        }
      }
    }
  }

  const results = [];
  for (const group of groups.values()) {
    const outcomes = [...group.outcomes.values()].map((outcome) => {
      const avgPrice = average(outcome.prices);
      return { ...outcome, avgPrice, rawImplied: avgPrice ? 1 / avgPrice : 0 };
    });
    if (outcomes.length < 2) continue;
    const totalRaw = outcomes.reduce((sum, outcome) => sum + outcome.rawImplied, 0);
    if (!totalRaw) continue;
    for (const outcome of outcomes) {
      const probability = Math.round((outcome.rawImplied / totalRaw) * 100);
      results.push({
        market: normaliseOddsApiIoMarketName(group.marketName, sport),
        outcome: outcome.name,
        point: group.point,
        probability,
        bestOdds: outcome.bestPrice.toFixed(2),
        safe: probability >= SAFE_THRESHOLD,
        status: statusForProbability(probability),
        reasoning: explainOddsApiIoMarket({
          marketName: group.marketName,
          probability,
          bookmakerCount: group.bookmakers.size,
          sport
        })
      });
    }
  }
  return results.sort((a, b) => b.probability - a.probability).slice(0, 12);
}


function getOddsApiIoBookmakersParam() {
  const raw = process.env.ODDS_API_IO_BOOKMAKERS || process.env.ODDS_BOOKMAKERS || '';
  const values = raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .filter((item) => !/^1xbet$/i.test(item));
  return values.join(',');
}

function buildOddsApiIoMultiUrl(apiKey, ids, bookmakers) {
  const url = new URL(`${ODDS_API_IO_BASE_URL}/odds/multi`);
  url.searchParams.set('apiKey', apiKey);
  url.searchParams.set('eventIds', ids.join(','));
  if (bookmakers) url.searchParams.set('bookmakers', bookmakers);
  return url.toString();
}

function isOddsApiIoInvalidBookmakerError(error) {
  return /not a valid bookmaker/i.test(error?.message || '');
}

async function fetchOddsApiIoMatches(timeWindow, requestedSports = []) {
  const apiKey = getValidOddsApiIoKey();
  const diagnostics = { enabled: Boolean(apiKey), provider: 'Odds-API.io', eventsReturned: 0, oddsFetched: 0, error: null, oddsErrors: [] };
  if (!apiKey) return { matches: [], diagnostics };

  const sports = normaliseRequestedSportsForOddsApiIo(requestedSports);
  const limit = clampNumber(process.env.ODDS_API_IO_EVENTS_LIMIT || 8, 1, 25);
  const bookmakers = getOddsApiIoBookmakersParam();

  try {
    const events = [];
    for (const sport of sports) {
      const url = `${ODDS_API_IO_BASE_URL}/events?apiKey=${encodeURIComponent(apiKey)}&sport=${encodeURIComponent(sport)}&limit=${limit}`;
      const data = await fetchProviderJson(url, 'Odds-API.io');
      const list = Array.isArray(data) ? data : Array.isArray(data?.data) ? data.data : Array.isArray(data?.events) ? data.events : [];
      events.push(...list);
      await delay(150);
    }

    diagnostics.eventsReturned = events.length;
    const insideWindow = events.filter((event) => {
      const date = new Date(event.date || event.commenceTime || event.commence_time || event.startTime);
      if (Number.isNaN(date.getTime())) return true;
      return date >= timeWindow.from && date <= timeWindow.to;
    }).slice(0, clampNumber(process.env.ODDS_API_IO_MAX_EVENTS || 12, 1, 30));

    const matches = [];
    for (let index = 0; index < insideWindow.length; index += 10) {
      const chunk = insideWindow.slice(index, index + 10);
      const ids = chunk.map((event) => event.id || event.eventId).filter(Boolean);
      if (!ids.length) continue;
      try {
        let url = buildOddsApiIoMultiUrl(apiKey, ids, bookmakers);
        let oddsData;
        try {
          oddsData = await fetchProviderJson(url, 'Odds-API.io');
        } catch (error) {
          if (bookmakers && isOddsApiIoInvalidBookmakerError(error)) {
            diagnostics.oddsErrors.push(`${error.message} Retrying without bookmaker filter.`);
            url = buildOddsApiIoMultiUrl(apiKey, ids, '');
            oddsData = await fetchProviderJson(url, 'Odds-API.io');
          } else {
            throw error;
          }
        }
        diagnostics.oddsFetched += 1;
        const oddsList = Array.isArray(oddsData) ? oddsData : Array.isArray(oddsData?.data) ? oddsData.data : Array.isArray(oddsData?.odds) ? oddsData.odds : [oddsData];
        const oddsById = new Map(oddsList.map((item) => [String(item.id || item.eventId), item]));

        for (const event of chunk) {
          const id = String(event.id || event.eventId);
          const oddsForEvent = oddsById.get(id) || oddsList.find((item) => String(item.id || item.eventId) === id) || {};
          const sport = detectOddsApiIoSport(event);
          const date = new Date(event.date || event.commenceTime || event.commence_time || event.startTime);
          const markets = normalizeOddsApiIoOdds({ ...oddsForEvent, bookmakers: oddsForEvent.bookmakers || event.bookmakers }, event);
          if (!markets.length) continue;
          matches.push({
            id: `odds-api-io-${id}`,
            sport,
            league: event.league || event.competition || event.tournament || 'Odds-API.io',
            match: `${event.home || event.homeTeam || 'Home'} vs ${event.away || event.awayTeam || 'Away'}`,
            status: event.status || (date > new Date() ? 'Upcoming' : 'Live'),
            startTime: Number.isNaN(date.getTime()) ? 'Time not listed' : date.toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }),
            commenceTimeUtc: Number.isNaN(date.getTime()) ? null : date.toISOString(),
            venue: event.venue || 'Venue not listed',
            category: sport.toLowerCase(),
            source: 'Odds-API.io live/pre-match odds',
            research: researchForSport(sport),
            markets
          });
        }
      } catch (error) {
        diagnostics.oddsErrors.push(error.message);
      }
      await delay(250);
    }

    return { matches, diagnostics: { ...diagnostics, sports, matchesReturned: matches.length } };
  } catch (error) {
    return { matches: [], diagnostics: { ...diagnostics, error: error.message } };
  }
}

function mergeMatchesById(matchGroups) {
  const map = new Map();
  for (const group of matchGroups) {
    for (const match of group || []) {
      if (!match?.id) continue;
      if (!map.has(match.id)) {
        map.set(match.id, match);
      } else {
        const existing = map.get(match.id);
        map.set(match.id, {
          ...existing,
          ...match,
          markets: [...(match.markets || []), ...(existing.markets || [])].slice(0, 16),
          research: Array.from(new Set([...(match.research || []), ...(existing.research || [])]))
        });
      }
    }
  }
  return [...map.values()].sort((a, b) => {
    const aTime = new Date(a.commenceTimeUtc || 0).getTime();
    const bTime = new Date(b.commenceTimeUtc || 0).getTime();
    if (Number.isFinite(aTime) && Number.isFinite(bTime) && aTime !== bTime) return aTime - bTime;
    const bBest = b.markets?.[0]?.probability || 0;
    const aBest = a.markets?.[0]?.probability || 0;
    return bBest - aBest;
  });
}

export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const timeWindow = buildTimeWindow(searchParams);
  const oddsProvider = String(process.env.ODDS_PROVIDER || (getValidOddsApiIoKey() ? 'oddsapiio' : 'theoddsapi')).toLowerCase();

  const requestedSports = (searchParams.get('sports') || process.env.ODDS_SPORTS || 'cricket,tennis,soccer')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);

  const regions = process.env.ODDS_REGIONS || 'us,uk,eu,au';
  const markets = process.env.ODDS_MARKETS || 'h2h,spreads,totals';
  const requestedMaxSports = Number(process.env.MAX_SPORTS || 8);
  const maxSportsHardLimit = Number(process.env.MAX_SPORTS_HARD_LIMIT || 12);
  const maxSports = Math.max(1, Math.min(requestedMaxSports, maxSportsHardLimit));

  const providerDiagnostics = {};
  let oddsMatches = [];
  let theOddsApiDiagnostics = null;

  if (oddsProvider === 'oddsapiio') {
    const oddsApiIoResult = await fetchOddsApiIoMatches(timeWindow, requestedSports);
    oddsMatches = oddsApiIoResult.matches;
    providerDiagnostics.oddsApiIo = oddsApiIoResult.diagnostics;
  } else {
    const apiKey = getValidTheOddsApiKey();
    if (apiKey) {
      try {
        const sportsUrl = `${BASE_URL}/sports/?apiKey=${apiKey}`;
        const sports = await fetchJson(sportsUrl);

        let fallbackUsed = false;
        let selectedSports = selectSports(sports, requestedSports, maxSports);

        if (!selectedSports.length) {
          selectedSports = selectSports(sports, ['all'], maxSports);
          fallbackUsed = true;
        }

        const oddsResult = await fetchOddsForSelectedSports({
          selectedSports,
          apiKey,
          regions,
          markets,
          timeWindow
        });

        oddsMatches = oddsResult.matches;
        theOddsApiDiagnostics = {
          keyStatus: 'accepted',
          requestedSports,
          fallbackUsed,
          regions,
          markets,
          maxSports,
          requestedMaxSports,
          maxSportsHardLimit,
          requestMeta: oddsResult.requestMeta,
          selectedSports: selectedSports.map((sport) => ({ key: sport.key, title: sport.title, group: sport.group })),
          selectedSportsCount: selectedSports.length,
          eventStats: oddsResult.eventStats.slice(0, 40),
          matchesReturned: oddsResult.matches.length,
          ignoredSportErrors: oddsResult.settledErrors
        };
      } catch (error) {
        theOddsApiDiagnostics = { keyStatus: 'error', error: error.message };
      }
    } else {
      theOddsApiDiagnostics = { keyStatus: 'missing', error: 'No THE_ODDS_API_KEY / ODDS_API_KEY found for The Odds API provider.' };
    }
    providerDiagnostics.theOddsApi = theOddsApiDiagnostics;
  }

  const apiCricketResult = await fetchApiCricketMatches(timeWindow, requestedSports);
  providerDiagnostics.apiCricket = apiCricketResult.diagnostics;

  const matches = mergeMatchesById([apiCricketResult.matches, oddsMatches]);

  const providerNames = [
    oddsProvider === 'oddsapiio' ? 'Odds-API.io odds feed' : 'The Odds API odds feed',
    getValidApiCricketKey() ? 'API Cricket live score/fixtures' : null
  ].filter(Boolean);

  return NextResponse.json({
    source: `${providerNames.join(' + ')} • next ${timeWindow.daysAhead} day${timeWindow.daysAhead === 1 ? '' : 's'}`,
    threshold: SAFE_THRESHOLD,
    window: {
      from: timeWindow.from.toISOString(),
      to: timeWindow.to.toISOString(),
      daysAhead: timeWindow.daysAhead,
      hoursBack: timeWindow.hoursBack
    },
    fetchedAt: new Date().toISOString(),
    diagnostics: {
      oddsProvider,
      requestedSports,
      providerDiagnostics,
      matchesReturned: matches.length,
      hint: matches.length
        ? 'Live/near-term matches loaded. Use category tabs in the app for Cricket, Tennis, and Football.'
        : 'No live/near-term matches were returned for this category. Check API keys, provider plan coverage, date window, sport selection, and whether odds are available for Tennis/Football/Cricket.'
    },
    matches
  });
}
