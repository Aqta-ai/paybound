// Pure helpers shared by the page (app.js) and the chain reader (api/events.js): how a read of
// the chain is described, and the payment counts shown on the homepage. No DOM, no network.
// Covered by test/ts/site-events.test.ts.

const ZERO = "0x0000000000000000000000000000000000000000";
const isHex = (s, n) => typeof s === "string" && new RegExp(`^0x[0-9a-fA-F]{${n}}$`).test(s);
const nf = (x) => Number(x).toLocaleString("en-GB");

/**
 * A payment event the vault emitted: it carries the digest of the signed approval it ran under and
 * a recipient. The vault emits SpendExecuted only after it has verified the approver's signature
 * and found the request's recipient equal to the approval's recipient, so the recipient on the
 * event is the one the approval named. This counts events; it does not re-check the contract.
 */
export function isApprovedPayment(e) {
  return !!e && e.kind === "paid" && isHex(e.digest, 64) && isHex(e.recipient, 40) && e.recipient.toLowerCase() !== ZERO;
}

/** P of P: payments in the events given, and how many of them name a recipient under a signed approval. */
export function paymentStats(events) {
  const paid = events.filter((e) => e && e.kind === "paid");
  return { paid: paid.length, toApprovedRecipient: paid.filter(isApprovedPayment).length };
}

/**
 * How the page describes a read of the chain.
 * A complete read says "snapshot to block X, spot-checked" and "read live from block X+1 to H".
 * Anything else (a gap, a spot check that failed or could not run, a snapshot served because the
 * chain could not be read, or a response that does not say) never says "live" or "spot-checked"
 * and carries a warning.
 */
export function describeRead(ev, decisions) {
  const n = Number.isFinite(decisions) ? decisions : (ev?.counts?.decisions ?? 0);
  const word = n === 1 ? "decision" : "decisions";
  const snapTo = ev?.snapshot?.to ?? ev?.indexedTo;
  const head = Number(ev?.head);
  const spot = Array.isArray(ev?.snapshot?.spotCheck) ? ev.snapshot.spotCheck : [];

  if (ev?.source === "snapshot") {
    return {
      complete: false,
      text: `${n} ${word} · snapshot to block ${nf(snapTo)}, not re-read from the chain just now`,
      warning: `The spot check did not run. ${ev.note || "BSC testnet could not be read just now."} These counts are a snapshot, not a live read.`,
    };
  }

  if (ev?.complete === true) {
    const from = Number.isInteger(ev.liveFrom) ? ev.liveFrom : snapTo + 1;
    const live = from > head ? "no newer blocks to read" : `read live from block ${nf(from)} to ${nf(head)}`;
    return { complete: true, text: `${n} ${word} · snapshot to block ${nf(snapTo)}, spot-checked · ${live}`, warning: null };
  }

  const reasons = [];
  if (spot.some((x) => x.ok === false)) reasons.push("an event in the stored snapshot does not match the chain");
  const unread = spot.filter((x) => x.ok === null).length;
  if (unread) reasons.push(`${unread} of ${spot.length} stored events could not be re-read from the chain`);
  if (ev?.gap) reasons.push(`blocks ${nf(ev.gap.from)} to ${nf(ev.gap.to)} were not read, so decisions in them are not counted`);
  if (!reasons.length) reasons.push("the server did not confirm that the read is complete");
  const from = Number.isInteger(ev?.liveFrom) ? ev.liveFrom : null;
  const tail = from !== null && from <= head ? ` · read from block ${nf(from)} to ${nf(head)}` : "";
  return {
    complete: false,
    text: `${n} ${word} · snapshot to block ${nf(snapTo)}${tail}`,
    warning: `The spot check did not complete: ${reasons.join("; ")}. These counts are not confirmed complete.`,
  };
}
