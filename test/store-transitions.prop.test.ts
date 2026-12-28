import { describe, test } from "bun:test";
import * as fc from "fast-check";
import {
	assertInboundTransition,
	BACKOFF_CAP_MS,
	backoffMs,
	type DeliveryEvent,
	type DeliveryFacts,
	type DeliveryState,
	FRESHNESS_MS,
	INBOUND_TRANSITIONS,
	type InboundState,
	MAX_DEFINITIVE_FAILURES,
	StoreError,
	transitionDelivery,
} from "../src/store/transitions";
import { assertProp } from "./helpers/prop";

// Written out independently of the implementation's table: the contract of docs/architecture.md I5.
const INBOUND_ALLOWED: Record<InboundState, readonly InboundState[]> = {
	pending: ["sending", "dispatched", "discarded", "uncertain"],
	sending: ["dispatched", "uncertain", "pending"],
	uncertain: ["pending", "dispatched", "discarded"],
	dispatched: ["answered", "failed_notified", "discarded"],
	answered: [],
	failed_notified: [],
	discarded: [],
};
const INBOUND_STATES = Object.keys(INBOUND_ALLOWED) as InboundState[];

const DELIVERY_EVENTS: readonly DeliveryEvent[] = [
	"claim",
	"release",
	"confirmed",
	"definitive_failure",
	"rate_limited",
	"ambiguous",
	"expire_check",
	"recover",
	"ack",
	"resend",
	"auto_resend",
];

/** States an event may leave a delivery in, per the I4 prose: `undefined` means the event is refused from that state. */
function reference(
	state: DeliveryState,
	event: DeliveryEvent,
	autoResent: boolean,
): readonly DeliveryState[] | undefined {
	if (state === "failed_ambiguous" && event !== "ack" && event !== "resend") return [state]; // sticky, unchanged
	switch (event) {
		case "claim":
			return state === "pending" ? ["inflight"] : undefined;
		case "release":
			return state === "inflight" ? ["pending"] : undefined;
		case "confirmed":
			return state === "inflight" ? ["confirmed"] : undefined;
		case "ambiguous":
			return state === "inflight" ? ["failed_ambiguous"] : undefined;
		case "definitive_failure":
		case "rate_limited":
			return state === "inflight" ? ["pending", "expired"] : undefined;
		case "expire_check":
			return state === "pending" ? ["pending", "expired"] : [state];
		case "recover":
			return state === "inflight" ? ["pending"] : [state];
		case "ack":
			return state === "failed_ambiguous" ? ["confirmed"] : undefined;
		case "resend":
			return state === "failed_ambiguous" ? ["pending"] : undefined; // refused too when stale
		case "auto_resend":
			return state === "inflight" && !autoResent ? ["inflight"] : undefined;
	}
}

const stepArb = fc.record({
	event: fc.constantFrom(...DELIVERY_EVENTS),
	advance: fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 60_000 }), fc.integer({ min: 0, max: FRESHNESS_MS })),
	retryGap: fc.integer({ min: -10_000, max: 3_600_000 }),
});
const factsArb = fc.record({
	state: fc.constantFrom<DeliveryState>("pending", "inflight", "confirmed", "failed_ambiguous", "expired"),
	attempts: fc.integer({ min: 0, max: MAX_DEFINITIVE_FAILURES - 1 }),
	nextAt: fc.integer({ min: 0, max: 1_000_000 }),
	redelivered: fc.boolean(),
	createdAt: fc.integer({ min: 0, max: 1_000_000 }),
	autoResent: fc.boolean(),
});

describe("inbound transitions", () => {
	test("assertInboundTransition accepts exactly the written table, terminal states have no exit", () => {
		assertProp(
			fc.property(fc.constantFrom(...INBOUND_STATES), fc.constantFrom(...INBOUND_STATES), (from, to) => {
				let accepted = true;
				try {
					assertInboundTransition(from, to);
				} catch (error) {
					if (!(error instanceof StoreError) || error.code !== "invalid_transition") throw error;
					accepted = false;
				}
				if (accepted !== INBOUND_ALLOWED[from].includes(to)) throw new Error(`${from} -> ${to}: accepted=${accepted}`);
				if (INBOUND_TRANSITIONS[from].length === 0 && accepted)
					throw new Error(`${from} is terminal but accepted ${to}`);
			}),
			200,
		);
	});

	test("a random walk over accepted transitions never leaves a terminal state", () => {
		assertProp(
			fc.property(fc.array(fc.constantFrom(...INBOUND_STATES), { maxLength: 40 }), (targets) => {
				let state: InboundState = "pending";
				for (const to of targets) {
					try {
						assertInboundTransition(state, to);
					} catch {
						continue;
					}
					if (INBOUND_ALLOWED[state].length === 0) throw new Error(`left terminal ${state}`);
					state = to;
				}
			}),
		);
	});
});

describe("transitionDelivery against the reference model", () => {
	test("an event is refused exactly where the model refuses it, and lands only in a state the model allows", () => {
		assertProp(
			fc.property(factsArb, fc.array(stepArb, { maxLength: 30 }), (start, steps) => {
				let facts: DeliveryFacts = start;
				let now = start.createdAt;
				for (const { event, advance, retryGap } of steps) {
					now += advance;
					const allowed = reference(facts.state, event, facts.autoResent);
					let next: DeliveryFacts | undefined;
					try {
						next = transitionDelivery(facts, event, now, now + retryGap);
					} catch (error) {
						if (!(error instanceof StoreError) || error.code !== "invalid_transition") throw error;
					}
					if (next === undefined) {
						const resendRefusedWhenStale =
							event === "resend" && facts.state === "failed_ambiguous" && now - facts.createdAt >= FRESHNESS_MS;
						if (allowed !== undefined && !resendRefusedWhenStale)
							throw new Error(`${facts.state} on ${event} was refused but the model allows it`);
						continue;
					}
					if (allowed === undefined)
						throw new Error(`${facts.state} on ${event} was accepted but the model refuses it`);
					if (!allowed.includes(next.state))
						throw new Error(`${facts.state} on ${event} -> ${next.state}, model: ${allowed.join("|")}`);
					facts = next;
				}
			}),
			300,
		);
	});

	test("confirmed is reached at most once and is final (I4)", () => {
		assertProp(
			fc.property(factsArb, fc.array(stepArb, { maxLength: 40 }), (start, steps) => {
				let facts: DeliveryFacts = { ...start, state: start.state === "confirmed" ? "pending" : start.state };
				let now = facts.createdAt;
				let confirmations = 0;
				for (const { event, advance, retryGap } of steps) {
					now += advance;
					const wasConfirmed = facts.state === "confirmed";
					try {
						const next = transitionDelivery(facts, event, now, now + retryGap);
						if (wasConfirmed && next.state !== "confirmed")
							throw new Error(`confirmed moved to ${next.state} on ${event}`);
						if (!wasConfirmed && next.state === "confirmed") confirmations += 1;
						facts = next;
					} catch (error) {
						if (!(error instanceof StoreError)) throw error;
					}
				}
				if (confirmations > 1) throw new Error(`confirmed ${confirmations} times`);
			}),
			300,
		);
	});

	test("a 429 keeps the attempt count, a definitive failure adds exactly one, no event lowers it", () => {
		assertProp(
			fc.property(factsArb, fc.array(stepArb, { maxLength: 30 }), (start, steps) => {
				let facts: DeliveryFacts = start;
				let now = start.createdAt;
				for (const { event, advance, retryGap } of steps) {
					now += advance;
					let next: DeliveryFacts;
					try {
						next = transitionDelivery(facts, event, now, now + retryGap);
					} catch {
						continue;
					}
					const delta = next.attempts - facts.attempts;
					if (event === "rate_limited" && delta !== 0) throw new Error(`429 changed attempts by ${delta}`);
					if (event === "definitive_failure" && facts.state === "inflight" && delta !== 1)
						throw new Error(`definitive failure changed attempts by ${delta}`);
					if (delta < 0) throw new Error(`${event} lowered attempts`);
					if (event === "rate_limited" && next.state === "pending" && next.nextAt !== Math.max(now, now + retryGap))
						throw new Error(`429 next try ${next.nextAt}`);
					facts = next;
				}
			}),
			300,
		);
	});

	test("the backoff never shrinks as failures pile up and stays under the cap", () => {
		assertProp(
			fc.property(fc.integer({ min: 1, max: 60 }), (failures) => {
				if (backoffMs(failures + 1) < backoffMs(failures)) throw new Error(`shrank at ${failures}`);
				if (backoffMs(failures) > BACKOFF_CAP_MS) throw new Error(`over the cap at ${failures}`);
			}),
		);
	});
});
