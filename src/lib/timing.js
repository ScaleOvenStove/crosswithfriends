export const MAX_CLOCK_INCREMENT = 1000 * 60;

// The game clock's persisted portion (clock.totalTime) is accumulated from
// server-stamped event timestamps, and the live portion is the time elapsed
// since clock.lastUpdated — also a server timestamp. Measuring that elapsed
// time with a raw local Date.now() would display the device's own clock skew
// as solve time (a device 30s fast would show 00:30 the instant the clock
// started), so we track the offset between server and local time and read
// "now" through it.
//
// Estimating that offset comes down to one question per sample: how long did
// this timestamp take to reach us? A sample is `serverStamp - Date.now()`, so
// any delay in between lands entirely in the local term — network, the database
// write that precedes the broadcast, a throttled or suspended tab draining its
// callback queue. Every sample is therefore `trueOffset - delay`: a lower bound,
// never an over-estimate.
//
// That asymmetry decides everything. A sample ABOVE the current estimate cannot
// be explained by delay, so it is trustworthy on sight. A sample BELOW it is
// ambiguous — either the device clock moved, or that event was slow — and no
// amount of squinting at a one-way sample resolves which. Two earlier attempts
// here tried and failed: adopting any sample once the estimate went stale, and
// then requiring two lower samples to agree. Both broke on a suspended tab,
// which delivers a batch of queued events whose delays are near-identical, so
// batch-mates corroborate each other into a badly rewound clock.
//
// So one-way samples may only ever raise the estimate. Lowering it requires
// evidence of freshness, which only a measured round trip provides.
let serverTimeOffset = 0;
let hasSample = false;

const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value);

// Beyond this the network round trip tells us too little about the delay to be
// worth trusting in the downward direction.
const MAX_TRUSTED_ROUND_TRIP_MS = 10 * 1000;

// A one-way sample: a server-stamped timestamp off a broadcast event, whose
// delay is unbounded. Raises the estimate, never lowers it.
export const recordServerTimestamp = (serverTimestamp) => {
  if (!isFiniteNumber(serverTimestamp)) return;
  const sample = serverTimestamp - Date.now();
  if (!hasSample || sample > serverTimeOffset) {
    serverTimeOffset = sample;
    hasSample = true;
  }
};

// A timed exchange — the join_game ack, which reports both when the server
// received our request and when it answered. Four timestamps make this the only
// evidence that can lower the estimate:
//
//   sentAt ──────► serverReceivedAt ··· serverSentAt ──────► receivedAt
//
// The two middle values bracket the server's own processing, which can be
// slow (a moderation cache miss goes to the database) and is not flight time.
// Halving the whole duration instead — the obvious shortcut — charges that
// processing to the outbound flight and overestimates the offset by roughly
// half of it, which then sticks, because one-way samples can only raise. So
// take each direction separately and average, leaving only the asymmetry
// between the two network paths:
//
//   offset      = ((serverReceivedAt - sentAt) + (serverSentAt - receivedAt)) / 2
//   networkTrip = (receivedAt - sentAt) - (serverSentAt - serverReceivedAt)
//
// An older server sends no serverReceivedAt; without it the split is unknowable,
// so the stamp degrades to an ordinary one-way sample rather than being guessed.
export const recordServerTimeExchange = ({sentAt, serverReceivedAt, serverSentAt, receivedAt}) => {
  if (!isFiniteNumber(serverSentAt)) return;
  if (!isFiniteNumber(serverReceivedAt) || !isFiniteNumber(sentAt) || !isFiniteNumber(receivedAt)) {
    recordServerTimestamp(serverSentAt);
    return;
  }
  const serverProcessing = serverSentAt - serverReceivedAt;
  const networkTrip = receivedAt - sentAt - serverProcessing;
  if (serverProcessing < 0 || networkTrip < 0 || networkTrip > MAX_TRUSTED_ROUND_TRIP_MS) {
    recordServerTimestamp(serverSentAt);
    return;
  }
  serverTimeOffset = (serverReceivedAt - sentAt + (serverSentAt - receivedAt)) / 2;
  hasSample = true;
};

export const getServerTimeOffset = () => serverTimeOffset;

// Local Date.now() translated into the server's clock.
export const serverNow = () => Date.now() + serverTimeOffset;

// Time elapsed since the clock was last ticked, for the caller that has to
// settle a solve before the next event arrives to tick it.
//
// Capped at MAX_CLOCK_INCREMENT because that is exactly what tick() would have
// charged had an event arrived instead, and it bounds the damage when
// lastUpdated is further in the past than real solving explains — a device
// clock stepped forward mid-session, or a gap the offset estimate hasn't
// caught up with yet.
export const unaccountedClockTime = (clock) => {
  if (!clock || clock.paused || !clock.lastUpdated) return 0;
  const elapsed = serverNow() - clock.lastUpdated;
  return Math.max(0, Math.min(elapsed, MAX_CLOCK_INCREMENT));
};

// Cursor moves are ephemeral and never tick the clock (see CLOCK_INVISIBLE_TYPES
// in reducers/game.js), so a solver who spends a minute tabbing through clues
// without typing would hit MAX_CLOCK_INCREMENT and see the clock freeze as if
// idle. Navigation is activity, so while the clock is running the client
// answers it with a persisted updateClock('start') — a keepalive every client,
// and every later reload, ticks identically. Sent once the last tick is half
// the cap old, which keeps an active solver well clear of the cap at a cost of
// at most two persisted events a minute.
export const CLOCK_KEEPALIVE_AFTER_MS = MAX_CLOCK_INCREMENT / 2;

// Floor between keepalives from this tab: until the server echoes one back,
// lastUpdated stays stale, and every cursor move in that window would
// otherwise send another.
export const CLOCK_KEEPALIVE_RESEND_MS = 10 * 1000;

// pendingEvents are this tab's events the server has not echoed yet (sent and
// awaiting an ack, or queued offline). The reducer leaves clock.paused alone
// for optimistic events, so a pause the user just clicked is invisible in
// `clock` until it comes back — and a keepalive sent in that window would land
// after it on the server and silently undo it. Defer to the user's latest
// clock action instead.
const PAUSING_CLOCK_ACTIONS = new Set(['pause', 'reset']);

export const shouldSendClockKeepalive = (
  clock,
  {solved = false, lastSentAt = 0, pendingEvents = []} = {}
) => {
  if (solved || !clock || clock.paused || !clock.lastUpdated) return false;
  const lastClockAction = pendingEvents.findLast((event) => event?.type === 'updateClock')?.params?.action;
  if (PAUSING_CLOCK_ACTIONS.has(lastClockAction)) return false;
  if (Date.now() - lastSentAt < CLOCK_KEEPALIVE_RESEND_MS) return false;
  return serverNow() - clock.lastUpdated >= CLOCK_KEEPALIVE_AFTER_MS;
};

// Test seam — the offset is module-level state shared by every game in the tab.
export const resetServerTimeOffset = () => {
  serverTimeOffset = 0;
  hasSample = false;
};
